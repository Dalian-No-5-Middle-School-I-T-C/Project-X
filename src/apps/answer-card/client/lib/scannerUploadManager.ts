// v2.5.1: 扫描端上传管理器 —— 直扫/导入共用的后台上传队列。
// 生命周期完全脱离 React 组件树：面板卸载/切页不影响进行中的上传（根治 v1.6.0 卸载竞态）。
// 协议沿用服务端既有三步接口：POST sessions → POST pages(逐页 multipart) → POST complete。
// 韧性：单页自动重试 2 次（退避 1s/3s，同 token 服务端幂等覆盖）；断线/api_disabled 转 paused，
// 网络恢复自动续传；存在彻底失败页时不发 complete（服务端会话保持可续传态）。
import {
  authFetch,
  ensureScannerRemoteGate,
  getStoredApiKey,
  isResolvedUrlMatchingServerBase,
  remoteScannerFetch,
} from "../auth/api";
import { SERVER_URL_KEY, readServerUrl } from "./scannerMode";
import { assertCredentialTransportAllowed } from "./remoteCredentialTransport";
import { serverStatus, type ServerStatusKind } from "./remoteServerStatus";
import { applyScanStudentId, uniqueScanConflictCards } from "../../../../shared/scanPages";
import { rememberUploadReceipt, readUploadReceipt, damagedScanUploadRecoverySessionId, forgetScanUploadRecovery, hasCompletedScanUploadRecovery, isGroupQueued, scanUploadRecoveryState, readScanUploadRecovery, rememberQueuedGroup, writeScanUploadRecovery } from "./scannerUploadLedger";
import type { ScanBatchResult, ScanBatchFailure, ScanConflictCard, ScanBatchResponse } from "../../../../shared/scanPages";
import type { CombinedGradingRow, CombinedRecognitionResult } from "../../../../shared/types";

export type UploadJobKind = "scan" | "import";
export type UploadJobStatus =
  | "queued"       // 排队等待
  | "creating"     // 创建远端会话中
  | "uploading"    // 逐页上传中
  | "completing"   // 提交 complete 中
  | "paused"       // 断线暂停（自动恢复）
  | "done"         // 全部完成
  | "error"        // 会话创建失败 / 存在彻底失败页
  | "cancelled";   // 用户取消（队列中或暂停中）

/** 任务还没交出终态：这一卷的识别结果正在被逐页读走，此时改分会让服务器收到半旧半新的快照。 */
export function isUploadingStatus(status: UploadJobStatus): boolean {
  return status === "queued" || status === "creating" || status === "uploading"
    || status === "completing" || status === "paused";
}

/**
 * 是否还要锁住整卡改分。除了「在途」，失败任务只要已经建了远端会话也算：
 * 「重试失败页」只补传失败的页，成功过的页不会重传，此时改分同样会留下半旧半新的快照。
 * 取消与从未建会话的失败没有远端半成品，不挡改分。
 */
export function isUploadLocking(status: UploadJobStatus, remoteSessionId?: string | null): boolean {
  return isUploadingStatus(status) || (status === "error" && Boolean(remoteSessionId));
}

/** 改分锁的来源，决定界面文案与能不能「放弃续传」。 */
export type GroupUploadBlock = "in-flight" | "partial-pages" | "completion-pending" | "recovery-damaged" | null;

type UploadRecognition = CombinedRecognitionResult & {
  cropImages?: Array<Record<string, unknown> & { dataBase64: string }>;
  cardVersion?: string;
  layoutFingerprint?: string;
  gradingVersion?: string;
  correctionRevision?: number;
};

export interface UploadPageInput {
  pageNum: number;
  side: "front" | "back";
  getBlob: () => Promise<Blob>;
  uploadPayloadUrl?: string;
  getCorrection?: () => Promise<import("../../../../shared/types").CombinedRecognitionResult | undefined>;
  /** Stable card group and layout page from the local session summary. */
  groupId?: string;
  layoutPage?: number;
  /** Local immutable scan record used to verify a restored page mapping. */
  recordId?: string;
  /** 上传进行中的显式改号。有订正快照时不使用，避免用入队时的旧学号盖住新订正。 */
  studentId?: string;
  /** 已保存的分组学号，供没有坐标快照的旧卷回退。 */
  fallbackStudentId?: string;
}

export interface StartUploadInput {
  trackResults?: boolean;
  identityMode?: "strict" | "legacy";
  kind: UploadJobKind;
  cardId: string;
  /**
   * 安全 R35：本机识别所用答题卡的版本指纹（shared/cardVersion.cardFingerprint）。
   * 服务器会拿自己那一版比对，不一致就拒绝入库——扫描端离线期间服务器改了卡
   * （版面挪了、答案改了）时，按旧卡算出来的分数不能静默写进成绩。
   * 读不到本机卡就传空串，任务会直接失败而不是不带版本上传。
   */
  cardVersion: string;
  /** 几何版式与判分版本分别上报；旧混合 cardVersion 继续用于兼容旧服务端。 */
  layoutFingerprint?: string;
  gradingVersion?: string;
  name: string;
  dpi?: number;
  paperSize?: string;
  /** 本机扫描会话。同一张卡的 groupId 会跨会话重号，有它才能判断是不是同一份原卷。 */
  localSessionId?: string;
  /** 本场考试。远端重复卷按姓名匹配时用；没有就只能手输考号。 */
  examId?: number | null;
  /**
   * 审查 P1-1：仅当用户明确从远端服务器列表选中考试时携带的权威远端考试 ID 与来源地址。
   * 绝不能把本机推断/回退的 examId 混发给远端 /api/scanner/upload/sessions。
   */
  remoteExamId?: number | null;
  remoteExamServerUrl?: string;
  pages: UploadPageInput[];
}

export interface UploadJobSnapshot {
  results?: ScanBatchResponse;
  resultRows?: Array<{ pageNum: number; side: "front" | "back"; row: CombinedGradingRow }>;
  remoteSessionId?: string | null;
  reviewCards?: ScanConflictCard[];
  id: string;
  kind: UploadJobKind;
  name: string;
  cardId: string;
  status: UploadJobStatus;
  uploaded: number;
  total: number;
  currentPageNum: number | null;
  failedPages: number[];
  message: string;
  createdAt: number;
  failures?: ScanBatchFailure[];
  /** 非终态提示：相关联的冲突（如重复学号撤出），不影响任务继续上传 */
  notice?: string;
  canCorrectStudentId: boolean;
  /** 上传时已知的考试。远端冲突卡用它做姓名联想。 */
  examId?: number | null;
}

export interface UploadManagerSnapshot {
  jobs: UploadJobSnapshot[];
  activeJobId: string | null;
  queuedCount: number;
}

const AUTO_RETRY_EXTRA = 2; // 首次失败后的额外尝试次数（总共最多 3 次）
const RETRY_BACKOFF_MS = [1_000, 3_000] as const;

interface PageRecord {
  input: UploadPageInput;
  token: string;
  done: boolean;
  failed: boolean;
  studentId?: { status: string; value: string };
  anchor?: PageRecord;
  pairingError?: string;
  prepared?: { image: Blob; recognition: UploadRecognition; cropForm?: FormData; cropCount: number };
  imageUploaded?: boolean;
}

interface JobRecord {
  resultRevision?: number;
  trackResults?: boolean;
  results?: ScanBatchResponse;
  resultRows?: UploadJobSnapshot["resultRows"];
  /** Synchronize released, already-uploaded sides before retrying this card. */
  pendingStudentId?: string;
  reviewCards?: ScanConflictCard[];
  id: string;
  kind: UploadJobKind;
  name: string;
  cardId: string;
  localSessionId?: string;
  examId?: number | null;
  remoteExamId?: number | null;
  remoteExamServerUrl?: string;
  /** 安全 R35：随会话创建上报的卡版本指纹，服务端据此拒绝旧版本上传 */
  cardVersion: string;
  layoutFingerprint?: string;
  gradingVersion?: string;
  dpi: number;
  paperSize: string;
  identityMode: "strict" | "legacy";
  pages: PageRecord[];
  status: UploadJobStatus;
  /** paused 恢复后回到的阶段 */
  resumePhase: "creating" | "uploading" | "completing";
  remoteSessionId: string | null;
  message: string;
  createdAt: number;
  pauseWaiter: (() => void) | null;
  /** 快照：创建时的远端地址与 Key，后续 page/complete 始终发往同一服务器，避免切服后把 A 的 session 发往 B */
  remoteBase: string;
  apiKey: string | null;
  /** 取消后，挂起的上传在恢复时退出，后续响应不再写入恢复记录。 */
  cancelled: boolean;
  /** 取消任务时立刻中断在途请求与退避等待，避免卡住串行队列。 */
  abortController: AbortController;
  failures?: ScanBatchFailure[];
  /** 非终态提示：相关联的冲突（如重复学号撤出），不影响任务继续上传 */
  notice?: string;
}

function pendingReviewCards(sessionId: string, batch: ScanBatchResponse): ScanConflictCard[] {
  return uniqueScanConflictCards([
    ...(batch.results ?? []).filter(r => !r.saved).map(r => ({ sessionId, groupId: r.groupId,
      studentId: r.studentId, pages: r.pages, previouslySaved: false })),
    ...(batch.failures ?? []).filter(f => !f.conflicts?.length).map(f => ({ sessionId, groupId: f.groupId,
      studentId: f.studentId ?? "", pages: f.pages, previouslySaved: false })),
    ...(batch.reviewCards ?? []),
  ]);
}

export interface UploadManagerDeps {
  localFetch?: typeof authFetch;
  remoteFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  isOnline?: () => boolean;
  getServerKind?: () => ServerStatusKind;
  sleep?: (ms: number) => Promise<void>;
  /** 默认 AbortSignal 超时会挂真实定时器，Node 冒烟注入空信号避免悬挂进程 */
  timeoutSignal?: (ms: number) => AbortSignal;
  pageTimeoutMs?: number;
  genId?: () => string;
}

function defaultIsOnline(): boolean {
  try {
    return navigator.onLine !== false;
  } catch {
    return true;
  }
}

function readRemoteBase(): string {
  // v2.5.6：统一归一化（缺 scheme 自动补 http://）。任务快照也依赖它，
  // 否则快照出来的 base 是非法 URL，所有远程请求都会在 fetch 层直接抛错。
  return readServerUrl();
}

function defaultTimeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(() => void controller.abort(), ms);
  (timer as unknown as { unref?: () => void }).unref?.();
  return controller.signal;
}

let seq = 0;
function defaultGenId(): string {
  seq += 1;
  return `up_${Date.now().toString(36)}_${seq}`;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** 面向用户的错误文案：超时中止映射为可读提示，其余原样透出 */
const friendlyErr = (err: unknown): string => {
  if (err instanceof DOMException && err.name === "AbortError") return "上传超时";
  if (err instanceof Error && err.name === "TimeoutError") return "上传超时";
  return errMsg(err);
};

function isConfigError(err: unknown): boolean {
  if ((err as { noRetry?: boolean }).noRetry) return true;
  const status = (err as { status?: number }).status;
  return typeof status === "number" && status >= 400 && status < 500;
}

async function httpError(res: Response): Promise<Error & { status: number; code?: string }> {
  let code: string | undefined;
  let message = `HTTP ${res.status}`;
  try {
    const body = (await res.json()) as { message?: string; code?: string };
    if (typeof body.code === "string") code = body.code;
    if (typeof body.message === "string" && body.message) message = body.message;
  } catch {
    /* ignore */
  }
  return Object.assign(new Error(message), { status: res.status, code });
}

/** 页面数据用后即弃：ia32 目标内存有限，Blob/File 闭包不能整场滞留 */
function releasePage(page: PageRecord): void {
  page.prepared = undefined;
  page.input.getCorrection = undefined;
  page.input.getBlob = () => Promise.reject(new Error("页面数据已释放"));
}

export function createScannerUploadManager(deps: UploadManagerDeps = {}) {
  const baseRemoteFetch = deps.remoteFetch ?? remoteScannerFetch;
  const isOnline = deps.isOnline ?? defaultIsOnline;
  const getServerKind = deps.getServerKind ?? (() => serverStatus.getState().kind);
  const timeoutSignal = deps.timeoutSignal ?? defaultTimeoutSignal;
  const sleep = deps.sleep ?? defaultSleep;
  const pageTimeoutMs = deps.pageTimeoutMs ?? 120_000;
  const genId = deps.genId ?? defaultGenId;

  /** 同时遵守单次请求超时与用户取消；Safari 15 没有 AbortSignal.any。 */
  function requestSignal(job: JobRecord): AbortSignal {
    const controller = new AbortController();
    const timeout = timeoutSignal(pageTimeoutMs);
    const abort = () => controller.abort();
    if (timeout.aborted || job.abortController.signal.aborted) controller.abort();
    else {
      timeout.addEventListener("abort", abort, { once: true });
      job.abortController.signal.addEventListener("abort", abort, { once: true });
    }
    return controller.signal;
  }

  function linkedRequestSignal(j: JobRecord, upstream?: AbortSignal | null): { signal: AbortSignal; cleanup: () => void } {
    if (!upstream) return { signal: j.abortController.signal, cleanup: () => {} };
    const merged = new AbortController();
    const forward = () => merged.abort();
    if (j.abortController.signal.aborted || upstream.aborted) {
      merged.abort();
      return { signal: merged.signal, cleanup: () => {} };
    }
    j.abortController.signal.addEventListener("abort", forward, { once: true });
    upstream.addEventListener("abort", forward, { once: true });
    return {
      signal: merged.signal,
      cleanup: () => {
        j.abortController.signal.removeEventListener("abort", forward);
        upstream.removeEventListener("abort", forward);
      },
    };
  }

  function jobFetch(j: JobRecord): (url: string, init?: RequestInit) => Promise<Response> {
    // 注入的 mock（冒烟测试）仍绑定任务取消信号，让强制取消可立刻中断在途请求。
    if (baseRemoteFetch !== remoteScannerFetch || !j.remoteBase) {
      return (url: string, init?: RequestInit) => {
        if (j.cancelled) return Promise.reject(cancelledError(j));
        const { signal, cleanup } = linkedRequestSignal(j, init?.signal);
        try {
          return baseRemoteFetch(url, { ...init, signal }).finally(cleanup);
        } catch (error) {
          cleanup();
          return Promise.reject(error);
        }
      };
    }
    // 快照：用创建时的 base/key，避免切服后把 A 的 session 发往 B
    return (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(url);
      const resolved = isAbsolute ? url : `${j.remoteBase}${url.startsWith("/") ? url : `/${url}`}`;
      if (isAbsolute && !isResolvedUrlMatchingServerBase(resolved, j.remoteBase)) {
        return Promise.reject(new Error("上传请求目标与任务绑定服务器不一致，拒绝发送凭据"));
      }
      const sendsCredential = Boolean(j.apiKey) || headers.has("X-Api-Key") || headers.has("Authorization");
      // 安全（R32）：快照里记的是**建任务时**的地址，闸门必须按这个地址判，
      // 否则「先配 https 建任务、再改成 http」会把 Key 送到明文目标上。
      if (sendsCredential) {
        try {
          assertCredentialTransportAllowed(j.remoteBase);
        } catch (error) {
          // 走 rejected promise 而不是同步抛：调用点有的在事件回调里，同步异常会逃出队列的错误处理
          return Promise.reject(error);
        }
      }
      if (j.apiKey && !headers.has("X-Api-Key")) headers.set("X-Api-Key", j.apiKey);
      // 与 remoteScannerFetch 同一口径：先装好编码限制，再创建远端请求。
      return ensureScannerRemoteGate().then(() => {
        if (j.cancelled) throw cancelledError(j);
        const { signal, cleanup } = linkedRequestSignal(j, init?.signal);
        return fetch(resolved, { ...init, headers, signal }).finally(cleanup);
      });
    };
  }

  const jobs: JobRecord[] = [];
  // Keep small version receipts after a completed task releases its image data.
  const sessionVersions = new Map<string, string>();
  const sessionLayouts = new Map<string, string>();
  const sessionGradingVersions = new Map<string, string>();
  const versionKey = (job: JobRecord, sessionId: string) => JSON.stringify([job.remoteBase, job.cardId, sessionId]);
  function rememberSessionVersion(job: JobRecord, sessionId: string): void {
    const key = versionKey(job, sessionId);
    sessionVersions.set(key, job.cardVersion);
    try { localStorage.setItem(`projectx_scanner_session_version/${key}`, job.cardVersion); }
    catch { /* In-memory receipts still work when browser storage is unavailable. */ }
    if (job.layoutFingerprint) {
      sessionLayouts.set(key, job.layoutFingerprint);
      try { localStorage.setItem(`projectx_scanner_session_layout/${key}`, job.layoutFingerprint); }
      catch { /* In-memory receipts still work when browser storage is unavailable. */ }
    }
    if (job.gradingVersion) {
      sessionGradingVersions.set(key, job.gradingVersion);
      try { localStorage.setItem(`projectx_scanner_session_grading/${key}`, job.gradingVersion); }
      catch { /* In-memory receipts still work when browser storage is unavailable. */ }
    }
  }
  function rememberedSessionVersion(job: JobRecord, sessionId: string): string | undefined {
    const key = versionKey(job, sessionId);
    const cached = sessionVersions.get(key);
    if (cached) return cached;
    try {
      const saved = localStorage.getItem(`projectx_scanner_session_version/${key}`);
      return saved && /^[0-9a-f]{24}$/i.test(saved) ? saved : undefined;
    } catch { return undefined; }
  }
  function rememberedSessionLayout(job: JobRecord, sessionId: string): string | undefined {
    const key = versionKey(job, sessionId);
    const cached = sessionLayouts.get(key);
    if (cached) return cached;
    try {
      const saved = localStorage.getItem(`projectx_scanner_session_layout/${key}`);
      return saved && /^[0-9a-f]{24}$/i.test(saved) ? saved : undefined;
    } catch { return undefined; }
  }
  function rememberedSessionGrading(job: JobRecord, sessionId: string): string | undefined {
    const key = versionKey(job, sessionId);
    const cached = sessionGradingVersions.get(key);
    if (cached) return cached;
    try {
      const saved = localStorage.getItem(`projectx_scanner_session_grading/${key}`);
      return saved && /^[0-9a-f]{24}$/i.test(saved) ? saved : undefined;
    } catch { return undefined; }
  }

  function recoveryGroup(job: JobRecord): string | null {
    if (job.kind !== "scan" || !job.localSessionId) return null;
    const groups = new Set(job.pages.map(page => page.input.groupId));
    return groups.size === 1 ? [...groups][0] ?? null : null;
  }

  function persistRecovery(job: JobRecord, completed = false): void {
    if (job.cancelled) return;
    const groupId = recoveryGroup(job);
    if (groupId === null || !job.remoteSessionId) return;
    writeScanUploadRecovery(job.cardId, job.localSessionId!, groupId, {
      remoteBase: job.remoteBase, remoteSessionId: job.remoteSessionId, cardVersion: job.cardVersion,
      completed, dpi: job.dpi, paperSize: job.paperSize, identityMode: job.identityMode,
      pendingStudentId: job.pendingStudentId,
      pages: job.pages.map(page => ({ pageNum: page.input.pageNum, side: page.input.side,
        layoutPage: page.input.layoutPage, recordId: page.input.recordId, studentId: page.input.studentId,
        token: page.token, done: page.done, recognizedStudentId: page.studentId })),
    });
  }

  function restoreRecovery(job: JobRecord): void {
    const groupId = recoveryGroup(job);
    if (groupId === null) return;
    const saved = readScanUploadRecovery(job.cardId, job.localSessionId!, groupId);
    if (!saved) return;
    if (saved.completed) throw new Error("这份卷已经上传完成，请从服务器成绩修改进入订正");
    if (saved.remoteBase !== job.remoteBase) throw new Error("这份卷尚未上传完成，请切回原服务器后续传");
    if (saved.cardVersion !== job.cardVersion || saved.identityMode !== job.identityMode
      || saved.pages.length !== job.pages.length || saved.pages.some((page, i) => {
        const input = job.pages[i].input;
        return page.pageNum !== input.pageNum || page.side !== input.side || page.layoutPage !== input.layoutPage
          || page.recordId !== input.recordId;
      })) throw new Error("原卷版本或页序已改变，请核对原上传会话后再处理");
    job.remoteSessionId = saved.remoteSessionId;
    job.dpi = saved.dpi;
    job.paperSize = saved.paperSize;
    job.pendingStudentId = saved.pendingStudentId;
    saved.pages.forEach((page, index) => {
      const target = job.pages[index];
      target.token = page.token;
      target.done = page.done;
      target.studentId = page.recognizedStudentId;
      target.input.studentId = page.studentId;
    });
    job.message = "已恢复原上传会话，继续上传未完成的页面";
  }
  const listeners = new Set<() => void>();
  let snapshot: UploadManagerSnapshot = { jobs: [], activeJobId: null, queuedCount: 0 };
  let running = false;

  function notify(): void {
    snapshot = {
      jobs: jobs.map((j) => ({
        id: j.id,
        remoteSessionId: j.remoteSessionId,
        kind: j.kind,
        name: j.name,
        cardId: j.cardId,
        status: j.status,
        uploaded: j.pages.filter((p) => p.done).length,
        total: j.pages.length,
        currentPageNum:
          j.status === "uploading"
            ? (j.pages.find((p) => !p.done && !p.failed)?.input.pageNum ?? null)
            : null,
        failedPages: j.pages.filter((p) => p.failed).map((p) => p.input.pageNum),
        message: j.message,
        createdAt: j.createdAt,
        failures: j.failures,
        notice: j.notice,
        canCorrectStudentId: new Set(j.pages.map(p => p.input.groupId ?? `sheet:${p.input.pageNum}`)).size === 1,
        reviewCards: j.reviewCards,
        examId: j.examId ?? null,
        results: j.results,
        resultRows: j.resultRows,
      })),
      activeJobId:
        // cancelled 是终态:不再算“活动任务”（审查 P2:此前注销后仍被算）
        jobs.find((j) => !["queued", "done", "error", "cancelled"].includes(j.status))?.id ?? null,
      queuedCount: jobs.filter((j) => j.status === "queued").length,
    };
    for (const l of listeners) {
      try {
        l();
      } catch {
        /* 订阅方异常不阻断通知 */
      }
    }
  }

  function setStatus(j: JobRecord, status: UploadJobStatus, message?: string): void {
    j.status = status;
    if (message !== undefined) j.message = message;
    notify();
  }

/**
   * 是否应暂停某任务：
   * - 任务的快照服务器地址与当前配置不一致（已切到另一台服务器）→ 视为孤悬任务，
   *   不能靠全局在线状态判断其可达性，恒保持暂停（避免「重试又暂停」死循环）。
   * - 否则按全局探活判定（离线 / 未启用远端 API / 断网）。
   */
  function shouldPauseNow(j?: JobRecord): boolean {
    if (j && j.remoteBase) {
      const currentBase = readRemoteBase();
      if (currentBase && j.remoteBase !== currentBase) return true;
      // 审查 P1-1：绑定了远端考试的任务必须发往原服务器；若服务器配置被清空同样暂停。
      if (j.remoteExamId !== null && !currentBase) return true;
    }
    const kind = getServerKind();
    return kind === "offline" || kind === "api_disabled";
  }

  function waitForResume(j: JobRecord): Promise<void> {
    return new Promise<void>((resolve) => {
      j.pauseWaiter = resolve;
    });
  }

  function wakePausedJob(j: JobRecord): void {
    const waiter = j.pauseWaiter;
    j.pauseWaiter = null;
    waiter?.();
  }

/** 网络/探活变化时由接线层调用：放行满足恢复条件的暂停任务（孤悬任务维持暂停） */
  function notifyNetworkChanged(): void {
    const currentBase = readRemoteBase();
    for (const j of jobs) {
      if (j.status === "paused" && !shouldPauseNow(j)) {
        // 审查 P1-4：切回原服务器时，仅从原服务器专属槽位刷新尚未建会话任务的 API Key，绝不混入其他服务器密钥。
        if (!j.remoteSessionId && j.remoteBase && j.remoteBase === currentBase) {
          j.apiKey = getStoredApiKey(j.remoteBase);
        }
        wakePausedJob(j);
      }
    }
  }

  async function createSession(j: JobRecord): Promise<{ sessionId: string; tokens: string[] }> {
    // 安全 R35：不知道本机用的是哪一版卡就不要上传——服务器无法核验，
    // 旧布局/旧答案算出来的分数会静默进到别人的成绩里。
    if (!j.cardVersion) {
      // 重试也不会凭空多出本机版本号，按不可重试错误立即失败，把提示原样交给用户
      throw Object.assign(new Error("未能确定本机答题卡版本，请重新选择该答题卡（联网同步）后再上传"), { noRetry: true });
    }
    const fetcher = jobFetch(j);
    // 审查 P1-1：已显式绑定远端考试的任务必须严格匹配原服务器地址，禁止省略 examId 退化上传到另一台服务器。
    const normalizedOrigin = (j.remoteExamServerUrl ?? "").trim().replace(/\/+$/, "");
    let explicitExamId: number | undefined;
    if (j.remoteExamId != null) {
      if (
        !Number.isSafeInteger(j.remoteExamId)
        || j.remoteExamId <= 0
        || !normalizedOrigin
        || normalizedOrigin !== j.remoteBase
        || (readRemoteBase() && readRemoteBase() !== j.remoteBase)
      ) {
        throw Object.assign(
          new Error("所选远端考试与当前服务器不一致，已阻止上传；请切回原服务器后重试"),
          { noRetry: true }
        );
      }
      explicitExamId = j.remoteExamId;
    }
    const res = await fetcher("/api/scanner/upload/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cardId: j.cardId,
        ...(explicitExamId !== undefined ? { examId: explicitExamId } : {}),
        cardVersion: j.cardVersion,
        ...(j.layoutFingerprint ? { layoutFingerprint: j.layoutFingerprint } : {}),
        ...(j.gradingVersion ? { gradingVersion: j.gradingVersion } : {}),
        name: j.name,
        dpi: j.dpi,
        paperSize: j.paperSize,
        identityMode: j.identityMode,
        pageCount: j.pages.length,
      }),
      signal: requestSignal(j),
    });
    if (!res.ok) throw await httpError(res);
    const data = (await res.json()) as { sessionId: string; uploadTokens: string[] };
    if (!data.sessionId || !Array.isArray(data.uploadTokens) || data.uploadTokens.length < j.pages.length) {
      throw new Error("服务端返回的会话或上传令牌异常");
    }
    return { sessionId: data.sessionId, tokens: data.uploadTokens };
  }

  /**
   * 扫描端复用缓存：404 / 超时 / 5xx / 畸形 JSON 都当未命中，退回本机 includeCrops 识别。
   * 401/403 与版本冲突仍向上抛出，不能静默吞掉。
   */
  async function tryReuseScanUploadPayload(
    j: JobRecord,
    payloadUrl: string,
    cardVersion: string,
  ): Promise<UploadRecognition | null> {
    try {
      const cached = await (deps.localFetch ?? authFetch)(payloadUrl, { signal: requestSignal(j) });
      if (cached.ok) {
        let result: UploadRecognition;
        try {
          result = await cached.json() as UploadRecognition;
        } catch {
          return null;
        }
        // 老师改完答案后会重存订正快照，单页混合哈希变成新值而会话仍是旧值；
        // 只要识别几何仍属于同一版式就可以复用，不能因答案变化永久拒绝补传。
        const geometryMismatch = result.layoutFingerprint && j.layoutFingerprint
          ? result.layoutFingerprint !== j.layoutFingerprint
          : Boolean(result.cardVersion && result.cardVersion !== cardVersion);
        if (geometryMismatch) {
          throw Object.assign(new Error("答题卡版式已变化，请重新识别后上传"), { noRetry: true });
        }
        return result;
      }
      if (cached.status === 404) return null;
      if (cached.status === 401 || cached.status === 403) throw await httpError(cached);
      return null;
    } catch (error) {
      if (error && typeof error === "object" && "noRetry" in error) throw error;
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403) throw error;
      return null;
    }
  }

  async function recognizeFreshPage(j: JobRecord, page: PageRecord, blobData: Blob): Promise<UploadRecognition> {
    const localForm = new FormData();
    localForm.append("file", blobData, `page_${page.input.pageNum}.jpg`);
    localForm.append("page", String(page.input.layoutPage ?? (page.input.side === "back" ? 2 : 1)));
    localForm.append("dpi", String(j.dpi));
    localForm.append("includeCrops", "1");
    localForm.append("identityMode", j.identityMode);
    localForm.append("cardVersion", j.cardVersion);
    const recognized = await (deps.localFetch ?? authFetch)(`/api/cards/${encodeURIComponent(j.cardId)}/recognition`, {
      method: "POST", body: localForm, signal: requestSignal(j),
    });
    if (!recognized.ok) {
      const error = await httpError(recognized);
      const detail = recognized.status === 413
        ? `单张图片 ${(blobData.size / 1024 / 1024).toFixed(1)} MiB 超过接收限制，请降低扫描分辨率或转换为 PNG/JPEG 后重试`
        : error.message;
      error.message = `本机识别失败（HTTP ${recognized.status}）：${detail}`;
      throw error;
    }
    return await recognized.json() as UploadRecognition;
  }

  async function prepareUploadPage(j: JobRecord, page: PageRecord): Promise<void> {
    const blobData = await page.input.getBlob();
    if (j.cancelled) return;
    // Linux receives recognition data; the Windows client owns the native recognizer.
    const recordId = page.input.recordId;
    const payloadUrl = j.kind === "scan" && recordId
      ? `/api/scanner/record/${encodeURIComponent(recordId)}/upload-payload` : page.input.uploadPayloadUrl;
    const cached = payloadUrl ? await tryReuseScanUploadPayload(j, payloadUrl, j.cardVersion) : null;
    if (j.cancelled) return;
    const recognition = cached ?? await recognizeFreshPage(j, page, blobData);
    if (j.cancelled) return;
    // Versioned upload-payload may embed a correction snapshot, but teachers can still save
    // newer edits after the job was queued — always re-read the persisted correction document.
    const savedCorrection = await page.input.getCorrection?.();
    if (j.cancelled) return;
    if (savedCorrection) {
      recognition.questions = savedCorrection.questions;
      recognition.subjectiveQuestions = savedCorrection.subjectiveQuestions;
      recognition.studentId = savedCorrection.studentId;
      if (recognition.geometry && (recognition.identity as { status?: string } | undefined)?.status !== "rejected") recognition.status = "ok";
    }
    let historicalId: string | undefined;
    if (!cached && !savedCorrection && !page.input.studentId && page.input.fallbackStudentId && recordId) {
      const response = await (deps.localFetch ?? authFetch)(`/api/scanner/record/${encodeURIComponent(recordId)}`, {
        signal: requestSignal(j),
      });
      if (!response.ok) throw await httpError(response);
      const record = await response.json() as { student_id?: string | null };
      if (j.cancelled) return;
      // A later side with no stored ID must be checked against its anchor using its own OCR.
      historicalId = record.student_id || (page.anchor ? undefined : page.input.fallbackStudentId);
    }
    const override = page.input.studentId || historicalId;
    if (!savedCorrection && override) applyScanStudentId(recognition, override);
    if (page.anchor) {
      const inherited = page.anchor.studentId;
      if (recognition.studentId?.value && recognition.studentId.value !== inherited?.value) {
        throw new Error("同一份答题卡正反面学号不一致，请核对后重新上传");
      }
      if (!recognition.studentId?.value && inherited) applyScanStudentId(recognition, inherited.value, true);
    }
    if (recognition.status === "failed" || !recognition.studentId?.value) {
      throw new Error("本机未识别到有效学号，请检查答题卡后重试上传");
    }
    page.studentId = { status: recognition.studentId.status, value: recognition.studentId.value };
    let cropForm: FormData | undefined;
    if (recognition.cropImages?.length) {
      cropForm = new FormData();
      const manifest = recognition.cropImages.map(({ dataBase64, ...crop }, index) => {
        const fileName = `crop_${index}.png`;
        const bytes = Uint8Array.from(atob(dataBase64), c => c.charCodeAt(0));
        cropForm!.append("crops", new Blob([bytes], { type: "image/png" }), fileName);
        return { ...crop, fileName };
      });
      cropForm.append("manifest", JSON.stringify(manifest));
    }
    const cropCount = recognition.cropImages?.length ?? 0;
    delete recognition.cropImages;
    page.prepared = { image: blobData, recognition, cropForm, cropCount };
  }

  async function uploadPageImage(j: JobRecord, page: PageRecord): Promise<void> {
    const { image: blobData, recognition } = page.prepared!;
    const form = new FormData();
    form.append("image", blobData, `page_${page.input.pageNum}.jpg`);
    form.append("token", page.token);
    form.append("pageNum", String(page.input.pageNum));
    form.append("side", page.input.side);
    form.append("recognition", JSON.stringify({
      status: recognition.status, studentId: recognition.studentId, identity: recognition.identity,
      geometry: recognition.geometry, pageNumber: recognition.pageNumber,
      questions: recognition.questions, subjectiveQuestions: recognition.subjectiveQuestions,
    }));
    const fetcher = jobFetch(j);
    const res = await fetcher(`/api/scanner/upload/sessions/${j.remoteSessionId}/pages`, {
      method: "POST",
      body: form,
      signal: requestSignal(j),
    });
    if (j.cancelled) return;
    if (!res.ok) throw await httpError(res);
    if (page.prepared!.cropForm) {
      const { fileName } = await res.json() as { fileName?: string };
      if (j.cancelled) return;
      if (fileName) page.prepared!.cropForm.set("imageReceipt", fileName);
    }
    page.imageUploaded = true;
  }

  async function uploadPageCrops(j: JobRecord, page: PageRecord): Promise<void> {
    const { cropForm, cropCount } = page.prepared!;
    if (cropForm) {
      const fetcher = jobFetch(j);
      const cropResponse = await fetcher(`/api/scanner/upload/sessions/${j.remoteSessionId}/pages/${page.token}/crops`, {
        method: "POST", body: cropForm, signal: requestSignal(j),
      });
      if (j.cancelled) return;
      if (!cropResponse.ok) {
        const error = await httpError(cropResponse);
        if (j.cancelled) return;
        if (error.status === 409 && error.code === "SCAN_IMAGE_REPLACED") {
          page.imageUploaded = false;
          page.prepared = undefined;
        }
        throw error;
      }
      const saved = await cropResponse.json();
      if (saved.skipped || saved.count !== cropCount) throw new Error("部分阅卷图块保存失败，请重试上传");
    }
  }

  async function completeSession(j: JobRecord): Promise<void> {
    const fetcher = jobFetch(j);
    const res = await fetcher(`/api/scanner/upload/sessions/${j.remoteSessionId}/complete`, {
      method: "POST",
      // 安全 R35：完成时再报一次版本——从扫描到入库可能隔很久，服务器上的卡若已改动，
      // 这一批就不能入库（服务端返回 409 CARD_VERSION_MISMATCH）。
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cardVersion: j.cardVersion,
        ...(j.layoutFingerprint ? { layoutFingerprint: j.layoutFingerprint } : {}),
      }),
      signal: requestSignal(j),
    });
    if (j.cancelled) return;
    if (!res.ok) {
      const body = await res.clone().json().catch(() => ({}));
      if (j.cancelled) return;
      if (Array.isArray(body.failures)) {
        j.failures = body.failures;
        j.reviewCards = pendingReviewCards(j.remoteSessionId!, body);
        const affected = new Set<string>(body.failures.flatMap((f: ScanBatchFailure) => f.conflicts?.map(c => c.sessionId) ?? []));
        for (const other of jobs) if (other !== j && other.remoteBase === j.remoteBase && other.remoteSessionId && affected.has(other.remoteSessionId)) {
          other.notice = "相关重复学号卷需核对；扫描和上传继续进行";
          // An in-flight or queued task must finish its own upload. A withdrawn
          // saved grade must stop displaying success, while retaining recovery.
          if (other.status === "done" || other.status === "error") {
            other.status = "error";
            other.message = "重复学号：原已保存成绩已撤出，请核对新旧卷";
          }
          // Describe only attempts belonging to this task, keeping all evidence.
          const localFailures: ScanBatchFailure[] = body.failures.flatMap((failure: ScanBatchFailure) =>
            (failure.conflicts ?? []).filter(card => card.sessionId === other.remoteSessionId)
              .map(card => ({ ...failure, groupId: card.groupId, studentId: card.studentId, pages: card.pages })));
          other.failures = [...new Map([...(other.failures ?? []), ...localFailures].map(f => [f.groupId, f])).values()];
        }
        notify();
      }
      throw await httpError(res);
    }
    const body = await res.json().catch(() => ({}));
    if (j.cancelled) return;
    j.failures = undefined;
    j.notice = undefined;
    j.reviewCards = body.reviewCards;
  }

  /**
   * 单阶段重试执行器：
   * - 每轮循环开头检查断线（离线/api_disabled）→ 转 paused 并挂起等待恢复；
   * - 配置类 4xx（isConfigError）确定性失败，不消耗重试直接上抛；
   * - 其余失败按退避自动重试至多 AUTO_RETRY_EXTRA 次；耗尽后：api_disabled/离线 →
   *   转入暂停（保留重试机会），否则上抛；
   * - 恢复后从当前操作原地继续（resumePhase 由调用方维护）。
   */
  function cancelledError(j: JobRecord): Error {
    return new Error(`上传任务 ${j.id} 已取消`);
  }

  async function runWithRetry<T>(j: JobRecord, phaseLabel: string, fn: () => Promise<T>): Promise<T> {
    let tries = 0;
    for (;;) {
      if (j.cancelled) throw cancelledError(j);
      if (shouldPauseNow(j)) {
        const paused = waitForResume(j);
        const currentBase = readRemoteBase();
        const serverSwitched = Boolean(j.remoteBase && currentBase !== j.remoteBase);
        setStatus(
          j,
          "paused",
          serverSwitched
            ? (j.remoteExamId !== null
              ? `${phaseLabel}暂停：所选考试属于原服务器（${j.remoteBase}），请切回原服务器后继续`
              : `${phaseLabel}暂停：服务器已切换，原任务需取消后重新上传`)
            : `${phaseLabel}中断：已断线，网络恢复后将自动续传`,
        );
        await paused;
        if (j.cancelled) throw cancelledError(j);
        setStatus(j, j.resumePhase, `网络已恢复，继续${phaseLabel}`);
        continue;
      }
      try {
        const value = await fn();
        // 取消发生在请求途中时，fn 可能正常返回；不再继续后续阶段。
        if (j.cancelled) throw cancelledError(j);
        return value;
      } catch (err) {
        if (j.cancelled) throw cancelledError(j);
        if (isConfigError(err)) throw err;
        tries += 1;
        if (tries > AUTO_RETRY_EXTRA) {
          if (shouldPauseNow(j)) {
            tries = 0; // 暂停后恢复重新给满重试预算
            const paused = waitForResume(j);
            setStatus(j, "paused", `${phaseLabel}失败：${friendlyErr(err)}，已断线等待恢复…`);
            await paused;
            if (j.cancelled) throw cancelledError(j);
            setStatus(j, j.resumePhase, `网络已恢复，继续${phaseLabel}`);
            continue;
          }
          throw err;
        }
        const backoffMs = RETRY_BACKOFF_MS[Math.min(tries - 1, RETRY_BACKOFF_MS.length - 1)];
        await new Promise<void>((resolve) => {
          if (j.cancelled || j.abortController.signal.aborted) { resolve(); return; }
          const onAbort = () => resolve();
          j.abortController.signal.addEventListener("abort", onAbort, { once: true });
          void sleep(backoffMs).then(() => {
            j.abortController.signal.removeEventListener("abort", onAbort);
            resolve();
          });
        });
      }
    }
  }

  async function runJob(j: JobRecord): Promise<void> {
    // Phase 1: 创建会话（retryFailed 复用既有会话时跳过）
    if (!j.remoteSessionId) {
      j.resumePhase = "creating";
      setStatus(j, "creating", "正在创建上传会话…");
      try {
        const { sessionId, tokens } = await runWithRetry(j, "创建会话", () => createSession(j));
        if (j.cancelled) return;
        j.remoteSessionId = sessionId;
        rememberSessionVersion(j, sessionId);
        j.pages.forEach((p, i) => {
          p.token = tokens[i];
        });
        // Save the remote identity before sending pages. Closing a failed card can then restore this same session.
        persistRecovery(j);
      } catch (err) {
        if (j.cancelled) return;
        setStatus(j, "error", `创建会话失败：${friendlyErr(err)}`);
        return;
      }
    }

    // Successful sides have already released their blobs. Correct their stored
    // metadata through the existing group endpoint before sending failed sides.
    if (j.pendingStudentId) {
      j.resumePhase = "uploading";
      setStatus(j, "uploading", "正在同步已上传面的订正学号…");
      try {
        await runWithRetry(j, "订正学号", async () => {
          const fetcher = jobFetch(j);
          const response = await fetcher(`/api/scanner/upload/sessions/${j.remoteSessionId}/results`, {
            signal: requestSignal(j),
          });
          if (!response.ok) throw await httpError(response);
          const batch = await response.json() as ScanBatchResponse;
          if (j.cancelled) return;
          const completed = j.pages.filter(page => page.done);
          const groups = [...batch.results.map(result => ({ ...result, saved: result.saved })),
            ...batch.failures.map(failure => ({ ...failure, saved: false })),
            ...(batch.reviewCards ?? []).filter(card => card.sessionId === j.remoteSessionId)
              .map(card => ({ ...card, saved: !!card.previouslySaved }))];
          const matched = groups.filter(group => group.pages.some(page => completed.some(p => p.token === page.recordId)));
          const targets = new Map(matched.map(group => [group.groupId, group]));
          if (completed.some(page => ![...targets.values()].some(group => group.pages.some(p => p.recordId === page.token)))
            || matched.some(group => group.saved)) {
            throw Object.assign(new Error("已上传面缺少可订正的原卷记录，请刷新服务器结果后核对"), { noRetry: true });
          }
          for (const groupId of targets.keys()) {
            const corrected = await fetcher(`/api/scanner/upload/sessions/${j.remoteSessionId}/correct`, {
              method: "POST", headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ groupId, studentId: j.pendingStudentId }), signal: requestSignal(j),
            });
            if (j.cancelled) return;
            if (!corrected.ok) throw await httpError(corrected);
          }
          for (const page of completed) page.studentId = { status: "ok", value: j.pendingStudentId! };
        });
        if (j.cancelled) return;
        j.pendingStudentId = undefined;
        persistRecovery(j);
      } catch (error) {
        if (j.cancelled) return;
        // Keep a failed-page marker so correction can be retried with another ID.
        for (const page of j.pages) if (!page.done) page.failed = true;
        setStatus(j, "error", `订正已上传面失败：${friendlyErr(error)}`);
        return;
      }
    }

    // Phase 2: 逐页串行上传（失败页记录后继续，不打断批次）
    j.resumePhase = "uploading";
    let lastErrMsg = "";
    for (const page of j.pages) {
      if (j.cancelled) return;
      if (page.done || page.failed) continue;
      setStatus(j, "uploading", `正在上传第 ${j.pages.indexOf(page) + 1}/${j.pages.length} 面（第 ${page.input.pageNum} 张${page.input.side === "front" ? "正面" : "背面"}）`);
      try {
        if (page.pairingError) throw new Error(page.pairingError);
        if (page.anchor && !page.anchor.done) throw new Error("同份答题卡的首页尚未成功，请重试失败页；背面不会借用其他学生的学号");
        if (!page.prepared) await runWithRetry(j, "准备识别结果", () => prepareUploadPage(j, page));
        if (!page.imageUploaded) await runWithRetry(j, "上传原图", () => uploadPageImage(j, page));
        await runWithRetry(j, "上传切图", () => uploadPageCrops(j, page));
        if (j.cancelled) return;
        page.done = true;
        persistRecovery(j);
        releasePage(page);
        notify();
      } catch (err) {
        if (j.cancelled) return;
        page.failed = true;
        lastErrMsg = friendlyErr(err);
        notify();
      }
    }

    if (j.cancelled) return;
    const failedPages = j.pages.filter((p) => p.failed);
    if (failedPages.length > 0) {
      const nums = failedPages.map(p => `第 ${p.input.pageNum} 张${p.input.side === "front" ? "正面" : "背面"}`).join("、");
      for (const p of j.pages) {
        if (p.done && !p.failed) releasePage(p); // 失败页保留数据以供重试，成功页即刻释放
      }
      setStatus(
        j,
        "error",
        `${failedPages.length} 面上传失败（${nums}）：${lastErrMsg}。可点「重试失败页」续传`,
      );
      return; // 有失败页不发 complete：服务端会话保持 uploading 可续传
    }

    // Phase 3: 提交完成
    j.resumePhase = "completing";
    setStatus(j, "completing", "正在提交上传会话…");
    try {
      // A restart after complete succeeds must retry only complete, never overwrite completed pages.
      persistRecovery(j);
      await runWithRetry(j, "提交会话", () => completeSession(j));
      if (j.cancelled) return;
      persistRecovery(j, true);
      if (j.kind === "scan" && j.localSessionId && j.remoteSessionId) {
        for (const page of j.pages) if (page.input.groupId != null) {
          rememberUploadReceipt(j.cardId, j.localSessionId, page.input.groupId, {
            remoteBase: j.remoteBase, remoteSessionId: j.remoteSessionId, recordId: page.token,
          });
        }
      }
      const groupId = recoveryGroup(j);
      if (groupId !== null && rememberQueuedGroup(j.cardId, j.localSessionId!, groupId)) {
        forgetScanUploadRecovery(j.cardId, j.localSessionId!, groupId);
      }
      for (const p of j.pages) releasePage(p);
      setStatus(j, "done", `上传完成，${j.pages.length} 页已提交到服务器`);
    } catch (err) {
      if (j.cancelled) return;
      for (const p of j.pages) {
        if (p.done && !p.failed) releasePage(p);
      }
      setStatus(j, "error", `提交会话失败：${friendlyErr(err)}`);
    }
  }

  /** 全局串行泵：同一时刻只跑一个任务，避免带宽争抢；
   * 暂停中的活动任务会占住串行泵（后续任务本也会立即暂停），恢复后继续排空 */
  async function pump(): Promise<void> {
    if (running) return;
    running = true;
    try {
      for (;;) {
        const next = jobs.find((x) => x.status === "queued");
        if (!next) break;
        try {
          await runJob(next);
        } catch (err) {
          // 兜底：runJob 内部异常不应卡死队列
          if (next.cancelled) continue;
          if (next.status !== "done" && next.status !== "error" && next.status !== "cancelled") {
            next.status = "error";
            next.message = `上传任务异常中断：${err instanceof Error ? err.message : String(err)}`;
          }
          notify();
        }
      }
    } finally {
      running = false;
    }
  }

  function scanGroupJobs(cardId: string, groupId: string, localSessionId: string): JobRecord[] {
    return jobs.filter(job => job.kind === "scan" && job.cardId === cardId && job.localSessionId === localSessionId
      && job.pages.some(page => page.input.groupId === groupId));
  }

  /** 改分锁定看的是「同一份原卷的同一条组」，所以卡号缺失时按通配匹配内存任务。 */
  function lockableGroupJobs(cardId: string | null | undefined, groupId: string, localSessionId: string): JobRecord[] {
    return jobs.filter(job => job.kind === "scan" && job.localSessionId === localSessionId
      && job.pages.some(page => page.input.groupId === groupId)
      && (!cardId || job.cardId === cardId));
  }

  /**
   * 这一卷被上传挡住整卡改分的原因：
   * - `in-flight`：还在传输，等它结束或在进度卡里取消；
   * - `partial-pages`：有些页已经传出去、还有页失败可续传——可以「放弃续传」后改分；
   * - `completion-pending`：页都传完了只差提交（重复学号这类业务拒绝）——只能重试保存，
   *   放弃会留下已经建好的回执，下一次reload还会把同一份卷当新会话再传一遍（评审 P2）；
   * - `recovery-damaged`：本机恢复记录损坏，读不出远端会话与逐页进度。可能是「只差提交」，
   *   也可能是 complete 成功但响应丢了——放弃会把同一份原卷当新会话再传一遍并撤掉已有成绩，
   *   所以这里既不给放弃也不能改分，只能先核对服务器上的原会话再清除记录（评审 P2）。
   * 内存任务被 `dismissJob()` 摘掉后，未完成的恢复记录给出同样的判断。
   */
  function groupUploadBlock(cardId: string | null | undefined, groupId: string, localSessionId?: string): GroupUploadBlock {
    if (!localSessionId) return null;
    const groupJobs = lockableGroupJobs(cardId, groupId, localSessionId);
    if (groupJobs.some(job => isUploadingStatus(job.status))) return "in-flight";
    const failed = groupJobs.find(job => job.status === "error" && job.remoteSessionId);
    if (failed) return failed.pages.some(page => !page.done) ? "partial-pages" : "completion-pending";
    const state = scanUploadRecoveryState(cardId, localSessionId, groupId);
    if (state === "damaged") return "recovery-damaged";
    if (state === "partial-pages") return "partial-pages";
    return state === "completion-pending" ? "completion-pending" : null;
  }

  /**
   * 放弃这一卷的半成品续传：删掉恢复记录并摘掉该组的失败任务，改分随即解锁。
   * 远端那份会话永远等不到 complete，因此不会写入成绩；这一卷之后按新会话整卷重传。
   */
  function abandonGroupUpload(cardId: string, groupId: string, localSessionId: string): { ok: true } | { ok: false; message: string } {
    const block = groupUploadBlock(cardId, groupId, localSessionId);
    if (block === "in-flight") return { ok: false, message: "这卷正在上传，请等上传完成或在进度卡里取消任务。" };
    if (block === "completion-pending") {
      return { ok: false, message: "这卷的页面已上传，只差提交。请先重试保存或处理冲突卷；放弃会再传出一份原卷。" };
    }
    if (block === "recovery-damaged") {
      return { ok: false, message: "本机上传记录已损坏，无法确认服务器上这份卷是否已入库。请先核对原上传会话，再清除本机记录。" };
    }
    const groupJobs = lockableGroupJobs(cardId, groupId, localSessionId);
    const foreign = groupJobs.filter(job => job.pages.some(page => page.input.groupId !== groupId));
    if (foreign.length > 0) return { ok: false, message: "这条任务里还有其他试卷，请在进度卡里逐条重试或取消。" };
    for (const job of groupJobs) {
      for (const page of job.pages) releasePage(page);
      const index = jobs.indexOf(job);
      if (index >= 0) jobs.splice(index, 1);
    }
    forgetScanUploadRecovery(cardId, localSessionId, groupId);
    notify();
    return { ok: true };
  }

  /** 损坏记录里还能认出来的远端会话号（供界面告诉教师去核对哪一份），认不出就返回 null。 */
  function damagedRecoverySessionId(cardId: string, groupId: string, localSessionId: string): string | null {
    return groupUploadBlock(cardId, groupId, localSessionId) === "recovery-damaged"
      ? damagedScanUploadRecoverySessionId(cardId, localSessionId, groupId)
      : null;
  }

  /**
   * 教师已按提示到服务器核对过原会话（那一卷没有已保存的成绩）后，清掉损坏的恢复记录。
   * 清掉的记录可能是「已入库」的唯一线索，
   * 所以只在该状态下开放，且由调用方在核对后显式确认。
   */
  function discardDamagedRecovery(cardId: string, groupId: string, localSessionId: string): { ok: true; remoteSessionId: string | null } | { ok: false; message: string } {
    if (groupUploadBlock(cardId, groupId, localSessionId) !== "recovery-damaged") {
      return { ok: false, message: "这一卷没有损坏的恢复记录，不需要清除" };
    }
    const remoteSessionId = damagedScanUploadRecoverySessionId(cardId, localSessionId, groupId);
    forgetScanUploadRecovery(cardId, localSessionId, groupId);
    notify();
    return { ok: true, remoteSessionId };
  }

  /** 这份扫描原卷是否已经占住上传资格。导入任务没有本机会话号，不能拿来挡新扫描；缺会话号也不当通配。 */
  function hasGroupUpload(cardId: string, groupId: string, localSessionId?: string): boolean {
    if (!localSessionId) return false;
    return scanGroupJobs(cardId, groupId, localSessionId).some(job => {
      if (job.remoteSessionId) return true;
      return job.status === "queued" || job.status === "creating" || job.status === "uploading"
        || job.status === "paused" || job.status === "completing" || job.status === "done";
    });
  }

  /**
   * 删除本机原图前先和上传任务对齐。
   * 还在排队、且没建远端会话的任务直接取消，避免稍后读图 404 还提示重试。
   * 已建会话但尚未完成的任务保留原图用于续传，上传完成后保留完成标记。
   */
  function localGroupDeleteBlock(cardId: string, groupId: string, localSessionId: string): string | null {
    const inFlight = scanGroupJobs(cardId, groupId, localSessionId).some(job => job.status === "creating"
      || job.status === "uploading" || job.status === "completing" || job.status === "paused");
    if (inFlight) return "这份卷正在上传，请等上传结束再删除本机原图";
    let recovery: ReturnType<typeof readScanUploadRecovery>;
    try { recovery = readScanUploadRecovery(cardId, localSessionId, groupId); }
    // 损坏的记录既不能当「没传过」，也不该让删除入口直接抛异常：把读取错误原样当成拦下的理由。
    catch (error) { return error instanceof Error ? error.message : "上传恢复记录损坏，请保留本机原卷并核对服务器会话"; }
    return recovery && !recovery.completed ? "这份卷尚未上传完成，请恢复上传后再删除本机原图" : null;
  }

  function releaseGroupForLocalDelete(
    cardId: string, groupId: string, localSessionId: string, { force = false }: { force?: boolean } = {},
  ):
    { ok: true; forgetLedger: boolean } | { ok: false; message: string } {
    const matching = scanGroupJobs(cardId, groupId, localSessionId);
    if (force) {
      const isMixed = (job: JobRecord) => job.pages.some(page => page.input.groupId !== groupId);
      if (matching.some(job => isMixed(job) && job.status !== "done" && job.status !== "cancelled"
        && (job.status === "creating" || job.remoteSessionId !== null))) {
        // 远端已按任务内的全部卷分配页槽，不能删减其中一组。
        return { ok: false, message: "这份卷与其他卷共用上传会话，请先完成或取消该上传任务，再删除本机原图" };
      }
      // 成功提交后，完成标记接替恢复记录；若完成标记落盘失败，completed 恢复记录就是唯一的持久化回执，
      // 强制删本机原图（DELETE 请求可能失败）前必须显式保留，避免重开后处理重复建新远端会话。
      const hasCompletedReceipt = hasCompletedScanUploadRecovery(cardId, localSessionId, groupId);
      const forgetLedger = !matching.some(job => job.status === "done") && !isGroupQueued(cardId, localSessionId, groupId);
      if (!hasCompletedReceipt && scanUploadRecoveryState(cardId, localSessionId, groupId) !== "none") {
        forgetScanUploadRecovery(cardId, localSessionId, groupId);
      }
      for (const job of matching) {
        if (isMixed(job)) {
          if (job.status === "done") continue;
          job.pages = job.pages.filter(page => {
            if (page.input.groupId !== groupId) return true;
            releasePage(page);
            return false;
          });
          continue;
        }
        if (job.status === "done" && job.reviewCards?.length) continue;
        job.cancelled = true;
        job.abortController.abort();
        removeJob(job);
        wakePausedJob(job);
      }
      if (matching.length > 0) notify();
      return { ok: true, forgetLedger };
    }
    const message = localGroupDeleteBlock(cardId, groupId, localSessionId);
    if (message) return { ok: false, message };
    // 已经建出远端会话或已经传完的，留下入队标记，避免删掉本机图后再开一份回执。
    const forgetLedger = !matching.some(job => job.status === "done" || job.remoteSessionId != null)
      && !isGroupQueued(cardId, localSessionId, groupId);
    for (const job of matching) {
      if (job.status === "queued") cancelJob(job.id);
      else if (job.status === "error" || job.status === "cancelled") dismissJob(job.id);
    }
    return { ok: true, forgetLedger };
  }

  function startUpload(input: StartUploadInput): string {
    if (input.pages.length === 0) throw new Error("没有可上传的页面");
    const pages: PageRecord[] = input.pages.map(p => ({ input: { ...p }, token: "", done: false, failed: false }));
    // TWAIN front/back use the same physical pageNum. Sort deterministically even
    // when the database or reconnect delivers the back before the front.
    pages.sort((a, b) => a.input.pageNum - b.input.pageNum || (a.input.side === b.input.side ? 0 : a.input.side === "front" ? -1 : 1));
    const groups = new Map<string, PageRecord[]>();
    for (const page of pages) {
      const key = page.input.groupId ?? `sheet:${page.input.pageNum}`;
      const group = groups.get(key) ?? [];
      group.push(page);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const anchor = group.find(p => (p.input.layoutPage ?? (p.input.side === "front" ? 1 : 2)) === 1);
      const seen = new Set<number>();
      const duplicate = group.some(p => {
        const position = p.input.layoutPage ?? (p.input.side === "front" ? 1 : 2);
        if (seen.has(position)) return true;
        seen.add(position); return false;
      });
      for (const page of group) {
        if (duplicate) page.pairingError = "同份答题卡存在重复页面，请核对页序后重新上传";
        else if (!anchor) page.pairingError = "未找到同份答题卡的首页，请补齐正面后重新上传";
        else if (page !== anchor) page.anchor = anchor;
      }
    }
    // 审查 P2-1：严格区分「未指定远端考试（undefined/null）」与「非法显式参数」，后者直接拒绝建任务，
    // 禁止静默降级为无 examId 上传。
    let parsedRemoteExamId: number | null = null;
    let pinnedExamOrigin = "";
    if (input.remoteExamId !== undefined && input.remoteExamId !== null) {
      const origin = (input.remoteExamServerUrl ?? "").trim().replace(/\/+$/, "");
      if (
        typeof input.remoteExamId !== "number"
        || !Number.isSafeInteger(input.remoteExamId)
        || input.remoteExamId <= 0
        || !origin
      ) {
        throw new Error("非法的远端考试参数，已阻止创建上传任务");
      }
      parsedRemoteExamId = input.remoteExamId;
      pinnedExamOrigin = origin;
    }
    const currentRemoteBase = readRemoteBase();
    // 审查 P1-1 + P1-4：显式远端考试任务将 remoteBase 锁死在原考试所属服务器，且仅读取该服务器专属 API Key。
    const pinnedRemoteBase = pinnedExamOrigin || currentRemoteBase;
    const job: JobRecord = {
      id: genId(),
      kind: input.kind,
      name: input.name,
      cardId: input.cardId,
      localSessionId: input.localSessionId,
      examId: input.examId ?? null,
      remoteExamId: parsedRemoteExamId,
      remoteExamServerUrl: pinnedExamOrigin,
      cardVersion: input.cardVersion,
      layoutFingerprint: input.layoutFingerprint,
      gradingVersion: input.gradingVersion,
      dpi: input.dpi ?? 300,
      paperSize: input.paperSize ?? "A4",
      identityMode: input.identityMode ?? "strict",
      pages,
      status: "queued",
      resumePhase: "creating",
      remoteSessionId: null,
      trackResults: input.trackResults,
      message: "",
      createdAt: Date.now(),
      pauseWaiter: null,
      remoteBase: pinnedRemoteBase,
      apiKey: pinnedRemoteBase ? getStoredApiKey(pinnedRemoteBase) : null,
      cancelled: false,
      abortController: new AbortController(),
    };
    restoreRecovery(job);
    jobs.push(job);
    notify();
    void pump();
    return job.id;
  }

  /** 手动兜底：把彻底失败页重新入队（复用既有会话与 token，已成功页不重传） */
  function retryFailed(jobId: string): void {
    const j = jobs.find((x) => x.id === jobId);
    if (!j || j.status !== "error") return;
    // Before session creation, a corrected key can safely replace the failed
    // snapshot. Existing sessions remain owned by the original key, and a key
    // configured for another server must never be sent to this job's server.
    if (!j.remoteSessionId && j.remoteBase === readRemoteBase()) {
      j.apiKey = j.remoteBase ? getStoredApiKey(j.remoteBase) : null;
    }
    try { persistRecovery(j); }
    catch (error) { setStatus(j, "error", friendlyErr(error)); return; }
    for (const p of j.pages) {
      if (p.failed && !p.imageUploaded) p.prepared = undefined;
      p.failed = false;
    }
    j.message = "";
    j.status = "queued";
    notify();
    void pump();
  }

  /** 手动触发暂停任务的立即重试（若仍断线会再次进入暂停，作为反馈） */
  function retryPaused(jobId: string): void {
    const j = jobs.find((x) => x.id === jobId);
    if (j?.status === "paused") wakePausedJob(j);
  }

  function removeJob(job: JobRecord): void {
    for (const page of job.pages) releasePage(page);
    jobs.splice(jobs.indexOf(job), 1);
  }

  function cancelPendingJob(j: JobRecord): void {
    j.cancelled = true;
    j.abortController.abort();
    if (j.status === "queued") {
      removeJob(j);
      return;
    }
    for (const page of j.pages) releasePage(page);
    j.status = "cancelled";
    j.message = "任务已取消";
    wakePausedJob(j);
  }

  /**
   * 取消任务：排队任务直接移出；已暂停与在途（creating/uploading/completing）
   * 置取消并中断在途请求与退避等待，runWithRetry 随即退出；终态任务不可取消。
   */
  function cancelJob(jobId: string): void {
    const job = jobs.find(j => j.id === jobId);
    if (!job) return;
    if (job.status === "queued" || job.status === "paused") {
      cancelPendingJob(job);
      notify();
      return;
    }
    if (job.status === "creating" || job.status === "uploading" || job.status === "completing") {
      job.cancelled = true;
      job.abortController.abort();
      for (const page of job.pages) releasePage(page);
      job.status = "cancelled";
      job.message = "任务已取消";
      notify();
    }
  }

  function cancelPendingJobs(): void {
    const pending = jobs.filter(job => job.status === "queued" || job.status === "paused");
    for (const job of pending) cancelPendingJob(job);
    if (pending.length > 0) notify();
  }

  function isTerminal(job: JobRecord): boolean {
    return job.status === "cancelled" || job.status === "done" || job.status === "error";
  }

  /**
   * 移除终态任务（cancelled/done/error）并释放其页面资源。
   * 供进度卡「关闭」按钮调用——取消后的卡片不再悬浮到重启（审查 P2）。
   */
  function dismissJob(jobId: string): boolean {
    const job = jobs.find(j => j.id === jobId);
    if (!job || !isTerminal(job)) return false;
    removeJob(job);
    notify();
    return true;
  }

  function dismissTerminalJobs(scope: "all" | "error" = "all"): void {
    const terminal = jobs.filter(job => scope === "error" ? job.status === "error" : isTerminal(job));
    for (const job of terminal) removeJob(job);
    if (terminal.length > 0) notify();
  }

  function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getState(): UploadManagerSnapshot {
    return snapshot;
  }

  async function refreshResults(id: string, actionSessionIds: string[] = []): Promise<void> {
    const source = jobs.find(j => j.id === id);
    if (!source) return;
    // Capture the links before refreshing: a corrected response may no longer
    // contain the old conflicts, but their withdrawn jobs still need updating.
    const sessions = new Set([source.remoteSessionId, ...actionSessionIds,
      ...(source.reviewCards ?? []).map(card => card.sessionId),
      ...(source.failures ?? []).flatMap(failure => failure.conflicts?.map(card => card.sessionId) ?? [])]);
    const outcomes = await Promise.allSettled(jobs.filter(j => j.remoteBase === source.remoteBase && j.apiKey === source.apiKey && j.cardId === source.cardId
      && j.remoteSessionId && sessions.has(j.remoteSessionId) && (j.status === "done" || j.status === "error")).map(async job => {
      const revision = job.resultRevision = (job.resultRevision ?? 0) + 1;
      const response = await jobFetch(job)(`/api/scanner/upload/sessions/${job.remoteSessionId}/results`, {
        signal: requestSignal(job),
      });
      if (!response.ok) throw await httpError(response);
      const body = await response.json() as ScanBatchResponse;
      if (!jobs.includes(job) || revision !== job.resultRevision) return;
      job.results = body;
      if (job.trackResults) {
        job.resultRows = body.results.flatMap(result => result.pages.flatMap(page =>
          page.grading ? [{ pageNum: page.pageNum, side: page.side, row: page.grading }] : []));
      }
      // Corrected new attempts are pending too; keep their view/save actions even
      // after another session has been saved and the duplicate failures disappear.
      job.reviewCards = pendingReviewCards(job.remoteSessionId!, body);
      job.failures = body.failures;
      if (!body.failures?.length) job.notice = undefined;
      const allSaved = (body.results?.length > 0 || (body.discardedGroups ?? 0) > 0)
        && body.results.every((r: { saved: boolean }) => r.saved);
      if (!job.pages.some(p => p.failed)) {
        job.status = body.failures?.length || !allSaved ? "error" : "done";
        job.message = job.status === "done" ? `上传完成，${job.pages.length} 页已提交到服务器`
          : "仍有答题卡未保存，请核对后重新保存会话";
      }
      notify();
    }));
    const failed = outcomes.find(outcome => outcome.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
  }

  const pinnedRemoteFetch = (serverBase: string, path: string, init?: RequestInit) => {
    if (baseRemoteFetch === remoteScannerFetch && serverBase) {
      return remoteScannerFetch(`${serverBase}${path.startsWith("/") ? path : `/${path}`}`, init, { serverBase });
    }
    return baseRemoteFetch(path, init);
  };

  return {
    /** Only update freshly loaded preview rows, never the upload payload or persisted recognition. */
    async refreshUploadedScores(cardId: string, sessionId: string, rows: ScanBatchResult[], examId: number | null) {
      const bySession = new Map<string, Map<string, ScanBatchResult>>();
      const server = readRemoteBase();
      let missing = 0;
      for (const row of rows) {
        try {
          const receipt = readUploadReceipt(cardId, sessionId, row.groupId);
          if (!receipt) continue;
          if (receipt.remoteBase !== server) { missing++; continue; }
          const records = bySession.get(receipt.remoteSessionId) ?? new Map<string, ScanBatchResult>();
          records.set(receipt.recordId, row);
          bySession.set(receipt.remoteSessionId, records);
        } catch { missing++; }
      }
      const pending = bySession.entries();
      async function worker() {
        for (const [remoteId, records] of pending) {
          try {
            if (server !== readRemoteBase()) throw new Error("上传服务器已切换");
            const response = await pinnedRemoteFetch(
              server,
              `/api/scanner/upload/sessions/${encodeURIComponent(remoteId)}/saved-scores`,
              { signal: timeoutSignal(10000) }
            );
            const data = await response.json();
            if (!response.ok || server !== readRemoteBase() || data.cardId !== cardId
              || (examId !== null && data.examId !== examId) || !Array.isArray(data.scores)) continue;
            for (const score of data.scores) {
              if (!Array.isArray(score?.recordIds) || ![score.totalScore, score.objectiveScore, score.subjectiveScore].every(Number.isFinite)) continue;
              for (const id of score.recordIds) {
                const row = records.get(id);
                if (!row || row.studentId !== score.studentNumber) continue;
                Object.assign(row, { saved: true, totalScore: score.totalScore,
                  objectiveScore: score.objectiveScore, subjectiveScore: score.subjectiveScore });
                records.delete(id);
              }
            }
          } catch { /* 离线时保留本机预览，由调用方统一提示。 */ }
          finally { missing += records.size; }
        }
      }
      await Promise.all(Array.from({ length: Math.min(4, bySession.size) }, worker));
      return missing;
    },
    async regradeUploaded(cardId: string, sessionId: string, groupId: string, studentNumber: string, version: string, examId: number | null = null) {
      let receipt: ReturnType<typeof readUploadReceipt>;
      try {
        receipt = readUploadReceipt(cardId, sessionId, groupId);
      } catch {
        throw new Error("本机上传回执已损坏，请到服务端核对成绩");
      }
      if (!receipt) {
        if (isGroupQueued(cardId, sessionId, groupId)) throw new Error("缺少远端原卷回执，请到服务端核对成绩");
        return null; // 未上传卷随上传按服务器最新规则判分。
      }
      const server = readRemoteBase();
      if (receipt.remoteBase !== server) throw new Error("请切回原上传服务器再重判");
      let response: Response;
      let score: { saved?: boolean; totalScore?: number; objectiveScore?: number; subjectiveScore?: number; message?: string };
      try {
        response = await pinnedRemoteFetch(
          server,
          `/api/scanner/upload/sessions/${encodeURIComponent(receipt.remoteSessionId)}/regrade`,
          {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cardId, examId, studentNumber, version, recordId: receipt.recordId }),
            signal: timeoutSignal(20_000),
          },
        );
        try {
          score = await response.json();
        } catch (parseErr) {
          if ((parseErr instanceof DOMException && parseErr.name === "AbortError")
            || (parseErr instanceof Error && parseErr.name === "TimeoutError")) {
            throw new Error("重判请求超时");
          }
          throw new Error(response.ok ? "服务器响应异常，未能回读正式成绩" : `服务器返回错误（HTTP ${response.status}）`);
        }
      } catch (err) {
        if ((err instanceof DOMException && err.name === "AbortError")
          || (err instanceof Error && err.name === "TimeoutError")) {
          throw new Error("重判请求超时");
        }
        throw new Error(friendlyErr(err));
      }
      if (!response.ok || !score.saved || ![score.totalScore, score.objectiveScore, score.subjectiveScore].every(Number.isFinite)) {
        throw new Error(score.message || "未能回读正式成绩");
      }
      if (server !== readRemoteBase()) throw new Error("上传服务器已切换");
      for (const job of scanGroupJobs(cardId, groupId, sessionId)) job.resultRevision = (job.resultRevision ?? 0) + 1;
      notify();
      return { saved: true, totalScore: Number(score.totalScore), objectiveScore: Number(score.objectiveScore),
        subjectiveScore: Number(score.subjectiveScore) };
    },
    getFailedPageBlobs: async (id: string) => {
      const job = jobs.find(j => j.id === id);
      if (!job) throw new Error("上传任务已关闭");
      return Promise.all(job.pages.filter(p => p.failed).map(async page => ({
        recordId: page.token, pageNum: page.input.pageNum, side: page.input.side, blob: await page.input.getBlob(),
      })));
    },
    correctStudentId: (id: string, studentId: string) => {
      const job = jobs.find(j => j.id === id);
      if (!job || job.status !== "error" || !job.pages.some(p => p.failed)) throw new Error("此任务没有可订正的失败页");
      if (!/^[0-9A-Za-z_-]{1,64}$/.test(studentId)) throw new Error("请输入有效学号");
      if (new Set(job.pages.map(p => p.input.groupId ?? `sheet:${p.input.pageNum}`)).size !== 1) throw new Error("请逐份答题卡订正学号");
      for (const page of job.pages) {
        page.input.studentId = studentId;
        if (!page.done) { page.prepared = undefined; page.imageUploaded = false; }
      }
      if (job.pages.some(page => page.done)) job.pendingStudentId = studentId;
      retryFailed(id);
    },
    refreshResults,
    saveSession: async (id: string, sessionId: string, groupId?: string) => {
      const source = jobs.find(j => j.id === id);
      const owner = source && jobs.find(j => j.remoteSessionId === sessionId && j.remoteBase === source.remoteBase
        && j.apiKey === source.apiKey && j.cardId === source.cardId);
      const version = owner?.cardVersion ?? (source && rememberedSessionVersion(source, sessionId));
      const layout = owner?.layoutFingerprint ?? (source && rememberedSessionLayout(source, sessionId));
      if (!source) throw new Error("上传任务已关闭");
      for (const job of jobs) if (job.remoteBase === source.remoteBase && job.cardId === source.cardId) job.resultRevision = (job.resultRevision ?? 0) + 1;
      return jobFetch(owner ?? source)(`/api/scanner/upload/sessions/${encodeURIComponent(sessionId)}/complete`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(version ? { cardVersion: version } : {}),
          ...(layout ? { layoutFingerprint: layout } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
        }), signal: requestSignal(owner ?? source),
      });
    },
    requestJob: (id: string, url: string, init?: RequestInit) => {
      const job = jobs.find(j => j.id === id);
      if (!job) return Promise.reject(new Error("上传任务已关闭"));
      if (init?.method && init.method !== "GET") {
        for (const other of jobs) if (other.remoteBase === job.remoteBase && other.cardId === job.cardId) other.resultRevision = (other.resultRevision ?? 0) + 1;
      }
      return jobFetch(job)(url, init);
    },
    startUpload,
    /** 考试信息晚于入队到达时，只补上还不知道考试的本机会话任务。 */
    assignLocalSessionExamId(localSessionId: string, examId: number): void {
      let changed = false;
      for (const job of jobs) {
        if (job.localSessionId === localSessionId && job.examId == null) {
          job.examId = examId;
          changed = true;
        }
      }
      if (changed) notify();
    },
    hasGroupUpload,
    groupUploadBlock,
    abandonGroupUpload,
    damagedRecoverySessionId,
    discardDamagedRecovery,
    localGroupDeleteBlock,
    releaseGroupForLocalDelete,
    retryFailed,
    retryPaused,
    cancelJob,
    cancelPendingJobs,
    dismissJob,
    dismissTerminalJobs,
    notifyNetworkChanged,
    subscribe,
    getState,
  };
}

export type ScannerUploadManager = ReturnType<typeof createScannerUploadManager>;

/** 应用级单例。浏览器环境接线网络事件与探活信号；Node 冒烟脚本不受影响（无 window）。 */
export const scannerUploadManager = createScannerUploadManager();

if (typeof window !== "undefined") {
  window.addEventListener("online", () => scannerUploadManager.notifyNetworkChanged());
  window.addEventListener("offline", () => scannerUploadManager.notifyNetworkChanged());
  void serverStatus.subscribe(() => scannerUploadManager.notifyNetworkChanged());
}
