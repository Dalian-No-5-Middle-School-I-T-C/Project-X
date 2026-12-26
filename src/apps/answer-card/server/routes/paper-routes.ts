import { multipartTask, taskDiskStorage } from "../../../../server/lib/multipartTask";
import { Router } from "express";
import multer from "multer";
import path from "node:path";
import { existsSync, renameSync, unlinkSync } from "node:fs";
import { dataDir, ensurePaperDir, paperDir, paperTmpDir, safeId } from "../storage";
import { answerCardDataOperation } from "../../../../server/lib/answerCardDataLock";
import { refreshAuthenticatedUser, recheckWritePermission } from "../../../../server/middleware/auth";
import { PERMISSIONS } from "../../../../server/auth/permissions";
import {
  validatePaperFile,
  storePaperPageFile,
  discardStoredPaths,
} from "../paper-converter";
import {
  MAX_PAPER_BYTES_PER_CARD,
  MAX_PAPER_BYTES_TOTAL,
  MAX_PAPER_FILE_BYTES,
  MAX_PAPER_FILES_PER_REQUEST,
  MAX_PAPER_PAGES_PER_CARD,
  MAX_PAPER_REQUEST_BYTES,
} from "../../../../shared/paperStorageLimits";
import {
  adjustPaperUsageCache,
  assertStagedPaperWithinQuota,
  evaluatePaperQuota,
  invalidatePaperUsageCache,
  PaperQuotaRollbackError,
  purgeStaleTmpUploads,
  readPaperQuota,
} from "../paperQuota";
import { requestUploadBudget } from "../../../../server/lib/uploadBudget";
import {
  getFileMime,
  MAX_SCOPED_PAPER_TEXT_CHARACTERS,
  readPaperForAnalysis,
  validatePaperUpload,
} from "../paper-ocr";
import { PaperInputError } from "../paper-docx";
import type { DbAdapter } from "../../../../server/db/mysql";
import { getMysqlDb } from "../../../../server/db/mysql";
import { CardRepository } from "../../../../server/repositories/CardRepository";
import {
  KnowledgePointRepository,
  KnowledgePointValidationError,
  KnowledgePointVersionConflictError,
  MAX_QUESTION_NUMBER,
  normalizeKnowledgePointInputs,
} from "../../../../server/repositories/KnowledgePointRepository";
import type { Request, Response } from "express";
import { readdir } from "node:fs/promises";
import { fetchLlmClient } from "../llm-client";
import { getKnowledgePointProvider } from "../paper-ai-provider";
import { finalizeAiRun } from "../../../../server/services/aiTelemetry";
// 安全（R11）：AI 计费与并发配额（占位与判定原子完成）；安全（R25）：对外错误摘要脱敏
import { AiQuotaError, checkAiBatchBudget, reserveAiCall } from "../../../../server/services/aiQuota";
import { AI_ACTIVE_RUN_STALE_MS } from "../../../../shared/aiQuotaLimits";
import { sanitizeOpsMessage } from "../../../../server/lib/opsErrorMessage";
import { buildKnowledgePointContext } from "../objective-context";
import {
  contextForQuestions,
  extractQuestionTextCandidates,
  parseQuestionRange,
} from "../knowledge-point-scope";

function decodeMultipartFilename(name: string): string {
  try {
    const decoded = Buffer.from(name, "latin1").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("latin1") === name) return decoded;
    return name;
  } catch { return name; }
}

/** multer 的暂存目录在 storage 里定义：容量扫描要把这棵子树整棵排除，两边必须指向同一个路径。 */
const paperUpload = multer({
  storage: taskDiskStorage({ destination: paperTmpDir }),
  // 安全 R10：单文件与单次文件数都走「默认 + 环境变量 + 天花板」三档，不再是硬编码 50MB/40 个
  limits: { fileSize: MAX_PAPER_FILE_BYTES, files: MAX_PAPER_FILES_PER_REQUEST },
  fileFilter: (_req, file, cb) => {
    const name = decodeMultipartFilename(file.originalname);
    const err = validatePaperFile(name, MAX_PAPER_FILE_BYTES);
    if (err) {
      cb(new Error(err));
    } else {
      cb(null, true);
    }
  },
});

export function normalizeAnalyzedKnowledgePoints(
  items: unknown
): Array<{ questionNumber: number; question_number: number; points: string[] }> {
  if (!Array.isArray(items)) return [];
  const merged = new Map<number, { points: string[]; seen: Set<string> }>();
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const rawQn = item.question_number ?? item.questionNumber;
    const qn = typeof rawQn === "number"
      ? rawQn
      : (typeof rawQn === "string" && rawQn.trim() !== "" ? Number(rawQn.trim()) : NaN);
    if (!Number.isFinite(qn) || qn <= 0 || qn > MAX_QUESTION_NUMBER) continue;

    const rawPts = Array.isArray(item.points) ? item.points : [];
    const cleaned = rawPts
      .map((p) => (typeof p === "string" ? p.trim() : ""))
      .filter((p) => p.length > 0 && Array.from(p).length <= 50);
    if (cleaned.length === 0) continue;

    let entry = merged.get(qn);
    if (!entry) {
      entry = { points: [], seen: new Set<string>() };
      merged.set(qn, entry);
    }
    for (const pt of cleaned) {
      const key = pt.toLowerCase();
      if (!entry.seen.has(key)) {
        entry.seen.add(key);
        entry.points.push(pt);
      }
    }
  }
  return Array.from(merged.entries())
    .sort(([a], [b]) => a - b)
    .map(([qn, entry]) => ({ questionNumber: qn, question_number: qn, points: entry.points }));
}

async function readKnowledgePointResponse(
  resp: globalThis.Response,
  allowedQuestions: Set<number> | null,
): Promise<Array<{ questionNumber: number; question_number: number; points: string[] }>> {
  const data = await resp.json().catch(() => ({} as any));
  if (!resp.ok) {
    if (resp.status === 413) {
      throw new PaperInputError("PAPER_TOO_LARGE", "原卷或题目结构超过单次分析上限，请缩小范围后重试。", 413);
    }
    throw new PaperInputError("AI_ANALYSIS_FAILED", "AI 分析服务暂时不可用，请稍后重试。", 502);
  }
  if (!Array.isArray(data?.knowledgePoints)) {
    throw new PaperInputError("AI_RESPONSE_INVALID", "AI 返回格式无效，请重新分析。", 502);
  }
  for (const raw of data.knowledgePoints) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const rawQn = item.question_number ?? item.questionNumber;
    const qn = typeof rawQn === "number"
      ? rawQn
      : (typeof rawQn === "string" && rawQn.trim() !== "" ? Number(rawQn.trim()) : NaN);
    if (!Number.isFinite(qn) || (allowedQuestions && !allowedQuestions.has(qn))) {
      throw new PaperInputError("AI_QUESTION_OUT_OF_RANGE", "AI 返回了未请求的题号，结果已拦截，请缩小范围后重试。", 502);
    }
  }
  return normalizeAnalyzedKnowledgePoints(data.knowledgePoints);
}

export function paperRoutes(): Router {
  const router = Router();

  // POST /api/cards/:cardId/paper — 上传原卷（支持多页）
  //
  // 安全 R10：除了单文件体积，还要看「这张卡已有多少」「整个 papers/ 还剩多少额度」；
  // 安全 R14：任何失败路径（校验、转换、入库、请求中断）都不留无人引用的文件。
  router.post(
    "/api/cards/:cardId/paper",
    answerCardDataOperation(refreshAuthenticatedUser,
    recheckWritePermission(PERMISSIONS.GRADE_WRITE),

    requestUploadBudget({ maxTotalBytes: MAX_PAPER_REQUEST_BYTES, label: "原卷上传" }),
    multipartTask(paperUpload.array("files", MAX_PAPER_FILES_PER_REQUEST), (error, _req, res) => {
      res.status(400).json({ error: error.message || "原卷上传失败" });
    }),
    async (req: Request, res: Response) => {
      const staged = ((req.files as Express.Multer.File[]) || []).filter(Boolean);
      const temporaryPaths: string[] = [];
      const publishedPaths: string[] = [];
      const replacedFiles: Array<{ backup: string; target: string }> = [];
      let writtenBytes = 0;
      try {
        const cardId = String(req.params.cardId);
        if (staged.length === 0) {
          res.status(400).json({ error: "未选择文件" });
          return;
        }

        // 上一次进程留下的滞留临时件（请求被中断、multer 越界拒绝都不会进到这个路由）：
        // 顺手扫一遍，只删超过存活期的普通文件，并等待清理完成。
        await purgeStaleTmpUploads(paperTmpDir)
          .then((removed) => { if (removed > 0) console.log(`[paper] 清理滞留临时上传件 ${removed} 个`); })
          .catch(() => {});

        await ensurePaperDir(cardId);
        const dir = paperDir(cardId);
        const db = getMysqlDb();

        // 先校验全部文件，收集通过/失败列表（不静默跳过）
        const validFiles: Array<{ file: Express.Multer.File; originalname: string }> = [];
        const failed: Array<{ filename: string; error: string }> = [];
        for (const file of staged) {
          const name = decodeMultipartFilename(file.originalname);
          const errMsg = validatePaperFile(name, file.size);
          if (errMsg) {
            failed.push({ filename: name, error: errMsg });
          } else {
            validFiles.push({ file, originalname: name });
          }
        }

        if (validFiles.length === 0) {
          res.status(400).json({
            error: "文件校验失败，未上传任何页",
            failed,
          });
          return;
        }

        // ── 累计容量闸门（安全 R10）：admission 只能按上传件字节数**估算**，真实产物在下述
        //    落盘后用 assertStagedPaperWithinQuota 复测——原卷转换会变大（jpg + 配对 PDF）。
        const incomingBytes = validFiles.reduce((sum, item) => sum + Math.max(0, item.file.size), 0);
        const usageBefore = await readPaperQuota(db, cardId);
        const quota = evaluatePaperQuota(usageBefore, { pages: validFiles.length, bytes: incomingBytes });
        if (!quota.ok) {
          res.status(413).json({
            code: "PAPER_QUOTA_EXCEEDED",
            reason: quota.reason,
            error: quota.message,
            limits: { pagesPerCard: MAX_PAPER_PAGES_PER_CARD, bytesPerCard: MAX_PAPER_BYTES_PER_CARD, bytesTotal: MAX_PAPER_BYTES_TOTAL },
          });
          return;
        }

        const uploaded: Array<{ pageIndex: number; filename: string }> = [];
        const converted: Awaited<ReturnType<typeof storePaperPageFile>>[] = [];
        const prepare = async (reader: DbAdapter) => {
          await validatePaperUpload(cardId, validFiles);
          for (const { file, originalname } of validFiles) {
            const stem = path.basename(file.path) + "-converted";
            for (const ext of [".jpg", ".pdf", ".docx"]) temporaryPaths.push(path.join(paperTmpDir, stem + ext));
            const page = await storePaperPageFile(file.path, originalname, paperTmpDir, 1, stem);
            converted.push(page);
            writtenBytes += page.bytes;
          }
          await assertStagedPaperWithinQuota(reader, cardId, { pages: converted.length, bytes: writtenBytes });
        };

        // SQLite uses one connection for all requests. Conversion and quota scans must
        // finish before BEGIN so a rollback cannot undo another request's writes.
        if (db.dialect === "sqlite") await prepare(db);
        await db.transaction(async tx => {
          if (tx.dialect === "mariadb") {
            await tx.get("SELECT id FROM answer_cards WHERE id = ? FOR UPDATE", cardId);
            await prepare(tx);
          }
          const last = await tx.get<{ mx: number }>(
            "SELECT COALESCE(MAX(page_index), 0) AS mx FROM original_paper_pages WHERE card_id = ?", cardId);
          let pageIndex = Number(last?.mx ?? 0);
          for (const page of converted) {
            pageIndex++;
            const stem = pageIndex === 1 ? "original" : `original-${pageIndex}`;
            const filename = stem + path.extname(page.diskFilename);
            await tx.run(
              "INSERT INTO original_paper_pages (card_id, page_index, filename, stored_path) VALUES (?, ?, ?, ?)",
              cardId, pageIndex, filename, path.relative(dataDir, path.join(dir, filename))
            );
            for (const source of page.writtenPaths) {
              const target = path.join(dir, stem + path.extname(source));
              if (existsSync(target)) {
                const backup = source + ".previous";
                renameSync(target, backup);
                replacedFiles.push({ backup, target });
              }
              renameSync(source, target);
              publishedPaths.push(target);
            }
            uploaded.push({ pageIndex, filename });
          }
          const first = await tx.get<{ filename: string; stored_path: string }>(
            "SELECT filename, stored_path FROM original_paper_pages WHERE card_id = ? ORDER BY page_index LIMIT 1", cardId);
          await tx.run(
            "UPDATE answer_cards SET has_original_paper = 1, original_paper_filename = ?, original_paper_path = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            first?.filename ?? "", first?.stored_path ?? "", cardId);
        });
        publishedPaths.length = 0;
        temporaryPaths.push(...replacedFiles.map(file => file.backup));
        replacedFiles.length = 0;
        adjustPaperUsageCache(writtenBytes);

        res.json({
          success: true,
          pages: uploaded,
          count: uploaded.length,
          ...(failed.length > 0 ? { failed } : {}),
        });

      } catch (err: any) {
        await discardStoredPaths(publishedPaths);
        for (const { backup, target } of replacedFiles) renameSync(backup, target);
        if (err instanceof PaperInputError) {
          res.status(err.status).json({ code: err.code, error: err.message });
          return;
        }
        if (err instanceof PaperQuotaRollbackError) {
          // 落盘后复测越界（CR14）：页行已随事务回滚、文件已删，这里给出与 admission 同一形状的 413
          res.status(413).json({
            code: "PAPER_QUOTA_EXCEEDED",
            reason: err.reason,
            error: err.message,
            measuredAfterConversion: true,
            limits: { pagesPerCard: MAX_PAPER_PAGES_PER_CARD, bytesPerCard: MAX_PAPER_BYTES_PER_CARD, bytesTotal: MAX_PAPER_BYTES_TOTAL },
          });
          return;
        }
        console.error("[paper] upload failed:", err);
        res.status(500).json({ error: err.message || "上传失败" });
      } finally {
        for (const file of [...temporaryPaths, ...staged.map(item => item.path)]) {
          try { unlinkSync(file); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[paper] 无法清理暂存件", path.basename(file));
          }
        }
        // 评审 A2：这里**不再**无条件作废用量缓存——`_tmp` 本来就不计入长期占盘，
        // 清临时文件不需要重扫 `papers/`；缓存的增减由上面的写入增量与下面的删除路径负责。
      }
    })
  );

  // GET /api/cards/:cardId/paper — 预览/下载原卷（支持 ?page=N 指定页码）
  // ?info=type 返回 { mimeType, filename, page } JSON（前端判断渲染方式）
  router.get("/api/cards/:cardId/paper", async (req: Request, res: Response) => {
    try {
      const cardId = String(req.params.cardId);
      const dir = paperDir(cardId);
      const page = Number(req.query.page) || 1;
      const baseName = page === 1 ? "original" : `original-${page}`;

      // ?info=type — 只返回文件类型信息，不返回文件
      if (req.query.info === "type") {
        // 查询总页数
        const db = getMysqlDb();
        const countRow = await db.get(
          "SELECT COUNT(*) AS c FROM original_paper_pages WHERE card_id = ?",
          cardId
        ) as { c: number } | undefined;
        const totalPages = countRow?.c ?? 0;

        for (const ext of [".jpg", ".jpeg", ".png", ".bmp", ".webp"]) {
          const fp = path.join(dir, `${baseName}${ext}`);

          if (existsSync(fp)) { res.json({ mimeType: getFileMime(`${baseName}${ext}`), filename: `${baseName}${ext}`, page, totalPages }); return; }
        }
        const pdfPath = path.join(dir, `${baseName}.pdf`);
        if (existsSync(pdfPath)) { res.json({ mimeType: "application/pdf", filename: `${baseName}.pdf`, page, totalPages }); return; }
        for (const ext of [".docx"]) {
          const fp = path.join(dir, `${baseName}${ext}`);
          if (existsSync(fp)) { res.json({ mimeType: getFileMime(`${baseName}${ext}`), filename: `${baseName}${ext}`, page, totalPages }); return; }

        }
        // 文件已在磁盘但 DB 无记录（旧数据回溯）：总页数为 1
        res.status(404).json({ error: "原卷文件不存在" });
        return;
      }

      // ?format=image — 优先返回图片（用于 <img> 预览）
      if (req.query.format === "image") {
        for (const ext of [".jpg", ".jpeg", ".png", ".bmp", ".webp"]) {
          const fp = path.join(dir, `${baseName}${ext}`);
          if (existsSync(fp)) { res.sendFile(fp); return; }
        }
        const pdfPath = path.join(dir, `${baseName}.pdf`);
        if (existsSync(pdfPath)) { res.sendFile(pdfPath); return; }
        res.status(404).json({ error: "无可预览的图片格式" });
        return;
      }

      // 默认：优先返回 PDF（保持向后兼容）
      const pdfPath = path.join(dir, `${baseName}.pdf`);
      if (existsSync(pdfPath)) {
        res.contentType("application/pdf");
        res.sendFile(pdfPath);
        return;
      }

      // 其次返回图片
      for (const ext of [".jpg", ".jpeg", ".png", ".bmp", ".webp"]) {
        const filePath = path.join(dir, `${baseName}${ext}`);
        if (existsSync(filePath)) { res.sendFile(filePath); return; }
      }

      // DOCX
      for (const ext of [".docx"]) {
        const filePath = path.join(dir, `${baseName}${ext}`);
        if (existsSync(filePath)) { res.sendFile(filePath); return; }
      }

      res.status(404).json({ error: "原卷文件不存在" });
    } catch (err: any) {
      console.error("[paper] download failed:", err);
      res.status(500).json({ error: err.message || "下载失败" });
    }
  });

  // DELETE /api/cards/:cardId/paper — 删除原卷（全部页）
  router.delete("/api/cards/:cardId/paper", answerCardDataOperation(refreshAuthenticatedUser, recheckWritePermission(PERMISSIONS.GRADE_WRITE), async (req: Request, res: Response) => {
    try {
        const cardId = String(req.params.cardId);
        const dir = paperDir(cardId);

        // 删除 papers/<cardId> 目录下所有 original* 文件（含多页 original-N.*）
        let entries: string[] = [];
        try { entries = await readdir(dir); } catch {}
        for (const e of entries) {
          if (/^original(-\d+)?\.(jpg|jpeg|png|bmp|tiff|webp|pdf|docx)$/i.test(e)) {
            try { unlinkSync(path.join(dir, e)); } catch {}
          }
        }

        // 更新数据库标记
        const db = getMysqlDb();
        await db.run("DELETE FROM original_paper_pages WHERE card_id = ?", cardId);
        await db.run(
          "UPDATE answer_cards SET has_original_paper = 0, original_paper_filename = NULL, original_paper_path = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          cardId
        );
        // 安全（PR #312 评审 A2）：整卡删除此前**不作废**用量缓存——删掉的几十 MiB 原卷在 60 秒内
        // 仍然算在总量里，管理员「删了腾地方」立刻再上传会被 413 拒绝。删除量无从增量推算，走重测。
        invalidatePaperUsageCache();

        res.json({ success: true });
    } catch (err: any) {
      console.error("[paper] delete failed:", err);
      res.status(500).json({ error: err.message || "删除失败" });
    }
  }));

  // DELETE /api/cards/:cardId/paper/page/:pageIndex — 删除单页
  router.delete("/api/cards/:cardId/paper/page/:pageIndex", answerCardDataOperation(refreshAuthenticatedUser, recheckWritePermission(PERMISSIONS.GRADE_WRITE), async (req: Request, res: Response) => {
    try {
        const cardId = String(req.params.cardId);
        const pageIndex = Number(req.params.pageIndex);
        const dir = paperDir(cardId);
        const db = getMysqlDb();
        const row = await db.get(
          "SELECT filename FROM original_paper_pages WHERE card_id = ? AND page_index = ?",
          cardId, pageIndex
        ) as { filename: string } | undefined;
        if (row) {
          const baseName = pageIndex === 1 ? "original" : `original-${pageIndex}`;
          for (const ext of [".docx", ".pdf", ".jpg", ".jpeg", ".png", ".bmp", ".tiff", ".webp"]) {
            const fp = path.join(dir, `${baseName}${ext}`);
            if (existsSync(fp)) { try { unlinkSync(fp); } catch {} }
          }
          await db.run("DELETE FROM original_paper_pages WHERE card_id = ? AND page_index = ?", cardId, pageIndex);
        }
        const remaining = await db.get("SELECT COUNT(*) AS c FROM original_paper_pages WHERE card_id = ?", cardId) as { c: number };
        if (remaining.c === 0) {
          await db.run(
            "UPDATE answer_cards SET has_original_paper = 0, original_paper_filename = NULL, original_paper_path = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
            cardId
          );
        }
        invalidatePaperUsageCache(); // 删除改变了磁盘占用：让下一次配额判定重新实测（安全 R10）
        res.json({ success: true });
    } catch (err: any) {
      console.error("[paper] delete page failed:", err);
      res.status(500).json({ error: err.message || "删除失败" });
    }
  }));

  // GET /api/cards/:cardId/paper/info — 获取原卷状态（支持 DB+文件双检查）
  router.get("/api/cards/:cardId/paper/info", async (req: Request, res: Response) => {
    try {
      const cardId = String(req.params.cardId);
      const dir = paperDir(cardId);

      // 检查文件实际是否存在（兼容 DB 未同步/旧数据）
      let fileOnDisk: { filename: string; mimeType?: string } | null = null;
      for (const ext of [".jpg", ".jpeg", ".png", ".bmp", ".webp"]) {
        const fp = path.join(dir, `original${ext}`);
        if (existsSync(fp)) { fileOnDisk = { filename: `original${ext}`, mimeType: getFileMime(`original${ext}`) }; break; }
      }
      if (!fileOnDisk) {
        const pdfPath = path.join(dir, "original.pdf");
        if (existsSync(pdfPath)) { fileOnDisk = { filename: "original.pdf", mimeType: "application/pdf" }; }
      }
      if (!fileOnDisk) {
        for (const ext of [".docx"]) {
          const fp = path.join(dir, `original${ext}`);
          if (existsSync(fp)) { fileOnDisk = { filename: `original${ext}`, mimeType: getFileMime(`original${ext}`) }; break; }
        }
      }

      const db = getMysqlDb();
      const row = await db.get(
        "SELECT has_original_paper, original_paper_filename, question_range, extra_notes FROM answer_cards WHERE id = ?",
        cardId
      );
      if (!row) { res.status(404).json({ error: "答题卡不存在" }); return; }

      const pages = await db.all(
        "SELECT page_index AS pageIndex, filename FROM original_paper_pages WHERE card_id = ? ORDER BY page_index",
        cardId
      ) as Array<{ pageIndex: number; filename: string }>;
      // P2: 每页附带 MIME 类型，前端按 图片/PDF/DOCX 分别渲染缩略/嵌入/链接
      const pagesWithMime = pages.map((pg) => ({ ...pg, mime_type: getFileMime(pg.filename) }));

      const dbHas = !!(row as any).has_original_paper || pages.length > 0;
      const filenameOnDisk = fileOnDisk?.filename || (row as any).original_paper_filename || pages[0]?.filename;

      // 如果 DB 未标记但文件或分页数据存在，自动修复 DB
      if (!dbHas && (fileOnDisk || pages.length > 0)) {
        const fixFilename = filenameOnDisk || pages[0]?.filename || null;
        const fixPath = pages[0]
          ? `papers/${safeId(cardId)}/${pages[0].filename}`
          : (fileOnDisk ? `papers/${safeId(cardId)}/${fileOnDisk.filename}` : null);
        await db.run(
          "UPDATE answer_cards SET has_original_paper = 1, original_paper_filename = ?, original_paper_path = ? WHERE id = ?",
          fixFilename, fixPath, cardId
        );
      }

      res.json({
        has_original_paper: dbHas || !!fileOnDisk,
        filename: filenameOnDisk,
        mime_type: fileOnDisk?.mimeType,
        question_range: (row as any).question_range,
        extra_notes: (row as any).extra_notes,
        pages: pagesWithMime,
      });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "获取失败" });
    }
  });

  // PUT /api/cards/:cardId/paper/info — 保存题目范围 + 特别描述
  router.put("/api/cards/:cardId/paper/info", async (req: Request, res: Response) => {
    try {
      const cardId = String(req.params.cardId);
      const { questionRange, extraNotes } = req.body as {
        questionRange?: string;
        extraNotes?: string;
      };

      if (!questionRange || !questionRange.trim()) {
        res.status(400).json({ error: "题目范围不能为空" });
        return;
      }

      const db = getMysqlDb();
      await db.run(
        "UPDATE answer_cards SET question_range = ?, extra_notes = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        questionRange.trim(), extraNotes?.trim() || null, cardId
      );

      res.json({ success: true });
    } catch (err: any) {
      console.error("[paper] info update failed:", err);
      res.status(500).json({ error: err.message || "保存失败" });
    }
  });

  // POST /api/cards/:cardId/knowledge-points/analyze — AI 分析
  router.post("/api/cards/:cardId/knowledge-points/analyze", async (req: Request, res: Response) => {
    let runId: number | null = null;
    try {
      const cardId = String(req.params.cardId);
      const body = (req.body ?? {}) as {
        questionRange?: string;
        extraNotes?: string;
        version?: string;
        confirmedQuestionText?: Record<string, unknown>;
      };
      const range = body.questionRange?.trim() || "全部";
      const notes = typeof body.extraNotes === "string" ? body.extraNotes.trim() : "";
      const fullRange = range === "全部" || range.toLowerCase() === "all";
      const db = getMysqlDb();
      const provider = await getKnowledgePointProvider(db, req.user?.id);
      if (!provider) {
        res.status(400).json({ error: "AI_NOT_CONFIGURED", message: "未配置可用 AI 服务，请联系管理员在全局设置中配置。" });
        return;
      }

      const card = await new CardRepository().findById(cardId);
      const context = buildKnowledgePointContext(card);
      const requestedQuestions = parseQuestionRange(range, context);
      const repo = new KnowledgePointRepository();
      let version: string;
      let scopedQuestionText = new Map<number, string>();
      let missingQuestions: number[] = [];

      if (!fullRange && !body.confirmedQuestionText) {
        const before = await repo.getVersion(cardId);
        let extractedText: string | null = null;
        try {
          const extracted = await readPaperForAnalysis(cardId, false, MAX_SCOPED_PAPER_TEXT_CHARACTERS);
          if (extracted.mode === "text") extractedText = extracted.paperText;
        } catch (error) {
          if (!(error instanceof PaperInputError) ||
            !["PDF_PAGE_NO_TEXT", "PAPER_TOO_LARGE", "PAPER_OCR_BUSY"].includes(error.code)) {
            throw error;
          }
        }
        const after = await repo.getVersion(cardId);
        if (before !== after) throw new KnowledgePointVersionConflictError();
        const extractedQuestions = extractedText
          ? extractQuestionTextCandidates(extractedText, requestedQuestions)
          : { candidates: new Map<number, string>(), missing: requestedQuestions };
        version = after;
        res.json({
          needsConfirmation: true,
          version,
          questionTextCandidates: Array.from(extractedQuestions.candidates, ([questionNumber, text]) => ({ questionNumber, text })),
          missingQuestions: extractedQuestions.missing,
          sourceUnavailable: !extractedText,
        });
        return;
      }

      if (!fullRange) {
        if (typeof body.version !== "string" || body.version.length !== 64) {
          throw new PaperInputError("ANALYSIS_VERSION_REQUIRED", "请先预览并确认题干，再开始分析。", 409);
        }
        version = await repo.getVersion(cardId);
        if (version !== body.version) throw new KnowledgePointVersionConflictError();
        const supplied = body.confirmedQuestionText ?? {};
        for (const [key, rawText] of Object.entries(supplied)) {
          const questionNumber = Number(key);
          if (!Number.isFinite(questionNumber) || !requestedQuestions.includes(questionNumber)) {
            throw new PaperInputError("QUESTION_RANGE_UNKNOWN", `确认题号 ${key} 超出所选范围。`, 422);
          }
          const text = typeof rawText === "string" ? rawText.trim() : "";
          if (!text) continue;
          if (Array.from(text).length > 12_000) {
            throw new PaperInputError("QUESTION_TEXT_TOO_LARGE", `第 ${questionNumber} 题题干过长，请删除无关内容后重试。`, 413);
          }
          scopedQuestionText.set(questionNumber, text);
        }
        if (scopedQuestionText.size === 0) {
          throw new PaperInputError("QUESTION_TEXT_REQUIRED", "请至少勾选并保留一道题的教师确认题干。", 422);
        }
        missingQuestions = requestedQuestions.filter((number) => !scopedQuestionText.has(number));
      } else {
        version = await repo.getVersion(cardId);
      }

      const subjectRow = await db.get<{ subject_label?: string | null }>("SELECT subject_label FROM answer_cards WHERE id = ?", cardId);
      const subject = subjectRow?.subject_label || "";
      // Reserve five seconds for settlement before the shared in-flight slot can expire.
      const batch = { deadline: Date.now() + Math.min(300_000, AI_ACTIVE_RUN_STALE_MS) - 5_000 };
      if (fullRange) {
        runId = await reserveAiCall(db, req.user?.id ?? null, {
          feature: "knowledge_points",
          model: provider.model ?? null,
          stage: "request",
        });
      }
      let providerInput = fullRange ? await readPaperForAnalysis(cardId, provider.supportsVision) : null;
      if (providerInput?.mode === "direct" && !providerInput.files.length) {
        throw new PaperInputError("NO_FILES", "未找到原卷文件。");
      }
      if (providerInput?.mode === "text") {
        if (!providerInput.paperText) {
          throw new PaperInputError("TEXT_EXTRACTION_FAILED", "无法从原卷提取文字。请上传带文字层的 DOCX/PDF，或使用支持视觉的模型分析扫描件。", 422);
        }
        providerInput = { mode: "text", paperText: providerInput.paperText };
      }

      const contextNumbers = fullRange ? requestedQuestions : Array.from(scopedQuestionText.keys());
      const contextGroups: number[][] = [];
      if (contextNumbers.length === 0) contextGroups.push([]);
      else if (fullRange) {
        for (let offset = 0; offset < contextNumbers.length; offset += 40) {
          contextGroups.push(contextNumbers.slice(offset, offset + 40));
        }
      } else {
        let group: number[] = [];
        let characters = 0;
        for (const number of contextNumbers) {
          const size = (scopedQuestionText.get(number)?.length ?? 0) + String(number).length + 12;
          if (group.length > 0 && (group.length >= 40 || characters + size > 28_000)) {
            contextGroups.push(group);
            group = [];
            characters = 0;
          }
          group.push(number);
          characters += size;
        }
        if (group.length > 0) contextGroups.push(group);
      }
      if (contextGroups.length > 25) {
        throw new PaperInputError("QUESTION_RANGE_TOO_LARGE", "一次最多分析 25 批题目，请缩小题目范围。", 422);
      }
      const modelResults: Array<{ questionNumber: number; question_number: number; points: string[] }> = [];
      const allowedByContext = contextNumbers.length > 0;
      if (runId === null) {
        runId = await reserveAiCall(db, req.user?.id ?? null, {
          feature: "knowledge_points",
          model: provider.model ?? null,
          stage: "request",
        });
      }

      for (let index = 0; index < contextGroups.length; index++) {
        if (index > 0) await checkAiBatchBudget(db, req.user?.id);
        const questionNumbers = contextGroups[index];
        const questionContext = contextForQuestions(context, questionNumbers);
        const answerCardJson = questionContext.objectiveQuestions.length || questionContext.subjectiveQuestions.length
          ? JSON.stringify(questionContext)
          : "";
        if (answerCardJson.length > 7_500) {
          throw new PaperInputError("ANSWER_CARD_CONTEXT_TOO_LARGE", "单次答题卡题目结构超出安全长度，请缩小题目范围后重试。", 413);
        }
        let input: { mode: "text"; paperText: string } | { mode: "direct"; files: Array<{ mimeType: string; base64: string }> };
        if (fullRange) {
          const source = providerInput!;
          if (source.mode === "text") {
            if (!source.paperText) throw new PaperInputError("TEXT_EXTRACTION_FAILED", "原卷无可分析文字。", 422);
            input = { mode: "text", paperText: source.paperText };
          } else {
            input = source;
          }
        } else {
          const text = questionNumbers.map((number) => `第${number}题：\n${scopedQuestionText.get(number)}`).join("\n\n");
          input = { mode: "text", paperText: text };
        }
        const resp = await fetchLlmClient("/analysis/knowledge-points", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            ...input,
            providerId: provider.providerId,
            model: provider.model,
            providerOverride: provider.providerOverride,
            subject,
            questionRange: questionNumbers.length ? questionNumbers.join(",") : range,
            extraNotes: notes,
            answerCardJson,
          }),
        }, 180_000, { runId, batch, provider: "llmclient", model: provider.model ?? null, stage: "knowledge_points" });
        const allowedQuestions = allowedByContext ? new Set(questionNumbers) : null;
        const analyzed = await readKnowledgePointResponse(resp, allowedQuestions);
        modelResults.push(...analyzed);
      }

      await finalizeAiRun(runId, { success: true });
      runId = null;
      const knowledgePoints = normalizeAnalyzedKnowledgePoints(modelResults);
      const found = new Set(knowledgePoints.map((item) => item.questionNumber));
      const unreturnedQuestions = contextNumbers.filter((number) => !found.has(number));
      const existingPoints = await repo.findByCardIdGrouped(cardId);
      res.json({
        mode: fullRange ? providerInput?.mode : "text-scoped",
        version,
        knowledgePoints,
        existingPoints,
        missingQuestions: Array.from(new Set([...missingQuestions, ...unreturnedQuestions])).sort((a, b) => a - b),
      });
    } catch (err: any) {
      if (err instanceof PaperInputError) {
        await finalizeAiRun(runId, { success: false, errorCode: err.code });
        res.status(err.status).json({ error: err.code, message: err.message });
        return;
      }
      if (err instanceof KnowledgePointVersionConflictError) {
        await finalizeAiRun(runId, { success: false, errorCode: "STALE_ANALYSIS" });
        res.status(409).json({ error: "STALE_ANALYSIS", message: err.message });
        return;
      }
      if (err instanceof AiQuotaError) {
        await finalizeAiRun(runId, { success: false, errorCode: err.code });
        res.setHeader("Retry-After", String(err.retryAfterSeconds));
        res.status(429).json({ error: err.code, message: err.message, retryAfterSeconds: err.retryAfterSeconds });
        return;
      }
      if (err instanceof Error && err.name === "AbortError") {
        await finalizeAiRun(runId, { success: false, errorCode: "TIMEOUT" });
        res.status(504).json({ error: "TIMEOUT", message: "分析超时，请缩小题目范围后重试。" });
        return;
      }
      console.error("[knowledge-points] analyze failed:", err);
      await finalizeAiRun(runId, { success: false, errorCode: "EXCEPTION" });
      res.status(500).json({ error: "ANALYZE_FAILED", message: sanitizeOpsMessage(err?.message, { fallback: "分析失败，请查看服务端日志中的 [knowledge-points] 记录" }) });
    }
  });
  // GET /api/cards/:cardId/knowledge-points — 获取已保存知识点
  router.get("/api/cards/:cardId/knowledge-points", async (req: Request, res: Response) => {
    try {
      const cardId = String(req.params.cardId);
      const repo = new KnowledgePointRepository();
      const points = await repo.findByCardIdGrouped(cardId);
      res.json({ points, version: await repo.getVersion(cardId) });
    } catch (err: any) {
      console.error("[knowledge-points] get failed:", err);
      res.status(500).json({ error: err.message || "获取失败" });
    }
  });

  // PUT /api/cards/:cardId/knowledge-points — 保存教师编辑后的知识点
  router.put(
    "/api/cards/:cardId/knowledge-points",
    answerCardDataOperation(
    refreshAuthenticatedUser,
    recheckWritePermission(PERMISSIONS.GRADE_WRITE),
    async (req: Request, res: Response) => {
    try {
      const cardId = String(req.params.cardId);
      const body = (req.body as {
        points?: unknown;
        confirmedQuestions?: unknown;
        version?: unknown;
      } | null | undefined) ?? {};
      const points = body.points;

      if (!Array.isArray(points)) {
        res.status(400).json({ error: "points 必须为数组" });
        return;
      }

      const normalized = normalizeKnowledgePointInputs(points);
      const db = getMysqlDb();
      const cardExists = await db.get("SELECT id FROM answer_cards WHERE id = ?", cardId);
      if (!cardExists) {
        res.status(404).json({ error: "答题卡不存在" });
        return;
      }

      const repo = new KnowledgePointRepository();
      if (body.confirmedQuestions !== undefined || body.version !== undefined) {
        if (!Array.isArray(body.confirmedQuestions) || typeof body.version !== "string") {
          res.status(400).json({ error: "version 与 confirmedQuestions 必须一起提供" });
          return;
        }
        const confirmedQuestions = body.confirmedQuestions.map((value) => {
          if (typeof value === "number") return value;
          if (typeof value === "string" && value.trim()) return Number(value.trim());
          return NaN;
        });
        const added = await repo.addConfirmedQuestions(
          cardId,
          body.version,
          confirmedQuestions,
          normalized.map((point) => ({
            question_number: point.question_number,
            point_text: point.point_text,
            category: point.category,
            sort_order: point.sort_order,
          })),
        );
        res.json({ success: true, ...added });
        return;
      }
      const count = await repo.replaceAll(cardId, normalized, { syncCardTextBackup: true });

      res.json({ success: true, count });
    } catch (err: any) {
      if (err instanceof KnowledgePointValidationError) {
        res.status(400).json({ error: err.message });
        return;
      }
      if (err instanceof KnowledgePointVersionConflictError) {
        res.status(409).json({ error: "STALE_ANALYSIS", message: err.message });
        return;
      }
      console.error("[knowledge-points] save failed:", err);
      res.status(500).json({ error: sanitizeOpsMessage(err?.message, { fallback: "保存失败" }) });
    }
    }
    ),
  );

  return router;
}
