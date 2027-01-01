import { scanCorrectionRouter } from "./scan-correction";
import { correctionPageRevision, storeCorrectionPage } from "../services/scanCorrection";
import { pageGradingRow, gradeCombinedRecognition, gradeSessionStudentResults } from "../../shared/grading";
/**
 * v1.6.0 — 扫描上传端点
 * 供扫描端 Electron 通过 HTTP 上传扫描结果到服务端
 *
 * 鉴权: apiKeyAuth（X-Api-Key）或 authMiddleware（JWT token）
 *
 * POST /api/scanner/sessions            — 创建扫描会话
 * POST /api/scanner/sessions/:id/pages  — 上传扫描页
 * POST /api/scanner/sessions/:id/complete — 完成扫描，触发识别
 * GET  /api/scanner/sessions/:id/status   — 查询状态
 */

import { Router, type Request, type Response } from "express";
import multer from "multer";
import { parseIdentityMode } from "../../shared/cardIdentity";
import { cardFingerprint, gradingVersion, layoutFingerprint, parseCardVersion } from "../../shared/cardVersion";
import { buildLayout } from "../../shared/layout";
import { mapScanPageToLayout } from "../../shared/scanPages";
import {
  MAX_SCAN_IMAGE_BYTES,
  MAX_SCAN_SESSION_PAGES,
  MAX_SCAN_PAGE_REQUEST_TOTAL_BYTES,
  MAX_CROP_IMAGE_BYTES,
  MAX_CROPS_PER_REQUEST,
  MAX_CROPS_TOTAL_BYTES,
} from "../../shared/scanUploadLimits";
import { requestUploadBudget } from "../lib/uploadBudget";
import path from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import { rm, unlink } from "node:fs/promises";
import crypto from "node:crypto";
import { dualAuth } from "../middleware/scanner-auth";
import { hasViewPermission, requireWholeExamGradingAccessForExam } from "../../apps/answer-card/server/middleware";
import { requireScannerExamScope, requireScannerRecordScope, enforceScannerCardScope, parseOptionalPositiveExamId } from "../middleware/scanner-scope";
import { resolveScannerExam } from "../services/scannerExam";
import { getMysqlDb } from "../db";
import { persistAnswerBlockCrops, relocateUploadedCropsToStorage, isInsideDir, retireSupersededCropImages, type CropPersistenceStats } from "../services/AnswerBlockCropService";
import { isValidImageBuffer, safeImageExtension } from "../../apps/answer-card/server/validate-upload";
import type { CombinedRecognitionResult, RecognitionBlockCrop } from "../../shared/types";
import { z } from "zod";
import { assertScanImageDimensions, ScanImageBudgetError } from "../lib/scanImageBudget";
import { CardRepository } from "../repositories/CardRepository";
import { ExamRepository } from "../repositories/ExamRepository";
import { ensureExamParticipants, listMissingParticipants, searchExamParticipantRoster } from "../services/examParticipants";
import { readSavedGroupScores, regradeScannerGroups, processScannerSession, processScannerSessionInQueue, runScannerCommittedRead, enqueueScannerSubmission, writeScannerSession, runScannerSessionTransaction, invalidateScanRecognition, invalidateScanRecognitionInTransaction, savedReceiptOwnerOfPage, discardScannerGroup, bindLegacyReceiptOwner } from "../services/scannerSubmissions";
import { scannerPageImageStaging } from "../services/scannerPageImageStaging";
import { scannerCropStaging } from "../services/scannerCropStaging";
import type { DbAdapter } from "../db/mysql";
import { parseRecognitionDpi } from "../../apps/answer-card/server/helpers";
import { groupSessionPages } from "../../apps/answer-card/server/scanner/session-results";
import { scannerLegacyRecoveryRouter } from "./scanner-legacy-recovery";
import { recoveredPage } from "../services/scanCorrectionRecovery";
import { upgradeSessionLayoutVersions, verifySessionLayoutEvidence } from "../services/scanCorrectionProvenance";
import { listScanRecordsGroupedByStudent, updateSessionGradingVersion, upsertRecognitionResult } from "../../apps/answer-card/server/database/scan-store";

const geometrySchema = z.object({
  imageWidth: z.number().int().positive().max(100000), imageHeight: z.number().int().positive().max(100000),
  imageToLayout: z.array(z.number().finite()).length(9), layoutToImage: z.array(z.number().finite()).length(9),
});
export const recognitionSchema = z.object({
  geometry: geometrySchema.optional(),
  pageNumber: z.number().int().positive().optional(),
  identity: z.object({ status: z.enum(["verified", "unverified"]), code: z.string(), cardId: z.string().optional(), pageNumber: z.number().int().positive().optional() }),
  status: z.enum(["ok", "partial"]),
  studentId: z.object({ status: z.string(), value: z.string().min(1).max(64), digits: z.array(z.object({ digitIndex: z.number().int().nonnegative(), selectedDigit: z.number().int().min(0).max(9).nullable(), selectedDigits: z.array(z.number().int().min(0).max(9)).optional() })).max(64).optional() }),
  questions: z.array(z.object({
    questionNumber: z.number().int().positive(), selectedOptions: z.array(z.string().max(8)),
    confidence: z.number().finite(),
  })).max(1000),
  subjectiveQuestions: z.array(z.object({
    blockId: z.string().optional(), questionId: z.string(), questionNumber: z.union([z.number(), z.string()]),
    score: z.number().finite().nonnegative(), maxScore: z.number().finite().nonnegative(),
    status: z.string(), confidence: z.number().finite(),
    // 判分要靠 `no_valid_subjective_score` 这道字串区分「没画斜线」与「画了但没采纳」，
    // 这里丢字段就等于把空白大题一路退回存疑队列（issue #352）。
    message: z.string().max(120).optional(),
    validCells: z.array(z.any()), invalidCells: z.array(z.any()),
  })).max(1000),
});

/**
 * 安全（R07）：切块清单（manifest）参与服务端落盘文件名与题块记录，字段必须先收敛。
 *
 * 风险点：`pageNumber` / `segmentIndex` 会被拼进目标文件名，未校验时携带 `..` 或路径
 * 分隔符就能把切块写到切块目录之外；`path` 若采信客户端值则等于任意路径。
 * 因此这里只承认下列字段，其余（含客户端上报的 `path`）一律丢弃，落盘路径由服务端决定。
 */
const cropManifestSchema = z.object({
  blockId: z.string().min(1).max(64),
  blockTitle: z.string().max(120).optional(),
  blockType: z.string().max(32).optional(),
  pageNumber: z.number().int().min(1).max(MAX_SCAN_SESSION_PAGES),
  segmentIndex: z.number().int().min(0).max(MAX_CROPS_PER_REQUEST),
  questionNumbers: z.array(z.union([z.number().int().min(0).max(99999), z.string().min(1).max(16)])).min(1).max(200),
  rect: z.object({
    x: z.number().finite().min(0), y: z.number().finite().min(0),
    width: z.number().finite().min(0), height: z.number().finite().min(0),
  }),
  widthPx: z.number().finite().min(0).max(20000),
  heightPx: z.number().finite().min(0).max(20000),
  dpi: z.number().finite().min(0).max(2400),
  fileName: z.string().min(1).max(120).optional(),
});

/** 上传切块必须落在本次请求的临时目录内；任何越出该目录的路径都视为清单被篡改。 */
function insideDir(dir: string, target: string): boolean {
  const base = path.resolve(dir);
  const resolved = path.resolve(target);
  return resolved === base || resolved.startsWith(base + path.sep);
}

/**
 * 安全（R28）：扫描页与切块上传的三级限制。
 *  - 单文件：原卷 50 MiB、切块 12 MiB（multer limits.fileSize）；
 *  - 数量：单页请求 1 张、切块请求 50 张（multer limits.files，超限即 400）；
 *  - 累计：整个请求体的字节预算（requestUploadBudget，超限 413）。
 * 此前切块只有「单张 50 MiB」，最坏一次请求吃掉 50 × 50 MiB = 2.5 GiB 服务端内存。
 */
const pageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_SCAN_IMAGE_BYTES, files: 1 },
});
const cropUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_CROP_IMAGE_BYTES, files: MAX_CROPS_PER_REQUEST },
});
const pageUploadBudget = requestUploadBudget({
  maxTotalBytes: MAX_SCAN_PAGE_REQUEST_TOTAL_BYTES, label: "扫描页上传",
});
const cropUploadBudget = requestUploadBudget({
  maxTotalBytes: MAX_CROPS_TOTAL_BYTES, label: "扫描切块上传",
});

/**
 * 安全（R22）：单个扫描会话的页数上界见 `shared/scanUploadLimits`。
 * pageCount 由远端扫描端上报，既决定会话创建时向 twain_scan_records 插入的行数，
 * 也决定一次性发放的上传令牌数量；没有上界时，一次请求就能写入任意多行。
 */
export function parseScanSessionPageCount(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return 1;
  const pages = Number(value);
  if (!Number.isInteger(pages) || pages < 1 || pages > MAX_SCAN_SESSION_PAGES) return null;
  return pages;
}

const router = Router();
// Same authorization as an upload, without creating a session or touching scans.
router.get("/check", dualAuth, (_req, res) => {
  res.json({ ok: true });
});
router.use("/sessions/:sessionId", dualAuth, requireScannerExamScope);
// 安全（R04）：/records/:recordId/* 只带记录 ID，此前任何扫描端凭据都能按 ID 逐个读走
// 其它考试、其它学生的原卷图片。先映射到所属会话再走考试范围校验。
router.use("/records/:recordId", dualAuth, requireScannerRecordScope({ recordIdParam: "recordId" }));
router.use("/legacy", dualAuth);
router.use(scannerLegacyRecoveryRouter());
router.use(scanCorrectionRouter("sessions", true));

// v1.6.0: 双鉴权 — API Key 优先，无 Key 时强制 JWT（见 scanner-auth.ts）

// 生成唯一 ID
function genId(): string {
  return crypto.randomBytes(12).toString("hex");
}

function scannerDataDir(): string {
  return process.env.ANSWER_CARD_DATA_DIR
    || path.join(process.cwd(), "data", "answer-card");
}

type PageUploadGate = {
  session: { id: string; card_id: string; identity_mode: string; status: string };
  record: { id: string; ocr_status: string; image_path: string };
};

async function pageUploadOverwriteGates(
  db: DbAdapter,
  sessionId: string,
  token: string,
  res: Response,
): Promise<PageUploadGate | undefined> {
  const session = await db.get<{ id: string; card_id: string; identity_mode: string; status: string }>(
    "SELECT id, card_id, identity_mode, status FROM twain_scan_sessions WHERE id = ?", sessionId);
  if (!session) {
    res.status(404).json({ message: "会话不存在" });
    return;
  }
  const record = await db.get<{ id: string; ocr_status: string; image_path: string }>(
    "SELECT id, ocr_status, image_path FROM twain_scan_records WHERE id = ? AND session_id = ?", token, sessionId);
  if (!record) { res.status(400).json({ message: "扫描页不属于当前会话" }); return; }
  if (session.status === "completed" || record.ocr_status === "completed") {
    res.status(409).json({ message: "该扫描会话已完成，页面不可再改写；请新建扫描会话后重新上传" });
    return;
  }
  if (record.ocr_status === "review") {
    res.status(409).json({ code: "SCAN_PAGE_CORRECTED", message: "此页已保存填涂订正，不能由上传改写；请通过整卡订正继续修改" });
    return;
  }
  const savedOwner = await savedReceiptOwnerOfPage(String(sessionId), token, true, db);
  if (savedOwner) {
    res.status(409).json({
      message: "该扫描页的成绩已入库或原卷已撤销，不能由上传直接改写",
      code: savedOwner.state === "discarded" ? "SCAN_PAGE_DISCARDED" : "SCAN_PAGE_SAVED", examId: savedOwner.exam_id,
    });
    return;
  }
  return { session, record };
}

type CropUploadGate = {
  record: { card_id: string; student_id: string | null; identity_json: string; ocr_status: string; image_path: string };
};

async function cropUploadOverwriteGates(
  db: DbAdapter,
  sessionId: string,
  recordId: string,
  res: Response,
  imageReceipt: unknown,
): Promise<CropUploadGate | undefined> {
  const record = await db.get<CropUploadGate["record"] & { id: string }>(
    "SELECT id, card_id, student_id, identity_json, ocr_status, image_path FROM twain_scan_records WHERE id = ? AND session_id = ?",
    recordId,
    sessionId,
  );
  if (!record) {
    res.status(404).json({ message: "扫描页不存在" });
    return;
  }
  const session = await db.get<{ status: string }>(
    "SELECT status FROM twain_scan_sessions WHERE id = ?", sessionId);
  if (!session) { res.status(404).json({ message: "会话不存在" }); return; }
  if (session.status === "completed") {
    res.status(409).json({ message: "该扫描会话已完成，切块不可再改写；请新建扫描会话后重新上传" });
    return;
  }
  if (record.ocr_status === "review") {
    res.status(409).json({ code: "SCAN_PAGE_CORRECTED", message: "此页已保存填涂订正，不能由上传改写；请通过整卡订正继续修改" });
    return;
  }
  if (await savedReceiptOwnerOfPage(sessionId, recordId, true, db)) {
    res.status(409).json({ message: "该扫描页的成绩已入库，切块不可再由上传改写", code: "SCAN_PAGE_SAVED" });
    return;
  }
  if (!record.identity_json || !["uploaded", "completed"].includes(record.ocr_status)) {
    res.status(409).json({ message: "页面尚未通过身份校验，不能上传切块" });
    return;
  }
  if (imageReceipt !== undefined && imageReceipt !== path.basename(record.image_path)) {
    res.status(409).json({ code: "SCAN_IMAGE_REPLACED", message: "原图已被替换，请核对后重新上传该页" });
    return;
  }
  return { record };
}

function scannerUploadDir(): string {
  const dir = path.join(scannerDataDir(), "scanner-uploads");
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

// ── POST /api/scanner/sessions ────────────────────────
/**
 * 安全 R35：核验扫描端上报的答题卡版本。
 *
 * 扫描端可以长时间离线，本机缓存的卡会与服务器分叉（版面挪了、答案改了、分数调了）。
 * 客户端在**本机**完成识别与判分，用的就是那份缓存卡；服务器随后按自己那一版卡汇总入库。
 * 两边不是同一版时，分数是错的，而现场看不出任何异常——所以必须在入库前比对版本，
 * 不一致就拒绝，让老师重新同步答题卡。
 *
 * 返回 null 表示放行；否则返回要直接回给客户端的错误。
 */
async function cardVersionProblem(
  cardId: string,
  rawVersion: unknown,
  rawLayoutVersion?: unknown,
): Promise<{ status: number; code: string; message: string } | null> {
  const version = parseCardVersion(rawVersion);
  if (!version) {
    return {
      status: 400,
      code: "CARD_VERSION_REQUIRED",
      message: "缺少或非法的 cardVersion：请升级扫描端，并重新选择该答题卡以同步最新版本后再上传",
    };
  }
  const card = await new CardRepository().findById(cardId);
  if (!card) {
    return { status: 404, code: "CARD_NOT_FOUND", message: "答题卡不存在或已删除，无法核验版本" };
  }
  if (rawLayoutVersion !== undefined) {
    const geometry = parseCardVersion(rawLayoutVersion);
    if (!geometry) return { status: 400, code: "LAYOUT_FINGERPRINT_REQUIRED", message: "layoutFingerprint 格式无效" };
    if (geometry !== layoutFingerprint(card)) {
      return { status: 409, code: "CARD_VERSION_MISMATCH", message: "答题卡版式已在服务器更新，请同步后重新识别，无需重新扫描" };
    }
    return null;
  }
  // 只带旧混合哈希的客户端无法区分「只改判分」与「版面/内容也变了」：指纹对不上就保持旧口径
  // 直接拒绝建会话（R35），不存在「先建会话再说」的追溯认证。
  if (version !== cardFingerprint(card)) {
    return { status: 409, code: "CARD_VERSION_MISMATCH", message: "答题卡版本与服务器不一致，请同步答题卡后重新识别" };
  }
  return null;
}

function assertUploadedRecognitionLayout(
  card: import("../../shared/types").AnswerCard,
  recognition: z.infer<typeof recognitionSchema>,
  layoutPage: number,
  identityMode: "strict" | "legacy",
  image: { width: number; height: number },
): void {
  const layout = buildLayout(card).pages.find((page) => page.pageNumber === layoutPage);
  if (!layout) throw new Error("识别页码与当前答题卡版式不一致");
  if (!recognition.geometry) return;
  recoveredPage(card, {
    sourceType: "twain_scan_record", sourceId: "", revision: 0, layout, recognition,
    selected: [], invalid: [], imageUrl: "", recovery: { fingerprint: "", identityMode, dpi: 300 },
  }, recognition);
  if (recognition.geometry.imageWidth !== image.width || recognition.geometry.imageHeight !== image.height) {
    throw new Error("识别坐标与原图尺寸不一致");
  }
}

function assertUploadedCropLayout(
  card: import("../../shared/types").AnswerCard,
  manifest: Array<z.infer<typeof cropManifestSchema>>,
): void {
  const pages = new Map(buildLayout(card).pages.map((page) => [page.pageNumber, page]));
  for (const crop of manifest) {
    const page = pages.get(crop.pageNumber);
    const blocks = page?.blocks.filter((block) => {
      if (block.type === "objective") return (block.items ?? []).length > 0;
      if (block.type === "subjective") return (block.questions ?? []).some((question) => question.questionNumber !== "");
      return false;
    }) ?? [];
    const block = blocks[crop.segmentIndex - 1];
    const expected = block && ("frameRect" in block && block.frameRect ? block.frameRect : block.rect);
    if (!expected || Math.abs(expected.x - crop.rect.x) > 0.05 || Math.abs(expected.y - crop.rect.y) > 0.05
      || Math.abs(expected.width - crop.rect.width) > 0.05 || Math.abs(expected.height - crop.rect.height) > 0.05) {
      throw new Error("切块坐标与当前答题卡版式不一致，请重新识别，无需重新扫描");
    }
  }
}

router.post("/sessions", dualAuth, async (req: Request, res: Response) => {
  try {
    const { cardId, name, dpi, paperSize, examId: rawExamId } = req.body ?? {};
    if (!cardId) {
      res.status(400).json({ message: "cardId 必填" });
      return;
    }
    const parsedExam = parseOptionalPositiveExamId(rawExamId);
    if (!parsedExam.ok) {
      res.status(400).json({ message: parsedExam.message });
      return;
    }
    const explicitExamId = parsedExam.examId;
    // 安全（R22）：页数先夹紧再落库，避免一次请求插入任意多条记录/令牌
    const requestedPages = parseScanSessionPageCount(req.body?.pageCount);
    if (requestedPages === null) {
      res.status(400).json({ message: `pageCount 需为 1–${MAX_SCAN_SESSION_PAGES} 的整数` });
      return;
    }
    // 安全（PR #312 复核 · 会话创建越权）：先收口考试归属，再谈版本号。
    // `/sessions/:sessionId` 那组范围中间件在此刻还没有 sessionId，挂不上来；而 R35 的版本核验
    // 只证明「这张卡是真的」。于是原先一个读得到答题卡、却不在该考试范围内的教师（例如只被分配
    // 了另一场考试的阅卷人），可以对着这张卡反复建会话：每个会话落 1 行 session 与最多
    // MAX_SCAN_SESSION_PAGES 行待上传记录 + 令牌，后续页上传虽被 403 挡住，垃圾行已经写进去了。
    // 这里复用列表端点同一份判断（enforceScannerCardScope），同时校验卡片/显式考试归属、软删除状态与教师权限。
    // 放在版本核验之前还有第二层作用：越权调用方不会从 409 文案里读到服务器侧的版本指纹。
    if (!(await enforceScannerCardScope(req, res, String(cardId), { examId: explicitExamId }))) return;
    // 安全 R35：会话都不给建，旧版本的页自然一张也传不上来
    const versionProblem = await cardVersionProblem(String(cardId), req.body?.cardVersion, req.body?.layoutFingerprint);
    if (versionProblem) {
      console.warn(
        `[scanner-upload] 会话创建被拒（${versionProblem.code}）cardId=${cardId} ` +
          `clientVersion=${parseCardVersion(req.body?.cardVersion) ?? "none"}`,
      );
      res.status(versionProblem.status).json({ code: versionProblem.code, message: versionProblem.message });
      return;
    }

    const sessionId = `scan_${genId()}`;
    const db = await getMysqlDb();
    const card = await new CardRepository().findById(String(cardId));
    if (!card) { res.status(404).json({ code: "CARD_NOT_FOUND", message: "答题卡不存在或已删除" }); return; }
    const suppliedLayout = parseCardVersion(req.body?.layoutFingerprint)
      ?? (parseCardVersion(req.body?.cardVersion) === layoutFingerprint(card) ? layoutFingerprint(card) : null);
    const sessionLayout = suppliedLayout;
    const sessionGrading = suppliedLayout ? gradingVersion(card) : null;
    const versionSource = "upload";

    // 给每页生成上传 token（简单防篡改）
    const uploadTokens: string[] = [];
    for (let i = 0; i < requestedPages; i++) uploadTokens.push(genId());

    // 会话与其全部待上传页必须在同一事务内写入：中途失败会留下「会话存在但缺页」的半成品，
    // 客户端后续 complete 会因页数为 0 而卡死。
    await enqueueScannerSubmission(() => db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO twain_scan_sessions (id, card_id, exam_id, name, dpi, duplex, color_mode, paper_size, page_count, identity_mode, card_version, layout_fingerprint, grading_version, version_source, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading')`,
        sessionId,
        String(cardId),
        explicitExamId,
        name || `扫描_${new Date().toISOString().slice(0, 10)}`,
        // 安全（#24）：远端扫描端上报的 DPI 同样夹紧后再落库。
        parseRecognitionDpi(dpi),
        1,            // duplex
        "gray",       // color_mode
        paperSize || "A4",
        requestedPages,
        parseIdentityMode(req.body?.identityMode),
        parseCardVersion(req.body?.cardVersion),
        sessionLayout,
        sessionGrading,
        versionSource,
      );
      for (let i = 0; i < requestedPages; i++) {
        await tx.run(
          `INSERT INTO twain_scan_records (id, session_id, card_id, image_path, page_num, side, ocr_status)
           VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
          uploadTokens[i], sessionId, String(cardId), `pending:${uploadTokens[i]}`, i + 1, i === 0 ? "front" : "back"
        );
      }
    }));

    res.status(201).json({
      sessionId,
      uploadTokens,
      message: `会话已创建，共 ${requestedPages} 页待上传`,
    });
  } catch (err: any) {
    // 安全审计（F-12-1）：不向客户端回传内部错误原文，仅写服务端日志
    console.error("[scanner-upload] 请求处理失败:", err);
    res.status(500).json({ message: "请求处理失败，请查看服务器日志" });
  }
});

// ── POST /api/scanner/sessions/:sessionId/pages ─────────
router.post("/sessions/:sessionId/pages", dualAuth, pageUploadBudget, pageUpload.single("image"), async (req: Request, res: Response) => {
  let stagedImage: string | undefined;
  let committedImage = false;
  let imageMetadata: { width: number; height: number } | undefined;
  try {
    const { sessionId } = req.params;
    const token = (req.body?.token ?? req.query?.token) as string;
    const pageNum = Number(req.body?.pageNum ?? 1);
    const rawSide = (req.body?.side as string) || "front";
    // 白名单校验，防止 side 参数触发路径遍历
    const side = rawSide === "back" ? "back" : "front";
    if (!Number.isInteger(pageNum) || pageNum < 1 || pageNum > 999) {
      res.status(400).json({ message: "无效的页码" });
      return;
    }

    if (!req.file) {
      res.status(400).json({ message: "未上传图片" });
      return;
    }
    // 魔数校验（Content-Type/扩展名可伪造，文件头不可）
    if (!isValidImageBuffer(req.file.buffer)) {
      res.status(400).json({ message: "上传的文件不是受支持的图片格式" });
      return;
    }
    if (!token) {
      res.status(400).json({ message: "缺少 upload token" });
      return;
    }

    const image = req.file;
    // Keep gate, staging, and commit on one queue slot so teacher confirmation cannot
    // slip between the ownership read and the committed page evidence.
    const uploaded = await enqueueScannerSubmission(async () => {
      const gated = await runScannerSessionTransaction(String(sessionId), db =>
        pageUploadOverwriteGates(db, String(sessionId), token, res));
      if (!gated) return;

      try { imageMetadata = await assertScanImageDimensions(image.buffer); }
      catch (error) {
        res.status(error instanceof ScanImageBudgetError ? error.status : 400).json({
          code: error instanceof ScanImageBudgetError ? error.code : "SCAN_IMAGE_INVALID",
          message: error instanceof ScanImageBudgetError ? error.message : "扫描图片尺寸无法读取，请检查图片格式",
        });
        return;
      }
      const ext = safeImageExtension(image.originalname);
      const fileName = `${path.basename(String(sessionId))}_${crypto.randomUUID()}${ext}`;
      stagedImage = path.join(scannerUploadDir(), fileName);
      // Async disk I/O must finish before the exam transaction: SQLite shares one connection,
      // and awaiting here inside BEGIN..ROLLBACK would undo other requests' committed writes.
      await scannerPageImageStaging.write(stagedImage, image.buffer);

      const { session } = gated;
      let retiredCropPaths: string[] = [];
      const committed = await runScannerSessionTransaction(String(sessionId), async db => {
        const again = await pageUploadOverwriteGates(db, String(sessionId), token, res);
        if (!again) return;

        let recognition: z.infer<typeof recognitionSchema> | undefined;
        if (req.body.recognition) {
          try { recognition = recognitionSchema.parse(JSON.parse(req.body.recognition)); }
          catch {
            retiredCropPaths = (await invalidateScanRecognitionInTransaction(db, String(sessionId), token)).retiredCropPaths;
            await db.run("UPDATE twain_scan_records SET ocr_status = 'failed', ocr_error = ? WHERE id = ?", "识别结果格式无效，请更新扫描端后重试", token);
            res.status(400).json({ message: "识别结果格式无效，请更新扫描端后重试" }); return;
          }
        }

        const card = await new CardRepository(db).findById(session.card_id);
        if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
        const mapped = mapScanPageToLayout(pageNum, side, buildLayout(card).pages.length, card.sided);
        const identity = recognition?.identity;
        const verified = identity?.status === "verified" && identity.cardId === card.id && identity.pageNumber === mapped.layoutPage;
        const legacy = session.identity_mode === "legacy" && identity?.status === "unverified" && ["QR_MISSING", "QR_UNREADABLE"].includes(identity.code);
        if (mapped.unusedSide || (!verified && !legacy)) {
          retiredCropPaths = (await invalidateScanRecognitionInTransaction(db, String(sessionId), token)).retiredCropPaths;
          await db.run("UPDATE twain_scan_records SET ocr_status = 'failed', ocr_error = ? WHERE id = ?", "页面未通过二维码身份校验", token);
          res.status(409).json({ message: "页面未通过二维码身份校验，请在 Windows 扫描端重新识别" }); return;
        }

        if (recognition) {
          try {
            assertUploadedRecognitionLayout(card, recognition, mapped.layoutPage, session.identity_mode as "strict" | "legacy", imageMetadata!);
          } catch (error) {
            retiredCropPaths = (await invalidateScanRecognitionInTransaction(db, String(sessionId), token)).retiredCropPaths;
            await db.run("UPDATE twain_scan_records SET ocr_status = 'failed', ocr_error = ? WHERE id = ?", error instanceof Error ? error.message : "识别坐标与当前版式不一致", token);
            res.status(409).json({ code: "SCAN_LAYOUT_MISMATCH", message: error instanceof Error ? error.message : "识别坐标与当前版式不一致，请重新识别，无需重新扫描" }); return;
          }
        }

        // The immutable file is ready; publish its path only inside this transaction.
        const filePath = stagedImage!;

        // 更新记录
        if (token) {
          await db.run(
            `UPDATE twain_scan_records SET image_path = ?, page_num = ?, side = ?, ocr_status = 'uploaded'
             WHERE id = ? AND session_id = ?`,
            filePath, pageNum, side, token, sessionId
          );
        }

        if (recognition) {
          await storeCorrectionPage(card, "twain_scan_record", token, { ...recognition, pageNumber: mapped.layoutPage }, db);
          await db.run("UPDATE twain_scan_records SET identity_json = ? WHERE id = ?", JSON.stringify(recognition.identity), token);
          await upsertRecognitionResult({ scanRecordId: token,
            objectiveJson: JSON.stringify(recognition.questions),
            subjectiveJson: JSON.stringify(recognition.subjectiveQuestions), gradeStatus: "recognized" }, db);
          await db.run("UPDATE twain_scan_records SET student_id = ?, recognized_at = CURRENT_TIMESTAMP WHERE id = ? AND session_id = ?",
            recognition.studentId.value, token, sessionId);
        }

        return { ok: true, pageNum, side, fileName, previousImage: again.record.image_path };
      });
      if (retiredCropPaths.length > 0) await retireSupersededCropImages(retiredCropPaths);
      return committed;
    });
    if (uploaded) {
      committedImage = true;
      const { previousImage, ...body } = uploaded;
      // Older versions reused paths for a physical sheet; retain any file another
      // record still references. New uploads each own an immutable file.
      if (previousImage && isInsideDir(path.resolve(scannerUploadDir()), path.resolve(previousImage))) {
        try {
          // SQLite shares a connection: a concurrent, later-rolled-back upload
          // must not hide another record's reference while we remove the file.
          await enqueueScannerSubmission(async () => {
            const referenced = await getMysqlDb().get("SELECT id FROM twain_scan_records WHERE image_path = ? LIMIT 1", previousImage);
            if (!referenced) await rm(previousImage, { force: true });
          });
        } catch (error) { console.warn("[scanner-upload] previous image cleanup failed", error); }
      }
      res.json(body);
    }
  } catch (err: any) {
    // 安全审计（F-12-1）：不向客户端回传内部错误原文，仅写服务端日志
    console.error("[scanner-upload] 请求处理失败:", err);
    res.status(500).json({ message: "请求处理失败，请查看服务器日志" });
  } finally {
    if (stagedImage && !committedImage) await rm(stagedImage, { force: true }).catch(error => console.warn("[scanner-upload] image cleanup failed", error));
  }
});

// ── POST /api/scanner/sessions/:sessionId/complete ──────
router.post("/sessions/:sessionId/pages/:recordId/crops", dualAuth, cropUploadBudget, cropUpload.array("crops", MAX_CROPS_PER_REQUEST), async (req: Request, res: Response) => {
  const sessionId = String(req.params.sessionId);
  const recordId = String(req.params.recordId);
  let tempDir: string | undefined;
  let stagedCropPaths: string[] = [];
  let pendingRetireCropPaths: string[] = [];
  let committedCrops = false;
  try {
    const manifestRaw = typeof req.body?.manifest === "string" ? req.body.manifest : "[]";
    let manifest: Array<z.infer<typeof cropManifestSchema>>;
    try {
      const parsed: unknown = JSON.parse(manifestRaw);
      if (!Array.isArray(parsed)) throw new Error("manifest 必须是数组");
      if (parsed.length > MAX_CROPS_PER_REQUEST) throw new Error(`单次最多 ${MAX_CROPS_PER_REQUEST} 个切块`);
      manifest = parsed.map((item, index) => cropManifestSchema.parse(item));
    } catch (err: any) {
      res.status(400).json({ message: `切块清单无效: ${err?.message ?? "格式错误"}` });
      return;
    }
    const files = Array.isArray(req.files) ? req.files as Express.Multer.File[] : [];
    for (const file of files) {
      if (!isValidImageBuffer(file.buffer)) {
        res.status(400).json({ message: `切块文件 ${file.originalname} 不是受支持的图片格式` });
        return;
      }
    }

    const uploaded = await enqueueScannerSubmission(async () => {
      const gated = await runScannerSessionTransaction(sessionId, db =>
        cropUploadOverwriteGates(db, sessionId, recordId, res, req.body?.imageReceipt));
      if (!gated) return;

      tempDir = path.join(scannerUploadDir(), "crops-temp", crypto.randomUUID());
      if (!existsSync(tempDir)) mkdirSync(tempDir, { recursive: true });

      try {
        const staged: RecognitionBlockCrop[] = [];
        for (const [index, crop] of manifest.entries()) {
          const file = crop.fileName
            ? files.find((item) => item.originalname === crop.fileName)
            : files[index];
          if (!file) continue;
          const targetPath = path.join(tempDir!, `${index}_${path.basename(file.originalname || "crop.png")}`);
          if (!insideDir(tempDir!, targetPath)) continue;
          // Async disk I/O must finish before the exam transaction: SQLite shares one connection,
          // and awaiting here inside BEGIN..ROLLBACK would undo other requests' committed writes.
          await scannerCropStaging.write(targetPath, file.buffer);
          staged.push({
            blockId: crop.blockId,
            blockTitle: crop.blockTitle ?? "",
            blockType: crop.blockType ?? "",
            pageNumber: crop.pageNumber,
            segmentIndex: crop.segmentIndex,
            questionNumbers: crop.questionNumbers,
            rect: crop.rect,
            widthPx: crop.widthPx,
            heightPx: crop.heightPx,
            dpi: crop.dpi,
            path: targetPath,
          });
        }

        const { record } = gated;
        const relocated = await relocateUploadedCropsToStorage({
          cardId: String(record.card_id),
          sourceType: "twain_scan_record",
          sourceRecordId: recordId,
        }, staged);
        stagedCropPaths = relocated.paths;

        return await runScannerSessionTransaction(sessionId, async db => {
          const again = await cropUploadOverwriteGates(db, sessionId, recordId, res, req.body?.imageReceipt);
          if (!again) return;
          const card = await new CardRepository(db).findById(again.record.card_id);
          if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
          try { assertUploadedCropLayout(card, manifest); }
          catch (error) {
            res.status(409).json({ code: "SCAN_LAYOUT_MISMATCH", message: error instanceof Error ? error.message : "切块坐标与当前版式不一致" }); return;
          }

          // Older clients can submit review images, but only paired images qualify for OCR reuse.
          const correctionRevision = req.body?.imageReceipt
            ? await correctionPageRevision("twain_scan_record", recordId, db) : null;
          const saved = await persistAnswerBlockCrops({
            cardId: String(again.record.card_id),
            studentNumber: again.record.student_id ?? null,
            sourceType: "twain_scan_record",
            sourceRecordId: recordId,
            correctionRevision,
            crops: relocated.crops,
            skipFileMoves: true,
          }, db);
          pendingRetireCropPaths = saved.retireImagePaths ?? [];
          return { ok: true, count: saved.persisted, skipped: saved.skipped, crops: [] };
        });
      } finally {
        // 响应前清掉临时目录：客户端拿到 200 时盘上不应再留 crops-temp 副本（R07 回归）
        await rm(tempDir, { recursive: true, force: true }).catch((err) => console.warn("[scanner-upload] 切块临时目录清理失败:", err));
      }
    });
    if (uploaded) {
      committedCrops = true;
      if (pendingRetireCropPaths.length > 0) {
        await retireSupersededCropImages(pendingRetireCropPaths);
      }
      res.json(uploaded);
    }
  } catch (err: any) {
    // 安全审计（F-12-1）：不向客户端回传内部错误原文，仅写服务端日志
    console.error("[scanner-upload] 请求处理失败:", err);
    res.status(500).json({ message: "请求处理失败，请查看服务器日志" });
  } finally {
    if (!committedCrops && stagedCropPaths.length > 0) {
      await Promise.all(stagedCropPaths.map((filePath) => unlink(filePath).catch(() => {})));
    }
  }
});
// The Linux service edits uploaded metadata only; it never invokes native recognition.
router.get("/records/:recordId/image", dualAuth, async (req, res, next) => {
  try {
    const row = await getMysqlDb().get<{ image_path: string }>("SELECT image_path FROM twain_scan_records WHERE id = ?", req.params.recordId);
    if (!row || !row.image_path || !existsSync(row.image_path)) { res.status(404).json({ message: "原卷图片不存在" }); return; }
    // 安全（R04）：只允许读取数据目录内的图片，路径被改写/遗留绝对路径时不外发任意文件
    const imagePath = path.resolve(row.image_path);
    if (!isInsideDir(scannerDataDir(), imagePath) || !/\.(jpg|jpeg|png|webp|bmp)$/i.test(imagePath)) {
      res.status(404).json({ message: "原卷图片不存在" }); return;
    }
    res.setHeader("Cache-Control", "private, no-store");
    res.sendFile(imagePath);
  } catch (error) { next(error); }
});
// GET /sessions/:sessionId/participant-search — 扫描端凭据在应考快照内按姓名/考号联想（#362）
router.get("/sessions/:sessionId/participant-search", dualAuth, async (req, res, next) => {
  try {
    if (Array.isArray(req.query.q) || (req.query.q != null && typeof req.query.q !== "string")) {
      res.status(400).json({ message: "搜索关键词只能有一个" });
      return;
    }
    const q = String(req.query.q ?? "").trim();
    if (!q) {
      res.json({ ok: true, students: [] });
      return;
    }
    const sessionId = String(req.params.sessionId);
    const db = getMysqlDb();
    const session = await db.get<{ card_id: string }>(
      "SELECT card_id FROM twain_scan_sessions WHERE id = ?",
      sessionId,
    );
    if (!session) {
      res.status(404).json({ message: "扫描会话不存在" });
      return;
    }
    const { exam } = await resolveScannerExam(session.card_id, sessionId);
    if (!exam) {
      res.status(409).json({ message: "无法确定扫描会话的考试归属" });
      return;
    }
    // 教师 JWT 与 /api/exams/:examId/participant-search 同口径：名单查看被矩阵关闭时不得检索学生。
    // 扫描端 API Key 无 req.user，仍走 requireScannerExamScope 的归属链，不受此门约束。
    if (req.user && !(await hasViewPermission(req.user, exam.id, "can_view_students"))) {
      res.status(403).json({ message: "权限不足：管理员已关闭你对本场考试「学生名单」的查看权限" });
      return;
    }
    const students = await searchExamParticipantRoster(db, exam.id, q);
    res.json({ ok: true, students });
  } catch (error) {
    next(error);
  }
});

// 远端分组编号可能与本机不同，按上传页的原始回执定位。沿用会话鉴权与整卷权限。
// 按远端会话批量回读，客户端还要按原卷页和学号核对本地上传回执。
router.get("/sessions/:sessionId/saved-scores", async (req, res, next) => {
  try {
    const sessionId = String(req.params.sessionId);
    const scores = await runScannerCommittedRead(async db => {
      const session = await db.get<{ card_id: string }>("SELECT card_id FROM twain_scan_sessions WHERE id=?", sessionId);
      if (!session) return null;
      const { exam } = await resolveScannerExam(session.card_id, sessionId, db);
      if (!exam) return null;
      const rows = await db.all<{
        group_id: string; pages_json: string; student_number: string; student_id: number;
      }>(`SELECT group_id,pages_json,student_number,student_id FROM scanner_submissions
          WHERE session_id=? AND exam_id=? AND state='saved' AND student_id IS NOT NULL`, sessionId, exam.id);
      const saved = await readSavedGroupScores(db, exam.id, rows);
      return { cardId: session.card_id, examId: exam.id, scores: rows.flatMap(r => {
        const score = saved.get(r.group_id);
        if (!score) return [];
        return [{
          studentNumber: r.student_number,
          recordIds: JSON.parse(r.pages_json).map((p: { recordId: string }) => p.recordId),
          totalScore: score.totalScore,
          objectiveScore: score.objectiveScore,
          subjectiveScore: score.subjectiveScore,
        }];
      }) };
    });
    if (!scores) { res.status(409).json({ message: "无法核对原卷考试" }); return; }
    res.json(scores);
  } catch (error) { next(error); }
});

/**
 * 旧回执归属人工核验绑定：扫描机 Key 不授予改写历史归属的能力，只允许已通过整卷阅卷权限
 * 与考试范围校验的教师/管理员显式提交原卷页集合和目标账号 ID；成功后写审计。
 */
router.post("/sessions/:sessionId/groups/:groupId/owner", async (req, res, next) => {
  try {
    const user = req.user;
    if (!user || !["admin", "teacher"].includes(user.role_name)) {
      res.status(403).json({ message: "旧回执归属核验仅限教师或管理员操作" });
      return;
    }
    const sessionId = String(req.params.sessionId);
    const db = getMysqlDb();
    const session = await db.get<{ card_id: string }>("SELECT card_id FROM twain_scan_sessions WHERE id = ?", sessionId);
    if (!session) { res.status(404).json({ message: "扫描会话不存在" }); return; }
    const resolved = await resolveScannerExam(session.card_id, sessionId, db);
    if (!resolved.exam) { res.status(409).json({ message: "无法确定原卷所属考试，不能绑定归属" }); return; }
    let allowed = false;
    await requireWholeExamGradingAccessForExam(
      req, res, () => { allowed = true; }, Number(resolved.exam.id),
    );
    if (!allowed) return;
    const rawStudentId = req.body?.studentId;
    const studentId = typeof rawStudentId === "number"
      ? rawStudentId
      : typeof rawStudentId === "string" && /^[1-9]\d*$/.test(rawStudentId.trim())
        ? Number(rawStudentId.trim())
        : Number.NaN;
    if (!Number.isSafeInteger(studentId) || studentId <= 0) {
      res.status(400).json({ message: "studentId 必须为正整数或纯数字字符串" });
      return;
    }
    const rawPages = req.body?.expectedPages;
    if (!Array.isArray(rawPages) || rawPages.length === 0 || rawPages.length > MAX_SCAN_SESSION_PAGES
      || !rawPages.every(page => typeof page === "string" && page.length > 0 && page.length <= 128)
      || new Set(rawPages).size !== rawPages.length) {
      res.status(400).json({ message: "expectedPages 必须列出该回执全部唯一原卷页 ID" });
      return;
    }
    const result = await bindLegacyReceiptOwner({
      sessionId,
      groupId: String(req.params.groupId),
      studentId,
      expectedPages: rawPages,
      actorId: user.id,
      expectedExamId: Number(resolved.exam.id),
    });
    res.json({ ok: true, ...result });
  } catch (error) {
    if (error && typeof error === "object" && typeof (error as { status?: unknown }).status === "number") {
      res.status((error as { status: number }).status).json({ message: error instanceof Error ? error.message : "绑定失败" });
      return;
    }
    next(error);
  }
});

router.post("/sessions/:sessionId/regrade", async (req, res, next) => {
  try {
    const sessionId = String(req.params.sessionId);
    const { recordId, cardId, studentNumber, version } = req.body ?? {};
    if (![recordId, cardId, studentNumber, version].every(value => typeof value === "string" && value.length > 0)) {
      res.status(400).json({ message: "缺少原卷、学号或判分版本" }); return;
    }
    const db = getMysqlDb();
    const session = await db.get<{ card_id: string }>("SELECT card_id FROM twain_scan_sessions WHERE id=?", sessionId);
    if (!session || session.card_id !== cardId) { res.status(409).json({ message: "原卷与答题卡不匹配" }); return; }
    const card = await new CardRepository(db).findById(cardId);
    if (!card || gradingVersion(card) !== version) { res.status(409).json({ message: "判分规则已更新，请同步后重判" }); return; }
    const expected = parseOptionalPositiveExamId(req.body.examId);
    if (!expected.ok) { res.status(400).json({ message: expected.message }); return; }
    const resolved = await resolveScannerExam(cardId, sessionId, db);
    if (expected.examId !== null && resolved.exam?.id !== expected.examId) {
      res.status(409).json({ message: "原卷与所选考试不匹配，请核对上传记录" }); return;
    }
    // 机器凭据沿用扫描端上传权限；教师 JWT 重判会改写整卷正式成绩，必须再通过
    // 与 Web 改分相同的整卷写授权门，不能仅凭“晨测对所有教师可见”放行。
    if (req.user) {
      if (!resolved.exam) {
        res.status(409).json({ message: "无法确定原卷所属考试，不能重判" }); return;
      }
      let allowed = false;
      await requireWholeExamGradingAccessForExam(
        req, res, () => { allowed = true; }, Number(resolved.exam.id),
      );
      if (!allowed) return;
    }
    const receipts = await db.all<{ group_id: string; pages_json: string }>(
      "SELECT group_id, pages_json FROM scanner_submissions WHERE session_id=? AND student_number=? AND state='saved'",
      sessionId, studentNumber);
    const matches = receipts.filter(row => JSON.parse(row.pages_json).some((page: { recordId: string }) => page.recordId === recordId));
    if (matches.length !== 1) { res.status(409).json({ message: "无法核对唯一的已入库原卷，请刷新" }); return; }
    const groupId = matches[0].group_id;
    const outcome = await regradeScannerGroups(card, sessionId, [groupId], req.user?.id ?? null, { recordId, studentNumber });
    if (!outcome.ok) { res.status(409).json({ message: outcome.results[0]?.message }); return; }
    const score = await runScannerCommittedRead(tx => tx.get<{ total_score: number; objective_score: number; subjective_score: number }>(
      `SELECT s.total_score, s.objective_score, s.subjective_score FROM student_scores s
       JOIN scanner_submissions r ON s.exam_id=r.exam_id AND s.student_id=r.student_id
       WHERE r.session_id=? AND r.group_id=? AND r.student_number=? AND r.state='saved'`,
      sessionId, groupId, studentNumber));
    if (!score) { res.status(409).json({ message: "正式成绩已变化，请重新核对" }); return; }
    res.json({ saved: true, totalScore: Number(score.total_score), objectiveScore: Number(score.objective_score),
      subjectiveScore: Number(score.subjective_score) });
  } catch (error) { next(error); }
});

router.get("/sessions/:sessionId/results", dualAuth, async (req, res, next) => {
  try {
    const sessionId = String(req.params.sessionId);
    const batch = await runScannerCommittedRead(async db => {
      const session = await db.get<{ card_id: string }>("SELECT card_id FROM twain_scan_sessions WHERE id = ?", sessionId);
      const card = session && await new CardRepository(db).findById(session.card_id);
      if (!card) return null;
      const batch = await processScannerSessionInQueue(db, card, sessionId, "preview");
      const recordIds = [...new Set(batch.results.flatMap(result => result.pages.map(page => page.recordId)))];
      const current = new Map<string, string>();
      // Bind identifiers instead of joining text columns: existing MariaDB
      // installations can have different collations in these two tables.
      for (let start = 0; start < recordIds.length; start += 100) {
        const chunk = recordIds.slice(start, start + 100);
        const snapshots = await db.all<{ source_id: string; recognition_json: string }>(
          `SELECT source_id, recognition_json FROM scan_correction_pages
           WHERE source_type = 'twain_scan_record' AND source_id IN (${chunk.map(() => "?").join(",")})`, ...chunk);
        for (const row of snapshots) current.set(row.source_id, row.recognition_json);
      }
      // Teacher edits live in correction snapshots, while upload receipts retain
      // the original recognition. Read the current marks without resaving grades.
      for (const result of batch.results) {
        const currentPages = result.pages.map(page => {
          const raw = current.get(page.recordId);
          const recognition = raw ? { ...JSON.parse(raw) as CombinedRecognitionResult, studentId: { status: "ok", value: result.studentId } }
            : page.grading?.recognition;
          if (!recognition) return null;
          const grading = pageGradingRow(gradeCombinedRecognition(card, page.recordId, recognition));
          Object.assign(page, { grading, objectiveScore: grading.objectiveScore, subjectiveScore: grading.subjectiveScore,
            totalScore: grading.totalScore, totalMaxScore: grading.totalMaxScore });
          return { ...page, imagePath: page.recordId, ocrStatus: "completed", recognition };
        });
        if (currentPages.every(page => page !== null)) {
          const combined = gradeSessionStudentResults(card, currentPages);
          // 订正快照提供填涂信息，正式分还包括人工改分和网阅结果。
          if (!result.saved) {
            Object.assign(result, {
              totalScore: combined.totalScore,
              objectiveScore: combined.objectiveScore,
              subjectiveScore: combined.subjectiveScore,
              maxScore: combined.totalMaxScore,
              objectiveMaxScore: combined.objectiveMaxScore,
              subjectiveMaxScore: combined.subjectiveMaxScore,
            });
          }
          Object.assign(result, { needsReviewCount: combined.needsReviewCount });
        }
      }
      return batch;
    });
    if (!batch) { res.status(404).json({ message: "扫描会话或答题卡不存在" }); return; }
    res.json(batch);
  } catch (error) { next(error); }
});
router.post("/sessions/:sessionId/correct", dualAuth, async (req, res, next) => {
  try {
    const sessionId = String(req.params.sessionId);
    const studentId = req.body?.studentId;
    if (typeof studentId !== "string" || !/^[0-9A-Za-z_-]{1,64}$/.test(studentId)) {
      res.status(400).json({ message: "请输入有效学号（1–64 位字母、数字、下划线或短横线）" }); return;
    }
    const session = await getMysqlDb().get<{ card_id: string }>("SELECT card_id FROM twain_scan_sessions WHERE id = ?", sessionId);
    const card = session && await new CardRepository().findById(session.card_id);
    if (!card) { res.status(404).json({ message: "扫描会话或答题卡不存在" }); return; }
    const preview = await processScannerSession(card, sessionId);
    const groupId = String(req.body?.groupId ?? "");
    if (!preview.failures.some(f => f.groupId === groupId)
      && !preview.results.some(r => r.groupId === groupId && !r.saved)
      && !preview.reviewCards?.some(c => c.sessionId === sessionId && c.groupId === groupId)) {
      res.status(409).json({ message: "此卷已保存或无需订正，请刷新结果" }); return;
    }
    await enqueueScannerSubmission(async () => {
      const records = (await listScanRecordsGroupedByStudent(sessionId)).flatMap(g => g.records);
      const group = groupSessionPages(card, records).groups.get(groupId);
      if (!group) throw new Error("答题卡分组不存在");
      await getMysqlDb().transaction(async tx => {
        if (await tx.get("SELECT 1 FROM scanner_submissions WHERE session_id=? AND group_id=? AND state IN ('saved','discarded')",sessionId,groupId)) throw new Error("此卷已入库或归档，请刷新结果");
        for (const { record } of group) await tx.run("UPDATE twain_scan_records SET student_id = ? WHERE id = ? AND session_id = ?", studentId, record.id, sessionId);
      });
    });
    res.json(await processScannerSession(card, sessionId, "validate"));
  } catch (error) { next(error); }
});
router.post("/sessions/:sessionId/groups/:groupId/discard", dualAuth, async (req, res, next) => {
  try {
    const sessionId = String(req.params.sessionId);
    const session = await getMysqlDb().get<{ card_id: string }>("SELECT card_id FROM twain_scan_sessions WHERE id = ?", sessionId);
    const card = session && await new CardRepository().findById(session.card_id);
    if (!card) { res.status(404).json({ message: "扫描会话或答题卡不存在" }); return; }
    await discardScannerGroup(card, sessionId, String(req.params.groupId));
    res.json(await processScannerSession(card, sessionId, "validate"));
  } catch (error) { next(error); }
});

router.post("/sessions/:sessionId/complete", dualAuth, async (req: Request, res: Response) => {
  try {
    const { sessionId } = req.params;
    const selected = z.string().regex(/^\d+$/).max(64).optional().safeParse(req.body?.groupId);
    if (!selected.success) { res.status(400).json({ message: "groupId 必须是有效的答题卡组编号" }); return; }
    const saveGroupId = selected.data;
    const db = await getMysqlDb();

    const session = await db.get<{ id: string; card_id: string; page_count: number; status: string; card_version: string | null; layout_fingerprint: string | null; grading_version: string | null; version_source: string }>(
      "SELECT id, card_id, page_count, status, card_version, layout_fingerprint, grading_version, version_source FROM twain_scan_sessions WHERE id = ?",
      sessionId
    );
    if (!session) {
      res.status(404).json({ message: "会话不存在" });
      return;
    }
    const card = await new CardRepository().findById(session.card_id);
    if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
    const requestedLayout = req.body?.layoutFingerprint === undefined ? null : parseCardVersion(req.body.layoutFingerprint);
    if (req.body?.layoutFingerprint !== undefined && !requestedLayout) {
      res.status(400).json({ code: "LAYOUT_FINGERPRINT_REQUIRED", message: "layoutFingerprint 格式无效" }); return;
    }
    const geometry = layoutFingerprint(card);
    // 历史未知会话不能被请求体里的 cardVersion 追溯认证：先判「缺可验证版式」，
    // 否则旧指纹会先撞上 CARD_VERSION_MISMATCH，掩盖「请显式重识别」的语义。
    if (!session.layout_fingerprint && ["legacy", "legacy_verified"].includes(session.version_source) && !requestedLayout) {
      res.status(409).json({ code: "SESSION_CARD_VERSION_UNKNOWN", message: "原扫描会话缺少可验证的答题卡版式，请显式重识别；无需重新扫描" });
      return;
    }
    const requestedCardVersion = req.body?.cardVersion === undefined ? null : parseCardVersion(req.body.cardVersion);
    if (req.body?.cardVersion !== undefined && !requestedCardVersion) {
      res.status(400).json({ code: "CARD_VERSION_REQUIRED", message: "cardVersion 格式无效" }); return;
    }
    if (requestedLayout && requestedLayout !== geometry) {
      res.status(409).json({ code: "CARD_VERSION_MISMATCH", message: "答题卡版式已在服务器更新，请重新识别，无需重新扫描" }); return;
    }
    if (session.layout_fingerprint && session.layout_fingerprint !== geometry) {
      res.status(409).json({ code: "SESSION_CARD_VERSION_MISMATCH", message: "原扫描会话版式与当前答题卡不一致，请重新识别，无需重新扫描" }); return;
    }
    if (requestedCardVersion && requestedCardVersion !== session.card_version && requestedCardVersion !== cardFingerprint(card)) {
      res.status(409).json({ code: "CARD_VERSION_MISMATCH", message: "答题卡版本与扫描会话不一致，请同步答题卡后重试" }); return;
    }
    if (!session.layout_fingerprint) {
      try {
        await enqueueScannerSubmission(() => upgradeSessionLayoutVersions(db, card, String(sessionId)));
      } catch (error) {
        console.warn(`[scanner-upload] 会话版式核验失败 session=${sessionId}`, error);
        res.status(409).json({ code: "SESSION_CARD_VERSION_UNKNOWN", message: error instanceof Error ? error.message : "原卷缺少可验证的版式，请重新识别，无需重新扫描" });
        return;
      }
    }
    await enqueueScannerSubmission(() => updateSessionGradingVersion(String(sessionId), gradingVersion(card)));

    const uploaded = await db.get<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM twain_scan_records WHERE session_id = ? AND ocr_status IN ('uploaded', 'completed')",
      sessionId
    );
    const total = await db.get<{ cnt: number }>(
      "SELECT COUNT(*) as cnt FROM twain_scan_records WHERE session_id = ?",
      sessionId
    );

    const uploadedCount = Number(uploaded?.cnt ?? 0);
    const totalCount = Number(total?.cnt ?? 0);

    const records = (await listScanRecordsGroupedByStudent(String(sessionId))).flatMap(group => group.records);
    const selectedGroup = saveGroupId === undefined ? undefined : groupSessionPages(card, records).groups.get(saveGroupId);
    if (saveGroupId !== undefined && !selectedGroup) {
      res.status(404).json({ message: "答题卡分组不存在" }); return;
    }
    const completionRecords = selectedGroup ? selectedGroup.map(page => page.record) : records;
    const selectedUploaded = completionRecords.filter(record => ["uploaded", "completed"].includes(record.ocr_status)).length;

    // A named save checks its own pages; automatic completion still checks the whole session.
    const complete = completionRecords.length > 0 && selectedUploaded === completionRecords.length;
    const status = uploadedCount >= totalCount && totalCount > 0 ? "completed" : "incomplete";
    let reviewCards: import("../../shared/scanPages").ScanConflictCard[] = [];

    if (complete) {
      if (completionRecords.some(record => !record.recognition || !record.student_id)) {
        res.status(409).json({ message: "图片已保存，但缺少本机识别结果；请使用新版扫描端重试上传，成绩尚未入库" });
        return;
      }
      // 存疑题不拦入库（issue #352 口径）：低置信度或未配答案的题照常写正式成绩，
      // 回执里带回 needsReviewCount，复核在异常卷队列与成绩修改侧继续。
      // 若这里改成 409，双面订正等既有完成流程会停在 error，成绩也写不进去。
      const batch = await processScannerSession(card, String(sessionId), "save", saveGroupId);
      reviewCards = batch.reviewCards ?? [];
      if (batch.failures.length) {
        res.status(409).json({ ok: false, message: "部分答题卡未入库，请处理以下问题后重试", ...batch });
        return;
      }
      if (saveGroupId !== undefined && !batch.results.some(result => result.groupId === saveGroupId && result.saved)) {
        res.status(409).json({ ...batch, ok: false, saved: false, code: "SCAN_CARD_NOT_SAVED",
          message: "此卷尚未入库，请刷新并核对处理结果" });
        return;
      }
      const { exam: savedExam } = await resolveScannerExam(session.card_id, String(sessionId));
      const linkedExams = savedExam?.status === "grading" ? [savedExam] : [];
      for (const exam of linkedExams) {
        const roster = await ensureExamParticipants(db, exam.id);
        if (roster.rosterKnown && roster.participantCount > 0 && (await listMissingParticipants(db, exam.id)).length === 0) {
          await new ExamRepository(db).updateStatus(exam.id, "closed");
        }
      }
    }

    await db.run(
      "UPDATE twain_scan_sessions SET status = ?, page_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      status, uploadedCount, sessionId
    );
    if (complete) {
      if (saveGroupId === undefined) await db.run("UPDATE twain_scan_records SET ocr_status = 'completed' WHERE session_id = ?", sessionId);
      else for (const record of completionRecords) await db.run("UPDATE twain_scan_records SET ocr_status = 'completed' WHERE session_id = ? AND id = ?",sessionId,record.id);
    }

    if (!complete) {
      res.status(400).json({
        ok: false,
        message: `上传未完成：${selectedUploaded}/${completionRecords.length} 页已上传，请补传缺失页面后再提交`,
        pagesUploaded: uploadedCount,
        pagesTotal: totalCount,
      });
      return;
    }

    res.json({
      ok: true,
      message: saveGroupId === undefined ? `扫描完成：${uploadedCount}/${totalCount} 页已上传并完成服务端判分` : "所选答题卡已保存",
      reviewCards,
      pagesUploaded: uploadedCount,
      pagesTotal: totalCount,
    });
  } catch (err: any) {
    // 安全审计（F-12-1）：不向客户端回传内部错误原文，仅写服务端日志
    console.error("[scanner-upload] 请求处理失败:", err);
    res.status(500).json({ message: "请求处理失败，请查看服务器日志" });
  }
});

// ── GET /api/scanner/sessions/:sessionId/status ────────
router.get("/sessions/:sessionId/status", dualAuth, async (req: Request, res: Response) => {
  try {
    const { sessionId } = req.params;
    const db = await getMysqlDb();

    const session = await db.get<any>(
      `SELECT id, card_id, name, status, page_count, created_at, updated_at FROM twain_scan_sessions WHERE id = ?`,
      sessionId
    );
    if (!session) {
      res.status(404).json({ message: "会话不存在" });
      return;
    }

    const records = await db.all<any>(
      `SELECT id, page_num, side, ocr_status, scan_quality FROM twain_scan_records WHERE session_id = ? ORDER BY page_num`,
      sessionId
    );

    res.json({
      session,
      pages: records,
      progress: {
        total: records.length,
        uploaded: records.filter((r: any) => r.ocr_status === "uploaded" || r.ocr_status === "completed").length,
        recognized: records.filter((r: any) => r.ocr_status === "completed").length,
      },
    });
  } catch (err: any) {
    // 安全审计（F-12-1）：不向客户端回传内部错误原文，仅写服务端日志
    console.error("[scanner-upload] 请求处理失败:", err);
    res.status(500).json({ message: "请求处理失败，请查看服务器日志" });
  }
});

export default router;
