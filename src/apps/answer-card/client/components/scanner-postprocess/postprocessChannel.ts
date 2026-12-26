import { authFetch, mediaUrl } from "../../auth/api";
import { getScannerMode } from "../../lib/scannerMode";
import { scannerUploadManager } from "../../lib/scannerUploadManager";
import { parseCardVersion } from "../../../../../shared/cardVersion";
import type { ScanBatchResponse, ScanBatchResult } from "../../../../../shared/scanPages";
import type { CorrectionDocument } from "../../../../../shared/scanCorrection";

/**
 * 后处理页只有本地通道。
 *
 * 远端模式不直接打 `/api/scanner/upload/...`：本页持有的是本地 TWAIN sessionId，
 * 而上传端点认的是 `job.remoteSessionId`（两者不同域），且 `requestJob` 对已收尾的
 * job 直接 reject「上传任务已关闭」。补传由 `queueGroupUpload` 建远端会话，
 * 已完成的卷子通过上传管理器保存的远端回执重判和回读。
 */
export interface PostprocessChannel {
  localExam?: boolean;
  request(url: string, init?: RequestInit): Promise<Response>;
  results(sessionId: string): Promise<ScanBatchResponse>;
  /** 仅本地模式的入库通道（= 原 ScannerPanel「保存成绩」按钮的 POST results）。groupIds 只保存点名的正常组。 */
  saveResults(sessionId: string, groupIds: readonly string[]): Promise<ScanBatchResponse>;
  correctionUrl(sessionId: string, groupId: string): string;
  imageUrl(recordId: string): string;
  thumbnailUrl(recordId: string): string;
  discardUrl(sessionId: string, groupId: string): string;
  retryUrl(sessionId: string): string;
  retryGroupsUrl(sessionId: string): string;
  deleteGroupsUrl(sessionId: string): string;
}

/** 服务端拒绝时保留状态码：409 表示会话还没收尾，调用方要等待而不是当加载失败。 */
export class PostprocessHttpError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "PostprocessHttpError";
    this.status = status;
  }
}

async function readJson(res: Response): Promise<any> {
  const data = await res.json();
  if (!res.ok) throw new PostprocessHttpError(data?.message || `请求失败（HTTP ${res.status}）`, res.status);
  return data;
}

export function localChannel(opts?: { forcePreviewOnly?: boolean; localExam?: boolean }): PostprocessChannel {
  return {
    localExam: opts?.localExam,
    request: (url, init) => authFetch(url, init),
    // 与 ScannerPanel.readResults 同口径：图片去向为远端、或当前选中远端考试（P1-2）时一律走 previewOnly 只演算不落库，
    // 绝不在本机自动推断本机考试或写入本机 pending 回执 / 触发撤分。
    results: async sessionId => {
      const previewOnly = Boolean(opts?.forcePreviewOnly) || getScannerMode(opts?.localExam) === "remote";
      const res = previewOnly
        ? await authFetch(`/api/scanner/session/${sessionId}/results?previewOnly=1`)
        : await authFetch(`/api/scanner/session/${sessionId}/validate`, { method: "POST" });
      return readJson(res);
    },
    // 与原 ScannerPanel.saveSuccessful 同一端点，但只提交点名的组：整会话 POST 会把待复核卷一起入库。
    saveResults: async (sessionId, groupIds) => readJson(await authFetch(`/api/scanner/session/${sessionId}/results`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ groupIds }),
    })),
    correctionUrl: (sessionId, groupId) => `/api/scanner/session/${sessionId}/groups/${groupId}/correction`,
    imageUrl: recordId => mediaUrl(`/api/scanner/scan-image/${recordId}`),
    thumbnailUrl: recordId => mediaUrl(`/api/scanner/scan-image/${recordId}?thumb=1`),
    discardUrl: (sessionId, groupId) => `/api/scanner/session/${sessionId}/groups/${groupId}/discard`,
    retryUrl: sessionId => `/api/scanner/session/${sessionId}/retry`,
    retryGroupsUrl: sessionId => `/api/scanner/session/${sessionId}/retry/batch`,
    deleteGroupsUrl: sessionId => `/api/scanner/session/${sessionId}/groups`,
  };
}

export interface SessionMeta {
  sessionId: string;
  /** 花名册联想用；本机无法确定考试归属时为 null，改考号降级为纯手输。 */
  examId: number | null;
  /** 审查 P1-1：仅当来源明确为当前远端服务器时才附带远端权威考试 ID 与地址 */
  remoteExamId?: number | null;
  remoteExamServerUrl?: string;
  /** 扫描/识别当时写入会话的卡指纹。没有这份就不能补传，不能改用后来拉到的新卡。 */
  cardVersion: string | null;
  /** 扫描时记录的版式与判分指纹；建上传会话时分别上报，答案改动不阻塞版式兼容的上传。 */
  layoutFingerprint: string | null;
  gradingVersion: string | null;
  identityMode: "strict" | "legacy";
  dpi: number;
  paperSize: string;
  /** 扫描阶段写入会话的告警。跳到后处理页后扫描面板已卸载，横幅从这里读。 */
  warnings: string[];
  /** 服务端会话状态。取消的批次保留页面但不再自动补传，避免把老师中止的批次悄悄入库。 */
  status: string;
}

/** 补传与花名册查询所需的会话元数据。 */
export async function loadSessionMeta(sessionId: string): Promise<SessionMeta> {
  const data = await readJson(await authFetch(`/api/scanner/scan/${sessionId}`));
  const session = data.session as {
    identity_mode?: "strict" | "legacy"; dpi?: number; paper_size?: string;
    card_version?: string | null; layout_fingerprint?: string | null; grading_version?: string | null;
    warnings_json?: unknown; status?: string;
  };
  return {
    sessionId,
    examId: typeof data.examId === "number" ? data.examId : null,
    cardVersion: parseCardVersion(session.card_version),
    layoutFingerprint: parseCardVersion(session.layout_fingerprint),
    gradingVersion: parseCardVersion(session.grading_version),
    identityMode: session.identity_mode === "legacy" ? "legacy" : "strict",
    dpi: Number(session.dpi) || 300,
    paperSize: session.paper_size || "A4",
    warnings: parseStoredWarnings(session.warnings_json),
    status: typeof session.status === "string" ? session.status : "",
  };
}

function parseStoredWarnings(raw: unknown): string[] {
  const list = typeof raw === "string"
    ? (() => { try { return JSON.parse(raw) as unknown; } catch { return []; } })()
    : raw;
  return Array.isArray(list)
    ? list.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

export interface UploadMeta extends SessionMeta {
  cardId: string;
  /** 必须是 `cardFingerprint(card)` 全量指纹：上传端按它核验版本，截断的短版本一律不匹配。 */
  cardVersion: string;
}

/**
 * 异常卷处理完后的按组补传（D12）。镜像 ScannerPanel.queueSuccessfulUploads 的 pages 构造，
 * 只入队指定组。调用方负责只为**尚未上传过**的组调用（重复入队会在服务端形成同学号第二份回执，
 * 触发冲突并撤回已保存的正式成绩）。返回 job id。
 */
export function queueGroupUpload(meta: UploadMeta, sessionId: string, result: ScanBatchResult): string {
  return scannerUploadManager.startUpload({
    identityMode: meta.identityMode,
    kind: "scan",
    cardId: meta.cardId,
    name: `扫描_${result.studentId}`,
    localSessionId: sessionId,
    examId: meta.examId,
    remoteExamId: meta.remoteExamId ?? null,
    remoteExamServerUrl: meta.remoteExamServerUrl,
    dpi: meta.dpi,
    paperSize: meta.paperSize,
    cardVersion: meta.cardVersion,
    layoutFingerprint: meta.layoutFingerprint ?? undefined,
    gradingVersion: meta.gradingVersion ?? undefined,
    pages: result.pages.map(page => ({
      recordId: page.recordId,
      pageNum: page.pageNum,
      side: page.side,
      groupId: result.groupId,
      layoutPage: page.layoutPage,
      fallbackStudentId: result.studentId || undefined,
      getCorrection: async () => {
        const response = await authFetch(`/api/scanner/session/${sessionId}/groups/${result.groupId}/correction`);
        if (response.status === 409) return undefined; // 旧卷没有坐标快照，只能按原识别结果上传
        if (!response.ok) throw new Error("读取已保存的填涂订正失败");
        const document = (await response.json()) as CorrectionDocument;
        return document.pages.find(p => p.sourceId === page.recordId)?.recognition;
      },
      getBlob: async () => {
        const res = await authFetch(`/api/scanner/scan-image/${page.recordId}`);
        if (!res.ok) throw new Error(`读取本机扫描图失败（HTTP ${res.status}）`);
        return res.blob();
      },
    })),
  });
}
