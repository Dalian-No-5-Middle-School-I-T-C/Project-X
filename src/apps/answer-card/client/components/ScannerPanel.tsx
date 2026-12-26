import { CardCorrectionButton } from "./CardCorrectionEditor";
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { uniqueScanConflictCards } from "../../../../shared/scanPages";
import { ScannerConflictCards } from "./ScannerConflictCards";
import {
  AlertTriangle,
  Camera,
  Check,
  ClipboardCheck,
  Copy,
  Database,
  Eye,
  Maximize2,
  Play,
  RefreshCw,
  Square,
  Upload,
} from "lucide-react";
import { authFetch, mediaUrl, urlWithToken } from "../auth/api";
import { useScannerMode, getScannerMode, isRemoteServerConfigured } from "../lib/scannerMode";
import { scannerUploadManager } from "../lib/scannerUploadManager";
import { isGroupQueued } from "../lib/scannerUploadLedger";
import type { ExamOriginSource } from "../lib/postprocessResume";
import type { ScanBatchResponse, ScanBatchFailure, ScanBatchResult, ScanConflictCard } from "../../../../shared/scanPages";
import type { ScannerSourcesResult, ScanProgressEvent } from "../../server/scanner/scanner-types";
import { ScanPreviewModal } from "./ScanPreviewModal";
import type { AnswerCard } from "../../../../shared/types";
import { cardFingerprint, gradingVersion, layoutFingerprint } from "../../../../shared/cardVersion";
import { isStandbyIdleMiss, STANDBY_REARM_MIN_MS } from "../../../../shared/scannerStandby";
import { UpdateCheckCard } from "./UpdateCheckCard";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Checkbox,
  ControlRow,
  Field,
  Input,
  notify,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Spinner,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableWrap,
} from "./ui/v2";

interface ScannerPanelProps {
  cardId: string;
  /** #392: 按考试入口进入时显式绑定的考试上下文 */
  examId?: number | null;
  examSource?: ExamOriginSource | null;
  examServerUrl?: string;
  examName?: string;
  participantCount?: number;
  postprocessBatchCount?: number;
  onOpenPostprocess?: () => void;
  onScansComplete?: (sessionId: string, pageCount: number) => void;
  /** 继续扫描/重开前把当前会话交给后处理页：部分中断的批次不能因为离开面板就消失。 */
  onBatchArchived?: (cardId: string, sessionId: string, pageCount: number) => void;
  /** 会话一创建就上报。渲染进程在扫描中崩溃时来不及走卸载清理，后处理页仍要找得到这一批。 */
  onScanSessionStarted?: (sessionId: string, opts?: { stale?: boolean }) => void;
  /** 还没扫出页面就取消或被新会话替换时，撤掉刚才的占位，避免恢复出空批次。 */
  onScanSessionAbandoned?: (cardId: string, sessionId: string) => void;
  /** 从后处理页点「继续扫描」进入时自动开始下一批；消费后回调避免刷新重复触发。 */
  autoStartScan?: boolean;
  onAutoStartConsumed?: () => void;
  /** 一直待命被「结束」停下，且已经有扫完的批次时，打开扫描后处理。 */
  onStandbyEnded?: () => void;
  onClose?: () => void;
}

type ScannerState =
  | "idle"
  | "detecting"
  | "ready"
  | "scanning"
  | "recognizing"
  | "done"
  | "partial"
  | "error";

interface LiveObjectiveAnswer {
  q: number;
  a: string;
}

interface ScanPage {
  recordId: string;
  pageNum: number;
  side: string;
  layoutPage?: number;
  groupIndex?: number;
  sheetsPerStudent?: number;
  studentId: string | null;
  studentConf: number | null;
  ocrStatus: string;
  ocrError?: string | null;
  objectiveAnswers?: LiveObjectiveAnswer[];
  objectiveScore?: number | null;
  subjectiveScore?: number | null;
  totalScore?: number | null;
  maxScore?: number | null;
  needsReviewCount?: number;
  scanQuality?: number | null;
  width?: number;
  height?: number;
  dpiX?: number;
  dpiY?: number;
}

interface LiveSheetRow {
  paperIndex: number;
  pages: ScanPage[];
  sheetCount: number;
  studentId: string | null;
  objectiveText: string;
  objectiveFullText: string;
  totalScore: number | null;
  maxScore: number | null;
  needsReviewCount: number;
  status: "pending" | "done" | "review" | "failed";
  errorText: string | null;
}

function ocrStatusRank(status: string): number {
  if (status === "done" || status === "review" || status === "failed") return 3;
  if (status === "processing") return 2;
  return 1;
}

/** 审查 P2-8：重连/晚连拉回的 HTTP 快照按 recordId 单调合并，绝不回退已推进的实时 OCR 状态或抹掉在途新页。 */
function mergeHydratedPages(current: ScanPage[], hydrated: ScanPage[]): ScanPage[] {
  const result = current.slice();
  for (const incoming of hydrated) {
    const idx = result.findIndex((p) =>
      (incoming.recordId && p.recordId === incoming.recordId)
      || (p.pageNum === incoming.pageNum && p.side === incoming.side)
    );
    if (idx < 0) {
      result.push(incoming);
      continue;
    }
    const existing = result[idx];
    const keepExistingStatus = ocrStatusRank(existing.ocrStatus) > ocrStatusRank(incoming.ocrStatus);
    result[idx] = {
      ...incoming,
      recordId: existing.recordId || incoming.recordId,
      layoutPage: existing.layoutPage ?? incoming.layoutPage,
      groupIndex: existing.groupIndex ?? incoming.groupIndex,
      sheetsPerStudent: existing.sheetsPerStudent ?? incoming.sheetsPerStudent,
      width: existing.width ?? incoming.width,
      height: existing.height ?? incoming.height,
      dpiX: existing.dpiX ?? incoming.dpiX,
      dpiY: existing.dpiY ?? incoming.dpiY,
      ocrStatus: keepExistingStatus ? existing.ocrStatus : incoming.ocrStatus,
      studentId: keepExistingStatus ? existing.studentId : (incoming.studentId ?? existing.studentId),
      studentConf: keepExistingStatus ? existing.studentConf : (incoming.studentConf ?? existing.studentConf),
      ocrError: keepExistingStatus ? existing.ocrError : (incoming.ocrError ?? existing.ocrError),
      objectiveAnswers: keepExistingStatus
        ? (existing.objectiveAnswers ?? incoming.objectiveAnswers)
        : (incoming.objectiveAnswers ?? existing.objectiveAnswers),
      totalScore: keepExistingStatus
        ? (existing.totalScore ?? incoming.totalScore)
        : (incoming.totalScore ?? existing.totalScore),
      maxScore: keepExistingStatus
        ? (existing.maxScore ?? incoming.maxScore)
        : (incoming.maxScore ?? existing.maxScore),
      needsReviewCount: existing.needsReviewCount ?? incoming.needsReviewCount,
      scanQuality: existing.scanQuality ?? incoming.scanQuality,
    };
  }
  return result.sort((a, b) => a.pageNum - b.pageNum || (a.side === b.side ? 0 : a.side === "front" ? -1 : 1));
}

function mergeStreamedPage(prev: ScanPage[], data: ScanProgressEvent): ScanPage[] {
  const incoming: ScanPage = {
    recordId: data.recordId ?? "",
    pageNum: data.pageNum || 0,
    side: data.side || "front",
    layoutPage: data.layoutPage,
    groupIndex: data.groupIndex,
    sheetsPerStudent: data.sheetsPerStudent,
    studentId: null,
    studentConf: null,
    ocrStatus: "pending",
    width: data.width,
    height: data.height,
    dpiX: data.dpiX,
    dpiY: data.dpiY,
  };
  const idx = prev.findIndex((p) =>
    (incoming.recordId && p.recordId === incoming.recordId)
    || (p.pageNum === incoming.pageNum && p.side === incoming.side)
  );
  if (idx >= 0) {
    const next = prev.slice();
    next[idx] = { ...next[idx], ...incoming, studentId: next[idx].studentId, ocrStatus: next[idx].ocrStatus };
    return next;
  }
  return [...prev, incoming];
}

function mergeStreamedOcr(prev: ScanPage[], data: ScanProgressEvent): ScanPage[] {
  let matched = false;
  const next = prev.map((p) => {
    const isMatch = (data.recordId && p.recordId === data.recordId)
      || (p.pageNum === data.pageNum && p.side === data.side);
    if (!isMatch) return p;
    matched = true;
    return {
      ...p,
      recordId: data.recordId || p.recordId,
      layoutPage: data.layoutPage ?? p.layoutPage,
      groupIndex: data.groupIndex ?? p.groupIndex,
      sheetsPerStudent: data.sheetsPerStudent ?? p.sheetsPerStudent,
      studentId: data.studentId ?? null,
      studentConf: data.studentConf ?? null,
      ocrStatus: data.ocrStatus ?? (data.studentId ? "done" : "review"),
      ocrError: data.message ?? null,
      objectiveAnswers: data.objectiveAnswers ?? p.objectiveAnswers,
      objectiveScore: data.objectiveScore !== undefined ? data.objectiveScore : p.objectiveScore,
      subjectiveScore: data.subjectiveScore !== undefined ? data.subjectiveScore : p.subjectiveScore,
      totalScore: data.totalScore !== undefined ? data.totalScore : p.totalScore,
      maxScore: data.maxScore !== undefined ? data.maxScore : p.maxScore,
      needsReviewCount: data.needsReviewCount !== undefined ? data.needsReviewCount : p.needsReviewCount,
      scanQuality: data.scanQuality !== undefined ? data.scanQuality : p.scanQuality,
    };
  });
  if (matched) return next;
  return [
    ...next,
    {
      recordId: data.recordId ?? "",
      pageNum: data.pageNum || 0,
      side: data.side || "front",
      layoutPage: data.layoutPage,
      groupIndex: data.groupIndex,
      sheetsPerStudent: data.sheetsPerStudent,
      studentId: data.studentId ?? null,
      studentConf: data.studentConf ?? null,
      ocrStatus: data.ocrStatus ?? (data.studentId ? "done" : "review"),
      ocrError: data.message ?? null,
      objectiveAnswers: data.objectiveAnswers,
      objectiveScore: data.objectiveScore,
      subjectiveScore: data.subjectiveScore,
      totalScore: data.totalScore,
      maxScore: data.maxScore,
      needsReviewCount: data.needsReviewCount,
      scanQuality: data.scanQuality,
    },
  ];
}

function pagePaperIndex(page: Pick<ScanPage, "groupIndex" | "pageNum" | "sheetsPerStudent">): number {
  if (typeof page.groupIndex === "number" && Number.isInteger(page.groupIndex) && page.groupIndex >= 0) {
    return page.groupIndex + 1;
  }
  const sps = Math.max(1, page.sheetsPerStudent ?? 1);
  return Math.floor(Math.max(0, (page.pageNum || 1) - 1) / sps) + 1;
}

/** 审查 P2-5：实时监控按学生卷（groupIndex / sheetsPerStudent）聚合，多张纸组成一份试卷时只计 1 份并汇总整份全部页的客观题与得分。 */
function buildLiveSheets(pages: ScanPage[]): LiveSheetRow[] {
  const byPaper = new Map<number, ScanPage[]>();
  for (const page of pages) {
    const paperIndex = pagePaperIndex(page);
    const list = byPaper.get(paperIndex) ?? [];
    list.push(page);
    byPaper.set(paperIndex, list);
  }
  const rows: LiveSheetRow[] = [];
  for (const [paperIndex, paperPages] of Array.from(byPaper.entries()).sort((a, b) => a[0] - b[0])) {
    const sortedPages = paperPages.slice().sort((a, b) =>
      (a.pageNum || 0) - (b.pageNum || 0) || (a.side === b.side ? 0 : a.side === "front" ? -1 : 1)
    );
    const distinctSheets = new Set(sortedPages.map((p) => p.pageNum || 1));
    const studentId = sortedPages.find((p) => Boolean(p.studentId))?.studentId ?? null;
    const answerMap = new Map<number, string>();
    for (const side of sortedPages) {
      for (const item of side.objectiveAnswers ?? []) {
        answerMap.set(item.q, item.a);
      }
    }
    const sortedAnswers = Array.from(answerMap.entries()).sort((a, b) => a[0] - b[0]);
    const objectiveFullText = sortedAnswers.map(([q, a]) => `${q}:${a}`).join(" ");
    const objectiveText = sortedAnswers.length > 8
      ? `${sortedAnswers.slice(0, 8).map(([q, a]) => `${q}:${a}`).join(" ")} …(+${sortedAnswers.length - 8})`
      : objectiveFullText;

    const scoredSides = sortedPages.filter((s) => typeof s.totalScore === "number" && typeof s.maxScore === "number");
    const totalScore = scoredSides.length > 0
      ? Math.round(scoredSides.reduce((sum, s) => sum + Number(s.totalScore ?? 0), 0) * 100) / 100
      : null;
    const maxScore = scoredSides.length > 0
      ? Math.round(scoredSides.reduce((sum, s) => sum + Number(s.maxScore ?? 0), 0) * 100) / 100
      : null;
    const needsReviewCount = sortedPages.reduce((sum, s) => sum + (s.needsReviewCount ?? 0), 0);

    let status: LiveSheetRow["status"] = "done";
    if (sortedPages.some((s) => s.ocrStatus === "failed")) status = "failed";
    else if (sortedPages.some((s) => s.ocrStatus === "pending" || s.ocrStatus === "processing")) status = "pending";
    else if (sortedPages.some((s) => s.ocrStatus === "review") || needsReviewCount > 0 || !studentId) status = "review";

    const errorText = sortedPages.map((s) => s.ocrError).filter((m): m is string => Boolean(m && m.trim())).join("；") || null;

    rows.push({
      paperIndex,
      pages: sortedPages,
      sheetCount: distinctSheets.size,
      studentId,
      objectiveText,
      objectiveFullText,
      totalScore,
      maxScore,
      needsReviewCount,
      status,
      errorText,
    });
  }
  return rows;
}

type StudentResult = ScanBatchResult;

// UI-5: SSE 自动重连参数
const MAX_RECONNECT = 5;
const RECONNECT_DELAY = 5000;

/** 扫描设置跨批次记忆：继续扫描会重挂载面板，DPI/色彩/纸型不该回到默认值。 */
const SCAN_SETTINGS_KEY = "projectx-scanner-settings-v1";
type StoredScanSettings = {
  cardId?: string;
  duplex?: boolean;
  dpi: number;
  colorMode: "gray" | "color" | "bw";
  paperSize: "A4" | "Letter" | "A3";
  maxSheets: number;
  pageTimeoutSec: number;
  showUi: boolean;
  selectedSource: string;
  /** 一直待命：一班扫完自动再等下一班，直到点「结束」。 */
  standby?: boolean;
};

function readStoredScanSettings(): Partial<StoredScanSettings> {
  try {
    const parsed = JSON.parse(localStorage.getItem(SCAN_SETTINGS_KEY) || "null") as Partial<StoredScanSettings> | null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function ScannerPanel({ cardId, examId = null, examSource = null, examServerUrl = "", examName = "", participantCount = 0, postprocessBatchCount = 0, onOpenPostprocess, onScansComplete, onBatchArchived, onScanSessionStarted, onScanSessionAbandoned, autoStartScan, onAutoStartConsumed, onStandbyEnded, onClose }: ScannerPanelProps) {
  const storedSettings = useRef(readStoredScanSettings()).current;
  const initialSameCard = storedSettings.cardId === cardId;
  const [state, setState] = useState<ScannerState>("idle");
  const [sources, setSources] = useState<string[]>([]);
  const [selectedSource, setSelectedSource] = useState(storedSettings.selectedSource ?? "");
  const [dpi, setDpi] = useState(storedSettings.dpi ?? 300);
  const [duplex, setDuplex] = useState(initialSameCard && storedSettings.duplex !== undefined ? storedSettings.duplex : false);
  const [legacyIdentity, setLegacyIdentity] = useState(false);
  const [sessionLegacyIdentity, setSessionLegacyIdentity] = useState(false);
  const [showUi, setShowUi] = useState(storedSettings.showUi ?? false);
  const [colorMode, setColorMode] = useState<"gray" | "color" | "bw">(storedSettings.colorMode ?? "color");
  const [paperSize, setPaperSize] = useState<"A4" | "Letter" | "A3">(
    initialSameCard && storedSettings.paperSize ? storedSettings.paperSize : "A4"
  );
  // 单次批扫上限按「张」输入（0=不限，最高 400 张）；发给服务端时按单双面折算成页数
  const [maxSheets, setMaxSheets] = useState(storedSettings.maxSheets ?? 0);
  // 等纸空闲超时（秒）：0=用 native 默认 60s。厚纸/慢速 ADF 进纸间隔大时需要调高，
  // 否则会出现「扫到一半提前收尾」。历史默认 15s 对 300/600dpi ADF 偏短。
  const [pageTimeoutSec, setPageTimeoutSec] = useState(storedSettings.pageTimeoutSec ?? 0);
  const [standby, setStandby] = useState(storedSettings.standby === true);
  const standbyRef = useRef(standby);
  standbyRef.current = standby;
  /** 点「结束」后不再自动开下一轮；老师再次点开始/继续扫描时清掉。 */
  const endStandbyRef = useRef(false);
  /** 已经正常扫完并交出去的批次数。结束时即使当前这一轮还没出纸，也要能回到后处理。 */
  const finishedBatchesRef = useRef(0);
  const rearmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const armStartedAtRef = useRef(0);
  const onStandbyEndedRef = useRef(onStandbyEnded);
  // 检测诊断（根因/建议/原始输出）：把「未检测到扫描仪」这一类笼统文案拆成可操作结论
  const [sourcesDiag, setSourcesDiag] = useState<ScannerSourcesResult | null>(null);
  const [sessionId, setSessionId] = useState("");
  /** 审查 P1-1：严格区分考试来源。本机 /scan 与本机花名册只认 localBoundExamId；远端上传只认 remoteBoundExamId + remoteBoundServerUrl。 */
  const normalizedPropExamId = typeof examId === "number" && Number.isSafeInteger(examId) && examId > 0 ? examId : null;
  const normalizedExamSource: ExamOriginSource | null =
    normalizedPropExamId !== null && (examSource === "remote" || examSource === "local") ? examSource : null;
  const remoteBoundServerUrl = normalizedExamSource === "remote"
    ? examServerUrl.trim().replace(/\/+$/, "")
    : "";
  const localBoundExamId = normalizedExamSource === "local" ? normalizedPropExamId : null;
  const remoteBoundExamId = normalizedExamSource === "remote" ? normalizedPropExamId : null;
  const isRemoteSelectedExam = normalizedExamSource === "remote";
  const [sessionExamId, setSessionExamId] = useState<number | null>(localBoundExamId);
  const sessionExamIdRef = useRef<number | null>(localBoundExamId);
  const assignSessionExamId = (nextExamId: number | null) => {
    const effective = normalizedExamSource === "remote" ? null : (nextExamId ?? localBoundExamId);
    sessionExamIdRef.current = effective;
    setSessionExamId(effective);
  };
  const [progressMessage, setProgressMessage] = useState("");
  const [pages, setPages] = useState<ScanPage[]>([]);
  const [selectedSheetNum, setSelectedSheetNum] = useState<number | null>(null);
  const [livePreviewSheet, setLivePreviewSheet] = useState<LiveSheetRow | null>(null);
  const [errorMessage, setErrorMessage] = useState("");
  const [scanErrorMessage, setScanErrorMessage] = useState("");
  const partialSessionRef = useRef(false);
  const [studentResults, setStudentResults] = useState<StudentResult[]>([]);
  const [failures, setFailures] = useState<ScanBatchFailure[]>([]);
  const [reviewCards, setReviewCards] = useState<ScanConflictCard[]>([]);
  const [activeFailure, setActiveFailure] = useState<ScanBatchFailure | null>(null);
  const [corrections, setCorrections] = useState<Record<string, string>>({});
  const [resultsBusy, setResultsBusy] = useState(false);
  const resultsBusyRef = useRef(false);
  const [resultMessage, setResultMessage] = useState("");
  // 扫描阶段告警（type: "warning"）：流程继续但结果与设定不符，例如驱动替代了分辨率
  const [scanWarnings, setScanWarnings] = useState<string[]>([]);
  const [uploadJobs, setUploadJobs] = useState<Record<string, string>>({});
  const uploadJobsRef = useRef<Record<string, string>>({});
  const sessionUploadRef = useRef<{ sessionId: string; cardId: string; examId: number | null;
    remoteExamId: number | null; remoteExamServerUrl: string;
    identityMode: "strict" | "legacy"; cardVersion: string; layoutFingerprint: string; gradingVersion: string; dpi: number; paperSize: string } | null>(null);
  const scanAttemptRef = useRef(0);
  const detailRevisionRef = useRef(0);
  const uploadState = useSyncExternalStore(scannerUploadManager.subscribe, scannerUploadManager.getState);
  const [activeStudent, setActiveStudent] = useState<StudentResult | null>(null);
  const eventSourceRef = useRef<EventSource | null>(null);
  // 用 ref 追踪最新值，避免 SSE onmessage / setTimeout 闭包捕获到过期的 state
  const pagesRef = useRef<ScanPage[]>([]);
  const sessionIdRef = useRef("");
  /** 卸载时才取的回调：卸载清理的闭包里读 props 会拿到第一次渲染的值。 */
  const onBatchArchivedRef = useRef(onBatchArchived);
  const onScanSessionStartedRef = useRef(onScanSessionStarted);
  const onScanSessionAbandonedRef = useRef(onScanSessionAbandoned);
  useEffect(() => { onBatchArchivedRef.current = onBatchArchived; }, [onBatchArchived]);
  useEffect(() => { onScanSessionStartedRef.current = onScanSessionStarted; }, [onScanSessionStarted]);
  useEffect(() => { onScanSessionAbandonedRef.current = onScanSessionAbandoned; }, [onScanSessionAbandoned]);
  useEffect(() => { onStandbyEndedRef.current = onStandbyEnded; }, [onStandbyEnded]);

  // UI-5: SSE 断开重连状态
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reconnectAttemptsRef = useRef(0);
  const completedRef = useRef(false);
  const [disconnected, setDisconnected] = useState(false);
  // v2.5.6：诊断复制反馈（老师现场无法翻日志，一键复制即可反馈）
  const [diagCopied, setDiagCopied] = useState(false);
  /** 继续扫描自动开扫前，先等答题卡默认纸型/单双面读回来，避免用默认 A4/单面开第一批。 */
  const [settingsCardId, setSettingsCardId] = useState("");
  const cardSettingsReady = settingsCardId === cardId;
  /** 仅当本卡元数据加载成功（或本地已有同卡记忆）时才允许持久化纸型与单双面，避免请求失败把旧卡/默认值写脏进新卡缓存。 */
  const [persistedCardId, setPersistedCardId] = useState(() => (initialSameCard ? cardId : ""));
  const canPersistCardSettings = persistedCardId === cardId;
  /** 自动续扫还要等数据源枚举结束：否则枚举晚到会把正在扫描的界面切回 ready，或覆盖上次选定的设备。 */
  const [sourcesReady, setSourcesReady] = useState(false);
  const detectAttemptRef = useRef(0);
  const autoStartedRef = useRef(false);

  // v2.5.1: 扫描存储模式共享 hook（与导入阅卷卡片共用同一记忆）
  const [scannerMode, setScannerMode] = useScannerMode(localBoundExamId !== null);

  // 保持 ref 与 state 同步
  useEffect(() => {
    pagesRef.current = pages;
  }, [pages]);
  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);
  useEffect(() => {
    uploadJobsRef.current = uploadJobs;
  }, [uploadJobs]);

  useEffect(() => {
    let active = true;
    const savedBeforeFetch = readStoredScanSettings();
    if (savedBeforeFetch.cardId === cardId) {
      if (savedBeforeFetch.paperSize) setPaperSize(savedBeforeFetch.paperSize);
      if (savedBeforeFetch.duplex !== undefined) setDuplex(savedBeforeFetch.duplex);
      setPersistedCardId(cardId);
    }
    void authFetch(`/api/cards/${cardId}`)
      .then(async (response) => {
        if (!response.ok) return;
        const card = (await response.json()) as AnswerCard;
        if (active) {
          const saved = readStoredScanSettings();
          const sameCard = saved.cardId === cardId;
          setPaperSize(sameCard && saved.paperSize ? saved.paperSize : card.paper?.size === "A3" ? "A3" : "A4");
          setDuplex(sameCard && saved.duplex !== undefined ? saved.duplex : card.sided === "double");
          setPersistedCardId(cardId);
        }
      })
      .catch(() => undefined)
      .finally(() => { if (active) setSettingsCardId(cardId); });
    return () => {
      active = false;
    };
  }, [cardId]);

  // 扫描设置跨批次记忆：继续扫描重挂载后仍用上一次的 DPI/色彩/纸型/数据源。
  useEffect(() => {
    try {
      if (!cardSettingsReady || !canPersistCardSettings) return;
      const settings: StoredScanSettings = { cardId, duplex, dpi, colorMode, paperSize, maxSheets, pageTimeoutSec, showUi, selectedSource, standby };
      localStorage.setItem(SCAN_SETTINGS_KEY, JSON.stringify(settings));
    } catch { /* 存储不可用不影响本次扫描 */ }
  }, [cardId, cardSettingsReady, canPersistCardSettings, duplex, dpi, colorMode, paperSize, maxSheets, pageTimeoutSec, showUi, selectedSource, standby]);

  // 从后处理页点「继续扫描」：面板挂载并读到答题卡设置后自动开下一批。
  useEffect(() => {
    if (!autoStartScan || !cardSettingsReady || !sourcesReady || autoStartedRef.current) return;
    autoStartedRef.current = true;
    onAutoStartConsumed?.();
    armScan();
    // startScan 是组件内函数声明；只允许在进入时消费一次自动开扫标记。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartScan, cardSettingsReady, sourcesReady]);

  // Detect sources on mount
  useEffect(() => {
    detectSources();
    return () => {
      eventSourceRef.current?.close();
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      if (rearmTimerRef.current) clearTimeout(rearmTimerRef.current);
      // 卸载后仍有在途的启动请求：自增尝试号让它在返回时走取消分支，别在新会话上继续开流。
      scanAttemptRef.current += 1;
      // 离开面板（关闭 / 返回工作台 / 切走卡片）不等于放弃这一批：扫描还在跑就先停设备，
      // 已扫出的页面交给后处理页，避免后台继续送纸却再也找不到这批卷的入口。
      const sid = sessionIdRef.current;
      if (!sid) return;
      if (!completedRef.current) {
        // 停不下来必须让老师知道：设备可能还在送纸，界面却已经没有这批卷的入口。
        void authFetch(`/api/scanner/scan/${sid}/cancel`, { method: "POST" }).then((response) => {
          // authFetch 只在网络失败时拒绝；401/500 仍是正常 Response，不看 ok 就会静默放走还在送纸的设备。
          if (!response.ok) {
            notify.error("未能确认扫描仪已停止，请检查设备是否还在送纸");
          }
        }, (error: unknown) => {
          console.error("[scanner] 离开面板时停止扫描失败", error);
          notify.error("未能确认扫描仪已停止，请检查设备是否还在送纸");
        });
      }
      handoffCurrentSession();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function detectSources() {
    const attempt = ++detectAttemptRef.current;
    const scanAtStart = scanAttemptRef.current;
    setSourcesReady(false);
    // 重新检测前丢弃上次枚举的列表；否则本次失败后仍会显示旧下拉框，
    // 老师无法使用留空或手填数据源的兜底入口。已记忆的数据源先留着，成功后再判断是否仍有效。
    setSources([]);
    setState("detecting");
    setSourcesDiag(null);
    try {
      const res = await authFetch("/api/scanner/sources");
      const data = (await res.json()) as ScannerSourcesResult;
      // 扫描已在本轮检测期间启动：晚到的检测结果不能把 scanning 改回 ready。
      if (attempt !== detectAttemptRef.current || scanAttemptRef.current !== scanAtStart) return;
      // 先判 HTTP 状态：服务端异常时 body 可能没有 status 字段，
      // 旧代码直接读 data.status 会走到通用兜底文案，丢掉真正的错误
      if (!res.ok) {
        setSourcesDiag(data);
        setErrorMessage(data?.message || `检测扫描仪失败（HTTP ${res.status}）`);
        setState("error");
        return;
      }
      if (data.status === "ok" && data.sources.length > 0) {
        setSources(data.sources.map((s) => s.name));
        const kodak = data.sources.find(
          (s) => s.name.toLowerCase().includes("kodak") || s.name.toLowerCase().includes("i3000")
        );
        setSelectedSource((previous) => {
          const remembered = previous.trim();
          return remembered && data.sources.some((source) => source.name === remembered)
            ? remembered
            : kodak?.name || data.sources[0].name;
        });
        setState("ready");
      } else {
        setSourcesDiag(data);
        setErrorMessage(data.message || "未检测到扫描仪");
        setState("error");
      }
    } catch (err) {
      if (attempt !== detectAttemptRef.current || scanAttemptRef.current !== scanAtStart) return;
      setErrorMessage(err instanceof Error ? err.message : "检测扫描仪失败");
      setState("error");
    } finally {
      if (attempt === detectAttemptRef.current) setSourcesReady(true);
    }
  }

  /** 诊断原始细节：现场截图即可自证，不必再让老师翻日志 */
  function diagnosticLines(diag: ScannerSourcesResult): string[] {
    const lines: string[] = [];
    if (diag.code) lines.push(`根因代码：${diag.code}`);
    if (diag.arch) lines.push(`扫描端位数：${diag.arch}`);
    if (diag.dsmLoaded !== undefined) lines.push(`TWAIN 管理器已加载：${diag.dsmLoaded ? "是" : "否"}`);
    if (diag.dsmPath) lines.push(`TWAIN 管理器：${diag.dsmPath}`);
    if (diag.dsmSearch) lines.push(`加载探试：${diag.dsmSearch}`);
    if (diag.openDsmRc !== undefined && diag.openDsmRc >= 0) lines.push(`OPENDSM 返回码：${diag.openDsmRc}`);
    if (diag.conditionCode !== undefined && diag.conditionCode >= 0) lines.push(`条件码：${diag.conditionCode}`);
    if (diag.windowCreated !== undefined) lines.push(`宿主窗口创建成功：${diag.windowCreated ? "是" : "否"}`);
    if (diag.exitCode !== undefined) lines.push(`桥接进程退出码：${diag.exitCode ?? "无"}`);
    if (diag.bridgeStderr) lines.push(`桥接进程原始输出：\n${diag.bridgeStderr}`);
    return lines;
  }

  /** 诊断原文：现场截图或一键复制即可自证，不必再让老师翻日志 */
  function diagnosticText(): string {
    return [
      `Project-X 扫描端诊断 @ ${new Date().toLocaleString("zh-CN")}`,
      `答题卡 ID：${cardId}`,
      `错误信息：${[scanErrorMessage, errorMessage].filter(Boolean).join("；") || "（无）"}`,
      `扫描告警：${scanWarnings.join("；") || "（无）"}`,
      ...(sourcesDiag ? diagnosticLines(sourcesDiag) : ["（无检测诊断数据）"]),
    ].join("\n");
  }

  /**
   * v2.5.6：一键复制诊断。
   *
   * 走两条路（CR #313 P2-7）：Clipboard API 抛错**和**不存在都要回退到隐藏 textarea。
   * 只判 `navigator.clipboard?.writeText` 是否存在是不够的——扫描端是 Electron 壳，
   * R23 的权限策略对设备能力默认拒绝，writeText 会好好存在却以 NotAllowedError 失败，
   * 于是「复制诊断」按下去毫无反馈，而它正是现场自证、少走弯路的入口。
   */
  async function copyDiagnostics(): Promise<void> {
    const text = diagnosticText();
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {
      copied = false; // 权限被拒/文档失焦：交给下面的回退
    }
    if (!copied) copied = copyViaTextarea(text);
    setDiagCopied(copied);
    if (copied) setTimeout(() => setDiagCopied(false), 2000);
  }

  /** 回退路径：以 execCommand 的真实返回值为准，不谎报成功。 */
  function copyViaTextarea(text: string): boolean {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  // UI-5: 监听扫描进度，连接中断时自动重连（封顶 MAX_RECONNECT 次）
  function listenProgress(sid: string) {
    setDisconnected(false);
    reconnectAttemptsRef.current = 0;
    completedRef.current = false;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);

    let needsOpenHydrate = true;
    let needsReconnectHydrate = false;
    let hydrateInFlight = false;

    const hydrateLiveRecords = async () => {
      if (hydrateInFlight) return;
      hydrateInFlight = true;
      const revision = detailRevisionRef.current;
      const attempt = scanAttemptRef.current;
      try {
        const res = await authFetch(`/api/scanner/scan/${encodeURIComponent(sid)}`);
        if (!res.ok) return;
        const snapshot = await res.json() as {
          records?: Array<{
            id: string;
            pageNum: number;
            side: string;
            layoutPage?: number;
            groupIndex?: number;
            sheetsPerStudent?: number;
            studentId: string | null;
            studentConf: number | null;
            ocrStatus: string;
            ocrError?: string | null;
            scanQuality?: number | null;
            totalScore?: number | null;
            maxScore?: number | null;
            objectiveAnswers?: LiveObjectiveAnswer[];
          }>;
        };
        if (revision !== detailRevisionRef.current || sid !== sessionIdRef.current || attempt !== scanAttemptRef.current || !Array.isArray(snapshot.records)) return;
        const hydrated: ScanPage[] = snapshot.records.map((r) => ({
          recordId: r.id,
          pageNum: r.pageNum,
          side: r.side,
          layoutPage: r.layoutPage,
          groupIndex: r.groupIndex,
          sheetsPerStudent: r.sheetsPerStudent,
          studentId: r.studentId,
          studentConf: r.studentConf,
          ocrStatus: r.ocrStatus,
          ocrError: r.ocrError ?? null,
          scanQuality: r.scanQuality ?? null,
          totalScore: r.totalScore ?? null,
          maxScore: r.maxScore ?? null,
          objectiveAnswers: r.objectiveAnswers,
        }));
        const merged = mergeHydratedPages(pagesRef.current, hydrated);
        pagesRef.current = merged;
        setPages(merged);
      } catch {
        /* 仅用于断线补页，失败不影响后续 SSE 实时事件 */
      } finally {
        hydrateInFlight = false;
      }
    };

    const open = () => {
      eventSourceRef.current?.close();
      const es = new EventSource(urlWithToken(`/api/scanner/progress/${sid}`));
      eventSourceRef.current = es;
      // 审查 P2-3 + P2-6：首次连接与每次重连均在 onopen（服务端已登记 SSE 监听器之后）主动拉一次快照，
      // 既覆盖首次晚连后等待下一张纸期间已扫页不可见的问题，也缩小快照与监听之间的漏事件窗口。
      es.onopen = () => {
        if (needsOpenHydrate || needsReconnectHydrate) {
          needsOpenHydrate = false;
          needsReconnectHydrate = false;
          void hydrateLiveRecords();
        }
      };

      es.onmessage = (event) => {
        // 连接正常 — 清除断开提示横幅
        setDisconnected(false);
        let data: ScanProgressEvent;
        try {
          data = JSON.parse(event.data) as ScanProgressEvent;
        } catch {
          // 忽略非 JSON 消息（如心跳），避免抛出未捕获异常中断 SSE
          return;
        }
        if (needsReconnectHydrate && data.type !== "error" && data.type !== "done" && data.type !== "cancelled") {
          needsReconnectHydrate = false;
          void hydrateLiveRecords();
        }

        switch (data.type) {
          case "scanning":
            setState("scanning");
            setProgressMessage(standbyRef.current && pagesRef.current.length === 0
              ? "扫描仪开着。放入答题卡就会开始；这一班扫完后继续等下一班。"
              : (data.message || "正在扫描..."));
            break;
          case "warning": {
            // 不能并进 progressMessage：紧随其后的 ocr_start 会把它冲掉，老师根本看不到
            const text = data.message?.trim();
            if (text) setScanWarnings((prev) => (prev.includes(text) ? prev : [...prev, text]));
            break;
          }
          case "page_done": {
            // v2.5.1 审查修复：同步推进 ref（原仅靠 effect 提交后同步，终态早到时存在空窗）
            const updated = mergeStreamedPage(pagesRef.current, data);
            pagesRef.current = updated;
            setPages(updated);
            // 审查 P2-3：首次晚连若漏掉前面若干页（本地页数少于服务端已扫总页数），立即按快照补齐。
            if (typeof data.scannedCount === "number" && data.scannedCount > updated.length) {
              void hydrateLiveRecords();
            }
            break;
          }
          case "ocr_start":
            setState("recognizing");
            setProgressMessage(data.message || "正在识别...");
            if (pagesRef.current.length === 0) void hydrateLiveRecords();
            break;
          case "ocr_page_done": {
            const updated = mergeStreamedOcr(pagesRef.current, data);
            pagesRef.current = updated;
            setPages(updated);
            if (typeof data.scannedCount === "number" && data.scannedCount > updated.length) {
              void hydrateLiveRecords();
            }
            break;
          }
          case "ocr_done":
            setProgressMessage("扫描识别完成，正在汇总成绩...");
            if (pagesRef.current.length === 0 || (typeof data.scannedCount === "number" && data.scannedCount > pagesRef.current.length)) {
              void hydrateLiveRecords();
            }
            break;
          case "error":
            completedRef.current = true;
            es.close();
            // 一直待命时，进纸器空着等到超时不是故障：撤掉这场空会话，隔一小会儿再开一轮等待。
            if (standbyRef.current && !endStandbyRef.current && isStandbyIdleMiss(data.message, pagesRef.current.length)) {
              dropEmptyStandbySession();
              setState("scanning");
              setScanErrorMessage("");
              setProgressMessage("进纸器里还没有答题卡。放上去就会开始，也可以点「结束」。");
              scheduleIdleRearm();
              break;
            }
            // 首次订阅或重连可能只收到终态，页面以持久化记录为准。
            partialSessionRef.current = true;
            setState("partial");
            setScanErrorMessage(data.message || "扫描出错");
            void fetchCombinedResults(sid);
            break;
          case "cancelled":
            completedRef.current = true;
            es.close();
            setState("idle");
            setProgressMessage(data.message || "扫描已取消");
            break;
          case "done":
            completedRef.current = true;
            es.close();
            if (standbyRef.current && !endStandbyRef.current) {
              // 先核对页数再汇总。本地 0 页可能只是重连没补到逐页事件，不能当成空等撤掉。
              continueStandbyAfterBatch(sid, scanAttemptRef.current);
              break;
            }
            setState("done");
            // 通过 ref 读取最新页数；若首次晚连导致此时为 0 页，fetchCombinedResults 返回后会再用权威页数同步补齐。
            onScansComplete?.(sid, pagesRef.current.length);
            // Summarize and queue successful cards using this session's snapshot.
            void fetchCombinedResults(sid);
            break;
        }
      };

      es.onerror = () => {
        es.close();
        // 服务端关闭终态流后无需重连。
        if (completedRef.current) return;
        // 重连次数耗尽 — 放弃，转为错误态
        if (reconnectAttemptsRef.current >= MAX_RECONNECT) {
          setDisconnected(false);
          setState("error");
          setErrorMessage("与扫描进度服务连接中断，重连失败，请刷新页面重试");
          return;
        }
        reconnectAttemptsRef.current += 1;
        needsReconnectHydrate = true;
        setDisconnected(true);
        reconnectTimerRef.current = setTimeout(() => {
          setDisconnected(false);
          open();
        }, RECONNECT_DELAY);
      };
    };

    open();
  }

  function applyResults(data: ScanBatchResponse, isPartial = false) {
    setStudentResults(data.results);
    setFailures(data.failures);
    setReviewCards(data.reviewCards ?? []);
    if (data.warnings?.length) {
      setScanWarnings(prev => [...new Set([...prev, ...data.warnings!])]);
    }
    // 审查 P2-3 + P2-4：非 partial 且非待命自动续扫路径下，从汇总数据补齐首次晚连遗漏的任何页面（不只限于 0 页），
    // 已存在的实时页保持原样；多页结果不把整卡总分重复贴到每个单页，避免双面合并时把满分翻倍。
    if (!isPartial && !(standbyRef.current && !endStandbyRef.current)) {
      const existing = pagesRef.current;
      const hasPage = (recordId: string, pageNum: number, side: string) =>
        existing.some((p) => (recordId && p.recordId === recordId) || (p.pageNum === pageNum && p.side === side));
      const missingPages: ScanPage[] = [];
      for (const r of data.results) {
        const parsedGroup = Number(r.groupId);
        const groupIndex = Number.isInteger(parsedGroup) && parsedGroup >= 0 ? parsedGroup : undefined;
        const singlePage = r.pages.length === 1;
        for (const p of r.pages) {
          if (hasPage(p.recordId, p.pageNum, p.side)) continue;
          missingPages.push({
            recordId: p.recordId,
            pageNum: p.pageNum,
            side: p.side,
            layoutPage: p.layoutPage,
            groupIndex,
            studentId: r.studentId,
            studentConf: null,
            ocrStatus: r.needsReviewCount > 0 ? "review" : "done",
            totalScore: singlePage ? (r.totalScore ?? null) : null,
            maxScore: singlePage ? (r.maxScore ?? null) : null,
            needsReviewCount: r.needsReviewCount,
          });
        }
      }
      for (const f of data.failures) {
        const parsedGroup = Number(f.groupId);
        const groupIndex = Number.isInteger(parsedGroup) && parsedGroup >= 0 ? parsedGroup : undefined;
        for (const p of f.pages) {
          if (hasPage(p.recordId, p.pageNum, p.side)) continue;
          missingPages.push({
            recordId: p.recordId,
            pageNum: p.pageNum,
            side: p.side,
            layoutPage: p.layoutPage,
            groupIndex,
            studentId: f.studentId ?? null,
            studentConf: null,
            ocrStatus: "failed",
            ocrError: f.message,
          });
        }
      }
      if (missingPages.length > 0) {
        const merged = mergeHydratedPages(existing, missingPages);
        pagesRef.current = merged;
        setPages(merged);
        if (sessionIdRef.current) {
          onBatchArchivedRef.current?.(cardId, sessionIdRef.current, merged.length);
        }
      }
    }
  }

  async function readResults(sid: string, save = false): Promise<ScanBatchResponse> {
    // 审查 P1-2：选中远端考试时无论当前存储模式为何，汇总预览一律走 previewOnly=1，
    // 绝不调用本机 /validate 自动推断本机考试、写回执或触发本机重复卷撤分。
    const remotePreview = !save && (getScannerMode(localBoundExamId !== null) === "remote" || isRemoteSelectedExam);
    const res = await authFetch(`/api/scanner/session/${sid}/${remotePreview ? "results?previewOnly=1" : save ? "results" : "validate"}`, { method: remotePreview ? "GET" : "POST" });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || `汇总失败（HTTP ${res.status}）`);
    return data as ScanBatchResponse;
  }

  async function refreshPageDetails(sid: string, refreshRecords = true) {
    const attempt = scanAttemptRef.current;
    const revision = refreshRecords ? ++detailRevisionRef.current : detailRevisionRef.current;
    const current = () => revision === detailRevisionRef.current && sid === sessionIdRef.current && attempt === scanAttemptRef.current;
    try {
      const response = await authFetch(`/api/scanner/scan/${sid}`, { signal: AbortSignal.timeout(3000) });
      if (!response.ok) throw new Error(`刷新页面识别结果失败（HTTP ${response.status}）`);
      const { records, examId } = await response.json() as { examId?: number; records: Array<Omit<ScanPage, "recordId"> & { id: string }> };
      if (!current()) return;
      if (normalizedExamSource === null && typeof examId === "number") {
        scannerUploadManager.assignLocalSessionExamId(sid, examId);
        assignSessionExamId(examId);
      }
      if (!refreshRecords || !Array.isArray(records)) return;
      const previous = new Map(pagesRef.current.map(page => [page.recordId, page]));
      const updated = records.map(({ id, ...page }) => {
        const old = previous.get(id);
        return { ...page, recordId: id, width: old?.width, height: old?.height, dpiX: old?.dpiX, dpiY: old?.dpiY };
      });
      pagesRef.current = updated;
      setPages(updated);
    } catch {
      if (current() && refreshRecords) setErrorMessage("页面详情刷新失败，请重新刷新汇总");
    }
  }

  async function fetchCombinedResults(sid: string, refreshDetails = false) {
    if (resultsBusyRef.current) return;
    // SSE 回调及订正后的刷新都必须沿用本会话的失败状态，避免刷新触发自动上传。
    const partial = partialSessionRef.current;
    const attempt = scanAttemptRef.current;
    const current = () => sid === sessionIdRef.current && attempt === scanAttemptRef.current;
    resultsBusyRef.current = true;
    setResultsBusy(true);
    setErrorMessage("");
    try {
      let examFromSnapshot: number | null | undefined;
      if (partial) {
        detailRevisionRef.current++;
        const response = await authFetch(`/api/scanner/scan/${sid}`);
        const snapshot = await response.json();
        if (!current()) return;
        if (!response.ok) throw new Error(snapshot.message || `读取保留页面失败（HTTP ${response.status}）`);
        examFromSnapshot = typeof snapshot.examId === "number" ? snapshot.examId : null;
        const records = snapshot.records as Array<Omit<ScanPage, "recordId"> & { id: string }>;
        const retainedPages = records.map(({ id, ...page }) => ({ ...page, recordId: id }));
        pagesRef.current = retainedPages;
        setPages(retainedPages);
        if (retainedPages.length === 0) {
          partialSessionRef.current = false;
          setState("error");
          setScanErrorMessage("");
          setErrorMessage(snapshot.session.error_msg || "扫描出错");
          return;
        }
      }
      const data = await readResults(sid);
      if (!current()) {
        // 整理这一班时老师可能已经点结束、关闭面板或离开答题卡。界面不再写回，
        // 但这班成功卷仍要入队；下一轮开扫会清掉上传快照，快照对不上就交给后处理补传。
        // 审查 P1-1 / P1-5：远端上传目标考试固定从 sessionUploadRef.remoteExamId 读取，卸载晚到不丢也不串用本机 ID。
        if (!partial && getScannerMode(localBoundExamId !== null) === "remote" && isRemoteServerConfigured()
            && sessionUploadRef.current?.sessionId === sid) {
          const queuedLocalExamId = sessionUploadRef.current.examId
            ?? (examFromSnapshot !== undefined
              ? (typeof examFromSnapshot === "number" ? examFromSnapshot : null)
              : null);
          queueSuccessfulUploads(data, sid, queuedLocalExamId);
          if (queuedLocalExamId != null) scannerUploadManager.assignLocalSessionExamId(sid, queuedLocalExamId);
        }
        return;
      }
      applyResults(data, partial);
      // 姓名联想只服务重复卷。先丢掉上一场的考试，避免新请求慢或失败时仍按旧名册填考号。
      assignSessionExamId(localBoundExamId);
      const queuedLocalExamId: number | null = normalizedExamSource === "remote"
        ? null
        : (localBoundExamId
          ?? (examFromSnapshot !== undefined
            ? (typeof examFromSnapshot === "number" ? examFromSnapshot : null)
            : null));
      if (queuedLocalExamId != null) {
        assignSessionExamId(queuedLocalExamId);
        scannerUploadManager.assignLocalSessionExamId(sid, queuedLocalExamId);
      }
      if (!current()) return;
      // 远端模式：成绩汇总一完成即自动后台上传。考试元数据晚到或失败都不能挡住这一步。
      if (!partial && getScannerMode(localBoundExamId !== null) === "remote" && isRemoteServerConfigured()) {
        queueSuccessfulUploads(data, sid, queuedLocalExamId);
      }
      if (!partial && (refreshDetails || normalizedExamSource === null)) {
        // 详情慢或失败时不阻塞成绩汇总与上传。
        void refreshPageDetails(sid, refreshDetails);
      }
    }
    catch (err) {
      if (!current()) return;
      const message = err instanceof Error ? err.message : "汇总失败，请重试";
      setErrorMessage(message);
    }
    finally { if (current()) { resultsBusyRef.current = false; setResultsBusy(false); } }
  }

  /** 把成功答题卡加入后台上传队列（自动与手动共用；已入队的组自动跳过） */
  function queueSuccessfulUploads(data: ScanBatchResponse, sid: string, examId: number | null = sessionExamIdRef.current) {
    const metadata = sessionUploadRef.current;
    if (!metadata || metadata.sessionId !== sid) return;
    const nextJobs = { ...uploadJobsRef.current };
    let queued = 0;
    let reviewHeld = 0;
    for (const result of data.results) {
      // 存疑卷在老师复核前不得自动上传：与后处理页首传同一口径，
      // 复核完成后再由后处理页补传，避免低置信度结果直接写成远端正式成绩。
      if (result.needsReviewCount > 0) {
        reviewHeld += 1;
        continue;
      }
      if (nextJobs[result.groupId]) continue;
      if (isGroupQueued(metadata.cardId, sid, result.groupId)) continue;
      if (scannerUploadManager.hasGroupUpload(metadata.cardId, result.groupId, sid)) continue;
      // Independent cards can finish even when another card fails remotely.
      nextJobs[result.groupId] = scannerUploadManager.startUpload({
        identityMode: metadata.identityMode,
        kind: "scan", cardId: metadata.cardId, name: `扫描_${result.studentId}`,
        localSessionId: sid,
        examId: metadata.remoteExamId ?? examId,
        remoteExamId: metadata.remoteExamId,
        remoteExamServerUrl: metadata.remoteExamServerUrl,
        dpi: metadata.dpi, paperSize: metadata.paperSize, cardVersion: metadata.cardVersion,
        layoutFingerprint: metadata.layoutFingerprint, gradingVersion: metadata.gradingVersion,
        pages: result.pages.map(page => ({
          recordId: page.recordId,
          pageNum: page.pageNum, side: page.side, groupId: result.groupId,
          layoutPage: page.layoutPage,
          fallbackStudentId: result.studentId || undefined,
          getCorrection: async () => {
            const response = await authFetch(`/api/scanner/session/${sid}/groups/${result.groupId}/correction`);
            if (response.status === 409) return undefined; // Older scans have no alignment snapshot.
            if (!response.ok) throw new Error("读取已保存的填涂订正失败");
            const document = await response.json() as import("../../../../shared/scanCorrection").CorrectionDocument;
            return document.pages.find(p => p.sourceId === page.recordId)?.recognition;
          },
          getBlob: async () => {
            const res = await authFetch(`/api/scanner/scan-image/${page.recordId}`);
            if (!res.ok) throw new Error(`读取本机扫描图失败（HTTP ${res.status}）`);
            return res.blob();
          },
        })),
      });
      queued++;
    }
    uploadJobsRef.current = nextJobs;
    setUploadJobs(nextJobs);
    if (queued > 0) setResultMessage(reviewHeld > 0
      ? `成功答题卡已加入上传队列；${reviewHeld} 份含存疑题的答题卡已保留，复核后再上传。`
      : "成功答题卡已加入上传队列，图片将在后台续传；失败答题卡保留在本机，可继续订正。");
  }

  /** 这一组不再有上传任务占位：清掉行内标记，否则 queueSuccessfulUploads 会永久跳过它（评审 P2）。 */
  function forgetQueuedMarker(groupId: string) {
    const nextJobs = { ...uploadJobsRef.current };
    delete nextJobs[groupId];
    uploadJobsRef.current = nextJobs;
    setUploadJobs(nextJobs);
  }

  async function saveSuccessful() {
    if (resultsBusyRef.current) return;
    const remote = getScannerMode(localBoundExamId !== null) === "remote";
    if (!remote && isRemoteSelectedExam) {
      setErrorMessage("当前选中远端考试，本地暂存模式不写入本机考试成绩；请切换为上传服务器或返回选择本机考试");
      return;
    }
    resultsBusyRef.current = true;
    setResultsBusy(true);
    setErrorMessage("");
    try {
      if (remote && !isRemoteServerConfigured()) throw new Error("请先配置服务器地址");
      const data = await readResults(sessionId, !remote);
      applyResults(data);
      if (remote) {
        queueSuccessfulUploads(data, sessionId);
      } else {
        setResultMessage(`已保存 ${data.results.filter(r => r.saved).length} 份；${data.failures.length} 份失败，可继续处理。`);
      }
    } catch (err) { setErrorMessage(err instanceof Error ? err.message : "保存失败"); }
    finally { resultsBusyRef.current = false; setResultsBusy(false); }
  }

  async function retryCard(failure: ScanBatchFailure) {
    if (resultsBusyRef.current) return;
    resultsBusyRef.current = true;
    setResultsBusy(true);
    setErrorMessage("");
    try {
      if (failure.stage === "saving") {
        applyResults(await readResults(sessionId));
      } else {
        const previewOnly = isRemoteSelectedExam || getScannerMode(localBoundExamId !== null) === "remote";
        const res = await authFetch(`/api/scanner/session/${sessionId}/retry`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            groupId: failure.groupId,
            studentId: corrections[failure.groupId]?.trim() || undefined,
            ...(previewOnly ? { previewOnly: true } : {}),
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.message || "重新识别失败");
        if (sessionId !== sessionIdRef.current) return;
        applyResults(data as ScanBatchResponse);
        void refreshPageDetails(sessionId);
      }
      setResultMessage("已重新汇总，请核对后保存成功部分。");
    } catch (err) { setErrorMessage(err instanceof Error ? err.message : "重试失败"); }
    finally { resultsBusyRef.current = false; setResultsBusy(false); }
  }

  /** 按服务端权威页数归档或撤占位；localPageCount 来自本地面板，0 时仍可能已有落页。 */
  async function reconcileSessionHandoff(sid: string, localPageCount: number) {
    if (localPageCount > 0) {
      onBatchArchivedRef.current?.(cardId, sid, localPageCount);
      return;
    }
    if (sid === sessionIdRef.current && completedRef.current) return;
    // SSE 不补发 page_done：晚连或重连时本地页数可能是 0，而服务端早就落了页；
    // 取消后 worker 也可能还在落页 / 识别。两种情况下撤占位都会把已扫页面和入口一起删掉：
    // 先问服务端「有多少页、worker 是否还在跑、会话是否已进入终态」，
    // 只有确认终态、没页且 worker 已退出才撤；pending 窗口里的 0 页不是「没有这一批」。
    // 查询失败时保持现状（占位仍在 postSessions 里），留到下次进后处理页再核对。
    try {
      const response = await authFetch(`/api/scanner/scan/${encodeURIComponent(sid)}`);
      // 会话已不存在（被清理 / 恢复换库）：占位没有可恢复的对象，直接撤掉。
      if (response.status === 404) {
        onScanSessionAbandonedRef.current?.(cardId, sid);
        return;
      }
      if (!response.ok) return;
      const data = await response.json() as {
        session?: { status?: string };
        records?: unknown;
        workerActive?: boolean;
      };
      // 响应缺 records 时是未知状态，不能当成「0 页」；保留占位等下次核对。
      if (!Array.isArray(data.records)) return;
      const serverPages = data.records.length;
      const terminal = data.session?.status === "completed"
        || data.session?.status === "error"
        || data.session?.status === "cancelled";
      if (serverPages > 0 || data.workerActive === true) onBatchArchivedRef.current?.(cardId, sid, serverPages);
      else if (terminal) onScanSessionAbandonedRef.current?.(cardId, sid);
    } catch (error) {
      console.warn("[scanner] 交接前核对会话记录失败，保留占位", error);
    }
  }

  /** 把当前会话交给后处理，或在还没有页面时撤掉占位。已正常结束的批次不撤。 */
  async function handoffCurrentSession() {
    const sid = sessionIdRef.current;
    if (!sid) return;
    await reconcileSessionHandoff(sid, pagesRef.current.length);
  }

  /** 空等结束的会话没有页面，不能留在后处理列表里占一个批次。 */
  function dropEmptyStandbySession() {
    const sid = sessionIdRef.current;
    if (!sid || pagesRef.current.length > 0) return;
    sessionIdRef.current = "";
    setSessionId("");
    onScanSessionAbandonedRef.current?.(cardId, sid);
  }

  function scheduleIdleRearm() {
    if (rearmTimerRef.current) clearTimeout(rearmTimerRef.current);
    const attempt = scanAttemptRef.current;
    const wait = Math.max(0, STANDBY_REARM_MIN_MS - (Date.now() - armStartedAtRef.current));
    rearmTimerRef.current = setTimeout(() => {
      rearmTimerRef.current = null;
      if (attempt !== scanAttemptRef.current || !standbyRef.current || endStandbyRef.current) return;
      void startScan();
    }, wait);
  }

  /**
   * 本地页数。重连时终态会补发、逐页事件不会，0 不能直接当成没扫到。
   * 返回 null 表示服务端暂时对不上，调用方要保留占位，不能撤批次。
   */
  async function standbyKnownPageCount(sid: string): Promise<number | null> {
    const local = pagesRef.current.length;
    if (local > 0) return local;
    try {
      const response = await authFetch(`/api/scanner/scan/${encodeURIComponent(sid)}`);
      if (!response.ok) return null;
      const data = await response.json() as {
        session?: { status?: string };
        records?: unknown;
        workerActive?: boolean;
      };
      if (!Array.isArray(data.records)) return null;
      if (data.records.length > 0) return data.records.length;
      if (data.workerActive === true) return null;
      const status = data.session?.status;
      if (status === "completed" || status === "error" || status === "cancelled") return 0;
      return null;
    } catch {
      return null;
    }
  }

  function continueStandbyAfterBatch(sid: string, attempt: number) {
    setState("scanning");
    setProgressMessage("这一班已经扫完，正在整理。整理完会继续等下一班答题卡。");
    void (async () => {
      const pages = await standbyKnownPageCount(sid);
      if (attempt !== scanAttemptRef.current || !standbyRef.current || endStandbyRef.current) return;
      if (pages === 0) {
        dropEmptyStandbySession();
        setProgressMessage("进纸器里还没有答题卡。放上去就会开始，也可以点「结束」。");
        scheduleIdleRearm();
        return;
      }
      if (pages !== null && pagesRef.current.length === 0) {
        onBatchArchivedRef.current?.(cardId, sid, pages);
      }
      // 先记下这一班，整理上传还没完时老师点「结束」也能回到后处理。
      if (pages !== null) finishedBatchesRef.current += 1;
      await fetchCombinedResults(sid);
      if (attempt !== scanAttemptRef.current || !standbyRef.current || endStandbyRef.current) return;
      void startScan();
    })();
  }

  /** 老师主动开始或继续：清掉「结束」标记，让这一轮再次按一直待命循环。 */
  function armScan() {
    endStandbyRef.current = false;
    void startScan();
  }

  function requestStandbyEnd() {
    endStandbyRef.current = true;
    if (rearmTimerRef.current) {
      clearTimeout(rearmTimerRef.current);
      rearmTimerRef.current = null;
    }
    const sid = sessionIdRef.current;
    const pages = pagesRef.current.length;
    const hadBatches = finishedBatchesRef.current > 0 || pages > 0;
    // 会话号还没回来时也要作废这一轮。否则「结束」只把界面设回空闲，后面的启动请求仍会打开进纸器。
    if (!completedRef.current) {
      cancelScan();
    } else if (sid && pages > 0) {
      onBatchArchivedRef.current?.(cardId, sid, pages);
      setState("idle");
      setProgressMessage("已结束");
    } else {
      // 已完成但本地还是 0 页时，可能正在向服务端核对。结束只停下一轮，不撤这一班。
      setState("idle");
      setProgressMessage("已结束");
    }
    if (hadBatches) onStandbyEndedRef.current?.();
  }

  async function startScan() {
    const attempt = ++scanAttemptRef.current;
    armStartedAtRef.current = Date.now();
    handoffCurrentSession();
    // 继续扫描/重开前先断开上一批的 SSE：旧批次在后台跑完时不能再把界面从新批次切走。
    eventSourceRef.current?.close();
    eventSourceRef.current = null;
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    setDisconnected(false);
    // v2.5.6：不再因「没选到数据源」静默 return——那会把老师直接挡在门外且毫无反馈。
    // 留空是合法输入：服务端 sourceName 缺省为 ""，桥接在枚举为空或名称无匹配时
    // 回退 MSG_GETDEFAULT（系统默认数据源）；真失败时由 bridge 返回可诊断的错误。
    setState("scanning");
    if (standbyRef.current) {
      setProgressMessage("扫描仪开着。放入答题卡就会开始；这一班扫完后继续等下一班。");
    }
    setErrorMessage("");
    setScanErrorMessage("");
    partialSessionRef.current = false;
    resultsBusyRef.current = false;
    setResultsBusy(false);
    setPages([]);
    pagesRef.current = [];
    setSelectedSheetNum(null);
    setLivePreviewSheet(null);
    setStudentResults([]);
    setFailures([]);
    setReviewCards([]);
    setCorrections({});
    setUploadJobs({});
    uploadJobsRef.current = {};
    sessionUploadRef.current = null;
    setResultMessage("");
    setScanWarnings([]);
    reconnectAttemptsRef.current = 0;
    completedRef.current = false;
    setDisconnected(false);
    setActiveStudent(null);
    setSessionLegacyIdentity(false);
    assignSessionExamId(localBoundExamId);
    setSessionId("");
    sessionIdRef.current = "";

    try {
      // Fetch before starting OMR so even an early click has a nonempty, pinned
      // version. SSE callbacks read the resulting session snapshot through a ref.
      const cardResponse = await authFetch(`/api/cards/${encodeURIComponent(cardId)}`);
      if (!cardResponse.ok) throw new Error("读取答题卡版本失败，请重试");
      const card = await cardResponse.json() as AnswerCard;
      const version = cardFingerprint(card);
      // 上传会话按版式与判分两个指纹分别核验：补齐后，答案/分值改动不再迫使重新扫描。
      const sessionLayout = layoutFingerprint(card);
      const sessionGrading = gradingVersion(card);
      if (attempt !== scanAttemptRef.current) return;
      const identityMode = legacyIdentity ? "legacy" : "strict";
      const res = await authFetch("/api/scanner/scan", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cardId,
          // 审查 P1-1 / P1-2 / P1-3：仅本机来源考试传递 examId；远端来源考试持久化 examOrigin='remote'，
          // 由服务端业务层兜底禁止写入本机正式成绩并隔离本机历史回执。
          ...(localBoundExamId !== null ? { examId: localBoundExamId, examOrigin: "local" } : {}),
          ...(isRemoteSelectedExam ? { examOrigin: "remote" } : {}),
          sourceName: selectedSource,
          sessionName: `扫描_${examName || cardId}_${new Date().toLocaleString("zh-CN")}`,
          dpi,
          duplex,
          identityMode,
          colorMode,
          paperSize,
          maxPages: maxSheets > 0 ? maxSheets * (duplex ? 2 : 1) : 0,
          showUi,
          // 0 表示沿用 native 默认（60000ms）
          pageTimeoutMs: pageTimeoutSec > 0 ? Math.round(pageTimeoutSec * 1000) : undefined,
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "启动扫描失败");
      }

      const data = await res.json();
      if (attempt !== scanAttemptRef.current) {
        const staleSid = data.sessionId;
        // 审查 P1-2：/scan 晚于卸载或取消返回：标为 stale，只写回原归属存储槽位，绝不污染新切换考试的内存态。
        onScanSessionStartedRef.current?.(staleSid, { stale: true });
        cancelScannerSession(staleSid);
        void reconcileSessionHandoff(staleSid, 0);
        return;
      }
      sessionUploadRef.current = {
        sessionId: data.sessionId,
        cardId,
        examId: localBoundExamId,
        remoteExamId: remoteBoundExamId,
        remoteExamServerUrl: remoteBoundServerUrl,
        identityMode,
        cardVersion: version, layoutFingerprint: sessionLayout, gradingVersion: sessionGrading,
        dpi,
        paperSize,
      };
      sessionIdRef.current = data.sessionId;
      setSessionId(data.sessionId);
      onScanSessionStartedRef.current?.(data.sessionId);
      setSessionLegacyIdentity(identityMode === "legacy");
      setLegacyIdentity(false);
      listenProgress(data.sessionId);
    } catch (err) {
      if (attempt !== scanAttemptRef.current) return;
      setErrorMessage(err instanceof Error ? err.message : "扫描失败");
      setState("error");
    }
  }

  /**
   * 通知后端终止 scanner-bridge.exe 子进程（只关 SSE 不停设备，ADF 会继续送纸）。
   * authFetch 只在网络失败时拒绝，401/500 仍是正常 Response；不看 ok 就会在设备还在
   * 送纸时宣称已取消。老师点「停止 / 结束」和晚到的 /scan 响应两条路径共用这一份提示。
   */
  function cancelScannerSession(sid: string) {
    const notice = "未能确认扫描仪已停止，请检查设备是否还在送纸";
    void authFetch(`/api/scanner/scan/${encodeURIComponent(sid)}/cancel`, { method: "POST" }).then((response) => {
      if (!response.ok) notify.error(notice);
    }, (error: unknown) => {
      console.error("[scanner] 停止扫描失败", error);
      notify.error(notice);
    });
  }

  function cancelScan() {
    scanAttemptRef.current++;
    sessionUploadRef.current = null;
    eventSourceRef.current?.close();
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    setDisconnected(false);
    reconnectAttemptsRef.current = 0;
    completedRef.current = false;
    setState("idle");
    setProgressMessage("扫描已取消");

    // 停设备的动作在 `cancelScannerSession` 里（含「取消不成功必须提示」）；这里先撤界面状态，
    // 再把这一批交给后处理页，顺序不能反：交接要用还没清掉的 sessionIdRef。
    const sid = sessionIdRef.current;
    if (sid) {
      cancelScannerSession(sid);
      handoffCurrentSession();
    }
  }

  /** 把当前会话交给后处理页：继续扫描/开始新扫描离开面板后，部分中断的批次仍能回去处理。 */
  function archiveCurrentBatch() {
    handoffCurrentSession();
  }

  /** 同一答题卡继续扫下一批：保留上一批结果，新批次完成后在「扫描后处理」里一起保存。 */
  function continueScan() {
    if (resultsBusyRef.current) return;
    archiveCurrentBatch();
    armScan();
  }

  function reset() {
    archiveCurrentBatch();
    scanAttemptRef.current++;
    eventSourceRef.current?.close();
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    setDisconnected(false);
    reconnectAttemptsRef.current = 0;
    completedRef.current = false;
    resultsBusyRef.current = false;
    setResultsBusy(false);
    setState("idle");
    setSessionId("");
    sessionIdRef.current = "";
    setPages([]);
    pagesRef.current = [];
    setSelectedSheetNum(null);
    setLivePreviewSheet(null);
    setStudentResults([]);
    setFailures([]);
    setCorrections({});
    setUploadJobs({});
    uploadJobsRef.current = {};
    sessionUploadRef.current = null;
    setResultMessage("");
    setScanWarnings([]);
    setActiveStudent(null);
    setProgressMessage("");
    setErrorMessage("");
    setScanErrorMessage("");
    partialSessionRef.current = false;
    assignSessionExamId(null);
    setSourcesDiag(null);
    detectSources();
  }

  function imageUrl(recordId: string): string {
    return mediaUrl(`/api/scanner/scan-image/${recordId}`);
  }

  function thumbUrl(recordId: string): string {
    return mediaUrl(`/api/scanner/scan-image/${recordId}?thumb=1`);
  }

  const liveSheets = useMemo(() => buildLiveSheets(pages), [pages]);
  const activeSheet = useMemo(() => {
    if (liveSheets.length === 0) return null;
    if (selectedSheetNum != null) {
      return liveSheets.find((s) => s.paperIndex === selectedSheetNum) ?? liveSheets[liveSheets.length - 1];
    }
    return liveSheets[liveSheets.length - 1];
  }, [liveSheets, selectedSheetNum]);

  const liveStats = useMemo(() => {
    const totalPages = pages.length;
    const recognizedPages = pages.filter((p) => p.ocrStatus === "done" || p.ocrStatus === "review").length;
    const failedPages = pages.filter((p) => p.ocrStatus === "failed").length;
    const pendingPages = pages.filter((p) => p.ocrStatus === "pending" || p.ocrStatus === "processing").length;
    const reviewSheets = liveSheets.filter((s) => s.status === "review" || s.status === "failed").length;
    const sessionJobIds = new Set(Object.values(uploadJobs));
    const sessionJobs = uploadState.jobs.filter((j) => sessionJobIds.has(j.id));
    const uploadedCount = sessionJobs.filter((j) => j.status === "done").length;
    const uploadingCount = sessionJobs.filter((j) => j.status === "uploading" || j.status === "queued").length;
    return {
      sheetCount: liveSheets.length,
      totalPages,
      recognizedPages,
      failedPages,
      pendingPages,
      reviewSheets,
      uploadedCount,
      uploadingCount,
      totalUploadJobs: sessionJobs.length,
    };
  }, [pages, liveSheets, uploadJobs, uploadState.jobs]);

  const renderLivePreviewCard = (sheet: LiveSheetRow | null) => {
    const validPages = sheet ? sheet.pages.filter((p) => Boolean(p.recordId)) : [];
    const distinctSheetNums = Array.from(new Set(validPages.map((p) => p.pageNum || 1))).sort((a, b) => a - b);
    const multiSheet = distinctSheetNums.length > 1;
    const sides = validPages.map((page) => {
      const sideText = page.side === "back" ? "反面" : "正面";
      const sheetIdx = distinctSheetNums.indexOf(page.pageNum || 1) + 1;
      const label = multiSheet ? `第 ${sheetIdx} 张${sideText}` : sideText;
      return { label, page };
    });

    return (
      <Card className="flex flex-col">
        <CardHeader className="flex flex-row items-center justify-between gap-2 py-3">
          <div className="flex min-w-0 items-center gap-2">
            <CardTitle className="truncate text-sm">
              {sheet ? `第 ${sheet.paperIndex} 份图像` : "实时图像"}
            </CardTitle>
            {sheet?.studentId && <Badge tone="accent">{sheet.studentId}</Badge>}
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {selectedSheetNum != null && (
              <Button variant="ghost" size="sm" onClick={() => setSelectedSheetNum(null)}>
                跟随最新
              </Button>
            )}
            {sheet && sides.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                icon={<Maximize2 size={13} />}
                onClick={() => setLivePreviewSheet(sheet)}
              >
                放大
              </Button>
            )}
          </div>
        </CardHeader>
        <CardContent className="flex flex-1 flex-col gap-3 pt-0">
          {!sheet || sides.length === 0 ? (
            <div className="flex min-h-[260px] flex-col items-center justify-center gap-2 rounded-md border border-dashed border-border-subtle bg-secondary/40 text-xs text-muted-foreground">
              <Camera size={28} className="opacity-35" />
              <span>等待扫描出图…</span>
            </div>
          ) : (
            <>
              <div className={`grid gap-3 ${sides.length > 1 ? "grid-cols-1 sm:grid-cols-2" : "grid-cols-1"}`}>
                {sides.map(({ label, page }) => (
                  <button
                    key={page.recordId}
                    type="button"
                    onClick={() => setLivePreviewSheet(sheet)}
                    className="group flex flex-col overflow-hidden rounded-md border border-border-subtle bg-secondary/30 text-left transition-colors hover:border-primary"
                  >
                    <div className="flex items-center justify-between border-b border-border-subtle bg-card px-2.5 py-1 text-xs">
                      <span className="font-medium text-foreground">{label}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {page.width && page.height ? `${page.width}×${page.height}` : `P${page.pageNum}`}
                        {page.dpiX ? ` · ${Math.round(page.dpiX)}dpi` : ""}
                      </span>
                    </div>
                    <div className="flex aspect-[3/4] w-full items-center justify-center overflow-hidden bg-muted/20 p-1">
                      <img
                        src={thumbUrl(page.recordId)}
                        alt={`第 ${sheet.paperIndex} 份${label}`}
                        loading="eager"
                        className="max-h-full max-w-full object-contain transition-transform group-hover:scale-[1.01]"
                      />
                    </div>
                  </button>
                ))}
              </div>
              {sheet.objectiveFullText && (
                <div className="rounded-md bg-secondary px-2.5 py-1.5 text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">客观题：</span>
                  <span className="font-mono break-all">{sheet.objectiveFullText}</span>
                </div>
              )}
              {sheet.errorText && (
                <div className="rounded-md border border-warning-border bg-warning-soft px-2.5 py-1.5 text-xs text-warning-foreground">
                  {sheet.errorText}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    );
  };

  return (
    <div className="flex flex-col gap-4">
      {sessionLegacyIdentity && <p role="status" className="m-0 rounded-md bg-warning-soft p-3 text-sm text-foreground">本次会话兼容旧卡：无可读二维码的页面未校验卡 ID，请人工核对。</p>}
      {/* 扫描告警（例如驱动把设定分辨率替代成了别的档位）：与错误态分开——纸已经扫出来、
          流程继续，但结果与设定不符，必须在出分前让老师看得见，而不是只留在日志里。 */}
      {scanWarnings.length > 0 && (
        <div role="status" className="flex flex-col gap-2 rounded-md border border-warning-border bg-warning-soft px-3 py-3 text-sm text-foreground">
          {scanWarnings.map((warning) => (
            <div key={warning} className="flex items-start gap-2">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{warning}</span>
            </div>
          ))}
        </div>
      )}
      {/* UI-5: SSE 断开重连提示横幅（顶部，红色） */}
      {disconnected && (
        <div className="flex items-center gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">
          <AlertTriangle size={16} className="shrink-0" />
          <span>与扫描进度服务断开，正在重连…</span>
        </div>
      )}

      {/* 标题栏 */}
      <div className="flex items-center gap-2 text-base font-semibold text-foreground">
        <Camera size={18} className="shrink-0" />
        <span>扫描仪录入</span>
        {onClose && (
          <Button variant="ghost" size="sm" className="ml-auto" onClick={onClose}>
            关闭
          </Button>
        )}
      </div>

      {/* State: detecting */}
      {state === "detecting" && (
        <div className="flex items-center gap-2 rounded-md border border-border-subtle bg-secondary px-3 py-3 text-sm text-muted-foreground">
          <Spinner size={20} />
          <span>正在检测扫描仪...</span>
        </div>
      )}

      {/* State: error */}
      {(state === "error" || state === "partial") && (
        <div className="flex flex-col gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-3 text-sm text-destructive-fg">
          <div className="flex items-center gap-2">
            <AlertTriangle size={20} className="shrink-0" />
            <span className="min-w-0 flex-1 break-words">{state === "partial" ? scanErrorMessage : errorMessage}</span>
            <Button
              variant="outline"
              size="sm"
              className="shrink-0"
              icon={diagCopied ? <Check size={14} /> : <Copy size={14} />}
              onClick={() => void copyDiagnostics()}
            >
              {diagCopied ? "已复制" : "复制诊断"}
            </Button>
            {state === "error" && <Button variant="outline" size="sm" className="shrink-0" icon={<RefreshCw size={14} />} onClick={detectSources}>
              重试
            </Button>}
          </div>
          {sourcesDiag?.hint && (
            <p className="m-0 text-xs leading-relaxed">{sourcesDiag.hint}</p>
          )}
          {sourcesDiag && diagnosticLines(sourcesDiag).length > 0 && (
            <details className="text-xs">
              <summary className="cursor-pointer select-none opacity-80">
                技术细节
              </summary>
              <pre className="m-0 mt-2 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-md bg-card px-2 py-2 text-[11px] leading-relaxed">
                {diagnosticLines(sourcesDiag).join("\n")}
              </pre>
            </details>
          )}
        </div>
      )}

      {/* State: ready / idle / error —— v2.5.6：设置与「开始扫描」不再依赖检测结果。
          此前整块设置（含图片去向与「开始扫描」）被 sources.length > 0 门控，
          一旦扫描仪检测失败，老师就被应用拦住、完全没有扫描入口——这正是现场
          「扫描端阻止我扫」的直接原因，而设备本身在厂商软件里可以正常扫描。 */}
      {(state === "ready" || state === "idle" || state === "error") && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">扫描设置</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            {sources.length > 0 ? (
              <Field label="扫描仪">
                <Select value={selectedSource} onValueChange={setSelectedSource}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {sources.map((name) => (
                      <SelectItem key={name} value={name}>
                        {name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
            ) : (
              <>
                <Field
                  label="扫描仪数据源名称（可留空）"
                  hint="未枚举到 TWAIN 数据源：留空即由桥接改用系统默认数据源；也可直接填入厂商扫描软件中显示的「数据源名称」。"
                >
                  <div className="flex items-center gap-2">
                    <Input
                      value={selectedSource}
                      onChange={(e) => setSelectedSource(e.target.value)}
                      placeholder="留空 = 使用系统默认扫描仪"
                    />
                    <Button
                      variant="outline"
                      size="sm"
                      type="button"
                      className="shrink-0"
                      icon={<RefreshCw size={14} />}
                      onClick={() => void detectSources()}
                    >
                      重新检测
                    </Button>
                  </div>
                </Field>
                <p className="m-0 rounded-md border border-warning-border bg-warning-soft px-3 py-2 text-xs text-warning-foreground">
                  未检测到扫描仪列表，但不阻止扫描：若扫描仪厂商软件能正常扫描，直接留空点下方「开始扫描」即可。
                  若仍失败，请展开上方错误信息中的「技术细节」并复制反馈。
                </p>
              </>
            )}

            <div className="grid grid-cols-2 gap-3">
              <Field label="DPI">
                <Select value={String(dpi)} onValueChange={(v) => setDpi(Number(v))}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {[150, 200, 300, 400, 600].map((d) => (
                      <SelectItem key={d} value={String(d)}>
                        {d}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <Field label="色彩">
                <Select value={colorMode} onValueChange={(v) => setColorMode(v as "gray" | "color" | "bw")}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="gray">灰度</SelectItem>
                    <SelectItem value="color">彩色</SelectItem>
                    <SelectItem value="bw">黑白</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
            </div>

            <div className="grid grid-cols-2 gap-3">
              <Field label="纸张">
                <Select value={paperSize} onValueChange={(v) => setPaperSize(v as "A4" | "Letter" | "A3")}>
                  <SelectTrigger>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="A4">A4</SelectItem>
                    <SelectItem value="Letter">Letter</SelectItem>
                    <SelectItem value="A3">A3</SelectItem>
                  </SelectContent>
                </Select>
              </Field>
              <Field label="单次最多张数">
                <Input
                  type="number"
                  min={0}
                  max={400}
                  value={maxSheets}
                  onChange={(e) => setMaxSheets(Math.max(0, Math.min(400, Math.trunc(Number(e.target.value)) || 0)))}
                  placeholder="0=不限（最高400）"
                />
              </Field>
            </div>

            <Field label="等纸超时（秒）">
              <Input
                type="number"
                min={0}
                max={120}
                value={pageTimeoutSec}
                onChange={(e) => setPageTimeoutSec(Math.max(0, Math.min(120, Math.trunc(Number(e.target.value)) || 0)))}
                placeholder="0=默认 60 秒"
              />
            </Field>
            <p className="m-0 text-xs text-muted-foreground">
              进纸后若超过该时长没有下一张，这一班即视为扫完。多张连续扫描时建议不低于 30 秒；
              留 0 使用默认值 60 秒（有效范围 2–120 秒）。
            </p>

            <ControlRow
              htmlFor="scanner-standby"
              control={<Switch id="scanner-standby" checked={standby} onCheckedChange={setStandby} />}
              label="一直待命"
              description="这一班扫完后继续等下一班。放上答题卡就会接着扫，直到点「结束」。适合按班级分批扫描。"
            />

            <ControlRow
              control={<Checkbox checked={legacyIdentity} onCheckedChange={(c) => setLegacyIdentity(c === true)} />}
              label="兼容旧卡"
            />
            <ControlRow
              control={<Checkbox checked={duplex} onCheckedChange={(c) => setDuplex(c === true)} />}
              label="双面扫描"
            />
            <ControlRow
              control={<Checkbox checked={showUi} onCheckedChange={(c) => setShowUi(c === true)} />}
              label="显示扫描仪界面"
            />

            {/* ── v1.6.0: 扫描存储模式切换 ── */}
            <div className="flex flex-col gap-1.5">
              <span className="text-sm font-medium text-secondary-foreground">扫描存储模式</span>
              <SegmentedControl
                aria-label="扫描存储模式"
                value={scannerMode}
                onValueChange={setScannerMode}
                block
                items={[
                  {
                    value: "local",
                    label: "本地存储",
                    icon: <Database size={14} />,
                    tip: "扫描结果存入本地 SQLite",
                  },
                  {
                    value: "remote",
                    label: "上传服务器",
                    disabled: localBoundExamId !== null,
                    icon: <Upload size={14} />,
                    tip: "扫描结果上传到远端服务器",
                  },
                ]}
              />
              {localBoundExamId !== null && (
                <p className="m-0 text-xs text-muted-foreground">本机考试仅保存在本机。要上传，请返回选择服务器上的考试。</p>
              )}
              {scannerMode === "remote" && !isRemoteServerConfigured() && (
                <p className="m-0 rounded-md border border-warning-border bg-warning-soft px-3 py-2 text-xs text-warning-foreground">
                  未配置远端服务器：扫描结果无法上传。请先在页面右上角「服务器连接」中填写服务器地址与 API Key。
                </p>
              )}
            </div>

            <Button variant="primary" block icon={<Play size={17} />} onClick={armScan}>
              开始扫描
            </Button>

            <p className="m-0 text-xs text-muted-foreground">
              将答题卡放入扫描仪进纸器，点击开始扫描。扫描完成后自动识别学号和答案。
            </p>
          </CardContent>
        </Card>
      )}

      {/* Issue #321：扫描端跑的是本机内嵌服务端，这里读到的是这台机器自己的版本结论。
          扫描端没有全局设置页，开关随这张卡放在一起；与「扫描设置」同一个显示条件，
          扫描进行中不额外占一列。 */}
      {(state === "ready" || state === "idle" || state === "error") && (
        <UpdateCheckCard showAutoCheckSwitch />
      )}

      {/* State: scanning / recognizing — 实时分栏监控（左：实时识别数据表，右：正反面实时出图） */}
      {(state === "scanning" || state === "recognizing") && (
        <div className="flex flex-col gap-3">
          {/* 顶部实时状态与统计条 */}
          <div className="flex flex-wrap items-center gap-3 rounded-md border border-border-subtle bg-card px-3.5 py-2.5">
            <div className="flex min-w-0 flex-1 items-center gap-2 text-sm text-foreground">
              <Spinner size={18} />
              <span className="min-w-0 truncate">{progressMessage}</span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs tabular-nums">
              <Badge tone="neutral">
                已扫 {liveStats.sheetCount} 份{participantCount > 0 ? ` / 应考 ${participantCount}` : ""}
              </Badge>
              <Badge tone="accent">
                已识别 {liveStats.recognizedPages}/{liveStats.totalPages} 页
              </Badge>
              {liveStats.pendingPages > 0 && (
                <Badge tone="neutral">队列 {liveStats.pendingPages}</Badge>
              )}
              {liveStats.reviewSheets > 0 && (
                <Badge tone="warning">待核对 {liveStats.reviewSheets}</Badge>
              )}
            </div>
            <Button
              variant="outline"
              size="sm"
              icon={<Square size={14} />}
              onClick={standby ? requestStandbyEnd : cancelScan}
            >
              {standby ? "结束" : "停止扫描"}
            </Button>
          </div>

          {standby && (
            <p className="m-0 text-xs text-muted-foreground">
              扫描仪会一直等着。这一班扫完后，放上下一班答题卡就会接着扫。点「结束」停止。
            </p>
          )}

          {/* 主监控区：左数据表 + 右实时预览 */}
          <div className="grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(320px,0.9fr)]">
            <Card className="flex min-w-0 flex-col">
              <CardHeader className="flex flex-row items-center justify-between gap-2 py-3">
                <CardTitle className="text-sm">实时识别记录</CardTitle>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {liveSheets.length} 份 · {pages.length} 页
                </span>
              </CardHeader>
              <CardContent className="pt-0">
                {liveSheets.length === 0 ? (
                  <div className="flex min-h-[260px] flex-col items-center justify-center gap-2 text-xs text-muted-foreground">
                    <Spinner size={20} />
                    <span>等待进纸扫描…</span>
                  </div>
                ) : (
                  <TableWrap className="max-h-[480px] overflow-auto rounded-md border border-border-subtle">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead numeric>序号</TableHead>
                          <TableHead>考号</TableHead>
                          <TableHead>客观题 / 得分</TableHead>
                          <TableHead>状态</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {liveSheets.slice().reverse().map((sheet) => {
                          const isSelected = activeSheet?.paperIndex === sheet.paperIndex;
                          return (
                            <TableRow
                              key={sheet.paperIndex}
                              clickable
                              className={isSelected ? "bg-primary/5" : undefined}
                              onClick={() => setSelectedSheetNum(sheet.paperIndex)}
                            >
                              <TableCell numeric className="tabular-nums font-medium">
                                #{sheet.paperIndex}
                              </TableCell>
                              <TableCell className={sheet.studentId ? "font-mono text-xs" : "text-xs text-muted-foreground"}>
                                {sheet.studentId || (sheet.status === "pending" ? "识别中…" : "未识别")}
                              </TableCell>
                              <TableCell className="max-w-[240px]">
                                <div className="flex flex-col gap-0.5">
                                  {sheet.totalScore !== null && sheet.maxScore !== null && (
                                    <span className="text-xs font-medium tabular-nums text-foreground">
                                      {sheet.totalScore} / {sheet.maxScore} 分
                                    </span>
                                  )}
                                  {sheet.objectiveText ? (
                                    <span
                                      className="truncate font-mono text-[11px] text-muted-foreground"
                                      title={sheet.objectiveFullText}
                                    >
                                      {sheet.objectiveText}
                                    </span>
                                  ) : (
                                    <span className="text-xs text-muted-foreground">
                                      {sheet.status === "pending" ? "等待识别…" : "—"}
                                    </span>
                                  )}
                                </div>
                              </TableCell>
                              <TableCell>
                                {sheet.status === "pending" && <Badge tone="neutral">识别中</Badge>}
                                {sheet.status === "done" && <Badge tone="success" dot>已识别</Badge>}
                                {sheet.status === "review" && <Badge tone="warning" dot>待复核</Badge>}
                                {sheet.status === "failed" && <Badge tone="danger" dot>异常</Badge>}
                              </TableCell>
                            </TableRow>
                          );
                        })}
                      </TableBody>
                    </Table>
                  </TableWrap>
                )}
              </CardContent>
            </Card>

            {renderLivePreviewCard(activeSheet)}
          </div>
        </div>
      )}

      {/* 已完成的批次与中断后保留的部分结果：停留在监控页，保留实时预览、汇总与显式操作入口。 */}
      {(state === "done" || state === "partial") && (
        <div className="flex flex-col gap-3">
          <div className={`flex flex-wrap items-center gap-2 rounded-md border px-3 py-3 text-sm ${state === "partial" ? "border-warning-border bg-warning-soft text-warning-foreground" : "border-success-border bg-success-soft text-success-foreground"}`}>
            {state === "partial" ? <AlertTriangle size={20} className="shrink-0" /> : <Check size={20} className="shrink-0" />}
            <span className="min-w-0 flex-1">
              {state === "partial" ? pages.length > 0 ? `扫描中断，已保留 ${pages.length} 页` : "扫描中断，保留页面待确认" : "扫描完成"} — {resultsBusy ? "正在汇总…" : `${studentResults.length} 份成功，${failures.length} 份失败`}
            </span>
            <div className="flex flex-wrap items-center gap-1.5 text-xs tabular-nums">
              {participantCount > 0 && <Badge tone="neutral">应考 {participantCount}</Badge>}
              {scannerMode === "remote" && liveStats.totalUploadJobs > 0 && (
                <Badge tone="accent">
                  上传 {liveStats.uploadedCount}/{liveStats.totalUploadJobs}
                  {liveStats.uploadingCount > 0 ? "（进行中）" : ""}
                </Badge>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {(scannerMode === "remote" || !isRemoteSelectedExam) && (
              <Button variant="primary" disabled={resultsBusy || !studentResults.some(r => scannerMode === "remote" ? !uploadJobs[r.groupId] : !r.saved)} onClick={() => void saveSuccessful()}>
                {scannerMode === "remote" ? "保存成功部分到服务器" : "保存成功部分"}
              </Button>
            )}
            <Button variant="outline" disabled={resultsBusy} icon={<Play size={14} />} onClick={continueScan}>
              继续扫描
            </Button>
            {onOpenPostprocess && (
              <Button variant="outline" disabled={resultsBusy} icon={<ClipboardCheck size={14} />} onClick={onOpenPostprocess}>
                进入后处理{postprocessBatchCount > 0 ? ` (${postprocessBatchCount})` : ""}
              </Button>
            )}
            <Button variant="outline" disabled={resultsBusy} onClick={() => void fetchCombinedResults(sessionId, true)}>刷新汇总</Button>
            <Button variant="ghost" disabled={resultsBusy} icon={<RefreshCw size={14} />} onClick={reset}>
              开始新扫描
            </Button>
          </div>
          {isRemoteSelectedExam && scannerMode !== "remote" && (
            <p role="status" className="m-0 rounded-md border border-warning-border bg-warning-soft px-3 py-2 text-xs text-warning-foreground">
              当前已选远端考试，本地存储仅作暂存预览，不会写入本机考试成绩；如需入库请切换为「上传服务器」。
            </p>
          )}
          {resultMessage && <p role="status" className="text-sm text-muted-foreground">{resultMessage}</p>}
          {errorMessage && <p role="alert" className="text-sm text-destructive-fg">{errorMessage}</p>}
          {(reviewCards.length > 0 || failures.some(f => f.conflicts?.length)) && <ScannerConflictCards
            cards={uniqueScanConflictCards([...reviewCards, ...failures.flatMap(f => f.conflicts ?? [])])}
            previewOnly={isRemoteSelectedExam || scannerMode === "remote"}
            examId={sessionExamId}
            onChanged={() => fetchCombinedResults(sessionId, true)} />}
          {failures.length > 0 && (
            <div className="flex flex-col gap-3 rounded-md border border-warning-border bg-warning-soft p-3">
              <strong>以下答题卡未保存</strong>
              <p className="text-sm">可查看图片，订正学号后重新识别。缺页、错页或图像不清时，请整理原卷后重新扫描整份答题卡。</p>
              {failures.map(failure => (
                <div key={failure.groupId} className="flex flex-col gap-2 border-t border-border-subtle pt-2">
                  <span className="text-sm">{failure.studentId || "未识别学号"} · {failure.pages.map(p => `第 ${p.pageNum} 张${p.side === "front" ? "正面" : "背面"}`).join("、")}：{failure.message}</span>
                  {!failure.conflicts?.length && <div className="flex flex-wrap items-center gap-2">
                    <Button variant="outline" size="sm" onClick={() => setActiveFailure(failure)}>查看失败卡</Button>
                    <CardCorrectionButton disabled={resultsBusy} draftOnly={isRemoteSelectedExam || scannerMode === "remote"} url={`/api/scanner/session/${sessionId}/groups/${failure.groupId}/correction`} onSaved={() => fetchCombinedResults(sessionId, true)} />
                    {failure.stage !== "saving" && <Input aria-label={`第 ${Number(failure.groupId) + 1} 份答题卡订正学号`} placeholder="订正学号（可选）" value={corrections[failure.groupId] ?? ""} onChange={e => setCorrections(current => ({ ...current, [failure.groupId]: e.target.value }))} disabled={resultsBusy} />}
                    <Button variant="outline" size="sm" disabled={resultsBusy} onClick={() => void retryCard(failure)}>{failure.stage === "saving" ? "重新汇总" : "重新识别此卡"}</Button>
                  </div>}
                </div>
              ))}
            </div>
          )}

          {/* 汇总表格 + 右侧正反面实时预览 */}
          <div className={pages.length > 0 ? "grid grid-cols-1 gap-4 xl:grid-cols-[minmax(0,1.25fr)_minmax(300px,0.85fr)]" : "flex flex-col gap-3"}>
            <div className="min-w-0">
              {studentResults.length > 0 ? (
                <TableWrap className="rounded-lg border border-border-subtle bg-card">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>学号</TableHead>
                        <TableHead numeric>页数</TableHead>
                        <TableHead numeric>总分</TableHead>
                        <TableHead numeric>客观/主观</TableHead>
                        <TableHead numeric>待复核</TableHead>
                        <TableHead>操作</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {studentResults.map((sr, idx) => (
                        <TableRow
                          key={idx}
                          clickable={sr.pages.length > 0}
                          onClick={() => {
                            const parsedGroup = Number(sr.groupId);
                            if (Number.isInteger(parsedGroup) && parsedGroup >= 0) {
                              setSelectedSheetNum(parsedGroup + 1);
                            } else if (sr.pages[0]?.pageNum) {
                              setSelectedSheetNum(sr.pages[0].pageNum);
                            }
                          }}
                        >
                          <TableCell className={sr.studentId === "未识别" ? "text-warning-foreground" : ""}>
                            {sr.studentId}
                          </TableCell>
                          <TableCell numeric>{sr.pageCount}</TableCell>
                          <TableCell numeric>
                            {sr.totalScore}/{sr.maxScore}
                          </TableCell>
                          <TableCell numeric>{sr.objectiveScore}/{sr.objectiveMaxScore} · {sr.subjectiveScore}/{sr.subjectiveMaxScore}</TableCell>
                          <TableCell numeric>
                            {sr.needsReviewCount > 0 ? (
                              <span className="text-warning-foreground">{sr.needsReviewCount}</span>
                            ) : (
                              sr.needsReviewCount
                            )}
                          </TableCell>
                          <TableCell onClick={(e) => e.stopPropagation()}>
                            {!sr.saved && (() => {
                              const currentCardId = sessionUploadRef.current?.cardId ?? null;
                              const block = scannerUploadManager.groupUploadBlock(currentCardId, sr.groupId, sessionId);
                              const resumable = block === "partial-pages";
                              return (
                                <>
                                  <CardCorrectionButton disabled={resultsBusy || block !== null}
                                    draftOnly={isRemoteSelectedExam || scannerMode === "remote"}
                                    disabledReason={block === "recovery-damaged"
                                      ? "本机上传记录已损坏，无法确认这卷是否已入库。请先在服务器核对原上传会话，再清除本机记录。"
                                      : block === "completion-pending"
                                      ? "这卷的页面已上传，只差提交。现在改分可能与服务器已有记录冲突；请先重试保存或处理冲突卷。"
                                      : resumable
                                      ? "这卷还有失败页未传完。现在改分会让服务器收到新旧不一的识别结果；请先重试失败页，或放弃续传后再改。"
                                      : "这卷正在上传。请等上传完成或取消任务后再改分。"}
                                    url={`/api/scanner/session/${sessionId}/groups/${sr.groupId}/correction`} onSaved={() => {
                                    if (scannerMode === "remote" && uploadJobs[sr.groupId]) {
                                      setResultMessage("该卷已随本批上传，本机改动不再重复上传；服务器成绩请走 Web 成绩修改。");
                                    }
                                    void fetchCombinedResults(sessionId, true);
                                  }}
                                  />
                                  {resumable && currentCardId && (
                                    <Button variant="ghost" size="sm" onClick={() => {
                                      if (!window.confirm("放弃续传后，已上传的半成品不再补传，这一卷可以立即整卡改分（改完请整卷重新上传）。服务器上的半成品会话不会写入成绩。确定放弃吗？")) return;
                                      const result = scannerUploadManager.abandonGroupUpload(currentCardId, sr.groupId, sessionId);
                                      if (!result.ok) { setResultMessage(result.message); return; }
                                      forgetQueuedMarker(sr.groupId);
                                      setResultMessage("已放弃这一卷的续传，现在可以整卡改分；保存后这一卷会随下一次上传整卷重传。");
                                    }}>
                                      放弃续传
                                    </Button>
                                  )}
                                  {block === "recovery-damaged" && currentCardId && (
                                    <Button variant="ghost" size="sm" onClick={() => {
                                      const remoteSessionId = scannerUploadManager.damagedRecoverySessionId(currentCardId, sr.groupId, sessionId);
                                      if (!window.confirm(`本机上传记录已损坏，无法确认这份卷在服务器上是否已经入库${remoteSessionId ? `（原上传会话 ${remoteSessionId}）` : ""}。请先在成绩或异常卷列表里核对；确认没有已保存的成绩后，再清除本机记录并按新会话重新上传。确定已经核对过吗？`)) return;
                                      const result = scannerUploadManager.discardDamagedRecovery(currentCardId, sr.groupId, sessionId);
                                      if (!result.ok) { setResultMessage(result.message); return; }
                                      forgetQueuedMarker(sr.groupId);
                                      setResultMessage("已清除损坏记录。请先核对该卷的填涂，再整卷重新上传。");
                                    }}>
                                      清除损坏记录
                                    </Button>
                                  )}
                                </>
                              );
                            })()}
                            <span className="mr-2 text-xs text-muted-foreground">{scannerMode === "remote" ? (uploadState.jobs.find(j => j.id === uploadJobs[sr.groupId])?.message || (uploadJobs[sr.groupId] ? "已加入上传队列" : "待上传")) : (sr.saved ? "已保存" : "待保存")}</span>
                            <Button
                              variant="ghost"
                              size="sm"
                              icon={<Eye size={14} />}
                              onClick={() => setActiveStudent(sr)}
                            >
                              查看
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableWrap>
              ) : (
                <TableWrap className="rounded-lg border border-border-subtle bg-card">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead numeric>页码</TableHead>
                        <TableHead>面</TableHead>
                        <TableHead>学号</TableHead>
                        <TableHead>状态</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {pages.map((page, idx) => (
                        <TableRow
                          key={page.recordId || idx}
                          clickable
                          onClick={() => setSelectedSheetNum(pagePaperIndex(page))}
                        >
                          <TableCell numeric>{page.pageNum}</TableCell>
                          <TableCell>{page.side === "front" ? "正面" : "反面"}</TableCell>
                          <TableCell className={page.studentId ? "" : "text-warning-foreground"}>
                            {page.studentId || "未识别"}
                          </TableCell>
                          <TableCell>
                            {page.ocrStatus === "done" ? (
                              <Badge tone="success" dot>
                                已识别
                              </Badge>
                            ) : page.ocrStatus === "failed" ? (
                              <Badge tone="danger" dot>
                                异常
                              </Badge>
                            ) : (
                              <Badge tone="warning" dot>
                                待复核
                              </Badge>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableWrap>
              )}
            </div>
            {pages.length > 0 && renderLivePreviewCard(activeSheet)}
          </div>
        </div>
      )}

      {livePreviewSheet && (
        <ScanPreviewModal
          title={`第 ${livePreviewSheet.paperIndex} 份${livePreviewSheet.studentId ? ` · 学号 ${livePreviewSheet.studentId}` : ""}`}
          subtitle={
            livePreviewSheet.totalScore !== null && livePreviewSheet.maxScore !== null
              ? `得分 ${livePreviewSheet.totalScore} / ${livePreviewSheet.maxScore}`
              : livePreviewSheet.errorText || undefined
          }
          pages={livePreviewSheet.pages
            .filter((p) => Boolean(p.recordId))
            .map((p) => ({
              recordId: p.recordId,
              pageNum: p.pageNum,
              side: p.side,
              imageUrl: imageUrl(p.recordId),
            }))}
          onClose={() => setLivePreviewSheet(null)}
        />
      )}

      {/* v2.5.6：原「点击上方按钮检测扫描仪」独立提示块已移除——
          同一状态（idle 且无数据源）下，「扫描设置」内已含手填数据源与「重新检测」，
          保留两块入口只会让老师分不清该点哪个。 */}

      {activeFailure && <ScanPreviewModal title="失败答题卡" subtitle={activeFailure.message} pages={activeFailure.pages.map(p => ({ ...p, imageUrl: imageUrl(p.recordId) }))} onClose={() => setActiveFailure(null)} />}
      {/* ── PDF-Style Student Detail Modal ──────────────── */}
      {activeStudent && (
        <ScanPreviewModal
          title={`学号: ${activeStudent.studentId}`}
          subtitle={`总分 ${activeStudent.totalScore} / ${activeStudent.maxScore} · 客观 ${activeStudent.objectiveScore} · 主观 ${activeStudent.subjectiveScore}${
            activeStudent.needsReviewCount > 0 ? ` · 待复核 ${activeStudent.needsReviewCount} 题` : ""
          }`}
          pages={activeStudent.pages.map((p) => ({
            recordId: p.recordId,
            pageNum: p.pageNum,
            side: p.side,
            imageUrl: imageUrl(p.recordId),
            objectiveScore: p.objectiveScore,
            subjectiveScore: p.subjectiveScore,
            totalScore: p.totalScore,
            totalMaxScore: p.totalMaxScore,
          }))}
          onClose={() => setActiveStudent(null)}
        />
      )}
    </div>
  );
}

// Removed: StudentDetailModal — replaced by shared ScanPreviewModal
