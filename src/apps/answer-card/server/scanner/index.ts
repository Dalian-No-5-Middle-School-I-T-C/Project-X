import { runServiceTask } from "../../../../server/lib/serviceTasks";
import { scanCorrectionRouter } from "../../../../server/routes/scan-correction";
import {
  processScannerSession, discardScannerGroup, listActiveReceiptGroups, regradeScannerGroups,
  runScannerCommittedRead, writeScannerSession,
} from "../../../../server/services/scannerSubmissions";
import { scannerLegacyRecoveryRouter } from "../../../../server/routes/scanner-legacy-recovery";
import {
  enforceScannerCardScope,
  filterRecognitionJson,
  parseOptionalPositiveExamId,
  requireScannerCardScope,
  requireScannerExamScope,
  requireScannerRecordScope,
  scanPageAllowed,
  scanPageScopeOf,
  scanRecordLayoutPage,
} from "../../../../server/middleware/scanner-scope";
import { objectiveQuestionNumbers } from "../../../../shared/grading";
import { buildLayout } from "../../../../shared/layout";
import { mapScanPageToLayout } from "../../../../shared/scanPages";
import type { AnswerCard } from "../../../../shared/types";
import { parseIdentityMode } from "../../../../shared/cardIdentity";
import { resolveScannerExam } from "../../../../server/services/scannerExam";
import { parseRecognitionDpi } from "../helpers";
import { Router, type Response } from "express";
import { existsSync } from "node:fs";
import { lstat, realpath, unlink } from "node:fs/promises";
import path from "node:path";
import { listSources, runScanSession, createScanSession, runOcrOnSession, getCardScansWithStudents, scansDir } from "./scanner-service";
import { cancelScan } from "./twain-bridge";
import { isScanWorkerActive } from "./scanWorkers";
import {
  listScanRecords,
  listScanRecordsByCard,
  listRecognitionResultsBySession,
  getScanRecordWithResult,
  deleteScanRecord,
  deleteScanRecordInTransaction,
  getSession,
  parseSessionWarnings,
  listSessions,
  deleteSession,
  listScanRecordsGroupedByStudent
} from "../database/scan-store";
import {
  flushSessionWarnings,
  markSessionTerminal,
  persistSessionWarning,
  reserveSessionCancellation
} from "./sessionWarnings";
import { safeId, dataDir } from "../storage";
import { findCardForLayout } from "../card-layout";
import type { ScanSessionConfig, ScanProgressEvent } from "./scanner-types";
import { collectSessionResults, groupSessionPages } from "./session-results";
import { resolveScanUploadPayload } from "./scan-upload-payload";
import { filterDeletableGroups } from "../../../../shared/scanPostprocess";
import sharp from "sharp";

// persistScannerResultToMainDb 的串行队列（模块级，跨请求生效）：
// better-sqlite3 是单连接,并发事务会在 BEGIN/COMMIT 之间互相穿插（见 SqliteAdapter.transaction 注释），
// 因此所有「扫描 → 主库」持久化必须串行执行；MariaDB 下也能避免瞬时打满连接池。
let persistQueue: Promise<void> = Promise.resolve();
function enqueuePersist(task: () => Promise<void>): Promise<void> {
  const run = persistQueue.then(() => task());
  persistQueue = run.then(() => undefined, () => undefined);
  return run;
}

/** 清理本次扫描在本机生成的原图。扫描桥以会话 ID 命名文件，上传和切图另有目录。 */
async function removeLocalScanImages(cardId: string, sessionId: string, imagePaths: string[]): Promise<void> {
  const scanDir = scansDir(safeId(cardId));
  const prefix = `session_${sessionId}_`;
  const candidates = new Set<string>();
  for (const imagePath of imagePaths) {
    if (!path.isAbsolute(imagePath) || path.relative(scanDir, path.dirname(imagePath))) continue;
    const name = path.basename(imagePath);
    if (name.startsWith(prefix) && /^\d+_(front|back)\.jpg$/.test(name.slice(prefix.length))) candidates.add(name);
  }
  if (candidates.size === 0) return;

  try {
    const expectedDir = path.join(await realpath(dataDir), "scans", safeId(cardId));
    const actualDir = await realpath(scanDir);
    if (path.relative(expectedDir, actualDir)) return;
    const references = await runScannerCommittedRead(db => listScanRecordsByCard(cardId, db));
    const retainedNames = new Set(references.map(row => path.basename(row.image_path).toLowerCase()));
    for (const name of candidates) {
      if (retainedNames.has(name.toLowerCase())) continue;
      try {
        const target = path.join(actualDir, name);
        if ((await lstat(target)).isFile()) await unlink(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[Scanner] 删除本机原图失败", error);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.warn("[Scanner] 清理本机原图失败", error);
  }
}

/** 未带 groupIds：整会话保存（扫描面板原按钮）。带了：只保存点名的组，且调用方要自己排除待复核组。 */
function parseSaveGroupIds(body: unknown): ReadonlySet<string> | null | "invalid" {
  if (!body || typeof body !== "object" || !("groupIds" in body) || (body as { groupIds?: unknown }).groupIds === undefined) return null;
  const raw = (body as { groupIds?: unknown }).groupIds;
  if (!Array.isArray(raw) || raw.some(id => typeof id !== "string" || id.length === 0)) return "invalid";
  return new Set(raw);
}

function parseRegradeGroupIds(body: unknown): string[] | "invalid" {
  if (!body || typeof body !== "object" || !("groupIds" in body)) return "invalid";
  const raw = (body as { groupIds?: unknown }).groupIds;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 100
    || raw.some(id => typeof id !== "string" || !/^(0|[1-9][0-9]*)$/.test(id) || !Number.isSafeInteger(Number(id)))) return "invalid";
  return [...new Set(raw)];
}

/** 等纸空闲超时的合法区间：下限 2s（慢于此值几乎必然截断正常进纸），上限 2min。 */
const PAGE_TIMEOUT_MIN_MS = 2_000;
const PAGE_TIMEOUT_MAX_MS = 120_000;
/**
 * 服务端兜底默认值。**必须在这里显式给出，不能指望 native 的头文件默认值**：
 * 发布包里的 `resources/native/win-{ia32,x64}/scanner-bridge.exe` 是预编译二进制，
 * `resolveScannerBridgeExe()` 优先取它们，打包脚本（electron:dist 等）只重编 better-sqlite3
 * 就直接拷贝 resources/native——只改 `twain_controller.hpp` 的 60000 对现场无效，
 * UI 宣称的「默认 60 秒」会退化成旧 exe 的 15000ms。
 *
 * 好在预编译 exe 本身支持该开关：两个二进制里都能检出 `--page-timeout-ms` 字串
 * （main.cpp:96 解析、>0 才生效），因此由调用链恒定传参即可让默认值真正落地。
 * 这条事实由 `scripts/verify-scanner-page-timeout.ts` 钉住。
 */
export const PAGE_TIMEOUT_DEFAULT_MS = 60_000;

/**
 * 规范化前端传入的等纸超时。
 * 未传/非有限数/越界一律回落到 {@link PAGE_TIMEOUT_DEFAULT_MS}，
 * 既避免把 0 或负数透传给 native 产生不可预期行为，也让默认超时不依赖预编译二进制。
 */
export function normalizePageTimeoutMs(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return PAGE_TIMEOUT_DEFAULT_MS;
  if (value < PAGE_TIMEOUT_MIN_MS || value > PAGE_TIMEOUT_MAX_MS) return PAGE_TIMEOUT_DEFAULT_MS;
  return Math.round(value);
}

/**
 * 创建扫描路由。
 * @param twainEnabled 是否启用 TWAIN 原生扫描（依赖本机 scanner-bridge.exe）。
 *                     Web 部署关闭时，/sources、/scan、/progress 返回 404，
 *                     但答题卡图片预览等纯文件/存储路由始终可用。
 */
export function createScannerRouter(twainEnabled = true): Router {
  const router = Router();
  router.use("/session/:sessionId", requireScannerExamScope);
  // 安全（R04）：这些路由只带 sessionId / recordId，此前完全不受考试范围约束——
  // 任何具备扫描侧凭据的账号都能按 ID 遍历读取甚至删除其它考试的扫描记录与原卷图片。
  router.use("/scan/:sessionId", requireScannerRecordScope());
  router.use(["/record/:recordId", "/scan-image/:recordId"], requireScannerRecordScope({ recordIdParam: "recordId" }));
  // 安全（PR #312 CR3）：进度流、会话列表、扫描列表与评分表预览原图同样要收口。
  // 漏挂的列表端点让「详情已被拒绝」的教师仍能按 sessionId / cardId 读回其它考试的学号、
  // 记录 ID 与总分；grading-image 与 exam 预览返回的是整卷原图，页→题块映射不可得，按整卷权限收口。
  router.use("/progress/:sessionId", requireScannerRecordScope());
  router.use(["/sessions/:cardId", "/card/:cardId/scans"], requireScannerCardScope({ cardIdParam: "cardId" }));
  router.use("/grading-image/:cardId/:fileName", requireScannerCardScope({ cardIdParam: "cardId", wholePaperRead: true }));
  router.use("/exam/:examId", requireScannerExamScope);
  router.use(scannerLegacyRecoveryRouter());
  router.use(scanCorrectionRouter("session", false));

  // Write scanner result to projectx.db for linked exams
  // Progress event emitters by sessionId (for WebSocket integration)
  const progressEmitters = new Map<string, Set<(event: ScanProgressEvent) => void>>();

  // 告警落库与终态顺序见 ./sessionWarnings：那条队列只按会话串行，且终态写入前必须排空。
  function emitProgress(sessionId: string, event: ScanProgressEvent) {
    if (event.type === "warning" && event.message?.trim()) {
      // 广播给当时的监听者，同时落会话行：客户端可能在 202 之后才订阅，或扫描途中断线重连，
      // 只广播会让告警在横幅和「复制诊断」里永久缺席。
      persistSessionWarning(sessionId, event.message.trim());
    }
    const listeners = progressEmitters.get(sessionId);
    if (listeners) {
      for (const fn of listeners) fn(event);
    }
  }

  // ── TWAIN 专用路由（依赖本机 scanner-bridge.exe）──────────
  if (twainEnabled) {
    router.get("/sources", async (_req, res, next) => {
      try {
        const result = await listSources();
        res.json(result);
      } catch (error) {
        next(error);
      }
    });

    router.post("/scan", async (req, res, next) => {
      try {
        const body = req.body as Partial<ScanSessionConfig>;

        if (!body.cardId) {
          res.status(400).json({ message: "缺少 cardId 参数" });
          return;
        }

        const parsedExam = parseOptionalPositiveExamId(body.examId);
        if (!parsedExam.ok) {
          res.status(400).json({ message: parsedExam.message });
          return;
        }
        const examId = parsedExam.examId;
        const rawOrigin: unknown = (body as { examOrigin?: unknown }).examOrigin;
        let examOrigin: "remote" | "local" | null = null;
        if (rawOrigin !== undefined && rawOrigin !== null && rawOrigin !== "") {
          if (rawOrigin !== "remote" && rawOrigin !== "local") {
            res.status(400).json({ message: "examOrigin 必须为 remote 或 local" });
            return;
          }
          examOrigin = rawOrigin;
        }
        if (examOrigin === "remote" && examId !== null) {
          res.status(400).json({ message: "远端考试暂存会话不能绑定本机 examId" });
          return;
        }

        const cardId = safeId(body.cardId);
        // 审查 P2-2：无论是否显式传入 examId，均走与上传会话创建一致的卡片/考试归属授权校验
        // （未绑定本机答题卡会正常放行，无权访问所属考试的教师则被 403 拒绝）。
        const allowed = await enforceScannerCardScope(req, res, cardId, { examId });
        if (!allowed) return;

        const config: ScanSessionConfig = {
          cardId,
          examId,
          examOrigin,
          identityMode: parseIdentityMode(body.identityMode),
          sessionName: body.sessionName || `扫描_${new Date().toLocaleDateString("zh-CN")}`,
          sourceName: body.sourceName || "",
          // 安全（#24）：本机 TWAIN 入口同样夹紧 DPI，避免超大 DPI 传给 scanner-bridge / 识别器。
          dpi: parseRecognitionDpi(body.dpi),
          duplex: body.duplex === true,
          colorMode: body.colorMode || "color",
          paperSize: body.paperSize || "A4",
          // 400 张双面 = 800 页；超出夹紧，防止异常入参把扫描子进程挂到超时
          maxPages: Math.min(800, Math.max(0, Math.floor(Number(body.maxPages) || 0))),
          showUi: body.showUi === true,
          pageTimeoutMs: normalizePageTimeoutMs(body.pageTimeoutMs)
        };

        // 先建会话拿 sessionId，立即返回 202；扫描 + OCR 后台执行。
        const sessionId = await createScanSession(config);

        res.status(202).json({
          sessionId,
          message: "扫描已启动",
          status: "scanning"
        });

        void runServiceTask(() => runScanSession(sessionId, config, (event) => {
          emitProgress(event.sessionId, event);
        })).catch((error) => {
          console.error(`[Scanner] Scan session ${sessionId} failed:`, error);
        });
      } catch (error) {
        next(error);
      }
    });

    // ── Cancel Scan Session ──────────────────────────────
    // 真正终止 scanner-bridge.exe 子进程（kill + 强杀兜底），并广播 cancelled 事件
    router.post("/scan/:sessionId/cancel", async (req, res, next) => {
      try {
        const id = safeId(req.params.sessionId);
        const session = await getSession(id);
        if (!session) {
          res.status(404).json({ message: "扫描会话不存在" });
          return;
        }
        if (session.status === "completed" || session.status === "error" || session.status === "cancelled") {
          res.json({ message: "扫描已结束，无需取消", status: session.status });
          return;
        }

        reserveSessionCancellation(id);
        const terminated = cancelScan(id);
        const cancelled = await markSessionTerminal(id, "cancelled", "用户取消扫描");
        if (!cancelled) {
          const current = await getSession(id);
          res.json({
            message: "扫描已结束，无需取消",
            status: current?.status ?? session.status,
            terminated
          });
          return;
        }
        emitProgress(id, { sessionId: id, type: "cancelled", message: "扫描已取消" });

        res.json({
          message: "扫描已取消",
          status: "cancelled",
          // terminated=false 表示子进程尚未启动（取消意图已记录，runBridge 启动前会拦截）
          terminated
        });
      } catch (error) {
        next(error);
      }
    });

    // ── Progress Events (SSE) ────────────────────────────
    router.get("/progress/:sessionId", async (req, res) => {
      try {
        const sessionId = safeId(req.params.sessionId);

        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });

        const removeHandler = () => {
          const listeners = progressEmitters.get(sessionId);
          if (listeners) {
            listeners.delete(handler);
            if (listeners.size === 0) progressEmitters.delete(sessionId);
          }
        };

        // 同一连接内一条告警只发一次：监听器先注册，实时告警可能早于下面的补发到达。
        const sentWarnings = new Set<string>();
        const writeWarning = (text: string) => {
          if (!text || sentWarnings.has(text)) return;
          sentWarnings.add(text);
          res.write(`data: ${JSON.stringify({ sessionId, type: "warning", message: text })}\n\n`);
        };

        // 审查 P1-1：题块级教师订阅 SSE 时，按该连接自身的 scanPageScope 过滤每一条页面/识别事件，
        // 避免越权收到他人题块的作答摘要或整卷分数。
        const scope = scanPageScopeOf(res);
        let scopeCard: AnswerCard | null = null;
        let allowedObjectiveQuestions: Set<number> | null = null;

        const filterEventForScope = (event: ScanProgressEvent): ScanProgressEvent | null => {
          if (!scope?.restricted) return event;
          if (event.type !== "page_done" && event.type !== "ocr_page_done") return event;
          const layoutPage = typeof event.layoutPage === "number" && event.layoutPage > 0
            ? event.layoutPage
            : scanRecordLayoutPage(scopeCard, event.pageNum ?? 0, event.side === "back" ? "back" : "front");
          if (!scanPageAllowed(scope, layoutPage)) return null;
          if (event.type === "ocr_page_done") {
            const filteredAnswers = allowedObjectiveQuestions && Array.isArray(event.objectiveAnswers)
              ? event.objectiveAnswers.filter((item) => allowedObjectiveQuestions!.has(item.q))
              : undefined;
            return {
              ...event,
              objectiveAnswers: filteredAnswers && filteredAnswers.length > 0 ? filteredAnswers : undefined,
              objectiveScore: null,
              subjectiveScore: null,
              totalScore: null,
              maxScore: null,
              needsReviewCount: undefined,
            };
          }
          return event;
        };

        // 初始化要先排空告警队列并补发旧告警。监听器必须提前注册，防止这段窗口漏掉实时事件；
        // 但终态在初始化完成前不能关流，否则补发会被 writableEnded 直接跳过。
        let bootstrapped = false;
        let terminalSent = false;
        const queuedEvents: ScanProgressEvent[] = [];
        const writeEvent = (event: ScanProgressEvent) => {
          if (res.writableEnded || res.destroyed) return;
          if (event.type === "warning") {
            writeWarning(event.message?.trim() ?? "");
            return;
          }
          if (terminalSent) return;
          const filtered = filterEventForScope(event);
          if (!filtered) return;
          res.write(`data: ${JSON.stringify(filtered)}\n\n`);
          if (filtered.type === "done" || filtered.type === "error" || filtered.type === "cancelled") {
            terminalSent = true;
            // 终态即移除自己（不依赖 close 事件的延迟清理），缩小竞态窗口
            removeHandler();
            res.end();
          }
        };
        const handler = (event: ScanProgressEvent) => {
          if (res.writableEnded || res.destroyed) return;
          if (!bootstrapped) {
            queuedEvents.push(event);
            return;
          }
          writeEvent(event);
        };

        // Register listener
        if (!progressEmitters.has(sessionId)) {
          progressEmitters.set(sessionId, new Set());
        }
        progressEmitters.get(sessionId)!.add(handler);

        req.on("close", () => {
          removeHandler();
        });

        // 订阅时若会话已终态（扫描可能在订阅前就完成/失败/被取消），补发终态事件
        // 先排空本会话仍在队列里的告警再读行：终态是「告警已写完」之后才写下的，这里也必须等到
        // 同一时点，否则读到旧 warnings_json 就补发、关流，稍后落库的告警永久丢失。
        await flushSessionWarnings(sessionId);
        const session = await getSession(sessionId);
        if (scope?.restricted && session?.card_id) {
          scopeCard = await findCardForLayout(session.card_id);
          allowedObjectiveQuestions = new Set<number>();
          if (scopeCard) {
            for (const block of scopeCard.bodyBlocks) {
              if (block.type === "objective" && scope.blocks.has(block.id)) {
                for (const qNum of objectiveQuestionNumbers(block)) allowedObjectiveQuestions.add(qNum);
              }
            }
          }
        }
        if (res.writableEnded || res.destroyed) return;
        // 断线重连或订阅过晚时，先把落在会话行上的告警补回来，再补终态；
        // 否则「本次批次一张红笔都没采纳」这类结论只在断开前那一瞬存在过。
        for (const text of parseSessionWarnings(session?.warnings_json)) writeWarning(text);
        bootstrapped = true;
        for (const event of queuedEvents) writeEvent(event);
        if (session && !terminalSent
          && (session.status === "completed" || session.status === "error" || session.status === "cancelled")) {
          if (session.status === "completed") {
            writeEvent({ sessionId, type: "done", message: "扫描已完成" });
          } else if (session.status === "cancelled") {
            writeEvent({ sessionId, type: "cancelled", message: "扫描已取消" });
          } else {
            writeEvent({ sessionId, type: "error", message: session.error_msg || "扫描出错" });
          }
        }
      } catch (error) {
        // getSession 等 DB 异常：关闭连接，避免 unhandled rejection 挂住
        console.error(`[Scanner] SSE progress ${req.params.sessionId} failed:`, error);
        res.end();
      }
    });
  } else {
    router.all(["/sources", "/scan", "/progress/:sessionId"], (_req, res) => {
      res.status(404).json({ message: "Scanner (TWAIN) is disabled in this Project-X package." });
    });
  }

  // ── Scan Session Status ──────────────────────────────

  router.get("/scan/:sessionId", async (req, res, next) => {
    try {
      const sid = safeId(req.params.sessionId);
      // 审查 P1-4：在读取 session/records 之前捕获 worker 活跃态；若读取期间 worker 刚完成磁盘补录并退出，
      // 立刻重读一次 session/records/recognition，确保返回给前端的「终态 + 空页 + workerActive=false」不会错位。
      const workerActiveBefore = isScanWorkerActive(sid);
      let session = await getSession(sid);
      if (!session) {
        res.status(404).json({ message: "扫描会话不存在" });
        return;
      }

      let records = await listScanRecords(session.id);
      let recognitionRows = await listRecognitionResultsBySession(session.id);
      let workerActive = isScanWorkerActive(session.id);
      if (workerActiveBefore && !workerActive) {
        session = (await getSession(session.id)) ?? session;
        records = await listScanRecords(session.id);
        recognitionRows = await listRecognitionResultsBySession(session.id);
        workerActive = isScanWorkerActive(session.id);
      }
      const recognitionByRecordId = new Map(recognitionRows.map((row) => [row.scan_record_id, row]));
      // 安全（PR #312 CR5）：题块教师只保留含本人题块的排版页；同时用于计算重连所需的学生分组元数据（审查 P2-4）。
      const scope = scanPageScopeOf(res);
      const card = await findCardForLayout(session.card_id);
      const layoutPageCount = card ? buildLayout(card).pages.length : 1;
      const sidesPerSheet = card?.sided === "single" ? 1 : 2;
      const sheetsPerStudent = Math.max(1, Math.ceil(layoutPageCount / sidesPerSheet));
      const mapPageToLayout = mapScanPageToLayout;
      const allowedObjectiveQuestions = scope?.restricted && card
        ? new Set(
            card.bodyBlocks
              .filter((b): b is Extract<typeof b, { type: "objective" }> => b.type === "objective" && scope.blocks.has(b.id))
              .flatMap((b) => objectiveQuestionNumbers(b))
          )
        : null;
      // 后处理页改考号要按考试查花名册；远端暂存会话或本机考试归属不定（未绑定或绑定多个考试）时为 null，前端降级为纯手输。
      const { exam } = session.exam_origin === "remote"
        ? { exam: undefined }
        : await resolveScannerExam(session.card_id, session.id);

      const visibleRecords = records.filter(r => scanPageAllowed(scope,
        scanRecordLayoutPage(card, r.page_num, r.side === "back" ? "back" : "front")));

      const parseObjectiveSummary = (rawJson: string | null | undefined) => {
        if (!rawJson) return undefined;
        try {
          const arr = JSON.parse(rawJson) as Array<{ questionNumber?: unknown; selectedOptions?: unknown }>;
          if (!Array.isArray(arr) || arr.length === 0) return undefined;
          const mapped = arr
            .filter((item) => item && typeof item.questionNumber === "number"
              && (!allowedObjectiveQuestions || allowedObjectiveQuestions.has(Number(item.questionNumber))))
            .sort((a, b) => Number(a.questionNumber) - Number(b.questionNumber))
            .map((item) => ({
              q: Number(item.questionNumber),
              a: Array.isArray(item.selectedOptions) && item.selectedOptions.length > 0
                ? item.selectedOptions.map(String).join("")
                : "-"
            }));
          return mapped.length > 0 ? mapped : undefined;
        } catch {
          return undefined;
        }
      };

      res.json({
        session,
        examId: exam?.id ?? null,
        totalLayoutPages: layoutPageCount,
        sheetsPerStudent,
        // 面板离开时据此判断「这一批还会不会有页落进来」：取消后 worker 还没收尾时不能撤占位。
        workerActive,
        stats: {
          totalPages: visibleRecords.length,
          recognizedCount: visibleRecords.filter((r) => r.ocr_status === "done" || r.ocr_status === "review").length,
          reviewCount: visibleRecords.filter((r) => r.ocr_status === "review").length,
          failedCount: visibleRecords.filter((r) => r.ocr_status === "failed").length,
          pendingCount: visibleRecords.filter((r) => r.ocr_status === "pending" || r.ocr_status === "processing").length,
        },
        // 安全（R04）：不再回传服务端绝对路径；预览走 /api/scanner/scan-image/:recordId
        records: visibleRecords.map((r) => {
          const rec = recognitionByRecordId.get(r.id);
          const sideNorm = r.side === "back" ? "back" : "front";
          const mapping = card ? mapPageToLayout(r.page_num, sideNorm, layoutPageCount, card.sided) : null;
          return {
            id: r.id,
            pageNum: r.page_num,
            side: r.side,
            layoutPage: mapping?.layoutPage ?? (sideNorm === "back" ? 2 : 1),
            groupIndex: mapping?.groupIndex ?? Math.floor(Math.max(0, (r.page_num || 1) - 1) / sheetsPerStudent),
            sheetsPerStudent,
            studentId: r.student_id,
            studentConf: r.student_conf,
            ocrStatus: r.ocr_status,
            ocrError: r.ocr_error ?? null,
            scanQuality: r.scan_quality,
            hasImage: Boolean(r.image_path && !String(r.image_path).startsWith("pending:")),
            totalScore: scope?.restricted ? null : (rec?.grade_status === "done" ? (rec.total_score ?? null) : null),
            maxScore: scope?.restricted ? null : (rec?.grade_status === "done" ? (rec.max_score ?? null) : null),
            objectiveAnswers: parseObjectiveSummary(rec?.objective_json),
          };
        })
      });
    } catch (error) {
      next(error);
    }
  });

  // ── List Sessions for a Card ─────────────────────────

  router.get("/sessions/:cardId", async (req, res, next) => {
    try {
      const sessions = await listSessions(safeId(req.params.cardId));
      res.json(sessions);
    } catch (error) {
      next(error);
    }
  });

  // ── Cancel / Delete Session ──────────────────────────

  router.delete("/scan/:sessionId", async (req, res, next) => {
    try {
      const id = safeId(req.params.sessionId);
      const session = await getSession(id);
      if (!session) {
        res.status(404).json({ message: "扫描会话不存在" });
        return;
      }
      await deleteSession(id);
      res.json({ message: "已删除" });
    } catch (error) {
      next(error);
    }
  });

  // ── Scan Record Detail ───────────────────────────────

  router.get("/record/:recordId", async (req, res, next) => {
    try {
      const record = await getScanRecordWithResult(safeId(req.params.recordId));
      if (!record) {
        res.status(404).json({ message: "扫描记录不存在" });
        return;
      }
      // 安全（R04）：绝对路径不外发，图片预览走 /scan-image
      const { image_path, recognition, ...safeRecord } = record;
      // 安全（PR #312 CR5）：同页上他人题块的识别结果与整卷分数不外发。
      // 整页越权已由 requireScannerRecordScope 直接 403，这里处理「同页混块」的情况。
      const scope = scanPageScopeOf(res);
      const visible = recognition && scope?.restricted
        ? {
            ...recognition,
            objective_json: filterRecognitionJson(recognition.objective_json, scope),
            subjective_json: filterRecognitionJson(recognition.subjective_json, scope),
            total_score: null,
            max_score: null
          }
        : recognition;
      res.json({ ...safeRecord, recognition: visible ?? null, hasImage: Boolean(image_path && !image_path.startsWith("pending:")) });
    } catch (error) {
      next(error);
    }
  });

  router.get("/record/:recordId/upload-payload", async (req, res, next) => {
    try {
      const recordId = safeId(req.params.recordId);
      const payload = await resolveScanUploadPayload(recordId);
      if (!payload) {
        res.status(404).json({ message: "尚无可用扫描识别结果，请在本机重新识别后再上传" });
        return;
      }
      const scope = scanPageScopeOf(res);
      // 上传复用必须代表整页完整识别；题块范围账号读 GET /record 时仍只看到自己块，
      // 但若在此返回过滤后的 payload，客户端会把缓存当整页并跳过本机 includeCrops，漏判他人题块。
      if (scope?.restricted) {
        res.status(404).json({ message: "尚无可用扫描识别结果，请在本机重新识别后再上传" });
        return;
      }
      res.json(payload);
    } catch (error) {
      next(error);
    }
  });

  // ── Delete Scan Record ───────────────────────────────

  router.delete("/record/:recordId", async (req, res, next) => {
    try {
      const id = safeId(req.params.recordId);
      const record = await getScanRecordWithResult(id);
      if (!record) {
        res.status(404).json({ message: "扫描记录不存在" });
        return;
      }
      await deleteScanRecord(id);
      res.json({ message: "已删除" });
    } catch (error) {
      next(error);
    }
  });

  // ── Card Scans Summary ───────────────────────────────

  router.get("/card/:cardId/scans", async (req, res, next) => {
    try {
      const scans = await getCardScansWithStudents(safeId(req.params.cardId));
      // 安全（PR #312 CR5）：列表同样按排版页收口，且不外发整卷分数。
      const scope = scanPageScopeOf(res);
      const card = scope?.restricted ? await findCardForLayout(safeId(req.params.cardId)) : null;
      res.json(
        scans.filter(s => scanPageAllowed(scope,
          scanRecordLayoutPage(card, s.record.page_num, s.record.side === "back" ? "back" : "front")))
          .map((s) => ({
          recordId: s.record.id,
          studentId: s.record.student_id,
          studentConf: s.record.student_conf,
          ocrStatus: s.record.ocr_status,
          pageNum: s.record.page_num,
          side: s.record.side,
          // 安全（R04）：不外发服务端绝对路径，预览走 /api/scanner/scan-image/:recordId
          hasImage: Boolean(s.record.image_path && !String(s.record.image_path).startsWith("pending:")),
          scanQuality: s.record.scan_quality,
          createdAt: s.record.created_at,
          recognition: s.recognition
            ? {
                totalScore: scope?.restricted ? null : s.recognition.total_score,
                maxScore: scope?.restricted ? null : s.recognition.max_score,
                gradeStatus: s.recognition.grade_status
              }
            : null
        }))
      );
    } catch (error) {
      next(error);
    }
  });

  // ── Find Scans by Exam + Student (for ScoreTable preview) ──

  router.get("/exam/:examId/student/:studentId/scans", async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      const studentId = Number(req.params.studentId);
      if (!Number.isFinite(examId) || !Number.isFinite(studentId)) {
        res.status(400).json({ message: "Invalid examId or studentId" });
        return;
      }

      const { getMysqlDb } = await import("../../../../server/db");
      const db = getMysqlDb();

      const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
      if (!exam || !exam.card_id) {
        res.json({ studentId, studentNumber: "", pages: [] });
        return;
      }

      const cardId = exam.card_id;
      const user = await db.get("SELECT student_number FROM users WHERE id = ?", studentId) as { student_number: string | null } | undefined;
      // TWAIN/扫描端上传的页面以学号（而非 users.id）落在 twain_scan_records.student_id，
      // 成绩分析里的「预览」必须两套来源都认：旧导入批次在 scan_records，扫描端在 twain_scan_records。
      const studentNumber = user?.student_number ? String(user.student_number) : "";
      const { existsSync: fsExists } = await import("node:fs");
      const pages: Array<{ recordId: string; pageNum: number; side: string; fileName?: string; imageUrl: string }> = [];

      if (studentNumber) {
        // 同一张卡可能被多场考试复用，同一学生也可能两场都扫过；只凭 card_id + student_id
        // 会把别的考试/未绑定会话的原卷带进来。用本场考试的有效回执圈定页面集合，
        // 回执状态保留 held/conflict/correction 等，预览以成绩归属为准，而不是以卡号为准。
        const receipts = await db.all(
          "SELECT pages_json FROM scanner_submissions WHERE exam_id = ? AND student_number = ? AND state NOT IN ('superseded', 'discarded')",
          examId, studentNumber
        ) as Array<{ pages_json: string }>;
        const recordIds = new Set<string>();
        for (const receipt of receipts) {
          try {
            const pages = JSON.parse(receipt.pages_json) as unknown;
            if (!Array.isArray(pages)) continue;
            for (const page of pages) {
              const recordId = page && typeof page === "object" ? (page as { recordId?: unknown }).recordId : null;
              if (typeof recordId === "string" && recordId) recordIds.add(recordId);
            }
          } catch {
            /* 损坏的回执不阻断其它回执；对应页面会在下面按图片存在性再过滤 */
          }
        }
        if (recordIds.size > 0) {
          const ids = [...recordIds];
          const placeholders = ids.map(() => "?").join(",");
          const twainRecords = await db.all(`
            SELECT id, image_path, page_num, side
            FROM twain_scan_records
            WHERE card_id = ? AND student_id = ? AND id IN (${placeholders})
            ORDER BY page_num, CASE side WHEN 'front' THEN 0 ELSE 1 END
          `, cardId, studentNumber, ...ids) as Array<{ id: string; image_path: string; page_num: number; side: string }>;
          for (const rec of twainRecords) {
            if (!rec.image_path || String(rec.image_path).startsWith("pending:") || !fsExists(rec.image_path)) continue;
            pages.push({
              recordId: String(rec.id),
              pageNum: Number(rec.page_num) || pages.length + 1,
              side: rec.side === "back" ? "back" : "front",
              imageUrl: `/api/scanner/scan-image/${encodeURIComponent(String(rec.id))}`,
            });
          }
        }
      }

      // 旧数据兜底：只有扫描端没有这一卷的页面时才读旧的导入批次，避免同一份卷出现两遍。
      if (pages.length === 0) {
        const records = await db.all(`
          SELECT sr.id, sr.file_path, sr.file_name
          FROM scan_records sr
          JOIN scan_batches sb ON sr.batch_id = sb.id
          WHERE sb.exam_id = ? AND sr.student_id = ?
          ORDER BY sr.id
        `, examId, studentId) as Array<{ id: number; file_path: string; file_name: string }>;

        for (const rec of records) {
          if (!rec.file_path || !fsExists(rec.file_path)) continue;
          const fileName = path.basename(rec.file_path);
          pages.push({
            recordId: String(rec.id),
            pageNum: pages.length + 1,
            side: "front",
            fileName,
            imageUrl: `/api/scanner/grading-image/${encodeURIComponent(cardId)}/${encodeURIComponent(fileName)}`,
          });
        }
      }

      res.json({
        studentId,
        studentNumber,
        cardId,
        pages
      });
    } catch (error) {
      next(error);
    }
  });

  // ── Serve grading upload image ──
  router.get("/grading-image/:cardId/:fileName", (req, res, next) => {
    try {
      const cardId = safeId(req.params.cardId);
      const fileName = path.basename(req.params.fileName);
      // Prevent directory traversal
      if (fileName.includes("..") || fileName.includes("/") || fileName.includes("\\")) {
        res.status(400).json({ message: "Invalid file name" });
        return;
      }
      const targetPath = path.join(dataDir, "recognition", "uploads", cardId, fileName);
      if (!existsSync(targetPath)) {
        res.status(404).json({ message: "图片不存在" });
        return;
      }
      const ext = path.extname(targetPath).toLowerCase();
      const contentType = ext === ".png" ? "image/png" : "image/jpeg";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.sendFile(targetPath);
    } catch (error) {
      next(error);
    }
  });

  // ── Combined Student Results (Session-level) ─────────

  // Preview is read-only. Saving is explicit and each card is isolated from failures in others.
  router.route("/session/:sessionId/results")
    .get(async (req, res, next) => {
      try { await sessionResults(req.params.sessionId, false, res, false, req.query.previewOnly === "1"); } catch (error) { next(error); }
    })
    .post(async (req, res, next) => {
      try {
        const only = parseSaveGroupIds(req.body);
        if (only === "invalid") { res.status(400).json({ message: "groupIds 必须是字符串数组" }); return; }
        await enqueuePersist(async () => { await sessionResults(req.params.sessionId, true, res, false, false, undefined, only ?? undefined); });
      } catch (error) { next(error); }
    });

  router.post("/session/:sessionId/validate", async (req, res, next) => {
    try { await enqueuePersist(() => sessionResults(req.params.sessionId, false, res, true)); }
    catch (error) { next(error); }
  });

  async function sessionReadyForResults(sessionId: string, status: string): Promise<boolean> {
    // 取消的批次同样保留已扫页面（#320 崩溃恢复要靠它把那一批读回来），
    // 否则现场停扫后只能看到 409，已扫的卷再也打不开。
    // 但取消接口先把状态写成 cancelled，落页 / 识别还在后台跑：worker 没退出前
    // 读到的会是不完整的一批，且后处理页不会再刷新，所以必须等它收尾。
    if (status === "completed") return true;
    if (status === "cancelled") return !isScanWorkerActive(sessionId);
    if (status !== "error") return false;
    const records = await listScanRecords(sessionId);
    // error 是终态，不会再有页面落进来：0 页的失败会话也要能读回空结果。
    // 若这里要求至少有 1 条记录，后处理页会对这种会话一直 409 等待，
    // 而「停止这一批」对终态会话不会改变任何状态，页面永远出不来。
    return records.every(record => record.ocr_status !== "pending" && record.ocr_status !== "processing");
  }

  async function sessionResults(
    id: string,
    save: boolean,
    res: Response,
    validate = false,
    previewOnly = false,
    warnings?: string[],
    saveGroupIds?: ReadonlySet<string>,
  ) {
    const sessionId = safeId(id);
    const session = await getSession(sessionId);
    if (!session) { res.status(404).json({ message: "扫描会话不存在" }); return; }
    if (!await sessionReadyForResults(sessionId, session.status)) { res.status(409).json({ message: "请等待扫描和识别全部完成" }); return; }
    // Use the same database card as scan/OCR; synced cards have no legacy JSON file.
    const card = await findCardForLayout(session.card_id);
    if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
    const result = await processScannerSession(
      card, sessionId, previewOnly ? "batch_preview" : save ? "save" : validate ? "validate" : "preview",
      undefined, saveGroupIds,
    );
    res.json(warnings?.length ? { ...result, warnings } : result);
  }

  // Regrade stored OMR under the current answer key/rules. No native recognizer is invoked.
  router.post("/session/:sessionId/regrade", async (req, res, next) => {
    try {
      const groupIds = parseRegradeGroupIds(req.body);
      if (groupIds === "invalid") { res.status(400).json({ message: "groupIds 必须是 1–100 个不重复的分组编号" }); return; }
      const sessionId = safeId(req.params.sessionId);
      await enqueuePersist(async () => {
        const session = await getSession(sessionId);
        if (!session) { res.status(404).json({ message: "扫描会话不存在" }); return; }
        if (!await sessionReadyForResults(sessionId, session.status)) { res.status(409).json({ message: "请等待扫描和识别全部完成" }); return; }
        const card = await findCardForLayout(session.card_id);
        if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
        try {
          res.json(await regradeScannerGroups(card, sessionId, groupIds, req.user?.id ?? null,
            req.body?.cacheOnly === true || session.exam_origin === "remote" ? "cache" : "local"));
        } catch (error) {
          res.status(409).json({ message: error instanceof Error ? error.message : "无法重判，请重新识别" });
        }
      });
    } catch (error) { next(error); }
  });

  // Batch retry regrades ordinary papers without OCR and re-recognizes only failed papers.
  router.post("/session/:sessionId/retry/batch", async (req, res, next) => {
    try {
      if (!twainEnabled) { res.status(409).json({ message: "请在 Windows 扫描端重新识别" }); return; }
      const groupIds = parseRegradeGroupIds(req.body);
      if (groupIds === "invalid") { res.status(400).json({ message: "groupIds 必须是 1–100 个不重复的分组编号" }); return; }
      const sessionId = safeId(req.params.sessionId);
      await enqueuePersist(async () => {
        const session = await getSession(sessionId);
        if (!session) { res.status(404).json({ message: "扫描会话不存在" }); return; }
        if (!await sessionReadyForResults(sessionId, session.status)) { res.status(409).json({ message: "请等待扫描和识别全部完成" }); return; }
        const card = await findCardForLayout(session.card_id);
        if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
        const records = (await listScanRecordsGroupedByStudent(sessionId)).flatMap(group => group.records);
        const groups = groupSessionPages(card, records).groups;
        const previewOnly = (req.body ?? {}).previewOnly === true || session.exam_origin === "remote";
        const preview = await processScannerSession(card, sessionId, previewOnly ? "batch_preview" : "preview");
        const retryWarnings: string[] = [];
        const results: Array<{ groupId: string; ok: boolean; status: string; saved?: boolean; totalScore?: number; repeatedOcr?: boolean; message?: string }> = [];
        for (const groupId of groupIds) {
          const rows = groups.get(groupId);
          if (!rows) { results.push({ groupId, ok: false, status: "failed", message: "答题卡分组不存在" }); continue; }
          const valid = preview.results.find(result => result.groupId === groupId);
          const failure = preview.failures.find(result => result.groupId === groupId);
          const recognitionFailed = !valid && (failure?.stage === "recognition"
            || rows.some(row => ["failed", "pending", "processing"].includes(row.record.ocr_status)));
          if (!recognitionFailed) {
            if (previewOnly) {
              // 远端后处理只读预览：重判若在本地落库，会给回执写分并按策略撤回已公布成绩。
              const item = preview.results.find(result => result.groupId === groupId);
              const problem = preview.failures.find(result => result.groupId === groupId);
              results.push({ groupId, ok: Boolean(item), status: item ? "recognized" : "failed",
                saved: item?.saved, totalScore: item?.totalScore, repeatedOcr: false,
                message: item ? undefined : problem?.message ?? "仅预览：本机成绩未改写" });
              continue;
            }
            const regrade = await regradeScannerGroups(card, sessionId, [groupId], req.user?.id ?? null);
            const item = regrade.results[0];
            results.push({ groupId, ok: item?.ok ?? false, status: item?.status ?? "failed",
              saved: item?.saved, totalScore: item?.totalScore, repeatedOcr: false, message: item?.message });
            continue;
          }
          try {
            await runOcrOnSession(sessionId, session.card_id, event => {
              emitProgress(sessionId, event);
              const message = event.type === "warning" ? event.message?.trim() : "";
              if (message && !retryWarnings.includes(message)) retryWarnings.push(message);
            }, { recordIds: new Set(rows.map(row => row.record.id)), previewOnly });
            await flushSessionWarnings(sessionId);
            const refreshed = await processScannerSession(card, sessionId, previewOnly ? "batch_preview" : "validate", undefined, new Set([groupId]));
            const result = refreshed.results.find(item => item.groupId === groupId);
            const problem = refreshed.failures.find(item => item.groupId === groupId);
            results.push({ groupId, ok: Boolean(result), status: result ? "recognized" : "failed",
              saved: result?.saved, totalScore: result?.totalScore, repeatedOcr: true,
              message: result ? undefined : problem?.message ?? "重新识别后仍无法判分" });
          } catch (error) {
            results.push({ groupId, ok: false, status: "failed", repeatedOcr: true,
              message: error instanceof Error ? error.message : "重新识别失败" });
          }
        }
        res.json({ ok: results.every(result => result.ok), results, ...(retryWarnings.length ? { warnings: retryWarnings } : {}) });
      });
    } catch (error) { next(error); }
  });

  router.post("/session/:sessionId/retry", async (req, res, next) => {
    try {
      if (!twainEnabled) { res.status(409).json({ message: "请在 Windows 扫描端重新识别" }); return; }
      const sessionId = safeId(req.params.sessionId);
      // Share the save queue: corrections cannot race a save or another retry.
      await enqueuePersist(async () => {
        const session = await getSession(sessionId);
        if (!session) { res.status(404).json({ message: "扫描会话不存在" }); return; }
        if (!await sessionReadyForResults(sessionId, session.status)) { res.status(409).json({ message: "请等待扫描和识别全部完成" }); return; }
        const card = await findCardForLayout(session.card_id);
        if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
        const previewOnly = (req.body ?? {}).previewOnly === true || session.exam_origin === "remote";
        const records = (await listScanRecordsGroupedByStudent(sessionId)).flatMap(g => g.records);
        const preview = await processScannerSession(card, sessionId, previewOnly ? "batch_preview" : "preview");
        const groupId = String(req.body?.groupId ?? "");
        if (!preview.failures.some(f => f.groupId === groupId)
          && !preview.reviewCards?.some(c => c.sessionId === sessionId && c.groupId === groupId)) {
          res.status(409).json({ message: "此答题卡未失败，请刷新结果后重试" }); return;
        }
        const studentId = req.body?.studentId;
        if (studentId !== undefined && (typeof studentId !== "string" || !/^[0-9A-Za-z_-]{1,64}$/.test(studentId))) {
          res.status(400).json({ message: "请输入有效学号（1–64 位字母、数字、下划线或短横线）" }); return;
        }
        const rows = groupSessionPages(card, records).groups.get(groupId)!;
        const retryWarnings: string[] = [];
        try {
          await runOcrOnSession(sessionId, session.card_id, (event) => {
            emitProgress(sessionId, event);
            const message = event.type === "warning" ? event.message?.trim() : "";
            if (message && !retryWarnings.includes(message)) retryWarnings.push(message);
          }, {
            recordIds: new Set(rows.map(r => r.record.id)), studentId, previewOnly,
          });
        } catch (err) {
          const status = (err as { status?: number })?.status;
          if (status === 409) {
            res.status(409).json({ message: err instanceof Error ? err.message : "此卷不能在远端预览模式下重新识别" });
            return;
          }
          throw err;
        }
        await flushSessionWarnings(sessionId);
        // 远端后处理读结果用 batch_preview。重新识别后再 validate 会给同会话其余组写回执。
        await sessionResults(sessionId, false, res, true, previewOnly, retryWarnings);
      });
    } catch (error) { next(error); }
  });

  // 作废不调用本机识别器，不用 twainEnabled 闸门；discard 与后续 validate 都走提交队列保证顺序
  router.post("/session/:sessionId/groups/:groupId/discard", async (req, res, next) => {
    try {
      const sessionId = safeId(req.params.sessionId);
      const session = await getSession(sessionId);
      if (!session) { res.status(404).json({ message: "扫描会话不存在" }); return; }
      const card = await findCardForLayout(session.card_id);
      if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
      await discardScannerGroup(card, sessionId, String(req.params.groupId));
      // 远端后处理只读 batch_preview：作废后再 validate 会给同会话其余组写回执，甚至 withdraw 已有成绩。
      const previewOnly = (req.body ?? {}).previewOnly === true || session.exam_origin === "remote";
      res.json(await processScannerSession(card, sessionId, previewOnly ? "batch_preview" : "validate"));
    } catch (error) { next(error); }
  });

  // 后处理页·视图 1 多选删除：只删本机扫描记录与识别结果，不动远端已上传成绩。
  // 有 saved/held/conflict/roster 回执的组必须 force（客户端已二次确认代价），否则 409 列出 blocked。
  router.delete("/session/:sessionId/groups", async (req, res, next) => {
    try {
      const sessionId = safeId(req.params.sessionId);
      const body = (req.body ?? {}) as { groupIds?: unknown; force?: unknown; previewOnly?: unknown };
      const groupIds = Array.isArray(body.groupIds)
        ? [...new Set(body.groupIds.filter((g): g is string => typeof g === "string" && g.length > 0))]
        : [];
      if (!groupIds.length) { res.status(400).json({ message: "groupIds 不能为空" }); return; }
      // 与重识别和保存共用队列，避免其间清理仍在使用的原图。
      await enqueuePersist(async () => {
        const session = await getSession(sessionId);
        if (!session) { res.status(404).json({ message: "扫描会话不存在" }); return; }
        if (!await sessionReadyForResults(sessionId, session.status)) {
          res.status(409).json({ message: "请等待扫描和识别全部完成" });
          return;
        }
        const card = await findCardForLayout(session.card_id);
        if (!card) { res.status(404).json({ message: "答题卡不存在" }); return; }
        // 持锁读取回执和页记录，删除请求排队期间可能有其他提交。
        const decision = await writeScannerSession(sessionId, async tx => {
          const active = await listActiveReceiptGroups(tx, sessionId, groupIds);
          const next = filterDeletableGroups(groupIds, new Map(active.map(groupId => [groupId, true])), body.force === true);
          if (next.blocked.length) return { ...next, missing: [], imagePaths: [] };
          const records = (await listScanRecordsGroupedByStudent(sessionId, undefined, tx)).flatMap(g => g.records);
          const groups = groupSessionPages(card, records).groups;
          const targets = next.deletable.flatMap(groupId => (groups.get(groupId) ?? []).map(row => row.record));
          for (const record of targets) await deleteScanRecordInTransaction(tx, record.id);
          return {
            ...next,
            missing: groupIds.filter(groupId => !groups.has(groupId)),
            imagePaths: targets.map(record => record.image_path),
          };
        });
        if (decision.blocked.length) {
          res.status(409).json({ message: "所选卷包含已入库或待老师确认的回执，确认删除远端不受影响后请重试", blocked: decision.blocked });
          return;
        }
        if (twainEnabled) await removeLocalScanImages(card.id, sessionId, decision.imagePaths);
        // 远端后处理读结果用 batch_preview。删除后若 validate，会给留下来的组写回执，并可能 withdraw 已有成绩。
        const refresh = body.previewOnly === true || session.exam_origin === "remote" ? "batch_preview" : "validate";
        const result = await processScannerSession(card, sessionId, refresh);
        res.json({ ...result, deletedGroups: decision.deletable.length - decision.missing.length, missingGroups: decision.missing });
      });
    } catch (error) { next(error); }
  });

  // ── Scan Image Serving ────────────────────────────────

  router.get("/scan-image/:recordId", async (req, res, next) => {
    try {
      const record = await getScanRecordWithResult(safeId(req.params.recordId));
      if (!record || !record.image_path || !existsSync(record.image_path)) {
        res.status(404).json({ message: "扫描记录不存在" });
        return;
      }
      // 安全（R04）：只允许读取数据目录内的图片；遗留的绝对路径/被改写的路径不外发任意文件
      const imagePath = path.resolve(record.image_path);
      const dataRoot = path.resolve(dataDir);
      if (imagePath !== dataRoot && !imagePath.startsWith(dataRoot + path.sep)) {
        res.status(404).json({ message: "图片文件不存在" });
        return;
      }
      if (!existsSync(imagePath)) {
        res.status(404).json({ message: "图片文件不存在" });
        return;
      }
      if (req.query.thumb === "1") {
        // 32 位扫描端一次展示上百份卷时，直接解码 300 DPI 原图会耗尽渲染进程地址空间。
        // 列表只取长边约 480px 的 JPEG；原图仍由无 thumb 参数的路由提供。
        const thumbnail = await sharp(imagePath, { failOn: "error" })
          .rotate()
          .resize({ width: 360, height: 480, fit: "inside", withoutEnlargement: true })
          .jpeg({ quality: 72 })
          .toBuffer();
        res.setHeader("Content-Type", "image/jpeg");
        res.setHeader("Cache-Control", "private, max-age=3600");
        res.send(thumbnail);
        return;
      }
      const ext = path.extname(imagePath).toLowerCase();
      const contentType = ext === ".png" ? "image/png" : "image/jpeg";
      res.setHeader("Content-Type", contentType);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.sendFile(imagePath);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
