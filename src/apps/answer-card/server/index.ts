import { cardFingerprint } from "../../../shared/cardVersion";
import { readImportUploadPayload, storeImportUploadPayload } from "./import-upload-payload";
import { runServiceTask } from "../../../server/lib/serviceTasks";
import { loadRestoreRecoveryState } from "../../../server/lib/restoreRecovery";
import { isServiceMaintenanceActive } from "../../../server/lib/serviceTasks";
import { multipartTask, taskDiskStorage } from "../../../server/lib/multipartTask";
import { storeCorrectionPage } from "../../../server/services/scanCorrection";
import { databaseTimestamp } from "../../../server/db/timestamp";
import express from "express";
import multer from "multer";
import {
  MAX_SCAN_IMAGE_BYTES,
  MAX_SCAN_PAGE_REQUEST_TOTAL_BYTES,
  MAX_GRADING_BATCH_FILES,
  MAX_GRADING_BATCH_TOTAL_BYTES,
  describeScanUploadLimits,
} from "../../../shared/scanUploadLimits";
import { requestUploadBudget } from "../../../server/lib/uploadBudget";
import {
  answerCardDataOperation,
} from "../../../server/lib/answerCardDataLock";
import { describeReviewPoolLimits } from "../../../shared/reviewPoolLimits";
import { describeRestoreZipLimits } from "../../../shared/restoreZipLimits";
import { describePaperStorageLimits } from "../../../shared/paperStorageLimits";
import { isAnswerKeyMode } from "../../../shared/answerKeyMode";
import { describeAiQuotaLimits } from "../../../shared/aiQuotaLimits";
import { safeErrorForLog } from "../../../server/lib/logRedaction";
import {
  MAX_CARD_ASSET_BYTES,
  MAX_CARD_ASSET_UPLOAD_BYTES,
  MAX_CARD_ASSETS_PER_IMPORT,
  MAX_CARD_ASSETS_TOTAL_BYTES,
  describeCardAssetLimits,
} from "../../../shared/cardAssetLimits";
import {
  MAX_BACKGROUND_UPLOAD_BYTES,
  backgroundUploadTooLargeMessage,
  describeBackgroundUploadLimit,
  formatBackgroundUploadMib,
} from "../../../shared/backgroundUploadLimits";
import { cpus } from "node:os";
import path from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { pathToFileURL, fileURLToPath } from "node:url";
import { enforceNodeRuntimeCve2026111497 } from "../../../shared/nodeRuntimeSecurity";

// 服务端启动时一次性读取 package.json 拿到版本号，避免在源码各处写死 v1.x.x；
// 与客户端 import.meta.env.VITE_APP_VERSION（vite.config.ts 注入）保持同源。
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
function readServerVersion(): string {
  try {
    // 兼容开发（tsx 读取源码，相对 cwd）与构建后（dist/server/index.mjs 位于 dist/server/）。
    const candidates = [
      path.join(process.cwd(), "package.json"),
      path.join(__dirname, "..", "..", "..", "package.json"),
    ];
    for (const p of candidates) {
      if (!existsSync(p)) continue;
      const pkg = JSON.parse(readFileSync(p, "utf8")) as { version?: string };
      if (pkg.version) return pkg.version;
    }
  } catch {
    // 忽略：继续使用兜底值
  }
  return "0.0.0";
}
const SERVER_VERSION = readServerVersion();
function decodeMultipartFilename(name: string): string {
  try {
    const decoded = Buffer.from(name, "latin1").toString("utf8");
    if (Buffer.from(decoded, "utf8").toString("latin1") === name) return decoded;
    return name;
  } catch { return name; }
}
import { ensureDefaultAdmin, getDatabase, getMysqlDb, buildUpsertSQL, initializeDatabase, initMariadbSchema, healthCheck, resolveProjectDbPath, detectDialect, encryptLegacyInitialPasswords, migrateLegacyPlaintextApiKeys, type DbAdapter } from "../../../server/db";
import { scheduleCleanup } from "../../../server/db/cleanup";
import { scheduleUpdateCheck } from "../../../server/services/updateCheck";
import { CardRepository } from "../../../server/repositories/CardRepository";
import { ExamRepository } from "../../../server/repositories/ExamRepository";
import { AnalysisRepository } from "../../../server/repositories/AnalysisRepository";
import { ScoreRepository } from "../../../server/repositories/ScoreRepository";
import { UserRepository } from "../../../server/repositories/UserRepository";
import { AssignedScoreService } from "../../../server/services/AssignedScoreService";
import type { AssignedFormula, StudentInfoSettings } from "../../../shared/types";
import { asyncHandler, wrapRouter } from "../../../server/lib/asyncHandler";
import { isAuthEnforced } from "../../../server/lib/authEnforce";
import { isScannerClientApiEnabled, isScannerClientOrigin } from "../../../server/lib/scannerClientAccess";
import { recordLifecycleEvent } from "../../../server/services/lifecycleEvents";
import { markScoreMutated } from "../../../server/services/examPublishEvents";
import { ensureExamParticipants, isExamParticipant, listParticipants, searchExamParticipantRoster, searchStudentsForExam, setExplicitParticipants, clearExplicitParticipants, hasExplicitParticipants, findStudentsOutsideParticipantScope } from "../../../server/services/examParticipants";
import authRoutes from "../../../server/routes/auth";
import userRoutes from "../../../server/routes/users";
import classRoutes from "../../../server/routes/classes";
import teacherRoutes from "../../../server/routes/teachers";
import exportRoutes from "../../../server/routes/export";
import scoreRoutes, { getAccessibleClassIds } from "../../../server/routes/scores";
import sponsorRoutes from "../../../server/routes/sponsor";
import backupRoutes from "../../../server/routes/backup";
import exportScoresRoutes from "../../../server/routes/export-scores";
import examGroupRoutes from "../../../server/routes/exam-groups";
import aiProviderRoutes from "../../../server/routes/ai-providers";
import scannerPendingRoutes from "../../../server/routes/scanner-pending";
import scoreEditingRoutes from "../../../server/routes/score-editing";
import reviewRoutes from "../../../server/routes/review";
import reviewAssignRoutes from "../../../server/routes/review-assign";
import reviewSessionRoutes from "../../../server/routes/review-session";
import reviewArbitrationRoutes from "../../../server/routes/review-arbitration";
import reviewAnnotationsRoutes from "../../../server/routes/review-annotations";
import blockGradingConfigRoutes from "../../../server/routes/block-grading-config";
import reviewPoolRoutes from "../../../server/routes/review-pool";
import systemSettingsRoutes from "../../../server/routes/system-settings";
import updateCheckRoutes from "../../../server/routes/update-check";
import feedbackRoutes from "../../../server/routes/feedback";
import { startLlmClientSidecar, shutdownLlmClient } from "./llm-launcher";
import dashboardRoutes from "../../../server/routes/dashboard";
import weeklyAuditRoutes from "../../../server/routes/weekly-audit";
import { scheduleWeeklyAuditRefresh } from "../../../server/services/WeeklyAuditService";
import { cleanupInterruptedAiJobs } from "../../../server/services/aiAnalysisJobs";
import { analysisCache } from "../../../server/services/analysisCache";
import adminPermissionsRoutes from "../../../server/routes/admin-permissions";
import apiKeysRoutes from "../../../server/routes/api-keys";
import dataRetentionRoutes from "../../../server/routes/data-retention";
import consoleRoutes from "../../../server/routes/console";
import scannerUploadRoutes from "../../../server/routes/scanner-upload";
import scannerSyncRoutes from "../../../server/routes/scanner-sync";
import ladderRoutes from "../../../server/routes/ladder";
import wechatSubscriptionRoutes from "../../../server/routes/wechat-subscriptions";
import { notifyGradeReleaseSubscribers } from "../../../server/services/gradeReleaseNotifications";
import { logWechatSubscriptionStatus } from "../../../server/services/WechatMiniProgramService";
import {
  getAnswerBlockCropFile,
  persistAnswerBlockCrops,
  restoreCropFileMoves,
  type CropFileMove,
} from "../../../server/services/AnswerBlockCropService";
import { optionalAuth, authMiddleware, refreshAuthenticatedUser, recheckWritePermission, requirePermission } from "../../../server/middleware/auth";
import { requirePasswordChangeCompleted } from "../../../server/middleware/auth";
import { authService } from "../../../server/services/AuthService";
import { initPermissionCache, roleHasPermission, PERMISSIONS, ROLE_IDS } from "../../../server/auth/permissions";
import { createDefaultCard, DEFAULT_STUDENT_INFO, generateCardId, normalizeLayoutVersion } from "../../../shared/defaultCard";
import { applySubjectTemplate } from "../../../shared/cardTemplates";
import { gradeCombinedRecognition, gradeObjectiveRecognition, normalizeObjectiveAnswerKey, normalizeObjectiveQuestions } from "../../../shared/grading";
import { buildLayout } from "../../../shared/layout";
import type {
  AnswerCard,
  CardSummary,
  CombinedGradingBatchResult,
  CombinedGradingRow,
  CombinedRecognitionResult,
  CrossExamTotalRequest,
  LayoutDocument,
  ObjectiveGradingBatchResult,
  ObjectiveRecognitionResult,
  GradingPersistenceFailure,
  GradingPersistenceResult
} from "../../../shared/types";
import { createPdf } from "./pdf";
import { assertActiveClassScope } from "../../../server/services/activeClassScope";
import { parseIdentityMode } from "../../../shared/cardIdentity";
import { recognizeAnswerCard, recognizeObjectiveAnswers } from "./recognition";
import { createScannerRouter } from "./scanner/index";
import { makeScannerAuth } from "../../../server/middleware/scanner-auth";
import { enforceScannerCardScope, scanPageScopeOf } from "../../../server/middleware/scanner-scope";

import { assertImageFile, imageContentTypeFor, isImageExtension, rejectReasonForImportedAsset, safeImageExtension } from "./validate-upload";
import {
  paramValue, fieldValue, boolField, isValidExamDate,
  MIN_EXAM_YEAR, MAX_EXAM_YEAR, requestFlag, numberArray,
  optionalPositiveNumber, parsePositiveNumber, parseRecognitionDpi, deleteExamRows, deleteCardFiles
} from "./helpers";
import {
  makeGate, getVisibleExamIds, requireExamAccess,
  validateExamIdsAccess, setAuthEnforced, hasViewPermission, makeViewPermissionGate, isTeacherPermittedForWholeExam,
  requirePermissionCompat, requireWholeExamGradingAccess, requireWholeExamGradingAccessForExam, canManageExamOrganization, hasExamOrganizationAffinity,
  canGradeBlock, isExamSoftDeleted,
  canWriteGradingSelfSettings, GRADING_SELF_SETTING_FIELDS, requireBackgroundUploadAccess, isStudentAccount
} from "./middleware";
import { loadEssayReviews } from "../../../server/services/essayReview";
import { getBlockConfig } from "../../../server/services/BlockGradingConfigService";
import { getAssignedStudentIdSet, isClaimableForAssignedSet } from "../../../server/services/ReviewPoolService";
import { llmClientUrl, llmClientHeaders, fetchLlmClient } from "./llm-client";
import analysisRoutes from "./routes/analysis";
import { paperRoutes } from "./routes/paper-routes";
import { examAnswerKeyRoutes } from "./routes/exam-answer-key-routes";
import {
  CreateCardSchema,
  CreateExamSchema,
  UpdateAssignedFormulaSchema,
  UpdateUserSettingsSchema,
  validateBody
} from "./validation";
import { assertScoresPublishable } from "../../../server/services/examPublication";
import { ApiError } from "../../../server/api-error";
import { assetsDir, cardAssetsDir, dataDir, ensureDataDirs, layoutPath, rootDir, safeId } from "./storage";
import { removeStudentBackgroundFiles, removeUserBackgroundFile, resolveUserBackgroundPath } from "./userBackgrounds";
import {
  CARD_REVISION_INVALID, CARD_REVISION_MISMATCH,
  pdfRevisionInvalidMessage, pdfRevisionMismatchMessage, resolvePdfRevisionGate
} from "./cardRevision";





/**
 * 解析当前请求用户配置的客观题复核置信度阈值。
 * 未登录或读取失败时回落到默认阈值。
 */
async function resolveConfidenceThreshold(req: express.Request): Promise<number> {
  const { resolveReviewConfidenceThreshold } = await import("../../../server/services/userSettings");
  return resolveReviewConfidenceThreshold(req.user?.id);
}

/** 数值夹紧：非有限数回落到 fallback，并约束在 [min, max] 区间。 */
function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, n));
}

/** 整数夹紧：四舍五入后约束在 [min, max] 区间。 */
function clampInt(value: unknown, min: number, max: number, fallback: number = 0): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : fallback;
  return Math.min(max, Math.max(min, n));
}

/** 主观题文字注释上限（服务端权威值；客户端输入框使用同一上限）。 */
const MAX_ANNOTATION_CHARS = 200;

/**
 * v54: 解析公布表单的「公布后显示原卷」勾选。
 * 返回 1/0 表示要写入 exams.show_original_paper；返回 null 表示不改写。
 * 只认严格布尔值 —— 旧客户端不带该字段公布时，绝不能默认把原卷（含答案）公开出去。
 */
function parseShowOriginalPaperFlag(body: unknown): number | null {
  const value = (body ?? {}) as { showOriginalPaper?: unknown };
  if (typeof value.showOriginalPaper !== "boolean") return null;
  return value.showOriginalPaper ? 1 : 0;
}

function normalizeStudentInfo(info: StudentInfoSettings | undefined, paperSize: "A4" | "A3"): StudentInfoSettings {
  const legacyFields = Array.isArray(info?.fields) ? info!.fields : [];
  const base = {
    studentNumberDigits: clampInt(info?.studentNumberDigits, 1, 12, DEFAULT_STUDENT_INFO.studentNumberDigits),
    showName: info?.showName ?? legacyFields.includes("姓名"),
    showClass: info?.showClass ?? legacyFields.includes("班级"),
    showSeat: info?.showSeat ?? false,
    showExamNumber: info?.showExamNumber ?? false,
    showStudentNumber: info?.showStudentNumber ?? legacyFields.includes("学号") ?? true,
    // A3 默认带注意事项（参考模板）；A4 默认不带
    showNotes: info?.showNotes ?? (paperSize === "A3"),
    notesText: typeof info?.notesText === "string" && info.notesText.length <= 1000
      ? info.notesText
      : DEFAULT_STUDENT_INFO.notesText
  };
  return base;
}

function normalizeCard(card: AnswerCard, cardId: string): AnswerCard {
  const examDate = fieldValue((card as any).examDate ?? card.examDate).trim();
  const paperSize = card.paper?.size === "A3" ? "A3" : "A4";
  return {
    ...card,
    id: safeId(cardId),
    subjectLabel: (card as any).subjectLabel ?? card.subjectLabel ?? undefined,
    examDate: isValidExamDate(examDate) ? examDate : undefined,
    bodyBlocks: (card.bodyBlocks ?? []).map((block) => {
      if (block.type === "objective") {
        const answerKey = normalizeObjectiveAnswerKey(block);
        const normalizedBlock = { ...block, answerKey };
        return { ...normalizedBlock, questions: normalizeObjectiveQuestions(normalizedBlock) };
      }
      // Sanitize subjective block: ensure all question scores are numbers
      if (block.type === "subjective" && Array.isArray((block as any).questions)) {
        return {
          ...block,
          questions: (block as any).questions.map((q: any) => {
            const normalized = {
              ...q,
              score: typeof q.score === "number" ? q.score : 0,
              minHeightMm: typeof q.minHeightMm === "number" ? q.minHeightMm : 68,
              // 注释参与布局按字宽切行：服务端限长，避免超大注释撑爆布局/PDF 生成。
              annotation: typeof q.annotation === "string"
                ? q.annotation.slice(0, MAX_ANNOTATION_CHARS)
                : undefined,
            };
            // 作文格参数上限校验，防止 targetChars/rows/columns 过大导致布局与 PDF 生成 DoS。
            if (q.essayGrid) {
              const g = q.essayGrid;
              normalized.essayGrid = {
                columns: clampInt(g.columns, 0, 60),
                rows: clampInt(g.rows, 0, 200),
                cellWidthMm: clampNumber(g.cellWidthMm, 4, 12, 7),
                cellHeightMm: clampNumber(g.cellHeightMm, 4, 12, 7),
                targetChars: clampInt(g.targetChars, 1, 5000, 600),
                showTitle: g.showTitle !== false,
                lineColor: typeof g.lineColor === "string" ? g.lineColor : "#222",
                lineWidthMm: clampNumber(g.lineWidthMm, 0.05, 0.5, 0.15),
                showFrame: g.showFrame !== false,
                showWordScale: g.showWordScale !== false,
              };
            }
            return normalized;
          })
        };
      }
      return block;
    }),
    paper: { size: paperSize, orientation: paperSize === "A3" ? "landscape" : "portrait" },
    studentInfo: normalizeStudentInfo(card.studentInfo, paperSize),
    layoutVersion: normalizeLayoutVersion(card.layoutVersion),
    updatedAt: new Date().toISOString()
  };
}

function toCardSummary(row: { id: string; title: string; updated_at?: string | null; updatedAt?: string | null; subject?: string | null; subject_label?: string | null; exam_date?: string | null }): CardSummary {
  return {
    id: row.id,
    title: row.title || "未命名答题卡",
    subject: (row as any).subject ?? undefined,
    subjectLabel: (row as any).subject_label ?? undefined,
    examDate: (row as any).exam_date ?? undefined,
    updatedAt: row.updatedAt ?? row.updated_at ?? new Date(0).toISOString()
  };
}

async function writeLayoutDocument(cardId: string, layout: LayoutDocument): Promise<void> {
  const targetPath = layoutPath(cardId);
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, JSON.stringify(layout, null, 2), "utf8");
}

async function saveCardWithLayout(cardRepo: CardRepository, card: AnswerCard, createdBy?: number): Promise<AnswerCard> {
  const normalized = normalizeCard(card, card.id);
  const layout = buildLayout(normalized);
  const exists = await cardRepo.findById(normalized.id);

  let revision: number;
  if (exists) {
    revision = await cardRepo.updateCard(normalized);
  } else {
    await cardRepo.createCard(normalized, createdBy);
    revision = await cardRepo.updateCard(normalized);
  }

  await writeLayoutDocument(normalized.id, layout);
  // 回给前端的 revision 一律取落库后的值：normalizeCard 是展开请求体的，
  // 直接返回 normalized 会把调用方自带的版本号原样吐回去（安全 R45）。
  return { ...normalized, revision };
}

async function prepareLayoutForCard(cardRepo: CardRepository, card: AnswerCard): Promise<string> {
  const normalized = normalizeCard(card, card.id);
  const layout = buildLayout(normalized);
  await writeLayoutDocument(normalized.id, layout);
  return layoutPath(normalized.id);
}





function gradingPreviewUrl(cardId: string, imagePath?: string): string | undefined {
  if (!imagePath) return undefined;
  return `/api/cards/${encodeURIComponent(cardId)}/grading/preview/${encodeURIComponent(path.basename(imagePath))}`;
}

async function createRecognitionCropTempDir(cardId: string): Promise<string> {
  const dir = path.join(
    dataDir,
    "recognition",
    "crop-temp",
    safeId(cardId),
    `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`
  );
  await mkdir(dir, { recursive: true });
  return dir;
}

type GradingProgressEvent = {
  type: "start" | "progress" | "done" | "error";
  batchId: string;
  finished: number;
  total: number;
};

const gradingProgressListeners = new Map<string, Set<(event: GradingProgressEvent) => void>>();
const gradingProgressSnapshots = new Map<string, GradingProgressEvent>();
const MAX_PROGRESS_LISTENERS_PER_BATCH = 50;
// 单账号（或匿名）并发进度流上限；ANSWER_CARD_MAX_PROGRESS_STREAMS_PER_USER 可按部署规模收紧。
const MAX_PROGRESS_STREAMS_PER_OWNER = (() => {
  const configured = Number(process.env.ANSWER_CARD_MAX_PROGRESS_STREAMS_PER_USER);
  return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 20;
})();
const gradingProgressStreamsByOwner = new Map<string, number>();

function recognitionConcurrency(): number {
  const configured = Number(process.env.ANSWER_CARD_RECOGNITION_CONCURRENCY);
  if (Number.isFinite(configured) && configured > 0) {
    return Math.max(1, Math.floor(configured));
  }
  return Math.min(4, Math.max(2, Math.floor(cpus().length / 2)));
}

function answerBlockCropGate(enforce: boolean) {
  return (req: express.Request, res: express.Response, next: express.NextFunction): void => {
    if (!enforce) {
      next();
      return;
    }
    if (!req.user) {
      res.status(401).json({ message: "未登录" });
      return;
    }
    const canReadGrades = roleHasPermission(req.user.role_id, PERMISSIONS.GRADE_READ);
    const canReadOwnScores = (req.method === "GET" || req.method === "HEAD") &&
      roleHasPermission(req.user.role_id, PERMISSIONS.SCORE_READ);
    if (!canReadGrades && !canReadOwnScores) {
      res.status(403).json({ message: "权限不足" });
      return;
    }
    next();
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex++;
        results[currentIndex] = await worker(items[currentIndex], currentIndex);
      }
    })
  );
  return results;
}

function emitGradingProgress(event: GradingProgressEvent): void {
  gradingProgressSnapshots.set(event.batchId, event);
  const listeners = gradingProgressListeners.get(event.batchId);
  if (listeners) {
    for (const listener of listeners) listener(event);
  }
  if (event.type === "done" || event.type === "error") {
    gradingProgressListeners.delete(event.batchId);
    setTimeout(() => gradingProgressSnapshots.delete(event.batchId), 60_000).unref();
  }
}

/**
 * Auto-backup projectx.db when an exam is closed.
 * Copies the WAL checkpointed DB to data/backups/ with a timestamp.
 * Fire-and-forget — errors are logged but never thrown to the caller.
 */
async function autoBackupOnExamClose(examId: number): Promise<void> {
  // MariaDB 模式下主数据在远端，本地不存在可备份的 SQLite 主库；
  // 直接跳过，避免 getDatabase() 误建空库并生成无意义备份。
  if (detectDialect() === "mariadb") return;
  const backupDir = path.join(dataDir, "backups");
  await mkdir(backupDir, { recursive: true });
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  // 以真实数据库路径为准（支持自定义 PROJECTX_DB_PATH，不能靠 dataDir/.. 推算）
  const src = resolveProjectDbPath();
  if (!existsSync(src)) return;
  const dst = path.join(backupDir, `projectx_exam${examId}_${ts}.db`);
  try {
    // WAL 模式下直接 copyFile 主库会丢失未 checkpoint 的最近写入；
    // 使用 SQLite Online Backup API 生成一致性快照。
    const db = getDatabase();
    await db.backup(dst);
    console.log(`[AutoBackup] exam ${examId} → ${path.basename(dst)}`);
  } catch (err) {
    console.error(`[AutoBackup] Online backup failed for exam ${examId}:`, err);
    try {
      const { copyFile } = await import("node:fs/promises");
      if (existsSync(src)) {
        await copyFile(src, dst);
        console.log(`[AutoBackup] exam ${examId} → ${path.basename(dst)} (file copy fallback)`);
      }
    } catch (copyErr) {
      console.error(`[AutoBackup] Copy failed for exam ${examId}:`, copyErr);
    }
  }
}

// 同一考试的判分落库串行化：并发判分各自会读到「未结考」快照，从而重复创建整库自动备份
// （磁盘耗尽）并互相覆盖成绩与考试状态。SQLite 部署为单进程单连接，进程内串行即可覆盖；
// MariaDB 部署本身跳过本地备份，行锁由 lockExam 承担。
const gradingRunChains = new Map<number, Promise<unknown>>();
function enqueueGradingRun<T>(examId: number, work: () => Promise<T>): Promise<T> {
  const previous = gradingRunChains.get(examId) ?? Promise.resolve();
  const run = previous.then(work, work);
  const tail = run.then(() => undefined, () => undefined);
  gradingRunChains.set(examId, tail);
  void tail.then(() => {
    if (gradingRunChains.get(examId) === tail) gradingRunChains.delete(examId);
  });
  return run;
}

/** Persist grading results before responding; each student is atomic. */
export async function persistGradingResults(
  examIdParam: string,
  rows: CombinedGradingRow[],
  createdBy?: number
): Promise<GradingPersistenceResult> {
  return enqueueGradingRun(Number(examIdParam), () => persistGradingResultsLocked(examIdParam, rows, createdBy));
}

async function persistGradingResultsLocked(
  examIdParam: string,
  rows: CombinedGradingRow[],
  createdBy?: number
): Promise<GradingPersistenceResult> {
  const { ExamRepository } = await import("../../../server/repositories/ExamRepository");
  const { getMysqlDb } = await import("../../../server/db");

  let backupAfterCommit = false;
  const fileMoves: CropFileMove[] = [];
  let outcome: GradingPersistenceResult;
  try {
  outcome = await getMysqlDb().transaction(async db => {
  const examRepo = new ExamRepository(db);

  const examId = Number(examIdParam);
  await db.run("UPDATE exams SET id=id WHERE id=?", examId);
  const exam = await examRepo.findExamById(examId);
  if (!exam) {
    throw Object.assign(new Error("考试不存在"), { status: 404, code: ApiError.NOT_FOUND });
  }
  const previousExamStatus = exam.status;

  // 进入阅卷阶段本身不撤回；每次实际写分在事务内应用管理员的公布策略。
  await examRepo.updateStatus(examId, "grading");
  const batchId = await examRepo.createScanBatch(examId, `阅卷_${new Date().toLocaleDateString("zh-CN")}`, createdBy);
  await db.run("UPDATE scan_batches SET status = 'processing' WHERE id = ?", batchId);

  // P1-1: 固化应考名单（首次入库时冻结，之后调班不改历史判断）
  const snapshot = await ensureExamParticipants(db, examId);
  const rosterEnforced = snapshot.rosterKnown && snapshot.participantCount > 0;

  const findStudentSql = `
    SELECT id FROM users WHERE student_number = ? AND role_id = 3 LIMIT 1
  `;

  // Bugfix: 使用 ON CONFLICT upsert 代替 REPLACE INTO，避免重新阅卷时
  // 静默清除 manually_modified/modified_by/modified_at 等手动改分标记。
  // 冲突时仅更新分数相关列，保留手动修改元数据。
  const upsertObjectiveQsSql = buildUpsertSQL(
    db.dialect, "question_scores",
    ["exam_id", "student_id", "question_number", "question_id", "score", "max_score", "score_type", "selected_options"],
    ["exam_id", "student_id", "question_number", "score_type"],
    ["question_id", "score", "max_score", "selected_options"]
  );
  const upsertSubjectiveQsSql = buildUpsertSQL(
    db.dialect, "question_scores",
    ["exam_id", "student_id", "question_number", "question_id", "score", "max_score", "score_type"],
    ["exam_id", "student_id", "question_number", "score_type"],
    ["question_id", "score", "max_score"]
  );

  let persisted = 0;
  const failedStudents: GradingPersistenceFailure[] = [];
  for (const row of rows) {
    if (row.recognitionStatus === "failed" || row.recognition.status === "failed") {
      failedStudents.push({
        fileName: row.fileName,
        ...(row.studentId ? { studentId: row.studentId } : {}),
        code: "RECOGNITION_FAILED",
        message: "答题卡识别失败"
      });
      continue;
    }
    if (!row.studentId) {
      failedStudents.push({ fileName: row.fileName, code: "STUDENT_ID_MISSING", message: "未识别到学生 ID" });
      continue;
    }
    const studentId = row.studentId;
    const stu = await db.get(findStudentSql, studentId) as { id: number } | undefined;
    if (!stu) {
      failedStudents.push({ fileName: row.fileName, studentId, code: "STUDENT_NOT_FOUND", message: "学生不存在" });
      continue;
    }
    if (rosterEnforced && !(await isExamParticipant(db, examId, stu.id))) {
      failedStudents.push({ fileName: row.fileName, studentId, code: "STUDENT_NOT_IN_EXAM", message: "学生不属于本次考试应考名单，已拒绝入库" });
      continue;
    }
    const fileCheckpoint = fileMoves.length;
    try {
      await db.exec("SAVEPOINT grading_student");
      const tx = db;
      {
        // 每个学生写入时应用当前公布策略，覆盖批次中途公布的情况。
        await markScoreMutated(tx, examId, createdBy ?? null, "grading_save");
        const txExamRepo = new ExamRepository(tx);
        const recordId = await txExamRepo.addScanRecord({
          batch_id: batchId,
          file_path: (row as any).actualPath || row.fileName,
          file_name: row.fileName,
          student_number: studentId,
          student_id: stu.id
        });
        const correctionCard = await new CardRepository(tx).findById(String(exam.card_id));
        let correctionRevision: number | null = null;
        if (correctionCard) {
          await storeCorrectionPage(correctionCard, "scan_record", recordId, row.recognition, tx);
          const revisionRow = await tx.get<{ revision: number }>(
            "SELECT revision FROM scan_correction_pages WHERE source_type=? AND source_id=?",
            "scan_record",
            String(recordId),
          );
          correctionRevision = revisionRow ? Number(revisionRow.revision) : null;
        }
        await persistAnswerBlockCrops({
          cardId: row.recognition.cardId ?? String(exam.card_id ?? ""),
          examId,
          studentId: stu.id,
          studentNumber: studentId,
          sourceType: "scan_record",
          sourceRecordId: recordId,
          correctionRevision,
          crops: row.recognition.blockCrops ?? [],
          fileMoves,
        }, tx);

        await txExamRepo.saveStudentScore(examId, stu.id, row.objectiveScore, row.subjectiveScore);

        for (const q of row.questions) {
          await tx.run(
            upsertObjectiveQsSql,
            examId, stu.id, q.questionNumber, "", q.score, q.maxScore, "objective",
            JSON.stringify(q.selectedOptions ?? [])
          );
        }
        for (const sq of row.subjectiveQuestions ?? []) {
          await tx.run(upsertSubjectiveQsSql, examId, stu.id, sq.questionNumber, sq.questionId, sq.score, sq.maxScore, "subjective");
        }
      }
      await db.exec("RELEASE SAVEPOINT grading_student");
      analysisCache.invalidateExam(examId);
      persisted++;
    } catch (err) {
      await db.exec("ROLLBACK TO SAVEPOINT grading_student");
      await db.exec("RELEASE SAVEPOINT grading_student");
      await restoreCropFileMoves(fileMoves.slice(fileCheckpoint));
      fileMoves.length = fileCheckpoint;
      console.error(`[Grading] Failed to persist row for ${studentId}:`, err);
      failedStudents.push({
        fileName: row.fileName,
        studentId,
        code: "PERSISTENCE_FAILED",
        message: "成绩持久化失败"
      });
    }
  }
  const status: GradingPersistenceResult["status"] = failedStudents.length === 0 && persisted > 0
    ? "done"
    : persisted > 0 ? "partial" : "error";
  await examRepo.finishBatchWithOutcome(
    batchId,
    status,
    persisted,
    failedStudents.length,
    failedStudents.length > 0 ? JSON.stringify(failedStudents) : null
  );

  if (status === "done") {
    await examRepo.updateStatus(examId, "closed");
    // 安全：只在「首次结考」转换时备份。重复对已结考考试判分不再产生新备份，
    // 避免教师反复提交判分把 data/backups 撑满磁盘（每次备份都是一个完整库副本）。
    // 「首次」以持久化的历史判分批次为准：重新阅卷会走 closed → grading → partial → done
    // 循环，只看本次运行读到的 previousExamStatus 会让每轮重试都被当成首次结考
    // （顺序执行下备份数量仍会 1→2→3 无上限增长）。存在早于本批次的 done 批次，
    // 即说明该考试此前已完整判分并结考过（并发场景另由 enqueueGradingRun 串行兜底）。
    const earlierClosedBatch = await db.get<{ id: number }>(
      "SELECT id FROM scan_batches WHERE exam_id = ? AND status = 'done' AND id <> ? LIMIT 1",
      examId, batchId
    );
    if (previousExamStatus !== "closed" && !earlierClosedBatch) {
      backupAfterCommit = true;
    }
  } else if (status === "error") {
    await examRepo.updateStatus(examId, previousExamStatus);
  } else {
    await examRepo.updateStatus(examId, "grading");
  }
  if (persisted > 0) {
    const { recomputeExamRankings } = await import("../../../server/services/rankingUpdate");
    const recalc = await recomputeExamRankings(db, examId);
    if (!recalc.assignedScoresRecalculated) {
      throw new Error(`赋分更新失败，本批次成绩未保存：${recalc.assignedScoreError}`);
    }
  }
  console.log(`[Grading] exam=${examId} batch=${batchId} status=${status} persisted=${persisted} failed=${failedStudents.length}`);
  return { batchId, status, persisted, failedCount: failedStudents.length, failed: failedStudents };
  });
  } catch (error) {
    try { await restoreCropFileMoves(fileMoves); }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "批次回滚后恢复切图失败", { cause: error }); }
    throw error;
  }
  // Readers may repopulate the old committed view while the transaction is open.
  analysisCache.invalidateExam(Number(examIdParam));
  if (backupAfterCommit) void runServiceTask(() => autoBackupOnExamClose(Number(examIdParam))).catch(e => console.error("[AutoBackup] Failed:",e));
  return outcome;
}

/**
 * 业务路由的 RBAC 网关。
 *
 * 兼容性设计：通过环境变量 PROJECTX_AUTH_ENFORCE 控制是否强制鉴权。
 *  - 关闭（显式设 "0"/"false"）：仅 optionalAuth 解析用户（用于 created_by），不拦截，保持 v1.0 前端无登录可用；
 *  - 开启（默认，含未设置）：未登录返回 401，权限不足返回 403。
 * GET/HEAD 走 readPerm，写操作走 writePerm。
 */

/**
 * 根据当前用户的教师角色和所教班级，返回可见的考试ID列表。
 * - admin / grade_leader → 全部可见（返回 null）
 * - head_teacher / subject_teacher → 任教学科匹配的班级 + 担任班主任（按班 is_head_teacher）的班级全科可见
 * - 普通 teacher（无 teacher_role）→ 全部可见（向后兼容）
 *
 * 实现已迁至 middleware.ts 的 getVisibleExamIds，此处仅保留说明。
 */

/**
 * 中间件：验证当前用户有权访问指定的 examId。
 * 在 analysis / exams/:examId 路由之前使用。
 *
 * 如果 req.user 不存在（未登录/未强制鉴权），放行通过。
 */




function scannerEnabled(): boolean {
  // 仅显式开启（Electron main.cjs 设置 PROJECTX_ENABLE_SCANNER=1）或 teacher-scanner 变体启用；
  // Web 部署默认关闭，避免暴露依赖本机原生 exe 的扫描 API。
  if (process.env.PROJECTX_ENABLE_SCANNER === "1" || process.env.PROJECTX_ENABLE_SCANNER === "true") {
    return true;
  }
  if (process.env.PROJECTX_ENABLE_SCANNER === "0" || process.env.PROJECTX_ENABLE_SCANNER === "false") {
    return false;
  }
  return process.env.PROJECTX_VARIANT === "teacher-scanner";
}




export async function createApp(): Promise<express.Express> {
  const app = express();
  // 安全审计（F-12-3）：关闭 X-Powered-By，避免暴露 Express 版本指纹
  app.disable("x-powered-by");
  const scannerClientApiEnabled = isScannerClientApiEnabled();

  // 服务仅监听 127.0.0.1，公网流量必然经反代/隧道进入；
  // 信任最近一跳让登录限速等拿到真实客户端 IP（可用 PROJECTX_TRUST_PROXY=0 关闭）。
  app.set("trust proxy", process.env.PROJECTX_TRUST_PROXY === "0" ? false : 1);

  const recoveryRequired = loadRestoreRecoveryState();
  if (recoveryRequired) throw new Error("检测到未完成的数据恢复，请按 projectx-restore-state.json 完成回退后再启动服务");
  console.log("[Server] 正在初始化数据库...");
  initializeDatabase();
  // 确保连接池在使用前已创建（MariaDB 模式下 initMariadbSchema / ensureDefaultAdmin 依赖）
  getMysqlDb();
  await initMariadbSchema();
  // 安全审计（F-2）：迁移历史明文 initial_password 为加密存储（幂等）
  await encryptLegacyInitialPasswords(getMysqlDb());
  // 安全审计（P1）：迁移历史明文 api_keys 为 SHA-256 哈希存储（幂等），
  // 让 API Key 哈希化安全目标对存量库同样生效
  await migrateLegacyPlaintextApiKeys(getMysqlDb());
  const adminBootstrap = await ensureDefaultAdmin();
  if (adminBootstrap.rotated) authService.revokeUserTokens(adminBootstrap.adminId);
  await initPermissionCache();
  // 扫描原图保留期可通过 PROJECTX_SCAN_RETENTION_DAYS 配置（默认 30 天）。
  // 只保留成绩、需要长期存原图的部署请显式调大；阅卷中的考试始终不清理。
  const cleanupRetainDays = (() => {
    const raw = Number(process.env.PROJECTX_SCAN_RETENTION_DAYS);
    return Number.isFinite(raw) && raw >= 1 ? raw : 30;
  })();
  const cleanupTimer = scheduleCleanup(24, cleanupRetainDays);
  cleanupTimer.unref();
  // 新版本检查：开关默认关闭，关掉时定时器每次只读一行库；打开后由 12 小时的新鲜度闸门控制联网节奏。
  scheduleUpdateCheck().unref();
  // 每周考试审计：每日刷新当前周与上周的晨测组（懒加载 ensure 为主，定时兜底成员漂移）
  scheduleWeeklyAuditRefresh();
  // 仅启动时清理一次上次进程残留的 AI 任务（不可放在每次创建任务的路径里，否则会把正在执行的任务误标为失败）
  await cleanupInterruptedAiJobs();
  await ensureDataDirs();
  console.log("[Server] 数据库初始化完成");

// P0-4 (C-S2): 鉴权默认开启，仅显式设置 0/false 才关闭（向后兼容开发环境）。
  // 判定统一委托给 isAuthEnforced()（server/lib/authEnforce.ts）作为唯一真相源。
  const enforceAuth = isAuthEnforced();
  console.log(`[Server] RBAC 鉴权强制模式: ${enforceAuth ? "开启" : "关闭（仅解析身份）"}`);
  // P0-5 (C-S3): 同步鉴权状态到 middleware 模块，供 requireExamAccess 使用
  setAuthEnforced(enforceAuth);

  // 统一记录处理器实际完成时间；恢复维护等待异步任务收尾后再替换数据库。
  // 已挂载 Router 同样递归包装，异步错误统一交给错误中间件。
  {
    const methods = ["get", "post", "put", "delete", "patch", "use"] as const;
    for (const m of methods) {
      const original = (app as any)[m].bind(app);
      (app as any)[m] = (pathOrHandler: unknown, ...handlers: unknown[]) => {
        const args = [pathOrHandler, ...handlers].map((h: unknown) => {
          if (typeof h !== "function") return h; // 路径字符串 / Router 选项等
          if ((h as any).length === 4) return h; // 错误处理中间件保持原样
          if ((h as any).stack) return wrapRouter(h as any); // Router 实例 → 递归包裹
          return asyncHandler(h as any); // 普通处理器 / 中间件
        });
        return original(...args);
      };
    }
  }

  // 安全审计（F-10）：最小安全响应头。
  // X-Frame-Options 不设（保留 iframe 嵌入场景）；由 CSP frame-ancestors 精确放行。
  // HSTS 仅在 HTTPS 请求或显式开启时下发，避免本地 HTTP 调试被浏览器强制升级。
  // connect-src 显式放行 http/https：扫描端页面由本机 serve，但会把识别结果 fetch 到
  // 用户输入的任意远端服务器（连接测试/上传），strict 'self' 会阻断这类跨域请求；
  // 同时兼容前端与 API 分离部署（跨域 Web 部署）。其余指令维持 'self' 收紧不变。
  const hstsEnabled = process.env.PROJECTX_HSTS === "1";
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader(
      "Content-Security-Policy",
      "default-src 'self'; connect-src 'self' http: https:; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-ancestors 'self' http://127.0.0.1:5173 http://localhost:5173; base-uri 'self'; form-action 'self'"
    );
    if (hstsEnabled || req.secure) {
      res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }
    next();
  });

  // 阅卷提交路由使用 64 KB 限制，覆盖全局 8 MB；须在全局解析器前注册
  app.use("/api/review/exams/:examId/block-crops/:cropId/submit", express.json({ limit: "64kb" }));

  app.use(express.json({ limit: "8mb" }));
  // P1-2 (M-S1): CORS — 从环境变量读取允许的 origin 白名单，不再使用通配符 *
  const allowedOrigins = (process.env.PROJECTX_CORS_ORIGIN ?? "http://127.0.0.1:5173,http://localhost:5173")
    .split(",").map(s => s.trim()).filter(Boolean);
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (allowedOrigins.includes(origin) || isScannerClientOrigin(origin))) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Api-Key");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    if (req.method === "OPTIONS") { res.status(204).end(); return; }
    next();
  });

  // 受控资源路由：替换原先公开的 app.use("/assets", express.static(...))。
  // 通过 cardAssetsDir 落盘，使用 path.basename 防止路径穿越；仍置于 /api 下便于统一鉴权与缓存策略。
  // 答题卡资源含考试插图/原卷，强制鉴权模式下必须登录且具备 card:read（兼容模式下仍放行）。
  // 注意：本路由注册在全局 optionalAuth 之前，必须先挂 optionalAuth 再挂 gate，
  // 否则 req.user 永远为空，强制模式下连教师都会被 401。
  app.get("/api/assets/:cardId/:assetId", optionalAuth, makeGate(enforceAuth, PERMISSIONS.CARD_READ, PERMISSIONS.CARD_READ), (req, res) => {
    const cardId = safeId(paramValue(req.params.cardId));
    const assetId = path.basename(String(req.params.assetId));
    // 安全（R05）：本端点按扩展名给出内容，历史上「导入」入口可以放进 .html/任意字节，
    // 于是试卷插图能变成该域名下的同源脚本执行（CSP 允许 inline script）。
    // 现在服务端只承认图片扩展名，且响应类型由闭合映射给出，不让 sendFile 猜。
    const contentType = imageContentTypeFor(assetId);
    if (!contentType) {
      res.status(404).json({ message: "资源不存在" });
      return;
    }
    const dir = cardAssetsDir(cardId);
    const target = path.join(dir, assetId);
    if (!target.startsWith(dir)) {
      res.status(400).json({ message: "非法路径" });
      return;
    }
    if (!existsSync(target)) {
      res.status(404).json({ message: "资源不存在" });
      return;
    }
    // nosniff：即使历史数据里已落盘了伪装成图片的 HTML，浏览器也不会嗅探执行。
    // 再叠一层响应级 CSP：全局 CSP 允许 'unsafe-inline'（旧版内联脚本依赖），但资源端点
    // 只该出图——把这一条响应的可执行能力单独关到零，历史脏数据也渲染不出脚本。
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self'; sandbox");
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Disposition", `inline; filename="${assetId.replace(/[^\w.\-]/g, "_")}"`);
    res.setHeader("Cache-Control", "private, max-age=86400");
    res.sendFile(target);
  });


  app.get("/api/app/health", async (_req, res) => {
    if (isServiceMaintenanceActive()) { res.status(503).json({ ok: false, maintenance: true }); return; }
    const db = await healthCheck();
    // 安全审计（F-12-8）：脱敏 —— 只暴露存活布尔，不回传 dialect/latencyMs 等内网细节
    res.status(db.ok ? 200 : 503).json({
      ok: db.ok,
      db: { ok: db.ok },
      capabilities: {
        scannerClientApi: scannerClientApiEnabled,
        nativeScannerApi: scannerEnabled()
      }
    });
  });

  // 仅本机 Electron 壳注册：页面在第一次远端请求前先等这里把 Chromium 编码限制装好。
  // 远端 Linux 服务不设 PROJECTX_ELECTRON_BROTLI_GATE，不暴露这条路由。
  if (process.env.PROJECTX_ELECTRON_BROTLI_GATE === "1") {
    app.post("/api/app/brotli-gate", async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      const address = req.socket.remoteAddress || "";
      const loopback = address === "::1"
        || address === "::ffff:127.0.0.1"
        || /^127\./.test(address);
      if (!loopback) {
        res.status(403).json({ ok: false, message: "仅允许本机扫描端页面调用" });
        return;
      }
      const arm = (globalThis as {
        __projectxArmChromiumBrotliGate?: () => Promise<void>;
      }).__projectxArmChromiumBrotliGate;
      if (typeof arm !== "function") {
        res.status(503).json({ ok: false, message: "扫描端安全通道不可用" });
        return;
      }
      try {
        await arm();
        res.json({ ok: true });
      } catch (error) {
        res.status(503).json({
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    });
  }

  // 在所有 /api 路由前解析身份（有 token 即挂载 req.user，无 token 放行）
  app.use("/api", optionalAuth);

  // 认证与账号控制系统路由
  app.use("/api/auth", authRoutes);
  // 强制改密账号的自助认证端点已在上方处理；其它 API 一律拒绝。
  app.use("/api", requirePasswordChangeCompleted);

  // ── 用户自身设置（无需管理员权限） ──
  // GET  /api/users/me/settings — 读取当前用户设置
  // PATCH /api/users/me/settings — 更新当前用户设置
  app.get("/api/users/me/settings", authMiddleware, async (_req, res, next) => {
    try {
      const userId = _req.user!.id;
      const userRepo = new UserRepository();
      const user = await userRepo.findById(userId);
      if (!user) { res.status(404).json({ message: "用户不存在" }); return; }
      const themeSkinRaw = (user as any).theme_skin ?? "paper-edge";
      const uiStyleRaw = (user as any).ui_style as string | null | undefined;
      // ui_style 优先；缺失时由 theme_skin 反向推导（flat=clarity / paper-edge=paper_edge）
      const uiStyle = uiStyleRaw && uiStyleRaw.length > 0
        ? uiStyleRaw
        : (themeSkinRaw === "flat" ? "clarity" : "paper_edge");
      // 学生网页端始终无背景图：即使库里留有历史透明度，也不下发给客户端。
      const backgroundOpacity = isStudentAccount(_req.user)
        ? 0
        : ((user as any).background_opacity ?? 0);
      res.json({
        scoreDisplayMode: (user as any).score_display_mode ?? "zscore",
        reviewConfidenceThreshold: (user as any).review_confidence_threshold ?? 0.12,
        backgroundOpacity,
        showTabBar: (user as any).show_tab_bar ?? 0,
        themeSkin: themeSkinRaw,
        uiStyle,
        colorScheme: (user as any).color_scheme ?? "light",
        backgroundUploadLimit: formatBackgroundUploadMib(MAX_BACKGROUND_UPLOAD_BYTES),
      });
    } catch (err) { next(err); }
  });
  app.patch("/api/users/me/settings", authMiddleware, validateBody(UpdateUserSettingsSchema), async (_req, res, next) => {
    try {
      // 免登录模式会放行无令牌请求，但设置按用户行写入。没有 id 时不能 UPDATE，
      // 也不能把「字段门返回 true」理解成匿名可写。
      const userId = _req.user?.id;
      if (userId == null) {
        res.status(401).json({ message: "保存个人设置需要已登录用户" });
        return;
      }
      const body = _req.body as Record<string, unknown>;

      // #322: 没有 grade:write 时，请求体里出现阅卷字段就整单 403，同一次里的其他字段也不写。
      // 不带这两个字段时，皮肤、明暗、Tab 栏照常可写。判定复用角色权限表，不写死 role 名单。
      if (!canWriteGradingSelfSettings(_req.user)) {
        const askedGradingFields = GRADING_SELF_SETTING_FIELDS.filter((field) => body[field] !== undefined);
        if (askedGradingFields.length > 0) {
          res.status(403).json({
            message: "权限不足：修改阅卷设置需要阅卷管理权限。"
          });
          return;
        }
      }

      // 学生不能改背景透明度。该字段一出现就整单返回，避免同一次请求里的其他字段被部分写入。
      if (isStudentAccount(_req.user) && body.backgroundOpacity !== undefined) {
        res.status(403).json({ message: "学生账号不能修改背景图设置" });
        return;
      }

      const db = getMysqlDb();

      // 读取切换前快照，用于主题审计（from_*）
      const prev = await db.get(
        "SELECT theme_skin, ui_style, color_scheme FROM users WHERE id = ?",
        userId
      ) as { theme_skin?: string | null; ui_style?: string | null; color_scheme?: string | null } | undefined;
      const prevSkin = prev?.theme_skin ?? "paper-edge";
      const prevStyle = prev?.ui_style && prev.ui_style.length > 0
        ? prev.ui_style
        : (prevSkin === "flat" ? "clarity" : "paper_edge");
      const prevScheme = prev?.color_scheme ?? "light";

      const setClauses: string[] = [];
      const values: unknown[] = [];
      if (body.scoreDisplayMode !== undefined) { setClauses.push("score_display_mode = ?"); values.push(body.scoreDisplayMode); }
      if (body.reviewConfidenceThreshold !== undefined) { setClauses.push("review_confidence_threshold = ?"); values.push(body.reviewConfidenceThreshold); }
      if (body.backgroundOpacity !== undefined) { setClauses.push("background_opacity = ?"); values.push(body.backgroundOpacity); }
      if (body.showTabBar !== undefined) { setClauses.push("show_tab_bar = ?"); values.push(body.showTabBar ? 1 : 0); }

      // 皮肤风格：uiStyle 与 themeSkin 双向同步，避免双源不一致（枚举校验，拒绝脏值）
      if (body.uiStyle !== undefined) {
        const uiStyle = body.uiStyle as string;
        if (uiStyle !== "clarity" && uiStyle !== "paper_edge") {
          res.status(400).json({ message: "uiStyle 仅支持 clarity / paper_edge" });
          return;
        }
        setClauses.push("ui_style = ?"); values.push(uiStyle);
        setClauses.push("theme_skin = ?"); values.push(uiStyle === "clarity" ? "flat" : "paper-edge");
      } else if (body.themeSkin !== undefined) {
        const themeSkin = body.themeSkin as string;
        if (themeSkin !== "flat" && themeSkin !== "paper-edge") {
          res.status(400).json({ message: "themeSkin 仅支持 flat / paper-edge" });
          return;
        }
        setClauses.push("theme_skin = ?"); values.push(themeSkin);
        setClauses.push("ui_style = ?"); values.push(themeSkin === "flat" ? "clarity" : "paper_edge");
      }
      if (body.colorScheme !== undefined) {
        const colorScheme = body.colorScheme as string;
        if (colorScheme !== "light" && colorScheme !== "dark") {
          res.status(400).json({ message: "colorScheme 仅支持 light / dark" });
          return;
        }
        setClauses.push("color_scheme = ?"); values.push(colorScheme);
      }

      let nextStyle = prevStyle;
      let nextScheme = prevScheme;
      if (body.uiStyle !== undefined) nextStyle = body.uiStyle as string;
      else if (body.themeSkin !== undefined) nextStyle = (body.themeSkin as string) === "flat" ? "clarity" : "paper_edge";
      if (body.colorScheme !== undefined) nextScheme = body.colorScheme as string;

      if (setClauses.length > 0) {
        setClauses.push("updated_at = CURRENT_TIMESTAMP");
        values.push(userId);
        await db.run(`UPDATE users SET ${setClauses.join(", ")} WHERE id = ?`, ...values);
      }

      // 主题/明暗发生实际变化才写审计事件
      if (nextStyle !== prevStyle || nextScheme !== prevScheme) {
        await db.run(
          `INSERT INTO theme_change_events (user_id, from_style, to_style, from_scheme, to_scheme, changed_at)
           VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
          userId, prevStyle, nextStyle, prevScheme, nextScheme
        );
      }
      res.json({ message: "已保存" });
    } catch (err) { next(err); }
  });

  // v1.4.6: 背景图 — GET 返回背景图，POST 上传自定义背景
  const backgroundsDir = path.join(dataDir, "backgrounds");

  // 同一 URL 按登录态返回不同正文。全部 no-store，避免默认图被缓存一天后
  // 换账号仍命中；Vary 同时覆盖 Cookie 与跨域 Bearer。
  const setBackgroundCache = (res: express.Response): void => {
    res.setHeader("Vary", "Cookie, Authorization");
    res.setHeader("Cache-Control", "private, no-store");
  };

  app.get("/api/app/background", optionalAuth, (req, res) => {
    // 学生账号网页端始终不提供背景图（自定义图与默认图都不下发）。
    // 历史文件不在这里删；本人 DELETE 与管理员清退各自负责。
    if (isStudentAccount(req.user)) {
      setBackgroundCache(res);
      res.status(404).json({ error: "background image not found" });
      return;
    }
    if (req.user) {
      const customBg = resolveUserBackgroundPath(backgroundsDir, req.user.id);
      if (customBg && existsSync(customBg)) {
        setBackgroundCache(res);
        res.sendFile(customBg);
        return;
      }
    }
    const bgPath = path.join(rootDir, "resources", "background.jpg");
    if (existsSync(bgPath)) {
      setBackgroundCache(res);
      res.sendFile(bgPath);
    } else {
      setBackgroundCache(res);
      res.status(404).json({ error: "background image not found" });
    }
  });

  // 上传自定义背景图
  const bgUpload = multer({
    storage: taskDiskStorage({
      destination: async (_req, _file, cb) => {
        try { await mkdir(backgroundsDir, { recursive: true }); cb(null, backgroundsDir); }
        catch (error) { cb(error as Error, backgroundsDir); }
      },
      filename: (_req, file, cb) => {
        const ext = path.extname(decodeMultipartFilename(file.originalname)).toLowerCase() || ".jpg";
        cb(null, `upload_${Date.now()}${ext}`);
      }
    }),
    limits: { fileSize: MAX_BACKGROUND_UPLOAD_BYTES },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(decodeMultipartFilename(file.originalname)).toLowerCase();
      const allowedExts = [".png", ".jpg", ".jpeg", ".bmp", ".tif", ".tiff", ".webp"];
      if (!allowedExts.includes(ext)) {
        cb(new Error("仅支持图片文件"));
        return;
      }
      if (file.mimetype.startsWith("image/")) {
        cb(null, true);
      } else {
        cb(new Error("仅支持图片文件"));
      }
    }
  });

  // 超限在这条路由上直接回 413。全局 MulterError 分支不知道这是哪一个上传闸门，
  // 若把背景图上限写进那句共用文案，答题卡资源等其它上传也会显示成同一个数字。
  const receiveBackgroundUpload = multipartTask(bgUpload.single("file"), (error, _req, res) => {
    if ((error as { code?: string }).code === "LIMIT_FILE_SIZE") {
      res.status(413).json({ code: "UPLOAD_ERROR", message: backgroundUploadTooLargeMessage(MAX_BACKGROUND_UPLOAD_BYTES) });
      return;
    }
    throw error;
  });

  // #322: 学生账号不能上传自定义背景图。门放在 multer 之前——
  // 否则被拒的请求仍会先把上传体落盘到 dataDir/backgrounds 再返回 403。
  app.post(
    "/api/users/me/background",
    authMiddleware,
    requireBackgroundUploadAccess,
    answerCardDataOperation(refreshAuthenticatedUser,
    requireBackgroundUploadAccess,

    receiveBackgroundUpload,
    async (req, res, next) => {
      try {
        const userId = req.user?.id;
        if (userId == null) {
          // 免登录模式的上传门会放行无身份请求，multer 已经落了临时文件。
          // 没有用户 id 时文件名会变成 undefined.jpg，GET 也不会下发它。
          if (req.file?.path) await rm(req.file.path, { force: true });
          res.status(401).json({ error: "保存背景图需要已登录用户" });
          return;
        }
        if (!req.file) {
          res.status(400).json({ error: "请选择图片文件" });
          return;
        }
        if (!await assertImageFile(req.file.path, res)) return;
        // 重命名为 <userId>.jpg，覆盖旧背景。id 非法时不落一个跑出目录的名字。
        const target = resolveUserBackgroundPath(backgroundsDir, userId);
        if (!target) {
          await rm(req.file.path, { force: true });
          res.status(400).json({ error: "无法保存背景图" });
          return;
        }
        await rename(req.file.path, target);
        res.json({ ok: true });
      } catch (error) {
        next(error);
      }
    }),
  );

  // #336：本人删除自己的背景文件，并把透明度归零。学生也可以调——
  // 禁的是「使用/上传」自定义背景，不是「清掉自己留下的文件」。设置页不给学生摆按钮。
  app.delete(
    "/api/users/me/background",
    authMiddleware,
    answerCardDataOperation(refreshAuthenticatedUser,
    async (req, res, next) => {
      try {
        const userId = req.user?.id;
        if (userId == null || resolveUserBackgroundPath(backgroundsDir, userId) == null) {
          res.status(401).json({ message: "删除背景图需要已登录用户" });
          return;
        }
        // 文件删除与透明度归零同备份 / 恢复串行：否则快照可能保留非零透明度却缺少文件。
        // 先归零再删文件：删文件失败只会留下一个不再被引用的孤立文件，不会出现「图没了但仍启用」。
        const updated = await getMysqlDb().run(
          "UPDATE users SET background_opacity = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND COALESCE(background_opacity, 0) != 0",
          userId
        );
        let removed = false;
        try {
          removed = await removeUserBackgroundFile(backgroundsDir, userId);
        } catch (err) {
          console.warn("[background] 删除背景文件失败，透明度已归零:", err);
        }
        res.json({ ok: true, removed, opacityReset: updated.changes > 0 });
      } catch (error) {
        next(error);
      }
    })
  );

  // #336：管理员一次性清退学生历史背景。不在启动时做，避免老师发现图突然没了。
  // 只删 role=student 的 <id>.jpg，并只把这些账号的透明度归零。教师/管理员文件不动。
  // 免登录模式的权限门会放行无身份请求，这里再要一次已登录管理员，避免匿名清盘。
  app.post(
    "/api/admin/backgrounds/purge-students",
    authMiddleware,
    requirePermissionCompat(PERMISSIONS.SYSTEM_MANAGE),
    answerCardDataOperation(refreshAuthenticatedUser,
    requirePermissionCompat(PERMISSIONS.SYSTEM_MANAGE),
    async (req, res, next) => {
      try {
        if (req.user?.id == null) {
          res.status(401).json({ message: "清除学生背景图需要已登录的管理员" });
          return;
        }
        const db = getMysqlDb();
        const students = await db.all<{ id: number }>(
          "SELECT id FROM users WHERE role_id = ?",
          ROLE_IDS.STUDENT
        );
        // 先统一归零，再逐个删文件：单个文件被占用时仍能完成清退，不会留下「图没了但仍启用」。
        const updated = await db.run(
          "UPDATE users SET background_opacity = 0, updated_at = CURRENT_TIMESTAMP WHERE role_id = ? AND COALESCE(background_opacity, 0) != 0",
          ROLE_IDS.STUDENT
        );
        const removedFiles = await removeStudentBackgroundFiles(
          backgroundsDir,
          students.map((row) => row.id)
        );
        res.json({ ok: true, removedFiles, opacityReset: updated.changes });
      } catch (error) {
        next(error);
      }
    })
  );

  app.use("/api/users", userRoutes);
  app.use("/api/classes", classRoutes);
  app.use("/api/teachers", teacherRoutes);
  app.use("/api/export", exportRoutes);
  app.use("/api/export", exportScoresRoutes);
  app.use("/api/exam-groups", examGroupRoutes);
  app.use("/api/scores", scoreRoutes);
  app.use("/api/sponsor", sponsorRoutes);
  app.use("/api/db", backupRoutes);
  app.use("/api/admin/api-keys", apiKeysRoutes);
  app.use("/api/admin/permissions", adminPermissionsRoutes);
  app.use("/api/admin/data-retention-policies", dataRetentionRoutes);
  app.use("/api/admin/console", consoleRoutes);
  if (scannerClientApiEnabled) {
    app.use("/api/scanner/upload", scannerUploadRoutes);
    app.use("/api/scanner/sync", scannerSyncRoutes);
  } else {
    app.use("/api/scanner/upload", (_req, res) => {
      res.status(404).json({
        code: "SCANNER_CLIENT_API_DISABLED",
        message: "Remote scanner client API is disabled on this server."
      });
    });
    app.use("/api/scanner/sync", (_req, res) => {
      res.status(404).json({
        code: "SCANNER_CLIENT_API_DISABLED",
        message: "Remote scanner client API is disabled on this server."
      });
    });
  }
  app.use("/api/ai/providers", aiProviderRoutes);
  app.use("/api/ladder", ladderRoutes);
  app.use("/api/wechat/subscriptions", wechatSubscriptionRoutes);

  // ── 应用配置（管理员） ──────────────────────────────────
  app.get("/api/app/db-config", authMiddleware, requirePermission(PERMISSIONS.USER_MANAGE), async (req: express.Request, res: express.Response) => {
    try {
      const { readDbConfig } = await import("../../../server/db/config");
      const config = readDbConfig();
      // 脱敏：不返回密码明文
      res.json({
        mode: config.mode,
        remote: config.remote ? {
          host: config.remote.host,
          port: config.remote.port ?? 3306,
          database: config.remote.database ?? "projectx",
          user: config.remote.user ?? "",
          hasPassword: !!(config.remote.password),
        } : null,
      });
    } catch (err: any) { res.status(500).json({ message: err.message }); }
  });

  app.patch("/api/app/db-config", authMiddleware, requirePermission(PERMISSIONS.USER_MANAGE), async (req: express.Request, res: express.Response) => {
    try {
      const { mode, remote } = req.body ?? {};
      if (mode !== "local" && mode !== "remote") {
        res.status(400).json({ message: "mode 必须为 local 或 remote" });
        return;
      }
      const { writeDbConfig } = await import("../../../server/db/config");
      writeDbConfig({
        mode,
        remote: remote ? {
          host: remote.host ?? "",
          port: remote.port ?? 3306,
          database: remote.database ?? "projectx",
          user: remote.user ?? "",
          password: remote.password ?? "",
        } : undefined,
      });
      res.json({
        ok: true,
        message: mode === "remote"
          ? "数据库配置已保存为远程模式。请重启服务器以使新设置生效。"
          : "数据库配置已保存为本地模式。请重启服务器以使新设置生效。"
      });
    } catch (err: any) { res.status(500).json({ message: err.message }); }
  });

  console.log("[Server] v" + SERVER_VERSION + " routes mounted");

  // 业务路由 RBAC 网关
  const cardGate = makeGate(enforceAuth, PERMISSIONS.CARD_READ, PERMISSIONS.GRADE_WRITE);
  const examGate = makeGate(enforceAuth, PERMISSIONS.EXAM_READ, PERMISSIONS.EXAM_WRITE);
  const analysisGate = makeGate(enforceAuth, PERMISSIONS.GRADE_READ, PERMISSIONS.GRADE_READ);
  const scannerAuth = makeScannerAuth(enforceAuth);
  const cropGate = answerBlockCropGate(enforceAuth);
  app.use("/api/cards", cardGate);
  app.use("/api/exams", examGate);
  // v54: 考试级「本次正确答案」配置（挂在 examGate 之后，继承 EXAM_READ/EXAM_WRITE 再叠加数据范围校验）
  app.use(examAnswerKeyRoutes());
  app.use("/api/analysis", analysisGate, analysisRoutes);
  app.use("/api/answer-block-crops", cropGate);
  app.use("/api/review", analysisGate, reviewRoutes);
  app.use("/api/review-assign", analysisGate, reviewAssignRoutes);
  app.use("/api/review-session", analysisGate, reviewSessionRoutes);
  app.use("/api/review-arbitration", analysisGate, reviewArbitrationRoutes);
  app.use("/api/review-annotations", analysisGate, reviewAnnotationsRoutes);
  app.use("/api/block-grading-config", analysisGate, blockGradingConfigRoutes);
  app.use("/api/review-pool", analysisGate, reviewPoolRoutes);
  app.use("/api/system-settings", systemSettingsRoutes);
  // 新版本检查：扫描端免登录也要读得到自己的结论，所以不放 /api/admin/console（见路由文件说明）。
  app.use("/api/app/update", updateCheckRoutes);
  app.use("/api/feedback", feedbackRoutes);
  app.use("/api/dashboard", dashboardRoutes);
  app.use("/api/weekly-audit", weeklyAuditRoutes);
  app.use(paperRoutes());

  const cardRepo = new CardRepository();

  const upload = multer({
    storage: taskDiskStorage({
      destination: async (req, _file, cb) => {
        const cardId = safeId(paramValue(req.params.cardId));
        const dir = cardAssetsDir(cardId);
        try { await mkdir(dir, { recursive: true }); cb(null, dir); }
        catch (error) { cb(error as Error, dir); }
      },
      filename: (_req, file, cb) => {
        // 安全（R05）：扩展名走闭合白名单，非图片一律回落 .png（与扫描上传入口同口径）。
        const ext = safeImageExtension(file.originalname);
        const name = `asset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
        cb(null, name);
      }
    }),
    limits: { fileSize: MAX_CARD_ASSET_UPLOAD_BYTES },
    fileFilter: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      if (!isImageExtension(ext)) {
        cb(new Error("仅支持图片文件"));
        return;
      }
      if (file.mimetype.startsWith("image/")) {
        cb(null, true);
      } else {
        cb(new Error("仅支持图片文件"));
      }
    }
  });

  const receiveCardAssetUpload = multipartTask(upload.single("file"));

  const recognitionUpload = multer({
    // 安全（R28）：批量判分/识别上传此前只有单文件 50 MiB 上限，文件数量与单次请求累计
    // 字节都不受约束（一次提交可以压进任意多张原卷）。数量用 multer 原生 limits.files，
    // 累计字节用 requestUploadBudget 在请求层拦截；单文件上限保持不变以免影响真实扫描尺寸。
    storage: taskDiskStorage({
      destination: async (req, _file, cb) => {
        const cardId = safeId(paramValue(req.params.cardId));
        const dir = path.join(dataDir, "recognition", "uploads", cardId);
        try { await mkdir(dir, { recursive: true }); cb(null, dir); }
        catch (error) { cb(error as Error, dir); }
      },
      filename: (_req, file, cb) => {
        // 安全：扩展名白名单，非图片一律回落 .png，避免同源预览按 text/html 提供上传内容。
        const ext = safeImageExtension(file.originalname);
        const name = `scan_${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`;
        cb(null, name);
      }
    }),
    limits: { fileSize: MAX_SCAN_IMAGE_BYTES, files: MAX_GRADING_BATCH_FILES }
  });

  /** 识别/判分上传的请求级预算：单页识别按一页原卷，批量判分按整场提交。 */
  const recognitionPageBudget = requestUploadBudget({
    maxTotalBytes: MAX_SCAN_PAGE_REQUEST_TOTAL_BYTES, label: "答题卡识别上传",
  });
  const recognitionBatchBudget = requestUploadBudget({
    maxTotalBytes: MAX_GRADING_BATCH_TOTAL_BYTES, label: "答题卡批量上传",
  });

  app.get("/api/cards", async (_req, res, next) => {
    try {
      res.json((await cardRepo.listCards()).map(toCardSummary));
    } catch (error) {
      next(error);
    }
  });

  app.post(
    "/api/cards",
    validateBody(CreateCardSchema),
    answerCardDataOperation(refreshAuthenticatedUser,
    recheckWritePermission(PERMISSIONS.GRADE_WRITE),
    async (req, res, next) => {
      try {
        const subject = (req.body?.subject ?? "").trim();
        const title = (req.body?.title ?? "").trim();
        const subjectLabel = (req.body?.subjectLabel ?? "").trim();
        const examDate = (req.body?.examDate ?? "").trim();
        const englishListening = req.body?.englishListening !== false;
        const chineseChoicePlacement = req.body?.chineseChoicePlacement === "inline" ? "inline" : "front";
        const paperSize = req.body?.paperSize === "A3" ? "A3" : "A4";
        if (!subject) {
          res.status(400).json({ error: "科目（subject）为必填项" });
          return;
        }
        if (!title) {
          res.status(400).json({ error: "考试名称为必填项" });
          return;
        }
        if (!isValidExamDate(examDate)) {
          res.status(400).json({ error: `考试时间为必填项，需为 ${MIN_EXAM_YEAR}-${MAX_EXAM_YEAR} 范围内的有效日期（YYYY-MM-DD）` });
          return;
        }
        // 257-08: 后端兜底自动后缀“空格+数字”，避免并发/旧前端 409（与 DesignPage 前端去重一致）
        let finalTitle = title;
        if (await cardRepo.findByTitle(finalTitle)) {
          let seq = 2;
          while (await cardRepo.findByTitle(`${title} ${seq}`) && seq < 1000) seq++;
          if (seq < 1000 && !(await cardRepo.findByTitle(`${title} ${seq}`))) {
            finalTitle = `${title} ${seq}`;
          } else {
            res.status(409).json({ error: `已存在同名答题卡「${title}」，请修改名称后重试` });
            return;
          }
        }
        let id = generateCardId(subject);
        let retry = 0;
        while (await cardRepo.findById(id) && retry < 100) {
          id = generateCardId(subject + "_" + String(retry++));
        }
        let card = createDefaultCard(id, subject, paperSize);
        card.title = finalTitle;
        card.subjectLabel = subjectLabel || undefined;
        card.examDate = examDate;
        card = applySubjectTemplate(card, { englishListening, chineseChoicePlacement });
        const saved = await saveCardWithLayout(cardRepo, card, req.user?.id);
        await recordLifecycleEvent({ entityType: "answer_card", entityId: saved.id, action: "create", actorId: req.user?.id });
        res.status(201).json(saved);
      } catch (error) {
        next(error);
      }
    })
  );

  app.get("/api/cards/:cardId", async (req, res, next) => {
    try {
      const card = await cardRepo.findById(safeId(paramValue(req.params.cardId)));
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }
      res.json(card);
    } catch (error) {
      next(error);
    }
  });

  app.put(
    "/api/cards/:cardId",
    answerCardDataOperation(refreshAuthenticatedUser,
    recheckWritePermission(PERMISSIONS.GRADE_WRITE),
    async (req, res, next) => {
      try {
        const examDate = fieldValue((req.body as AnswerCard)?.examDate).trim();
        if (examDate && !isValidExamDate(examDate)) {
          res.status(400).json({ message: `考试时间需为 ${MIN_EXAM_YEAR}-${MAX_EXAM_YEAR} 范围内的有效日期（YYYY-MM-DD）` });
          return;
        }
        const card = normalizeCard(req.body as AnswerCard, paramValue(req.params.cardId));
        const saved = await saveCardWithLayout(cardRepo, card, req.user?.id);
        res.json(saved);
      } catch (error) {
        next(error);
      }
    })
  );

  app.get(
    "/api/cards/:cardId/layout",
    answerCardDataOperation(refreshAuthenticatedUser,
    cardGate,
    async (req, res, next) => {
      try {
        const card = await cardRepo.findById(safeId(paramValue(req.params.cardId)));
        if (!card) {
          res.status(404).json({ message: "答题卡不存在" });
          return;
        }
        const layout = buildLayout(card);
        await writeLayoutDocument(card.id, layout);
        res.json(layout);
      } catch (error) {
        next(error);
      }
    })
  );

  app.post("/api/cards/:cardId/recognition/objective", recognitionPageBudget, multipartTask(recognitionUpload.single("file")), async (req, res, next) => {
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      const card = await cardRepo.findById(cardId);
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }
      if (!req.file) {
        res.status(400).json({ message: "没有收到答题卡图片" });
        return;
      }
      // 安全：魔数校验，拒绝把任意文件交给原生识别器/预览端点。
      if (!await assertImageFile(req.file.path, res)) return;

      const pageNumber = parsePositiveNumber(req.body.page || req.query.page, 1);
      const dpi = parseRecognitionDpi(req.body.dpi || req.query.dpi);
      const debug = boolField(req.body.debug || req.query.debug);
      const debugDir = debug ? path.join(dataDir, "processed", "recognition-debug", cardId, String(Date.now())) : undefined;
      if (debugDir) {
        await mkdir(debugDir, { recursive: true });
      }

      const result = await recognizeObjectiveAnswers({
        identityMode: parseIdentityMode(req.body?.identityMode),
        imagePath: req.file.path,
        layoutPath: await prepareLayoutForCard(cardRepo, card),
        pageNumber,
        dpi,
        debugDir
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/cards/:cardId/recognition", recognitionPageBudget, multipartTask(recognitionUpload.single("file")), async (req, res, next) => {
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      const card = await cardRepo.findById(cardId);
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }
      if (req.body.cardVersion && req.body.cardVersion !== cardFingerprint(card)) {
        res.status(409).json({ message: "答题卡版本已变化，请重新识别后上传" });
        return;
      }
      if (!req.file) {
        res.status(400).json({ message: "没有收到答题卡图片" });
        return;
      }
      if (!await assertImageFile(req.file.path, res)) return;

      const pageNumber = parsePositiveNumber(req.body.page || req.query.page, 1);
      const dpi = parseRecognitionDpi(req.body.dpi || req.query.dpi);
      const debug = boolField(req.body.debug || req.query.debug);
      const debugDir = debug ? path.join(dataDir, "processed", "recognition-debug", cardId, String(Date.now())) : undefined;
      if (debugDir) {
        await mkdir(debugDir, { recursive: true });
      }

      const cropsDir = boolField(req.body.includeCrops) ? await createRecognitionCropTempDir(cardId) : undefined;
      try {
        const result = await recognizeAnswerCard({
          identityMode: parseIdentityMode(req.body?.identityMode),
          imagePath: req.file.path,
          layoutPath: await prepareLayoutForCard(cardRepo, card),
          pageNumber,
          dpi,
          debugDir,
          cropsDir
        });
        const cropImages = cropsDir ? await Promise.all(((result as CombinedRecognitionResult).blockCrops ?? []).map(async crop => ({
          ...crop, dataBase64: (await readFile(crop.path)).toString("base64")
        }))) : undefined;
        res.json({ ...result, ...(cropImages ? { cropImages } : {}) });
      } finally {
        // Only remove the scratch directory created for this inline response.
        if (cropsDir) await rm(cropsDir, { recursive: true, force: true }).catch(error => console.warn("[Recognition] crop temp cleanup failed", error));
      }
    } catch (error) {
      next(error);
    } finally {
      if (req.file?.path) await rm(req.file.path, { force: true }).catch(err => console.warn("[Recognition] upload temp cleanup failed", err));
    }
  });

  app.get("/api/cards/:cardId/grading/progress/:batchId", (req, res) => {
    const batchId = safeId(paramValue(req.params.batchId));

    // 安全（#22 / PR280 评审 P1）：batchId 由客户端自选，仅限制「单批次」可被
    // 换 ID 绕过，因此按调用者身份限流，单批次上限作为第二道闸。
    const streamOwner = req.user ? `user:${req.user.id}` : "anonymous";
    if ((gradingProgressStreamsByOwner.get(streamOwner) ?? 0) >= MAX_PROGRESS_STREAMS_PER_OWNER) {
      res.status(429).json({ message: "进度订阅过多，请稍后重试" });
      return;
    }
    const current = gradingProgressListeners.get(batchId);
    if (current && current.size >= MAX_PROGRESS_LISTENERS_PER_BATCH) {
      res.status(429).json({ message: "进度订阅过多，请稍后重试" });
      return;
    }

    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    // 立即下发响应头：首个进度事件到达前订阅端也应拿到已建立的流（否则 body 未写入前一直挂着）。
    res.flushHeaders?.();

    const handler = (event: GradingProgressEvent) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
      if (event.type === "done" || event.type === "error") {
        res.end();
      }
    };

    if (!gradingProgressListeners.has(batchId)) {
      gradingProgressListeners.set(batchId, new Set());
    }
    gradingProgressListeners.get(batchId)!.add(handler);
    gradingProgressStreamsByOwner.set(streamOwner, (gradingProgressStreamsByOwner.get(streamOwner) ?? 0) + 1);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      res.off("finish", cleanup);
      res.off("close", cleanup);
      if ((gradingProgressStreamsByOwner.get(streamOwner) ?? 0) > 0) {
        const remaining = gradingProgressStreamsByOwner.get(streamOwner)! - 1;
        if (remaining > 0) gradingProgressStreamsByOwner.set(streamOwner, remaining);
        else gradingProgressStreamsByOwner.delete(streamOwner);
      }
      const listeners = gradingProgressListeners.get(batchId);
      if (listeners) {
        listeners.delete(handler);
        if (listeners.size === 0) gradingProgressListeners.delete(batchId);
      }
    };
    res.once("finish", cleanup);
    res.once("close", cleanup);

    const snapshot = gradingProgressSnapshots.get(batchId);
    if (snapshot) handler(snapshot);
  });

  app.post("/api/cards/:cardId/grading/objective", recognitionBatchBudget, multipartTask(recognitionUpload.array("files")), async (req, res, next) => {
    let progressId = "";
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      progressId = safeId(fieldValue(req.body.progressId));
      const card = await cardRepo.findById(cardId);
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }

      const files = Array.isArray(req.files) ? req.files : [];
      files.forEach((f: any) => { try { (f as any).originalname = decodeMultipartFilename((f as any).originalname); } catch {} });
      if (files.length === 0) {
        res.status(400).json({ message: "没有收到答题卡图片" });
        return;
      }

      // Single-sided card: filter out back-side images
      const backSidePattern = /B\.(jpg|jpeg|png|bmp|tiff|tif)$/i;
      const gradingFiles = card.sided === "single"
        ? files.filter((f) => !backSidePattern.test((f as any).originalname))
        : files;
      for (const file of gradingFiles) {
        if (!await assertImageFile((file as Express.Multer.File).path, res)) return;
      }

      const pageNumber = parsePositiveNumber(req.body.page || req.query.page, 1);
      const dpi = parseRecognitionDpi(req.body.dpi || req.query.dpi);
      const currentLayoutPath = await prepareLayoutForCard(cardRepo, card);
      const confidenceThreshold = await resolveConfidenceThreshold(req);

      let finished = 0;
      if (progressId) {
        emitGradingProgress({ type: "start", batchId: progressId, finished, total: gradingFiles.length });
      }

      const rows = await mapWithConcurrency(gradingFiles, recognitionConcurrency(), async (file) => {
        try {
          const recognition = (await recognizeObjectiveAnswers({
            identityMode: parseIdentityMode(req.body?.identityMode),
            imagePath: file.path,
            layoutPath: currentLayoutPath,
            pageNumber,
            dpi
          })) as ObjectiveRecognitionResult;
          return {
            ...gradeObjectiveRecognition(card, file.originalname || path.basename(file.path), recognition, confidenceThreshold),
            previewUrl: gradingPreviewUrl(cardId, file.path),
            actualPath: file.path
          };
        } catch (error) {
          const recognition: ObjectiveRecognitionResult = {
            status: "failed",
            imagePath: file.path,
            pageNumber,
            message: error instanceof Error ? error.message : String(error),
            questions: []
          };
          return {
            ...gradeObjectiveRecognition(card, file.originalname || path.basename(file.path), recognition, confidenceThreshold),
            previewUrl: gradingPreviewUrl(cardId, file.path),
            actualPath: file.path
          };
        } finally {
          finished++;
          if (progressId) {
            emitGradingProgress({ type: "progress", batchId: progressId, finished, total: gradingFiles.length });
          }
        }
      });

      if (progressId) {
        emitGradingProgress({ type: "done", batchId: progressId, finished, total: gradingFiles.length });
      }

      const result: ObjectiveGradingBatchResult = {
        batchId: `batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        cardId,
        rows
      };
      res.json(result);
    } catch (error) {
      if (progressId) {
        const snapshot = gradingProgressSnapshots.get(progressId);
        emitGradingProgress({
          type: "error",
          batchId: progressId,
          finished: snapshot?.finished ?? 0,
          total: snapshot?.total ?? 0
        });
      }
      next(error);
    }
  });

  app.post("/api/cards/:cardId/grading", recognitionBatchBudget, multipartTask(recognitionUpload.array("files")), async (req, res, next) => {
    let progressId = "";
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      progressId = safeId(fieldValue(req.body.progressId));
      const card = await cardRepo.findById(cardId);
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }

      const files = Array.isArray(req.files) ? req.files : [];
      files.forEach((f: any) => { try { (f as any).originalname = decodeMultipartFilename((f as any).originalname); } catch {} });
      if (files.length === 0) {
        res.status(400).json({ message: "没有收到答题卡图片" });
        return;
      }

      // Single-sided card: filter out back-side images
      const backSidePattern = /B\.(jpg|jpeg|png|bmp|tiff|tif)$/i;
      const gradingFiles = card.sided === "single"
        ? files.filter((f) => !backSidePattern.test((f as any).originalname))
        : files;
      for (const file of gradingFiles) {
        if (!await assertImageFile((file as Express.Multer.File).path, res)) return;
      }

      const pageNumber = parsePositiveNumber(req.body.page || req.query.page, 1);
      const dpi = parseRecognitionDpi(req.body.dpi || req.query.dpi);
      const currentLayoutPath = await prepareLayoutForCard(cardRepo, card);
      const confidenceThreshold = await resolveConfidenceThreshold(req);

      const examIdParam = fieldValue(req.body.examId);
      // 安全（云端安全检查 #05/#10）：判分上传会把成绩写入 examId，并可能按管理员策略从已公布状态撤回，
      // 因此在做任何识别/落库前先校验考试范围，且目标考试必须关联当前答题卡。
      if (examIdParam) {
        const targetExamId = Number(examIdParam);
        if (!Number.isInteger(targetExamId) || targetExamId <= 0) {
          res.status(400).json({ message: "无效的考试 ID" });
          return;
        }
        if (!await validateExamIdsAccess(req, res, [targetExamId])) return;
        // 可见性 ≠ 写权限：管理员在权限矩阵里显式 can_grade=0 时必须拦住判分入库
        // （validateExamIdsAccess 只查 getVisibleExamIds，矩阵禁止行拦不住写）。
        // 整卷上传会写入本场考试全部客观题与主观题成绩，并可能按管理员策略撤回已公布状态，因此只接受
        // 「不限题块」的授权：仅有单题块授权（block_id 非空）的教师走题块级网阅接口，
        // 不得借整卷接口覆盖其它题块；管理员/学年主任等特权阅卷人不受遗留矩阵行影响。
        if (req.user && !await isTeacherPermittedForWholeExam(req.user, targetExamId, "can_grade")) {
          res.status(403).json({ message: "权限不足：该考试未授予整卷判分入库权限" });
          return;
        }
        const targetExam = await getMysqlDb().get<{ card_id: string | null }>(
          "SELECT card_id FROM exams WHERE id = ?",
          targetExamId
        );
        if (!targetExam) {
          res.status(404).json({ message: "考试不存在" });
          return;
        }
        // 必须严格相等：card_id 为 NULL 的考试（答题卡被删除时经 unlinkExams 产生）
        // 不得用 URL 中的任意答题卡写入成绩与逐题行。
        if (targetExam.card_id !== cardId) {
          res.status(400).json({ message: "考试未关联该答题卡，成绩未入库" });
          return;
        }
      }

      let finished = 0;
      if (progressId) {
        emitGradingProgress({ type: "start", batchId: progressId, finished, total: gradingFiles.length });
      }

      const layoutPageCount = buildLayout(card).pages.length;
      const rows = await mapWithConcurrency(gradingFiles, recognitionConcurrency(), async (file, fileIndex) => {
        const expectedPage = req.body.pageOrder === "sequential"
          ? fileIndex % layoutPageCount + 1 : pageNumber;
        try {
          const cropsDir = await createRecognitionCropTempDir(cardId);
          const recognition = (await recognizeAnswerCard({
            identityMode: parseIdentityMode(req.body?.identityMode),
            imagePath: file.path,
            layoutPath: currentLayoutPath,
            pageNumber: expectedPage,
            dpi,
            cropsDir
          })) as CombinedRecognitionResult;
          recognition.subjectiveQuestions = recognition.subjectiveQuestions ?? [];
          // 缓存只为上传省一次识别。写盘失败不能把已经判出来的成绩改成失败卷。
          let uploadPayloadUrl: string | undefined;
          if (boolField(req.body.prepareUpload)) {
            try {
              uploadPayloadUrl = await storeImportUploadPayload(cardId, cardFingerprint(card), file.path, recognition);
            } catch (cacheError) {
              console.warn("[grading] 导入识别缓存未写入，上传时将重新识别:", cacheError);
            }
          }
          return {
            ...gradeCombinedRecognition(card, file.originalname || path.basename(file.path), recognition, confidenceThreshold),
            inputIndex: files.indexOf(file),
            uploadPayloadUrl,
            previewUrl: gradingPreviewUrl(cardId, file.path),
            actualPath: file.path
          };
        } catch (error) {
          const recognition: CombinedRecognitionResult = {
            status: "failed",
            imagePath: file.path,
            pageNumber: expectedPage,
            message: error instanceof Error ? error.message : String(error),
            questions: [],
            subjectiveQuestions: []
          };
          return {
            ...gradeCombinedRecognition(card, file.originalname || path.basename(file.path), recognition, confidenceThreshold),
            inputIndex: files.indexOf(file),
            previewUrl: gradingPreviewUrl(cardId, file.path),
            actualPath: file.path
          };
        } finally {
          finished++;
          if (progressId) {
            emitGradingProgress({ type: "progress", batchId: progressId, finished, total: gradingFiles.length });
          }
        }
      });

      if (progressId) {
        emitGradingProgress({ type: "done", batchId: progressId, finished, total: gradingFiles.length });
      }

      let persistence: GradingPersistenceResult | undefined;
      if (examIdParam) {
        persistence = await persistGradingResults(examIdParam, rows, req.user?.id);
      }

      const result: CombinedGradingBatchResult = {
        batchId: `batch_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        cardId,
        cardVersion: cardFingerprint(card),
        rows,
        ...(persistence ? { persistence } : {})
      };
      const responseStatus = persistence?.status === "partial" ? 207 : persistence?.status === "error" ? 422 : 200;
      res.status(responseStatus).json(result);
    } catch (error) {
      if (progressId) {
        const snapshot = gradingProgressSnapshots.get(progressId);
        emitGradingProgress({
          type: "error",
          batchId: progressId,
          finished: snapshot?.finished ?? 0,
          total: snapshot?.total ?? 0
        });
      }
      next(error);
    }
  });

  app.get("/api/cards/:cardId/grading/upload-payload/:fileName", async (req, res, next) => {
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      // 身份、考试范围仍按原口径拒绝。只有「能看这张卡、但题块不够读整页缓存」按未命中，
      // 让上传退回本机整页识别；整卷原图预览继续走下面的 403。
      if (!await enforceScannerCardScope(req, res, cardId)) return;
      if (scanPageScopeOf(res)?.restricted) {
        res.status(404).json({ message: "导入识别缓存已失效" });
        return;
      }
      const card = await cardRepo.findById(cardId);
      const payload = card && await readImportUploadPayload(cardId, paramValue(req.params.fileName), cardFingerprint(card));
      res.setHeader("Cache-Control", "no-store");
      if (!payload) { res.status(404).json({ message: "导入识别缓存已失效" }); return; }
      res.json(payload);
    } catch (error) { next(error); }
  });

  app.get("/api/cards/:cardId/grading/preview/:fileName", async (req, res, next) => {
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      const fileName = path.basename(paramValue(req.params.fileName));
      // 安全（PR #312 评审 B1）：这条路由与扫描端的
      // `GET /api/scanner/grading-image/:cardId/:fileName` 读的是**同一个物理目录**
      // （`recognition/uploads/<cardId>/`），而 CR3 的整卷原图收口只挂在扫描端那一侧：
      // 只有部分题块权限的教师走 scanner 路径拿不到整卷原图，换成 cards 路径就拿到了。
      // 同一条媒体白名单（`mediaAllowlist`）还允许它在 URL 里带令牌，等于给同级路由留了后门。
      // 现在两边共用 `enforceScannerCardScope`，整卷原图一律按「整份答题卡的阅卷权限」收口；
      // 校验放在扩展名判断之前，避免越权者用 403/404 的差别探测文件名与类型。
      const allowed = await enforceScannerCardScope(req, res, cardId, { wholePaperRead: true });
      if (!allowed) return;
      const ext = path.extname(fileName).toLowerCase();
      // 安全：只按图片类型提供内容，历史遗留的非图片上传文件不得按 HTML 同源执行。
      if (!isImageExtension(ext)) {
        res.status(404).json({ message: "答题卡图片不存在" });
        return;
      }
      const targetPath = path.join(dataDir, "recognition", "uploads", cardId, fileName);
      if (!existsSync(targetPath)) {
        res.status(404).json({ message: "答题卡图片不存在" });
        return;
      }
      res.type(ext).sendFile(targetPath);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/answer-block-crops/:cropId/image", async (req, res, next) => {
    try {
      const cropId = safeId(paramValue(req.params.cropId));
      const cropRow = await getMysqlDb().get(
        "SELECT image_path, student_id, exam_id, block_id, status, review_round, claimed_by FROM answer_block_crops WHERE id = ?",
        cropId
      ) as {
        image_path: string;
        student_id: number | null;
        exam_id: number | null;
        block_id: string | null;
        status: string | null;
        review_round: number | null;
        claimed_by: number | null;
      } | undefined;
      const targetPath = cropRow?.image_path ?? await getAnswerBlockCropFile(cropId);
      if (!cropRow || !targetPath || !existsSync(targetPath)) {
        res.status(404).json({ message: "作答切块图片不存在" });
        return;
      }
      if (
        enforceAuth &&
        req.user &&
        roleHasPermission(req.user.role_id, PERMISSIONS.SCORE_READ) &&
        !roleHasPermission(req.user.role_id, PERMISSIONS.GRADE_READ) &&
        cropRow.student_id !== req.user.id
      ) {
        res.status(403).json({ message: "权限不足" });
        return;
      }
      // PR #312 CR6：切块 ID 是 UUID 也不是授权。此前只有 cropGate 的权限位，
      // 任何拿到 grade:read 的教师都能按 cropId 读别场考试、别人题块的原图。
      if (enforceAuth && req.user && req.user.role_name === "teacher") {
        const examId = Number(cropRow.exam_id);
        if (!examId) {
          res.status(403).json({ message: "权限不足" });
          return;
        }
        if (await isExamSoftDeleted(examId)) {
          res.status(404).json({ message: "作答切块图片不存在" });
          return;
        }
        const visibleIds = await getVisibleExamIds(req.user);
        if (visibleIds !== null && !visibleIds.includes(examId)) {
          res.status(403).json({ message: "权限不足：无权访问此考试" });
          return;
        }
        const blockId = String(cropRow.block_id ?? "");
        const essay = cropRow.student_id == null ? undefined :
          (await loadEssayReviews(getMysqlDb(), examId, blockId, cropRow.student_id)).get(cropId);
        const sharedAnswer = essay && !essay.issue && essay.images.some(p => p.id === cropId) ? essay : undefined;
        const reviewState = sharedAnswer?.unit ?? cropRow;
        const arbitrating = (sharedAnswer?.hasDisputedUnit ?? (cropRow.status === "disputed")) &&
          (await getBlockConfig(examId, blockId, "answer", 0)).arbitratorId === req.user.id;
        if (!arbitrating && blockId && !(await canGradeBlock(req.user, examId, blockId))) {
          res.status(403).json({ message: "权限不足：你未被分配批改该题块" });
          return;
        }
        // 逐生分配下仍按可阅范围收敛图片：未开评的切片外卷子读不到原图；
        // 一旦离开首评队列（待二评/争议/已评完）本块教师都可回看，与领取/清单同一谓词
        const assignedIds = await getAssignedStudentIdSet(examId, blockId, Number(req.user.id));
        if (!arbitrating && !isClaimableForAssignedSet(
          {
            studentId: cropRow.student_id,
            status: reviewState.status,
            reviewRound: reviewState.review_round,
          },
          assignedIds
        ) && reviewState.claimed_by !== req.user.id && !sharedAnswer?.pendingReviewers.has(req.user.id)) {
          res.status(403).json({ message: "权限不足：该切块不在你的阅卷范围内" });
          return;
        }
      }
      res.setHeader("Content-Type", "image/png");
      res.sendFile(targetPath);
    } catch (error) {
      next(error);
    }
  });


  app.post(
    "/api/cards/:cardId/assets",
    answerCardDataOperation(refreshAuthenticatedUser,
    cardGate,

    receiveCardAssetUpload,
    async (req, res, next) => {
      try {
        const cardId = safeId(paramValue(req.params.cardId));
        const card = await cardRepo.findById(cardId);
        if (!card) {
          // Multer 在查库前就按 cardId 建目录并落盘；答题卡不存在（或等待数据锁期间被恢复移除）
          // 时必须回收这份无主文件，否则会残留并被打进后续备份。
          if (req.file?.path) {
            const assetDir = path.dirname(req.file.path);
            try {
              await rm(req.file.path, { force: true });
            } catch (err) {
              console.warn("[card-assets] 清理无效答题卡的上传文件失败:", err);
            }
            // 答题卡不存在时该目录下不会有可引用的资源；只清理 cardId 子目录，不能动 assetsDir 本身。
            if (path.resolve(assetDir) !== path.resolve(assetsDir)) {
              try {
                await rm(assetDir, { recursive: true, force: true });
              } catch (err) {
                console.warn("[card-assets] 清理无效答题卡的资源目录失败:", err);
              }
            }
          }
          res.status(404).json({ message: "答题卡不存在" });
          return;
        }
        if (!req.file) {
          res.status(400).json({ message: "没有收到图片文件" });
          return;
        }
        if (!await assertImageFile(req.file.path, res)) return;
        res.status(201).json({
          assetId: req.file.filename,
          originalName: decodeMultipartFilename(req.file.originalname),
          url: `/api/assets/${cardId}/${req.file.filename}`
        });
      } catch (error) {
        next(error);
      }
    }),
  );

  app.get("/api/cards/:cardId/pdf", async (req, res, next) => {
    try {
      const card = await cardRepo.findById(safeId(paramValue(req.params.cardId)));
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }

      // 安全 R45：把这次导出绑到「调用方认为已经保存好」的那一版。闸门必须在 createPdf 之前判定——
      // 否则自动保存竞态会让老师打印到旧版式的纸，而阅卷用的是新版式的坐标。
      const currentRevision = Number(card.revision ?? 0);
      res.setHeader("X-Card-Revision", String(currentRevision));
      const revisionGate = resolvePdfRevisionGate(currentRevision, req.query.v);
      if (revisionGate.decision === "invalid") {
        res.status(400).json({ code: CARD_REVISION_INVALID, message: pdfRevisionInvalidMessage(revisionGate.raw) });
        return;
      }
      if (revisionGate.decision === "mismatch") {
        res.status(409).json({
          code: CARD_REVISION_MISMATCH,
          message: pdfRevisionMismatchMessage(revisionGate.requested, revisionGate.current),
          requestedRevision: revisionGate.requested,
          currentRevision: revisionGate.current
        });
        return;
      }

      const doc = createPdf(card);
      const filename = encodeURIComponent(`${card.title || card.id}.pdf`);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${filename}`);
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      doc.pipe(res);
      doc.end();
    } catch (error) {
      next(error);
    }
  });

  // ── 答题卡导出/导入/删除 ──────────────────────────────

  // DELETE: 删除答题卡
  app.delete("/api/cards/:cardId", answerCardDataOperation(refreshAuthenticatedUser, recheckWritePermission(PERMISSIONS.GRADE_WRITE), async (req, res, next) => {
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      const card = await cardRepo.findById(cardId);
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }
      // 检查是否被考试引用
      const examRepo = new ExamRepository();
      const exams = await examRepo.listExams();
      const referenced = exams.filter((e: any) => e.card_id === cardId);
      // 安全 R06：删除答题卡本身是设计器操作，但 `unlinkExams` / `deleteReferencedExams`
      // 两个分支实际改的是**别人的考试**。这里按「与考试有组织归属关系」过滤
      // （管理员/学年主任/本人创建/该班班主任或任课教师），越权引用既不被改写也不被点名。
      const manageable: number[] = [];
      for (const e of referenced as Array<{ id: number }>) {
        // 未开启强制鉴权（单机设计器，无身份）→ 不收敛；与 `requirePermissionCompat` 同口径
        if (!req.user || await hasExamOrganizationAffinity(req.user, Number(e.id))) manageable.push(Number(e.id));
      }
      const visibleNames = (referenced as Array<{ id: number; name: string }>)
        .filter((e) => manageable.includes(Number(e.id)))
        .map((e) => e.name);
      const body = (req.body ?? {}) as Record<string, unknown>;
      // 批量删除入口先做只读预检：把「哪些考试会被解绑」一次摆给老师确认，
      // 不再把 unlinkExams 当预检参数直接删卡。
      if (requestFlag(body.preflight)) {
        res.json({
          ok: true,
          preflight: true,
          referencedExamCount: referenced.length,
          referencedExamNames: visibleNames,
          manageableExamCount: manageable.length,
          outOfScopeExamCount: referenced.length - manageable.length
        });
        return;
      }
      if (referenced.length > 0) {
        const unlinkExams = requestFlag(body.unlinkExams);
        const deleteReferencedExams = requestFlag(body.deleteReferencedExams);
        if (!unlinkExams && !deleteReferencedExams) {
          res.status(409).json({
            message: `无法直接删除答题卡：已被 ${referenced.length} 个考试引用`,
            referencedExamCount: referenced.length,
            referencedExamNames: visibleNames
          });
          return;
        }
        if (manageable.length !== referenced.length) {
          res.status(403).json({
            ok: false,
            code: "EXAM_OUT_OF_SCOPE",
            message: `无法删除答题卡：其关联考试中有 ${referenced.length - manageable.length} 场不属于你的任教/创建范围，请先由该范围的责任教师处理`,
            outOfScopeExamCount: referenced.length - manageable.length
          });
          return;
        }
        const db = getMysqlDb();
        if (deleteReferencedExams) {
          await deleteExamRows(db, referenced.map((e: any) => Number(e.id)));
          for (const e of referenced as Array<{ id: number }>) {
            await recordLifecycleEvent({ entityType: "exam", entityId: e.id, action: "delete", actorId: req.user?.id });
          }
        } else {
          // 只解绑已确认在范围内的考试，避免 `card_id = ?` 的全表 UPDATE 波及范围外考试
          await db.run(
            `UPDATE exams SET card_id = NULL, updated_at = CURRENT_TIMESTAMP WHERE card_id = ? AND id IN (${manageable.map(() => "?").join(",")})`,
            cardId, ...manageable
          );
        }
        // 解绑/删除关联考试后满分依据失效，清掉这些考试的分析缓存（评审 P1）
        for (const e of referenced as Array<{ id: number }>) analysisCache.invalidateExam(Number(e.id));
        await cardRepo.deleteCard(cardId);
        await recordLifecycleEvent({ entityType: "answer_card", entityId: cardId, action: "delete", actorId: req.user?.id });
        await deleteCardFiles(cardId);
        res.json({
          ok: true,
          deleted: true,
          unlinkedExamCount: deleteReferencedExams ? 0 : referenced.length,
          deletedExamCount: deleteReferencedExams ? referenced.length : 0,
          referencedExamCount: referenced.length,
          referencedExamNames: visibleNames
        });
        return;
      }
      // 删除 SQLite 记录（外键 CASCADE 自动删子表）
      const deleted = await cardRepo.deleteCard(cardId);
      // 删除 JSON 文件
      await deleteCardFiles(cardId);
      res.json({
        ok: true,
        deleted,
        referencedExamCount: referenced.length,
        referencedExamNames: visibleNames
      });
    } catch (error) {
      next(error);
    }
  }));

  // GET: 导出答题卡（含答案 + assets base64）
  app.get("/api/cards/:cardId/export", async (req, res, next) => {
    try {
      const cardId = safeId(paramValue(req.params.cardId));
      const card = await cardRepo.findById(cardId);
      if (!card) {
        res.status(404).json({ message: "答题卡不存在" });
        return;
      }
      const layout = buildLayout(card);
      // 收集 assets base64
      const assetsMap: Record<string, string> = {};
      const failedAssets: string[] = [];
      const assetsPath = cardAssetsDir(cardId);
      if (existsSync(assetsPath)) {
        const { readdir } = await import("node:fs/promises");
        const files = await readdir(assetsPath);
        for (const file of files) {
          try {
            const data = await readFile(path.join(assetsPath, file));
            assetsMap[file] = data.toString("base64");
          } catch (err) {
            console.warn(`[Export Card] 读取资源失败 ${file}:`, err);
            failedAssets.push(file);
          }
        }
      }
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename*=UTF-8''${encodeURIComponent(card.title || cardId)}.projectx-card.json`
      );
      res.json({
        format: "projectx-card",
        version: 1,
        exportedAt: new Date().toISOString(),
        card,
        layout,
        assets: assetsMap,
        ...(failedAssets.length > 0 ? { warnings: { failedAssets } } : {})
      });
    } catch (error) {
      next(error);
    }
  });

  // POST: 导入答题卡
  app.post("/api/cards/import", answerCardDataOperation(refreshAuthenticatedUser, recheckWritePermission(PERMISSIONS.GRADE_WRITE), async (req, res, next) => {
    try {
      const imported = req.body as {
        format?: string; version?: number;
        card?: AnswerCard; layout?: unknown; assets?: Record<string, string>;
        overrideTitle?: string; overrideSubject?: string; overrideSubjectLabel?: string; overrideExamDate?: string;
        examAction?: "none" | "create" | "link"; examName?: string; linkExamId?: number;
      };
      if (!imported || imported.format !== "projectx-card" || imported.version !== 1) {
        res.status(400).json({ message: "不支持的文件格式，请使用 .projectx-card.json 导出文件" });
        return;
      }
      if (!imported.card) {
        res.status(400).json({ message: "文件中缺少答题卡数据" });
        return;
      }
      // 资源条数在落库前判定：超预算时直接拒收，不能先建卡再报错留下半成品。
      const importedAssetCount = imported.assets ? Object.keys(imported.assets).length : 0;
      if (importedAssetCount > MAX_CARD_ASSETS_PER_IMPORT) {
        res.status(413).json({
          message: `导入文件包含 ${importedAssetCount} 个资源，超过单次导入上限 ${MAX_CARD_ASSETS_PER_IMPORT} 个（${describeCardAssetLimits()}）`
        });
        return;
      }
      // Apply overrides from import modal (deep clone to avoid reference issues)
      const card = JSON.parse(JSON.stringify(imported.card)) as AnswerCard;
      if (imported.overrideTitle) card.title = imported.overrideTitle;
      if (imported.overrideSubject != null) card.subject = imported.overrideSubject;
      if (imported.overrideSubjectLabel != null) card.subjectLabel = imported.overrideSubjectLabel;
      if (imported.overrideExamDate) card.examDate = imported.overrideExamDate;

      // Validate exam date
      const importedExamDate = fieldValue(card.examDate).trim();
      if (importedExamDate && !isValidExamDate(importedExamDate)) {
        res.status(400).json({ message: `导入文件中的考试时间需为 ${MIN_EXAM_YEAR}-${MAX_EXAM_YEAR} 范围内的有效日期（YYYY-MM-DD）` });
        return;
      }

      // Sanitize null numeric values in blocks to avoid C++ JSON parse errors
      if (card.bodyBlocks) {
        for (const block of card.bodyBlocks) {
          if (block.type === "subjective" && Array.isArray((block as any).questions)) {
            for (const q of (block as any).questions) {
              if (q.score == null) q.score = 0;
              if (q.minHeightMm == null) q.minHeightMm = 68;
              if (q.maxScore == null) q.maxScore = 0;
            }
          }
          if (block.type === "objective") {
            if ((block as any).scorePerQuestion == null) (block as any).scorePerQuestion = 0;
            if (Array.isArray((block as any).questions)) {
              for (const q of (block as any).questions) {
                if (q.score == null) q.score = 0;
              }
            }
          }
        }
      }

      // Regenerate block IDs to avoid UNIQUE constraint conflicts
      const { randomUUID } = await import("node:crypto");
      const idMap = new Map<string, string>();
      if (card.bodyBlocks) {
        for (const block of card.bodyBlocks) {
          const oldId = block.id;
          const newBlockId = randomUUID();
          idMap.set(oldId, newBlockId);
          block.id = newBlockId;
          // Regenerate sub-question IDs
          if (block.type === "subjective" && Array.isArray((block as any).questions)) {
            for (const q of (block as any).questions) {
              const oldQid = q.id;
              const newQid = randomUUID();
              idMap.set(oldQid, newQid);
              q.id = newQid;
            }
          }
        }
      }

      // Check for duplicate title
      const existingCard = await cardRepo.findByTitle(card.title);
      if (existingCard && existingCard.id !== card.id) {
        res.status(409).json({ message: `已存在同名答题卡「${card.title}」（ID: ${existingCard.id}），请修改名称后重试` });
        return;
      }

      const subject = card.subject ?? "";
      let newId = generateCardId(subject || "imported");
      let retry = 0;
      const idConflict = await cardRepo.findById(imported.card.id ?? "");
      const conflictMsg = idConflict ? `原卡片ID ${imported.card.id} 已存在，已分配新ID ${newId}` : "";
      while (await cardRepo.findById(newId) && retry < 100) {
        newId = generateCardId((subject || "imported") + "_" + String(retry++));
      }
      card.id = newId;
      card.updatedAt = new Date().toISOString();
      const saved = await saveCardWithLayout(cardRepo, card, req.user?.id);

      // 导入 assets
      // 安全（R05）：导入走 JSON body，不经过 multer——原先只看文件名字符集，
      // 于是 `.html` + 任意字节可以落成一张「插图」，再由资源端点按 text/html 同源返回。
      // 现在与图片上传入口共用同一套判定：扩展名白名单 + 解码字节魔数一致 + 三道容量闸。
      const failedImports: string[] = [];
      const rejectedAssets: Array<{ name: string; reason: string }> = [];
      if (imported.assets && importedAssetCount > 0) {
        const entries = Object.entries(imported.assets);
        const assetsPath = cardAssetsDir(newId);
        await mkdir(assetsPath, { recursive: true });
        let importedBytesTotal = 0;
        for (const [filename, base64] of entries) {
          const safeFilename = path.basename(filename);
          try {
            const buffer = Buffer.from(typeof base64 === "string" ? base64 : "", "base64");
            if (buffer.length === 0) throw new Error("空数据");
            if (buffer.length > MAX_CARD_ASSET_BYTES) {
              rejectedAssets.push({
                name: safeFilename,
                reason: `单图 ${Math.round(buffer.length / 1024 / 1024)}MiB 超过上限 ${Math.round(MAX_CARD_ASSET_BYTES / 1024 / 1024)}MiB`
              });
              continue;
            }
            const reason = rejectReasonForImportedAsset(safeFilename, buffer);
            if (reason) {
              rejectedAssets.push({ name: safeFilename, reason });
              continue;
            }
            if (importedBytesTotal + buffer.length > MAX_CARD_ASSETS_TOTAL_BYTES) {
              rejectedAssets.push({ name: safeFilename, reason: "导入资源累计体积超预算" });
              continue;
            }
            await writeFile(path.join(assetsPath, safeFilename), buffer);
            importedBytesTotal += buffer.length;
          } catch (err) {
            console.warn(`[Import Card] 写入资源失败 ${safeFilename}:`, err);
            failedImports.push(safeFilename);
          }
        }
      }
      if (rejectedAssets.length > 0) {
        console.warn(
          `[Import Card] 已拒绝 ${rejectedAssets.length} 个不合规资源（卡 ${newId}）：` +
          rejectedAssets.slice(0, 5).map((r) => `${r.name}=${r.reason}`).join("；")
        );
      }

      // Handle exam action
      let createdExamId: number | undefined;
      let duplicateExamName: string | undefined;
      if (imported.examAction === "create") {
        const examRepo = new ExamRepository();
        const examName = imported.examName || saved.title;
        const existingExam = await examRepo.findExamByName(examName);
        if (existingExam) {
          duplicateExamName = examName;
        } else {
          const exam = await examRepo.createExam({
            name: examName,
            card_id: newId,
            subject: saved.subjectLabel || saved.subject || undefined,
            created_by: req.user?.id ?? undefined
          });
          createdExamId = exam.id;
        }
      } else if (imported.examAction === "link" && imported.linkExamId) {
        // 安全 R06：`link` 会改写目标考试的 `card_id`，即换掉那场考试的判分依据。
        // 此前对目标毫无校验：任何持 `card:write` 者可把**别人的考试**指向这张卡。
        if (req.user && !(await hasExamOrganizationAffinity(req.user, Number(imported.linkExamId)))) {
          res.status(403).json({
            ok: false,
            code: "EXAM_OUT_OF_SCOPE",
            message: "无权关联该考试：它不由你创建，也不在你的任教/班主任范围内"
          });
          return;
        }
        const { getMysqlDb } = await import("../../../server/db");
        const db = getMysqlDb();
        await db.run("UPDATE exams SET card_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          newId, imported.linkExamId);
      }

      res.status(201).json({
        ...toCardSummary({ id: saved.id, title: saved.title, updatedAt: saved.updatedAt }),
        createdExamId,
        duplicateExamName: duplicateExamName || undefined,
        idConflictMsg: conflictMsg || undefined,
        ...(failedImports.length > 0 || rejectedAssets.length > 0
          ? { warnings: { failedImports, ...(rejectedAssets.length > 0 ? { rejectedAssets } : {}) } }
          : {})
      });
    } catch (error) {
      next(error);
    }
  }));

  // ── Score editing: mounted before exam routes to match
  //     /api/exams/:examId/student/:studentId/scores before /api/exams/:examId
  app.use("/api/exams", scannerPendingRoutes);
  app.use("/api/exams", scoreEditingRoutes);

  // ── Exam API ──────────────────────────────────────────

  app.get("/api/exams", async (req, res, next) => {
    try {
      const examRepo = new ExamRepository();
      const { grade_id, subject, academic_year, selection } = req.query as Record<string, string>;

      // 数据范围过滤
      const visibleIds = await getVisibleExamIds(req.user);
      const scopeFilter = visibleIds !== null ? { examIds: visibleIds } : {};

      if (selection === "1") {
        // 如果可见列表为空且非 null，直接返回空数组
        if (visibleIds !== null && visibleIds.length === 0) {
          res.json([]);
          return;
        }
        const exams = await examRepo.listExamsForSelection({
          grade_id: grade_id ? Number(grade_id) : undefined,
          subject: subject || undefined,
          academic_year: academic_year || undefined,
          ...scopeFilter
        });
        res.json(exams);
        return;
      }

      // 如果可见列表为空且非 null，直接返回空数组
      if (visibleIds !== null && visibleIds.length === 0) {
        res.json([]);
        return;
      }
      const exams = await examRepo.listExams({
        grade_id: grade_id ? Number(grade_id) : undefined,
        subject: subject || undefined,
        ...scopeFilter
      });
      res.json(exams);
    } catch (error) {
      next(error);
    }
  });

  // 学年/科目列表（考试选择页用）
  app.get("/api/exams/filters", async (_req, res, next) => {
    try {
      const examRepo = new ExamRepository();
      res.json({
        academicYears: await examRepo.getAcademicYears(),
        subjects: await examRepo.getSubjects()
      });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/exams", validateBody(CreateExamSchema), async (req, res, next) => {
    try {
      const { name, cardId, gradeId, classId, subject, mode, retentionPolicyId } = req.body as Record<string, unknown>;
      if (!name || !cardId) {
        res.status(400).json({ message: "缺少 name 或 cardId" });
        return;
      }
      // 评审 P1-2：创建考试必须确定应考范围（年级或班级至少其一），用于组织考试和限制录入学生范围
      // （此前 UI 创建的无范围考试会退化为「仅校验非空」，导致部分成绩可公布）。
      if (!gradeId && !classId) {
        res.status(400).json({
          code: "SCOPE_REQUIRED",
          message: "【完整性校验】创建考试必须指定应考范围（年级或班级至少其一），用于确定考试归属与录入学生范围"
        });
        return;
      }
      // 评审 P1：显式指定保留策略（含 null 解绑）是数据生命周期管理——绑定即挂上
      // 自动归档/删除，与 PATCH /api/exams/:examId 的语义一致，仅管理员可操作。
      // 教师不传该字段走按类型默认分配（quiz→周测策略），不受影响。
      let retentionPolicyIdValue: number | null | undefined;
      if (retentionPolicyId !== undefined) {
        if (req.user?.role_name !== "admin") {
          res.status(403).json({ message: "权限不足：仅管理员可指定数据保留策略" });
          return;
        }
        if (retentionPolicyId !== null) {
          const pid = Number(retentionPolicyId);
          if (!Number.isInteger(pid) || pid <= 0) {
            res.status(400).json({ message: "无效的保留策略 ID" });
            return;
          }
          const policy = await getMysqlDb().get("SELECT id FROM data_retention_policies WHERE id = ?", pid);
          if (!policy) {
            res.status(400).json({ message: "保留策略不存在" });
            return;
          }
          retentionPolicyIdValue = pid;
        } else {
          retentionPolicyIdValue = null;
        }
      }
      const examRepo = new ExamRepository();
      const existing = await examRepo.findExamByName(String(name));
      if (existing) {
        res.status(409).json({ message: `已存在同名考试「${name}」（ID: ${existing.id}），请修改名称后重试` });
        return;
      }
      // Issue #302：未显式传学科时从所选答题卡继承（考试学科用中文名，与识别/分析侧一致）
      let examSubject = subject ? String(subject) : undefined;
      if (!examSubject) {
        const card = await getMysqlDb().get<{ subject_label: string | null; subject: string | null }>(
          "SELECT subject, subject_label FROM answer_cards WHERE id = ?", String(cardId)
        );
        examSubject = card?.subject_label || card?.subject || undefined;
      }
      // 安全（R18）：`getVisibleExamIds` 把「本人创建的考试」计入可见范围，因此教师指定任意
      // grade_id / class_id 等于自行开通那个组织的名单与成绩可见性。建考的目标组织必须落在
      // 调用者真正任教（或担任班主任）的班级/年级内；管理员与学年主任不受此约束。
      if (!(await canManageExamOrganization(req.user, {
        gradeId: gradeId ? Number(gradeId) : null,
        classId: classId ? Number(classId) : null,
        subject: examSubject ?? null
      }))) {
        res.status(403).json({
          message: "权限不足：只能在本人任教（或担任班主任）的班级/年级创建考试，如需跨组织建考请联系管理员",
          code: "ORG_OUT_OF_SCOPE"
        });
        return;
      }
      const exam = await examRepo.createExam({
        name: String(name),
        card_id: String(cardId),
        grade_id: gradeId ? Number(gradeId) : undefined,
        class_id: classId ? Number(classId) : undefined,
        subject: examSubject,
        exam_mode: mode === "formal" ? "formal" : "quiz",
        retention_policy_id: retentionPolicyIdValue,
        created_by: req.user?.id
      });
      await recordLifecycleEvent({ entityType: "exam", entityId: exam.id, action: "create", actorId: req.user?.id });
      res.status(201).json(exam);
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/exams/:examId/assigned-formula", requireExamAccess, async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      if (!Number.isInteger(examId) || examId <= 0) {
        res.status(400).json({ message: "examId 必须为正整数" });
        return;
      }

      const examRepo = new ExamRepository();
      const exam = await examRepo.findExamById(examId);
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }

      const assignedScoreService = new AssignedScoreService();
      res.json({
        formula: await assignedScoreService.getFormula(examId),
        customFormulaDisabled: true,
        isAssignedSubject: AssignedScoreService.isAssignedSubject(exam.subject ?? ""),
        presets: AssignedScoreService.getFormulaPresets()
      });
    } catch (error) {
      next(error);
    }
  });

  // 安全（R09）：赋分公式变更可在 recalculate=true 时重算全场 assigned_score，
  // 属于整卷写操作，与逐题改分同门禁（grade:write + 整卷写授权 / 组织归属）。
  app.put(
    "/api/exams/:examId/assigned-formula",
    requireExamAccess,
    requirePermissionCompat(PERMISSIONS.GRADE_WRITE),
    requireWholeExamGradingAccess,
    validateBody(UpdateAssignedFormulaSchema),
    async (req, res, next) => {
      try {
        const examId = Number(req.params.examId);
        if (!Number.isInteger(examId) || examId <= 0) {
          res.status(400).json({ message: "examId 必须为正整数" });
          return;
        }

        const examRepo = new ExamRepository();
        if (!(await examRepo.findExamById(examId))) {
          res.status(404).json({ message: "考试不存在" });
          return;
        }

        const { formula, recalculate } = req.body as {
          formula: AssignedFormula | null;
          recalculate: boolean;
        };
        const assignedScoreService = new AssignedScoreService();

        if (formula?.type === "custom") {
          res.status(422).json({
            code: "CUSTOM_FORMULA_DISABLED",
            message: "自定义赋分表达式已因安全原因停用，请改用比例或线性公式"
          });
          return;
        }

        const db = getMysqlDb();
        if (!formula?.enabled) {
          // 评审 P1：禁用赋分会清空全场合计赋分（成绩变更）→ 同一事务内按管理员策略处理公布状态
          await db.transaction(async (tx) => {
            await assignedScoreService.disableFormula(examId, tx);
            await markScoreMutated(tx, examId, req.user?.id ?? null, "assigned_disable");
          });
          analysisCache.invalidateExam(examId);
          res.json({ ok: true, updated: 0, skipped: 0 });
          return;
        }

        await assignedScoreService.saveFormula(examId, formula);
        const result = recalculate
          // 评审 P1：赋分重算改写全部 assigned_score（成绩变更）→ 同一事务内按管理员策略处理公布状态
          ? await db.transaction(async (tx) => {
              const recalcResult = await assignedScoreService.recalculateAll(examId, tx);
              await markScoreMutated(tx, examId, req.user?.id ?? null, "assigned_recalc");
              return recalcResult;
            })
          : { updated: 0, skipped: 0 };
        analysisCache.invalidateExam(examId);
        res.json({ ok: true, ...result });
      } catch (error) {
        next(error);
      }
    }
  );

  app.get("/api/exams/:examId", requireExamAccess, async (req, res, next) => {
    try {
      const examRepo = new ExamRepository();
      const exam = await examRepo.findExamById(Number(req.params.examId));
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      // 评审 P1：results 含学生姓名/考号/分数，属名单类数据：
      // - 仅教师/管理员可获取，且须对本场考试仍有「查看学生名单」权限
      //   （can_view_students，管理员/年级组长恒放行）；
      // - 学生角色一律不返回 results（此前参加考试的学生可借本端点读全班成绩单，
      //   与 hasViewPermission 的「未配置矩阵→兼容放行」教师语义一并收口）；
      // 元数据（名称/状态/答题卡等）不受影响。
      const role = req.user?.role_name;
      const isStaff = role === "admin" || role === "teacher";
      if (isStaff && await hasViewPermission(req.user, exam.id, "can_view_students")) {
        const results = await examRepo.getExamResults(exam.id);
        res.json({ ...exam, results });
        return;
      }
      res.json(exam);
    } catch (error) {
      next(error);
    }
  });

  app.delete("/api/exams/:examId", answerCardDataOperation(refreshAuthenticatedUser, recheckWritePermission(PERMISSIONS.EXAM_WRITE), requireExamAccess, async (req, res, next) => {
    try {
      const examRepo = new ExamRepository();
      const exam = await examRepo.findExamById(Number(req.params.examId));
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      const body = (req.body ?? {}) as Record<string, unknown>;
      const deleteLinkedCard = requestFlag(body.deleteLinkedCard);
      const linkedCardId = exam.card_id ? safeId(exam.card_id) : null;
      const db = getMysqlDb();
      if (deleteLinkedCard && linkedCardId) {
        const referencedByOtherExams = (await examRepo.listExams()).filter((item) => item.card_id === linkedCardId && item.id !== exam.id);
        if (referencedByOtherExams.length > 0) {
          res.status(409).json({
            message: `无法同时删除答题卡：仍被 ${referencedByOtherExams.length} 个其它考试引用`,
            referencedExamCount: referencedByOtherExams.length,
            referencedExamNames: referencedByOtherExams.map((item) => item.name)
          });
          return;
        }
      }
      await deleteExamRows(db, [exam.id]);
      await recordLifecycleEvent({ entityType: "exam", entityId: exam.id, action: "delete", actorId: req.user?.id });
      if (deleteLinkedCard && linkedCardId) {
        await cardRepo.deleteCard(linkedCardId);
        await recordLifecycleEvent({ entityType: "answer_card", entityId: linkedCardId, action: "delete", actorId: req.user?.id });
      }
      if (deleteLinkedCard && linkedCardId) {
        await deleteCardFiles(linkedCardId);
      }
      res.json({ message: "已删除", deletedLinkedCard: Boolean(deleteLinkedCard && linkedCardId) });
    } catch (error) {
      next(error);
    }
  }));

  app.patch("/api/exams/:examId", requireExamAccess, async (req, res, next) => {
    try {
      const examRepo = new ExamRepository();
      const exam = await examRepo.findExamById(Number(req.params.examId));
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      const { cardId, name, subject, mode, gradeId, classId, retentionPolicyId, showOriginalPaper, answerKeyMode } = req.body as Record<string, unknown>;
      const updates: Record<string, unknown> = { updated_at: databaseTimestamp() };
      if (cardId !== undefined) updates.card_id = String(cardId);
      if (name !== undefined) updates.name = String(name);
      if (subject !== undefined) updates.subject = String(subject);
      if (mode === "quiz" || mode === "formal") updates.exam_mode = mode;
      // v54: 「显示原卷」开关。原卷含教师题目与（开启后）逐题正确答案，属于答案泄露面，
      // 因此只接受显式布尔值；撤回公布不会自动关闭它（教师可能只想临时隐藏成绩）。
      if (showOriginalPaper !== undefined) {
        if (typeof showOriginalPaper !== "boolean") {
          res.status(400).json({ message: "showOriginalPaper 必须为布尔值" });
          return;
        }
        updates.show_original_paper = showOriginalPaper ? 1 : 0;
      }
      // v66: 「本次正确答案」展示模式（text=逐题文字 / file=答案原文件直发）。
      // 与 showOriginalPaper 一样属于答案泄露面，只接受显式合法值；切换不销毁另一侧数据，
      // 文字答案与已上传答案文件都原样保留，切回去即可复用。
      if (answerKeyMode !== undefined) {
        if (!isAnswerKeyMode(answerKeyMode)) {
          res.status(400).json({ message: "answerKeyMode 只能为 'text' 或 'file'" });
          return;
        }
        updates.answer_key_mode = answerKeyMode;
      }
      // 评审 P1-2：补设/修改应考范围（年级/班级）。不允许清空（创建后的考试需保留所属范围）；
      // 与显式应考名单互斥：已有显式名单时须先清除（DELETE /participants）再设置班级范围。
      if (gradeId !== undefined || classId !== undefined) {
        const g = gradeId != null ? Number(gradeId) : undefined;
        const c = classId != null ? Number(classId) : undefined;
        if ((g !== undefined && !Number.isInteger(g)) || (c !== undefined && !Number.isInteger(c))) {
          res.status(400).json({ message: "无效的年级/班级 ID" });
          return;
        }
        if (g === undefined && c === undefined) {
          res.status(400).json({ message: "【完整性校验】不允许清空应考范围；年级或班级至少保留其一" });
          return;
        }
        if (await hasExplicitParticipants(getMysqlDb(), exam.id)) {
          res.status(409).json({
            code: "EXPLICIT_LIST_CONFLICT",
            message: "【完整性校验】该考试已设置显式应考名单，请先清除显式名单（应考名单管理→清除）后再设置年级/班级范围"
          });
          return;
        }
        await assertActiveClassScope(getMysqlDb(), g, c);
        if (g !== undefined) updates.grade_id = g;
        if (c !== undefined) updates.class_id = c;
      }
      if (retentionPolicyId !== undefined) {
        // 评审 P1：保留策略绑定/解绑是数据生命周期管理，仅管理员可操作
        //（涉及自动归档/删除；SYSTEM_MANAGE 语义，与 data-retention-policies 路由一致）
        if (req.user?.role_name !== "admin") {
          res.status(403).json({ message: "权限不足：仅管理员可修改数据保留策略绑定" });
          return;
        }
        if (retentionPolicyId === null) {
          updates.retention_policy_id = null; // 解绑 = 恢复默认行为（不归档不删除）
        } else {
          const pid = Number(retentionPolicyId);
          if (!Number.isInteger(pid) || pid <= 0) {
            res.status(400).json({ message: "无效的保留策略 ID" });
            return;
          }
          const policy = await getMysqlDb().get("SELECT id FROM data_retention_policies WHERE id = ?", pid);
          if (!policy) {
            res.status(400).json({ message: "保留策略不存在" });
            return;
          }
          updates.retention_policy_id = pid;
        }
      }

      // 安全（R18）：改年级/班级即改组织数据范围，`getVisibleExamIds` 会把本人创建的考试计入
      // 可见集合，因此「把已有考试重定向到无权组织」与「建考时任意指定」是同一个洞；
      // 改学科同样改变任教学科匹配，改 exam_mode=quiz 会经 `withQuizExamIds` 放大为全体教师可见。
      // 现要求目标组织仍落在调用者可管理范围内（管理员/学年主任不受限）。
      const scopeFieldsPresent = updates.grade_id !== undefined || updates.class_id !== undefined
        || updates.subject !== undefined || updates.exam_mode !== undefined;
      if (scopeFieldsPresent) {
        const current = await getMysqlDb().get<{
          grade_id: number | null; class_id: number | null; subject: string | null; exam_mode: string | null;
        }>("SELECT grade_id, class_id, subject, exam_mode FROM exams WHERE id = ?", exam.id);
        // 整份表单回写的值与库里一致时不算变更：只改考试名称不会被学科/模式范围门误拦。
        const subjectChanged = updates.subject !== undefined
          && String(updates.subject) !== String(current?.subject ?? "");
        const modeChanged = updates.exam_mode !== undefined
          && String(updates.exam_mode) !== String(current?.exam_mode ?? "formal");
        const touchesScope = updates.grade_id !== undefined || updates.class_id !== undefined
          || subjectChanged || modeChanged;
        if (touchesScope && !(await canManageExamOrganization(req.user, {
          gradeId: updates.grade_id !== undefined ? Number(updates.grade_id) : (current?.grade_id ?? null),
          classId: updates.class_id !== undefined ? Number(updates.class_id) : (current?.class_id ?? null),
          subject: updates.subject !== undefined ? String(updates.subject) : (current?.subject ?? null)
        }))) {
          res.status(403).json({
            message: "权限不足：只能变更本人任教（或担任班主任）班级/年级的考试范围、学科与模式，如需跨组织调整请联系管理员",
            code: "ORG_OUT_OF_SCOPE"
          });
          return;
        }
      }

      // Whitelist: only these columns may appear in a dynamic UPDATE
      const ALLOWED_COLUMNS = new Set(["updated_at", "card_id", "name", "subject", "exam_mode", "grade_id", "class_id", "retention_policy_id", "show_original_paper", "answer_key_mode"]);
      for (const col of Object.keys(updates)) {
        if (!ALLOWED_COLUMNS.has(col)) {
          res.status(400).json({ message: `不支持的更新字段：${col}` });
          return;
        }
      }

      // getMysqlDb 已在文件顶部静态导入（此处不再动态导入，避免遮蔽同名绑定）
      const db = getMysqlDb();
      const setClauses = Object.keys(updates).map((k) => `${k} = ?`).join(", ");
      const values = Object.values(updates);
      await db.run(`UPDATE exams SET ${setClauses} WHERE id = ?`, ...values, exam.id);
      // 改绑答题卡/改考试范围会改变满分依据与统计口径，缓存必须失效（评审 P1）
      analysisCache.invalidateExam(exam.id);
      const updated = await examRepo.findExamById(exam.id);
      res.json(updated);
    } catch (error) {
      next(error);
    }
  });

  // v41: 单场成绩公布 —— 教师手动公布后学生方可查看。幂等（已公布直接返回 ok）。
  app.post("/api/exams/:examId/publish", requireExamAccess, requirePermission(PERMISSIONS.GRADE_WRITE), requireWholeExamGradingAccess, async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      if (!Number.isInteger(examId) || examId <= 0) {
        res.status(400).json({ message: "无效的考试 ID" });
        return;
      }
      // v54: 公布表单的「公布后显示原卷」勾选。表单默认勾选 → 前端显式传 true/false；
      // 未传该字段的旧客户端不改写开关，避免一次普通公布把原卷（含答案）意外公开。
      const showOriginalPaper = parseShowOriginalPaperFlag(req.body);
      const { getMysqlDb } = await import("../../../server/db");
      const db = getMysqlDb();
      const exam = await db.get("SELECT id, status, score_published, show_original_paper, class_id, grade_id FROM exams WHERE id = ?", examId) as { id: number; status?: string; score_published?: number; show_original_paper?: number | null; class_id?: number | null; grade_id?: number | null } | undefined;
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      // 允许阅卷中公布当前已有成绩，无需等待应考名单全员出分。
      if (exam.status !== "closed" && exam.status !== "grading") {
        res.status(409).json({ message: "考试尚未进入阅卷阶段，无法公布成绩" });
        return;
      }
      // 幂等：已公布直接返回，不重复写审计事件
      if (exam.score_published === 1) {
        res.json({ ok: true, scorePublished: 1, showOriginalPaper: exam.show_original_paper === 1 ? 1 : 0 });
        return;
      }
      // 仅要求已有成绩；缺考、异常卷未入库不阻塞公布。
      await assertScoresPublishable(db, exam);
      // 状态更新与审计日志在同一事务中保证原子性；
      // WHERE 带状态条件，防止校验与写入之间考试被并发改回阅卷中（TOCTOU）
      await db.transaction(async (tx) => {
        const result = await tx.run(
          "UPDATE exams SET score_published = 1, show_original_paper = COALESCE(?, show_original_paper), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('grading', 'closed') AND (score_published IS NULL OR score_published <> 1)",
          showOriginalPaper, examId
        );
        if (result.changes !== 1) {
          throw Object.assign(new Error("考试状态已变更，公布失败，请刷新后重试"), { status: 409, code: ApiError.INVALID_VALUE });
        }
        // v42: 审计日志（首次公布/撤回后重新公布都记录）
        await tx.run(
          "INSERT INTO exam_publish_events (exam_id, action, actor_id) VALUES (?, 'publish', ?)",
          examId, req.user?.id ?? null
        );
      });
      // 成绩首次正式发布后异步推送微信订阅消息（内部按 exam_id 去重，失败不影响发布）
      void notifyGradeReleaseSubscribers(examId);
      res.json({
        ok: true,
        scorePublished: 1,
        showOriginalPaper: showOriginalPaper ?? (exam.show_original_paper === 1 ? 1 : 0),
      });
    } catch (error) {
      next(error);
    }
  });

  // v41: 批量成绩公布 —— body { examIds: number[] }，逐场校验存在性与数据权限范围。
  // 评审（合并审查 M1）：examIds 数量上限 200，防止超大 IN 子句与逐场成绩校验耗尽资源。
  const PUBLISH_BATCH_MAX_EXAMS = 200;
  app.post("/api/exams/publish-batch", requirePermission(PERMISSIONS.GRADE_WRITE), async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { examIds?: unknown };
      const rawIds = Array.isArray(body.examIds) ? body.examIds : [];
      // v54: 批量公布共用同一个「公布后显示原卷」勾选（表单级而非逐场）
      const showOriginalPaper = parseShowOriginalPaperFlag(req.body);
      // 去重：重复 ID 会导致存在性校验误判与审计重复插入
      const examIds = [...new Set(rawIds.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
      if (examIds.length === 0) {
        res.status(400).json({ message: "examIds 必须为非空数字数组" });
        return;
      }
      if (examIds.length > PUBLISH_BATCH_MAX_EXAMS) {
        res.status(400).json({ message: `一次最多批量公布 ${PUBLISH_BATCH_MAX_EXAMS} 场考试（当前 ${examIds.length} 场），请分批操作` });
        return;
      }
      const { getMysqlDb } = await import("../../../server/db");
      const db = getMysqlDb();
      // 评审 P1：软删除考试（exam_archives.is_deleted=1）对任何人（含管理员）不可批量公布
      // —— 与单场访问/列表/成绩查询的软删除规则一致（管理员恢复需走恢复通道）
      try {
        const softDeleted = await db.all(
          `SELECT DISTINCT exam_id FROM exam_archives WHERE exam_id IN (${examIds.map(() => "?").join(",")}) AND is_deleted = 1`,
          ...examIds
        ) as Array<{ exam_id: number }>;
        if (softDeleted.length > 0) {
          res.status(400).json({ message: "部分考试不存在" });
          return;
        }
      } catch {
        // exam_archives 表不可用时视为无软删除记录（与 isExamSoftDeleted 的容错一致）
      }
      // 评审 P1：数据范围校验前置到「存在性/结考状态」之前 —— 未授权（含不存在/软删除）的
      // 考试 ID 一律 403，避免教师借错误响应枚举无权访问考试的 ID 与状态
      const visibleIds = await getVisibleExamIds(req.user);
      const denied = visibleIds === null ? [] : examIds.filter((id) => !visibleIds.includes(id));
      if (denied.length > 0) {
        res.status(403).json({ message: `以下考试超出你的数据权限范围，无法公布: ${denied.join(", ")}` });
        return;
      }
      for (const examId of examIds) {
        let authorized = false;
        await requireWholeExamGradingAccessForExam(req, res, () => { authorized = true; }, examId);
        if (!authorized) return;
      }
      // 存在性与结考状态校验（此时仅剩可见范围内的考试）
      const existing = await db.all(
        `SELECT id, status, score_published, class_id, grade_id FROM exams WHERE id IN (${examIds.map(() => "?").join(",")})`,
        ...examIds
      ) as Array<{ id: number; status?: string; score_published?: number; class_id?: number | null; grade_id?: number | null }>;
      if (existing.length !== examIds.length) {
        res.status(400).json({ message: "部分考试不存在" });
        return;
      }
      const notPublishable = existing.filter((item) => item.status !== "closed" && item.status !== "grading").map((item) => item.id);
      if (notPublishable.length > 0) {
        res.status(409).json({ message: `以下考试尚未进入阅卷阶段，无法公布成绩: ${notPublishable.join(", ")}` });
        return;
      }
      // 幂等：跳过已公布的考试，不重复写审计事件
      const toPublish = existing
        .filter((item) => item.score_published !== 1)
        .map((item) => item.id);
      // 任一场尚无成绩时整体拒绝；部分学生未出分不阻塞公布。
      const incompleteReasons: string[] = [];
      for (const exam of existing.filter((item) => item.score_published !== 1)) {
        try {
          await assertScoresPublishable(db, exam);
        } catch (error) {
          incompleteReasons.push(`考试 ${exam.id}：${error instanceof Error ? error.message : "批改未完成"}`);
        }
      }
      if (incompleteReasons.length > 0) {
        res.status(409).json({ message: `以下考试无法公布成绩：${incompleteReasons.join("；")}` });
        return;
      }
      // 状态更新与审计日志在同一事务中保证原子性；
      // WHERE 带状态条件，防止校验与写入之间考试被并发改回阅卷中（TOCTOU）
      await db.transaction(async (tx) => {
        for (const id of toPublish) {
          const result = await tx.run(
            "UPDATE exams SET score_published = 1, show_original_paper = COALESCE(?, show_original_paper), updated_at = CURRENT_TIMESTAMP WHERE id = ? AND status IN ('grading', 'closed') AND (score_published IS NULL OR score_published <> 1)",
            showOriginalPaper, id
          );
          if (result.changes !== 1) {
            throw Object.assign(new Error(`考试 ${id} 状态已变更，公布失败，请刷新后重试`), { status: 409, code: ApiError.INVALID_VALUE });
          }
          // v42: 审计日志（首次公布/撤回后重新公布都记录）
          await tx.run(
            "INSERT INTO exam_publish_events (exam_id, action, actor_id) VALUES (?, 'publish', ?)",
            id, req.user?.id ?? null
          );
        }
      });
      // 逐场异步推送微信订阅消息（内部按 exam_id 去重，失败不影响发布）
      for (const id of toPublish) void notifyGradeReleaseSubscribers(id);
      res.json({
        ok: true,
        publishedCount: toPublish.length,
        // null = 本次未改动「显示原卷」开关（请求未带该字段）
        showOriginalPaper: showOriginalPaper,
      });
    } catch (error) {
      next(error);
    }
  });

  // v42: 撤回成绩公布 —— 仅"已公布(1)"可撤回为"已撤回(2)"；学生立即不可见。
  // body { reason? }：撤回原因写入审计日志；支持再次公布（保留版本记录）。
  app.post("/api/exams/:examId/unpublish", requireExamAccess, requirePermission(PERMISSIONS.GRADE_WRITE), async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      if (!Number.isInteger(examId) || examId <= 0) {
        res.status(400).json({ message: "无效的考试 ID" });
        return;
      }
      const { getMysqlDb } = await import("../../../server/db");
      const db = getMysqlDb();
      const exam = await db.get("SELECT id, score_published FROM exams WHERE id = ?", examId) as { id: number; score_published?: number } | undefined;
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      if (exam.score_published !== 1) {
        res.status(400).json({ message: "仅已公布的成绩可撤回" });
        return;
      }
      const reason = typeof (req.body ?? {}).reason === "string"
        ? (req.body as { reason?: string }).reason!.trim().slice(0, 500)
        : "";
      // 状态更新与审计日志在同一事务中保证原子性；
      // WHERE 带状态条件，防止校验与写入之间公布状态被并发修改（TOCTOU）
      await db.transaction(async (tx) => {
        const result = await tx.run(
          "UPDATE exams SET score_published = 2, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND score_published = 1",
          examId
        );
        if (result.changes !== 1) {
          throw Object.assign(new Error("考试状态已变更，撤回失败，请刷新后重试"), { status: 409, code: ApiError.INVALID_VALUE });
        }
        await tx.run(
          "INSERT INTO exam_publish_events (exam_id, action, actor_id, reason) VALUES (?, 'unpublish', ?, ?)",
          examId, req.user?.id ?? null, reason || null
        );
      });
      res.json({ ok: true, scorePublished: 2 });
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/exams/unpublish-batch", requirePermission(PERMISSIONS.GRADE_WRITE), async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as { examIds?: unknown; reason?: unknown };
      const rawIds = Array.isArray(body.examIds) ? body.examIds : [];
      // 破坏性批量操作不接受「部分合法就部分执行」：任何一个非法 ID 都整体 400，
      // 避免客户端序列化/入参 bug 被静默吞掉后撤回了部分考试。
      const parsedIds = rawIds.map((value) =>
        typeof value === "number" || (typeof value === "string" && value.trim() !== "")
          ? Number(value)
          : Number.NaN
      );
      if (parsedIds.some((n) => !Number.isInteger(n) || n <= 0)) {
        res.status(400).json({ message: "examIds 必须全部为有效的考试 ID（正整数）" });
        return;
      }
      const examIds = [...new Set(parsedIds)];
      if (examIds.length === 0) {
        res.status(400).json({ message: "examIds 必须为非空数字数组" });
        return;
      }
      if (examIds.length > PUBLISH_BATCH_MAX_EXAMS) {
        res.status(400).json({ message: `一次最多批量撤回 ${PUBLISH_BATCH_MAX_EXAMS} 场考试（当前 ${examIds.length} 场），请分批操作` });
        return;
      }
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";
      const visibleIds = await getVisibleExamIds(req.user);
      const denied = visibleIds === null ? [] : examIds.filter((id) => !visibleIds.includes(id));
      if (denied.length > 0) {
        res.status(403).json({ message: `以下考试超出你的数据权限范围，无法撤回: ${denied.join(", ")}` });
        return;
      }
      // 与批量公布同一口径：撤回会改写学生可见成绩，必须逐场通过整卷写授权，
      // 不能只凭「能看到这场考试」。晨测对全校可见，只分到单个题块或 can_grade=0
      // 的教师不能借此撤回整场公布。
      for (const examId of examIds) {
        let authorized = false;
        await requireWholeExamGradingAccessForExam(req, res, () => { authorized = true; }, examId);
        if (!authorized) return;
      }
      for (const examId of examIds) {
        if (await isExamSoftDeleted(examId)) {
          res.status(400).json({ message: "部分考试不存在" });
          return;
        }
      }
      const db = getMysqlDb();
      const existing = await db.all(
        `SELECT id, score_published FROM exams WHERE id IN (${examIds.map(() => "?").join(",")})`,
        ...examIds
      ) as Array<{ id: number; score_published?: number }>;
      if (existing.length !== examIds.length) {
        res.status(400).json({ message: "部分考试不存在" });
        return;
      }
      const toUnpublish = existing.filter((item) => item.score_published === 1).map((item) => item.id);
      await db.transaction(async (tx) => {
        for (const examId of toUnpublish) {
          const result = await tx.run(
            "UPDATE exams SET score_published = 2, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND score_published = 1",
            examId
          );
          if (result.changes !== 1) {
            throw Object.assign(new Error(`考试 ${examId} 状态已变更，撤回失败，请刷新后重试`), { status: 409, code: ApiError.INVALID_VALUE });
          }
          await tx.run(
            "INSERT INTO exam_publish_events (exam_id, action, actor_id, reason) VALUES (?, 'unpublish', ?, ?)",
            examId, req.user?.id ?? null, reason || null
          );
        }
      });
      res.json({
        ok: true,
        unpublishedCount: toUnpublish.length,
        skippedCount: examIds.length - toUnpublish.length,
        scorePublished: 2,
      });
    } catch (error) {
      next(error);
    }
  });

  // ── 评审 P1-2：显式应考名单管理（跨班/跨年级联考、补救无范围考试）──
  // 名单来源二选一：显式名单（source='explicit'）优先；否则按 class_id/grade_id 名册快照。
  // 显式名单用于核对学生身份，不作为公布已有成绩的前置条件。

  // GET /api/exams/:examId/participants — 查看当前应考名单（含来源标记）
  // 安全 R29：名单是整班/整年级的姓名+学号集合，`requireExamAccess` 对**学生**也放行 GET，
  // 学生因此可读到同班/同年级全部同学的名单。改为按成绩读取权限 + 名单查看门收敛，
  // 与 `participant-search` 同口径（用 compat 版以免破坏未开启强制鉴权的存量部署）。
  app.get("/api/exams/:examId/participants", requireExamAccess, requirePermissionCompat(PERMISSIONS.GRADE_READ), makeViewPermissionGate("can_view_students"), async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      if (!Number.isInteger(examId) || examId <= 0) {
        res.status(400).json({ message: "无效的考试 ID" });
        return;
      }
      const db = getMysqlDb();
      const exam = await db.get("SELECT id, class_id, grade_id FROM exams WHERE id = ?", examId) as { id: number; class_id: number | null; grade_id: number | null } | undefined;
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      const snap = await ensureExamParticipants(db, examId);
      const students = await listParticipants(db, examId);
      const explicit = students.some((s) => s.source === "explicit");
      // 五轮B2：total 改为与实际可管理列表一致（快照中无账号记录的悬空行并入 missing，避免"共50人只显示6人"）
      const missingCount = Math.max(0, snap.participantCount - students.length);
      res.json({
        examId,
        scope: { classId: exam.class_id, gradeId: exam.grade_id },
        source: explicit ? "explicit" : (snap.source ?? null),
        known: snap.rosterKnown,
        total: students.length,
        missing: missingCount,
        students: students.map((s) => ({ studentId: s.student_id, studentNumber: s.student_number, name: s.name, source: s.source })),
      });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/exams/:examId/participant-search — 应考名单添加学生搜索（五轮B2）
  // 原实现走 /api/users（USER_MANAGE 管理员专属），教师 403 后前端静默空白；
  // 此接口对可读考试的教师开放，只搜学生角色且启用中的账号。
  // 安全：与其它学生检索端点一致，叠加 can_view_students 矩阵门（名单被关闭时不得检索学生）。
  app.get("/api/exams/:examId/participant-search", requireExamAccess, requirePermission(PERMISSIONS.GRADE_READ), makeViewPermissionGate("can_view_students"), async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      if (!Number.isInteger(examId) || examId <= 0) {
        res.status(400).json({ message: "无效的考试 ID" });
        return;
      }
      const q = (req.query.q as string ?? "").trim();
      if (!q) {
        res.json({ ok: true, students: [] });
        return;
      }
      // scope=roster：订正重复考号时只搜本场已冻结的应考快照。
      // 默认仍按当前班级搜，供考试管理里「添加应考学生」（人可能还没进快照）。
      const students = req.query.scope === "roster"
        ? await searchExamParticipantRoster(getMysqlDb(), examId, q)
        : await searchStudentsForExam(getMysqlDb(), examId, q, await getAccessibleClassIds(req.user));
      res.json({ ok: true, students });
    } catch (error) {
      next(error);
    }
  });

  // PUT /api/exams/:examId/participants — 设置（整体替换）显式应考名单；空数组 = 清除显式名单
  // body: { studentIds?: number[] } 或 { studentNumbers?: string[] }（二选一）
  app.put("/api/exams/:examId/participants", requireExamAccess, requirePermission(PERMISSIONS.GRADE_WRITE), async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      if (!Number.isInteger(examId) || examId <= 0) {
        res.status(400).json({ message: "无效的考试 ID" });
        return;
      }
      const body = (req.body ?? {}) as { studentIds?: unknown; studentNumbers?: unknown };
      const db = getMysqlDb();
      const exam = await db.get("SELECT id, class_id, grade_id FROM exams WHERE id = ?", examId) as { id: number; class_id: number | null; grade_id: number | null } | undefined;
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      const hasIds = Array.isArray(body.studentIds);
      const hasNumbers = Array.isArray(body.studentNumbers);
      if (hasIds && hasNumbers) {
        res.status(400).json({ message: "studentIds 与 studentNumbers 只能二选一" });
        return;
      }
      if (!hasIds && !hasNumbers) {
        res.status(400).json({ message: "请提供 studentIds 或 studentNumbers（空数组 = 清除显式名单）" });
        return;
      }

      let ids: number[];
      // 安全 CR12：403 只能回显**调用者本来就给了**的标识，不能把范围外学生的姓名/学号查出来拼进消息。
      // 走 studentNumbers 入口时用请求里的学号回显，走 studentIds 入口时用请求里的 ID 回显。
      const numberById = new Map<number, string>();
      if (hasIds) {
        ids = [...new Set((body.studentIds as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0))];
        if (ids.length === 0 && (body.studentIds as unknown[]).length > 0) {
          res.status(400).json({ message: "studentIds 包含无效项" });
          return;
        }
      } else {
        const numbers = (body.studentNumbers as unknown[]).map(String).map((s) => s.trim()).filter(Boolean);
        if (numbers.length === 0) {
          ids = [];
        } else {
          const placeholders = numbers.map(() => "?").join(",");
          const rows = await db.all(
            `SELECT id, student_number FROM users WHERE role_id = 3 AND student_number IN (${placeholders})`,
            ...numbers
          ) as Array<{ id: number; student_number: string | null }>;
          const foundNumbers = new Set(rows.map((r) => r.student_number));
          const missingNumbers = numbers.filter((n) => !foundNumbers.has(n));
          if (missingNumbers.length > 0) {
            res.status(400).json({ message: `以下学号不存在或非学生账号：${missingNumbers.join("、")}` });
            return;
          }
          ids = [...new Set(rows.map((r) => r.id))];
          for (const r of rows) if (r.student_number) numberById.set(Number(r.id), r.student_number);
        }
      }

      // 校验显式名单中的学生身份（studentIds 路径：确保全部为学生账号）
      if (hasIds && ids.length > 0) {
        const placeholders = ids.map(() => "?").join(",");
        const rows = await db.all(`SELECT id FROM users WHERE role_id = 3 AND id IN (${placeholders})`, ...ids) as Array<{ id: number }>;
        const found = new Set(rows.map((r) => r.id));
        const missingIds = ids.filter((id) => !found.has(id));
        if (missingIds.length > 0) {
          res.status(400).json({ message: `以下学生不存在或非学生账号：${missingIds.join("、")}` });
          return;
        }
      }

      // 安全 R29：显式名单是权威应考集合，写入前必须收敛范围——否则教师可把任意
      // 年级/班级的学生挂进自己的考试（既越权建立名单，也借名单读到范围外学生的姓名与学号）。
      // 考试无班级/年级（历史无范围考试）时只做调用者可访问班级一侧的收敛。
      if (ids.length > 0) {
        const outside = await findStudentsOutsideParticipantScope(
          db,
          examId,
          { class_id: exam.class_id, grade_id: exam.grade_id },
          ids,
          await getAccessibleClassIds(req.user)
        );
        if (outside.length > 0) {
          // PR #312 CR12：回显只取调用者自己提交过的标识（学号或 ID），
          // 原先把范围外学生的「姓名(学号)」查出来拼进消息，等于用一次拒绝换取身份。
          const labels = outside.map((id) => numberById.get(id) ?? String(id));
          res.status(403).json({
            message: `以下学生不在本考试的应考范围内，或你不具备其所在班级的管理权限：${labels.join("、")}`,
            code: "PARTICIPANT_OUT_OF_SCOPE",
            studentIds: outside,
          });
          return;
        }
      }

      const count = await setExplicitParticipants(db, examId, ids);
      const students = (await listParticipants(db, examId)).filter((s) => s.source === "explicit");
      res.json({ ok: true, source: "explicit", total: count, students: students.map((s) => ({ studentId: s.student_id, studentNumber: s.student_number, name: s.name })) });
    } catch (error) {
      next(error);
    }
  });

  // DELETE /api/exams/:examId/participants — 清除显式应考名单（回落班级/年级名册快照）
  app.delete("/api/exams/:examId/participants", requireExamAccess, requirePermission(PERMISSIONS.GRADE_WRITE), async (req, res, next) => {
    try {
      const examId = Number(req.params.examId);
      if (!Number.isInteger(examId) || examId <= 0) {
        res.status(400).json({ message: "无效的考试 ID" });
        return;
      }
      const db = getMysqlDb();
      const exam = await db.get("SELECT id FROM exams WHERE id = ?", examId) as { id: number } | undefined;
      if (!exam) {
        res.status(404).json({ message: "考试不存在" });
        return;
      }
      await clearExplicitParticipants(db, examId);
      res.json({ ok: true, message: "应考名单已清除，已恢复为年级/班级名册。" });
    } catch (error) {
      next(error);
    }
  });


  // TWAIN 扫描仅在显式启用时开放；答题卡图片预览等纯文件/存储路由始终可用
  // （Web 部署下成绩详情/改分页的整页预览依赖它们）。
  app.use("/api/scanner", scannerAuth, createScannerRouter(scannerEnabled()));

  app.use("/api", (_req, res) => {
    res.status(404).json({ code: ApiError.NOT_FOUND, message: "API route not found" });
  });

  const clientDist = process.env.ANSWER_CARD_CLIENT_DIST
    ? path.resolve(process.env.ANSWER_CARD_CLIENT_DIST)
    : path.join(rootDir, "dist", "web");
  if (existsSync(clientDist)) {
    app.use(
      express.static(clientDist, {
        setHeaders: (res, filePath) => {
          const ext = path.extname(filePath).toLowerCase();
          if (ext === ".html" || ext === ".js" || ext === ".mjs" || ext === ".css" || ext === ".json") {
            const type = res.getHeader("Content-Type") as string | undefined;
            if (type && !type.toLowerCase().includes("charset")) {
              res.setHeader("Content-Type", `${type}; charset=utf-8`);
            }
          }
          // 防止浏览器缓存前端文件，确保更新后立即可见
          if (ext === ".html" || ext === ".js" || ext === ".mjs" || ext === ".css") {
            res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
            res.setHeader("Pragma", "no-cache");
            res.setHeader("Expires", "0");
          }
        }
      })
    );
    app.get("/{*splat}", (_req, res) => {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }

  app.use((error: unknown, req: express.Request, res: express.Response, _next: express.NextFunction) => {
    // 安全（R30）：错误对象里可能带着完整 URL（侧车/第三方接口失败时 message 常含请求地址），
    // 落日志前先打码凭据类查询参数。
    console.error(safeErrorForLog(error));
    // 请求级上传预算（R28）已经给出 413 并销毁请求，随后 multer 抛出的断流错误不再改写响应。
    // 已经结束/已销毁的响应连 `end()` 都不能调：那是对写完的 writable 再写一次，只会得到 write-after-end。
    if (res.writableEnded || res.destroyed) {
      return;
    }
    if (res.headersSent) { res.end(); return; }
    // 上传类错误映射：multer 超限应 413、其它上传错误 400，而不是 500
    if (error && typeof error === "object" && (error as any)?.name === "MulterError") {
      const multerCode = String((error as any)?.code ?? "");
      const isSizeLimit = multerCode === "LIMIT_FILE_SIZE";
      res.status(isSizeLimit ? 413 : 400).json({
        code: "UPLOAD_ERROR",
        message: isSizeLimit ? "上传文件超过大小限制" : `上传错误：${multerCode}`
      });
      return;
    }
    // multer 的 fileFilter 拒绝（非图片扩展名/MIME）抛出的是普通 Error，不是 MulterError：
    // 落到下面的通用分支会变成 500，而它是用户直接可控的输入，应当是 400。
    if (error && error instanceof Error && error.message === "仅支持图片文件") {
      res.status(400).json({ code: "UPLOAD_ERROR", message: "仅支持图片文件" });
      return;
    }
    // JSON 请求体解析失败应 400
    if (error && typeof error === "object" && (error as any)?.type === "entity.parse.failed") {
      res.status(400).json({ code: "INVALID_JSON", message: "请求体不是有效的 JSON" });
      return;
    }
    const typed = error as { status?: unknown; code?: unknown; message?: unknown; retryAfterSeconds?: unknown };
    const status = typeof typed?.status === "number" && typed.status >= 400 && typed.status < 600 ? typed.status : 500;
    const code = typeof typed?.code === "string" ? typed.code : ApiError.INTERNAL;
    // 5xx 不把底层 message 交给客户端：Node/SQL 异常常带临时目录或数据库细节。
    const message = status >= 500
      ? "服务器内部错误"
      : (typeof typed?.message === "string" ? typed.message : "服务器内部错误");
    // 安全（R11）：配额类错误自带建议重试间隔，转成标准 Retry-After 头，
    // 客户端（含扫描端、学生端）据此退避，而不是把它当 500 反复重试打爆模型。
    const retryAfter = Number(typed?.retryAfterSeconds);
    if (status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) {
      res.setHeader("Retry-After", String(Math.min(86400, Math.ceil(retryAfter))));
    }
    res.status(status).json({ code, message });
  });

  return app;
}

export type ProjectXServer = Server & { actualPort?: number; localUrl?: string };

export async function startServer(port = Number(process.env.PORT ?? 5174)): Promise<ProjectXServer> {
  // 放在监听前，而不是模块顶层：测试和其它入口可以 import createApp，不会在旧 Node 上直接退出。
  enforceNodeRuntimeCve2026111497();
  const app = await createApp();

  return new Promise((resolve, reject) => {
    const server = createServer(app);
    server.once("error", reject);
    server.once("listening", () => {
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      (server as ProjectXServer).actualPort = actualPort;
      (server as ProjectXServer).localUrl = `http://127.0.0.1:${actualPort}`;
      console.log(`Answer card designer API running at http://127.0.0.1:${actualPort}`);
      // 安全（R22/R28）：把当前生效的上传闸门打在启动日志里，现场调过 PROJECTX_UPLOAD_* 后
      // 只需看这一行即可确认「实际生效值」，而不是去猜默认值有没有被一个拼错的数字带跑。
      console.log(`[upload-limits] ${describeScanUploadLimits()}`);
      // 安全（R15）：试卷池持有量配额同样按「默认 + 环境变量 + 天花板」解析，启动即打印生效档位
      console.log(`[review-pool-limits] ${describeReviewPoolLimits()}`);
      // 安全（R43）：备份恢复的 ZIP 解压预算，同样打印实际生效档位
      console.log(`[restore-zip-limits] ${describeRestoreZipLimits()}`);
      // 安全（R10/R14）：原卷容量与每请求体积档位，现场排查「为什么 413」时先看这一行
      console.log(`[paper-storage-limits] ${describePaperStorageLimits()}`);
      // 安全（R11）：AI 并发与计费配额档位
      console.log(`[ai-quota] ${describeAiQuotaLimits()}`);
      // 安全（R05）：答题卡插图导入/上传档位
      console.log(`[card-asset-limits] ${describeCardAssetLimits()}`);
      console.log(`[background-upload-limits] ${describeBackgroundUploadLimit()}`);
      logWechatSubscriptionStatus();
      startLlmClientSidecar();
      const shutdown = () => {
        shutdownLlmClient();
        server.close(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      resolve(server as ProjectXServer);
    });
    server.listen(port, "127.0.0.1");
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await startServer();
}
