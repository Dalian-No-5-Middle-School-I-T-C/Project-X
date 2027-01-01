import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ArrowLeft, Play } from "lucide-react";
import { Badge, Button, EmptyState, SegmentedControl, Spinner, notify } from "./ui/v2";
import { authFetch } from "../auth/api";
import { fetchCardDetailSynced, importCardLocally } from "../lib/scannerSync";
import { scannerUploadManager } from "../lib/scannerUploadManager";
import { forgetQueuedGroup, isGroupQueued, readPreviewDiscards, readQueuedGroups, rememberPreviewDiscard } from "../lib/scannerUploadLedger";
import { cardFingerprint, gradingVersion, layoutFingerprint } from "../../../../shared/cardVersion";
import { buildLayout } from "../../../../shared/layout";
import {
  buildPostprocessGroups, buildPostprocessQueue, matchingLayoutPageCount, observedLayoutPageCount,
  omitPreviewDiscardedGroups, type PostprocessGroup,
} from "../../../../shared/scanPostprocess";
import type { ScanBatchResponse, ScanBatchResult } from "../../../../shared/scanPages";
import { normalizeObjectiveAnswerKey, normalizeObjectiveQuestions, objectiveQuestionDefinitions } from "../../../../shared/grading";
import type { AnswerCard, ObjectiveBlock, SubjectiveQuestionNumber } from "../../../../shared/types";
import { localChannel, loadSessionMeta, PostprocessHttpError, queueGroupUpload, type PostprocessChannel, type SessionMeta } from "./scanner-postprocess/postprocessChannel";
import { PostprocessResultsView } from "./scanner-postprocess/PostprocessResultsView";
import { PostprocessCorrectionView } from "./scanner-postprocess/PostprocessCorrectionView";
import { PostprocessQueueView, type ScanMeta } from "./scanner-postprocess/PostprocessQueueView";
import { getScannerMode, readServerUrl, isRemoteServerConfigured } from "../lib/scannerMode";
import { clearPostprocessView, readPostprocessView, writePostprocessView, type ExamOriginSource, type PostprocessSessionRef } from "../lib/postprocessResume";

export async function runGroupBatches(
  targets: Array<{ sessionId: string; groupIds: string[] }>,
  send: (sessionId: string, ids: string[]) => Promise<{
    results?: Array<{ groupId: string; ok: boolean; message?: string }>; warnings?: string[];
  }>,
) {
  let ok = 0;
  const failedKeys: string[] = [];
  const messages = new Set<string>();
  for (const { sessionId, groupIds } of targets) {
    for (let start = 0; start < groupIds.length; start += 100) {
      const ids = groupIds.slice(start, start + 100);
      try {
        const response = await send(sessionId, ids);
        const results = new Map(response.results?.map(row => [row.groupId, row]));
        for (const id of ids) {
          const row = results.get(id);
          if (row?.ok) ok++;
          else {
            failedKeys.push(`${sessionId}/${id}`);
            messages.add(row?.message || "分组结果缺失，请重试");
          }
        }
        for (const warning of response.warnings ?? []) messages.add(warning);
      } catch (error) {
        failedKeys.push(...ids.map(id => `${sessionId}/${id}`));
        messages.add(error instanceof Error ? error.message : "批次处理失败");
      }
    }
  }
  return { ok, failed: failedKeys.length, failedKeys, messages: [...messages] };
}

type View = "results" | "correction" | "queue";

export interface ScannerPostprocessPageProps {
  onUploadRegion?: (node: HTMLDivElement | null) => void;
  cardId: string;
  cardTitle: string;
  /** #392：按考试入口进入时的显式考试 ID 及来源，用于远端补传绑定、花名册隔离与恢复槽位隔离 */
  examId?: number | null;
  examSource?: ExamOriginSource | null;
  examServerUrl?: string;
  sessions: PostprocessSessionRef[];
  onSessionsEmptied?: (sessionIds: ReadonlySet<string>) => void;
  onBack: () => void;
  /** 同一答题卡继续扫下一批：回到工作台并自动开扫，新批次累加到本页。 */
  onContinueScan?: () => void;
  /** 空批次已从后端删除：父级同步移出会话列表，恢复标记也随之下线。 */
  onSessionRemoved?: (sessionId: string) => void;
  /** 停留位置按账号隔离：同机多人共用时不互相改写恢复位置。 */
  userId?: number | null;
}

export function ScannerPostprocessPage({ cardId, cardTitle, examId = null, examSource = null, examServerUrl = "", sessions, onSessionsEmptied, onSessionRemoved, onBack, onContinueScan, userId, onUploadRegion }: ScannerPostprocessPageProps) {
  const normalizedExamId = typeof examId === "number" && Number.isSafeInteger(examId) && examId > 0 ? examId : null;
  const normalizedExamSource: ExamOriginSource | null =
    normalizedExamId !== null && (examSource === "remote" || examSource === "local") ? examSource : null;
  const normalizedExamServerUrl = normalizedExamSource === "remote"
    ? examServerUrl.trim().replace(/\/+$/, "")
    : "";
  const localBoundExamId = normalizedExamSource === "local" ? normalizedExamId : null;
  const remoteBoundExamId = normalizedExamSource === "remote" ? normalizedExamId : null;
  const enrichSessionMeta = useCallback((meta: SessionMeta): SessionMeta => ({
    ...meta,
    // 审查 P2-5：花名册查询走本机 /api/exams/:id/participants，远端来源考试绝不混用本机考试 ID
    examId: normalizedExamSource === "remote" ? null : (localBoundExamId ?? meta.examId),
    // 审查 P1-1：只有明确来自远端的考试才附带 remoteExamId 与服务器地址
    remoteExamId: remoteBoundExamId,
    remoteExamServerUrl: normalizedExamServerUrl,
  }), [localBoundExamId, normalizedExamServerUrl, normalizedExamSource, remoteBoundExamId]);
  const [view, setView] = useState<View>("results");
  const [localCard, setLocalCard] = useState<AnswerCard | null>(null);
  const [remoteCard, setRemoteCard] = useState<AnswerCard | null>(null);
  const card = localCard ?? remoteCard;
  const [batches, setBatches] = useState<Record<string, ScanBatchResponse>>({});
  const [metas, setMetas] = useState<Record<string, SessionMeta>>({});
  const [scans, setScans] = useState<ScanMeta[]>([]);
  const [active, setActive] = useState<PostprocessGroup | null>(null);
  const [highlight, setHighlight] = useState<SubjectiveQuestionNumber | null>(null);
  const [focusIssue, setFocusIssue] = useState<{ sessionId: string; groupId: string; itemId?: string } | null>(null);
  /** 队列视图当前停在哪个组：只用于崩溃恢复标记，不参与 focus 回灌，
   *  否则子组件上报 → 父页面改 focus → 子组件再跳 cursor，两边会一直对抖。 */
  const [queueCurrent, setQueueCurrent] = useState<{ sessionId: string; groupId: string; itemId?: string } | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingAll, setSavingAll] = useState(false);
  // 本机标准答案编辑：保存到本机答题卡后，教师在结果页全选「按最新答案重判」即按新答案刷新本机预览/正式分。
  const [answersOpen, setAnswersOpen] = useState(false);
  const [answerDraft, setAnswerDraft] = useState<Record<number, string[]>>({});
  const [savingAnswers, setSavingAnswers] = useState(false);
  const [queueRevision, setQueueRevision] = useState(0);
  const [error, setError] = useState("");
  /** 仍在扫描 / 识别、读不到结果的会话：崩溃重载后会走到这里，等它收尾而不是报加载失败。 */
  const [waitingSessions, setWaitingSessions] = useState<string[]>([]);
  /** 等待轮询的轮次：临时失败后靠它重挂定时器，否则 waitingSessions 不变就再也不会重拉。 */
  const [waitingAttempt, setWaitingAttempt] = useState(0);
  const [stoppingWait, setStoppingWait] = useState(false);
  const [resumedFromCrash, setResumedFromCrash] = useState(false);
  const [removedSessions, setRemovedSessions] = useState<Set<string>>(() => new Set());
  const activeSessions = useMemo(
    () => sessions.filter(session => !removedSessions.has(session.sessionId)),
    [sessions, removedSessions],
  );
  /** 本页见过的异常组（sid/gid）：失败卷与冲突副本还没建过回执，订正后允许补传一次。
   *  识别成功的卷（含存疑卷）已在 reload 的首传里排队，不再建第二份回执。 */
  const abnormalKey = `projectx-postprocess-abnormal/${cardId}`;
  const abnormalSeen = useRef<Set<string>>(readIdSet(abnormalKey));
  /** 完成名单持久化；未完成上传由 manager 恢复原远端会话。 */
  const queuedByPage = useRef<Set<string>>(readQueuedGroups(cardId));
  const deletingGroups = useRef(new Set<string>());
  /** 本页已由用户强制取消上传的组：即使删除请求失败触发二次 reload，也不再自动重新入队。 */
  const suppressedAutoUpload = useRef(new Set<string>());
  useEffect(() => {
    suppressedAutoUpload.current.clear();
    setAnswersOpen(false);
    setAnswerDraft({});
    answersSnapshotRef.current = null;
  }, [cardId]);
  const reloadRevision = useRef(0);
  /** 崩溃重载后只恢复一次上次停留的组，避免用户返回结果页又被弹回去。 */
  const resumeAppliedRef = useRef(false);
  /** setView 还没提交时，结果页的清理不能先把刚读到的崩溃标记清掉。 */
  const pendingRestoredView = useRef<View | null>(null);

  // 原卷走本机通道，远端补传、重判和正式成绩回读由上传管理器按回执定位。
  // 审查 P1-2：选中远端考试时无论当前存储模式为何，本机一律走 previewOnly，禁止推断或改写本机考试。
  const localExam = localBoundExamId !== null;
  const isRemoteSelectedExam = normalizedExamSource === "remote";
  const channel: PostprocessChannel = useMemo(
    () => localChannel({ forcePreviewOnly: isRemoteSelectedExam, localExam }),
    [isRemoteSelectedExam, localExam]
  );
  // 图片去向按调用时读取：区分「用户选了远端模式」和「服务器地址当前可用」；
  // 远端模式下地址被清空或非法时只能阻断上传并提示配置，绝不能退回写入本机考试成绩。
  const isRemoteModeSelected = useCallback(() => getScannerMode(localExam) === "remote", [localExam]);
  const isRemoteUploadOn = useCallback(() => isRemoteModeSelected() && isRemoteServerConfigured(), [isRemoteModeSelected]);

  /** 返回本轮拉到的快照：补传判定必须用重拉后的数据，闭包里的旧 batches 会漏掉刚处理好的组 */
  const reload = useCallback(async (skipSessions?: ReadonlySet<string>): Promise<{
    batches: Record<string, ScanBatchResponse>;
    metas: Record<string, SessionMeta>;
    card: AnswerCard | null;
    waitingSessions: string[];
    confirmed: boolean;
  }> => {
    const revision = ++reloadRevision.current;
    const unconfirmed = { batches: {}, metas: {}, card: null, waitingSessions: [], confirmed: false };
    setLoading(true);
    setError("");
    try {
      const loaded = await loadPostprocessCards(cardId, localExam);
      const display = loaded.local ?? loaded.remote;
      if (!display) throw new Error("答题卡不存在");
      const discarded = readPreviewDiscards(cardId);
      const nextBatches: Record<string, ScanBatchResponse> = {};
      const nextMetas: Record<string, SessionMeta> = {};
      const stillRunning: string[] = [];
      for (const { sessionId } of activeSessions) {
        if (skipSessions?.has(sessionId)) continue;
        try {
          const batch = omitPreviewDiscardedGroups(await channel.results(sessionId), discarded, sessionId);
          nextBatches[sessionId] = batch;
          const meta = await loadSessionMeta(sessionId);
          nextMetas[sessionId] = enrichSessionMeta(meta);
        } catch (e) {
          // 409 = 会话还没收尾（崩溃后仍在扫描 / 识别）。这不是加载失败：等它结束再进来，
          // 否则现场只剩一个怎么也打不开的失败页，还没法停掉那台还在送纸的扫描仪。
          if (e instanceof PostprocessHttpError && e.status === 409) { stillRunning.push(sessionId); continue; }
          throw e;
        }
      }
      if (revision !== reloadRevision.current) return unconfirmed;
      setWaitingSessions(stillRunning);
      if (stillRunning.length > 0) {
        // 批次不完整时先不展示（组会缺卷）：把卡挂上，渲染等待界面并在收尾后重拉。
        setLocalCard(loaded.local);
        setRemoteCard(loaded.remote);
        return { batches: {}, metas: {}, card: display, waitingSessions: stillRunning, confirmed: false };
      }
      if (isRemoteUploadOn() && (!normalizedExamServerUrl || normalizedExamServerUrl === readServerUrl())) {
        let missing = 0;
        for (const [sid, next] of Object.entries(nextBatches)) {
          missing += await scannerUploadManager.refreshUploadedScores(cardId, sid, next.results, remoteBoundExamId);
          if (revision !== reloadRevision.current) return unconfirmed;
        }
        if (missing) notify.info(`${missing} 份原卷未能核对服务器正式成绩，暂显示本机预览`);
      }
      // 存疑卷必须先由老师确认再上传（#381 P0-3）：首传只带无存疑题的卷，失败组与冲突
      // 副本同样留在本机处理，处理完（改考号/重识别/确认存疑）由补传路径上传。
      for (const [sid, next] of Object.entries(nextBatches)) {
        for (const result of next.results) {
          if (result.needsReviewCount > 0) abnormalSeen.current.add(`${sid}/${result.groupId}`);
        }
        for (const failure of next.failures) {
          abnormalSeen.current.add(`${sid}/${failure.groupId}`);
          for (const copy of failure.conflicts ?? []) abnormalSeen.current.add(`${copy.sessionId}/${copy.groupId}`);
        }
        for (const review of next.reviewCards ?? []) abnormalSeen.current.add(`${review.sessionId}/${review.groupId}`);
      }
      writeIdSet(abnormalKey, abnormalSeen.current);
      // 老师中止的批次只允许显式「保存成绩」，不跟着首传自动补传。
      const uploadable = Object.fromEntries(Object.entries(nextBatches)
        .filter(([sid]) => nextMetas[sid]?.status !== "cancelled"));
      const queuedNow = ensureFirstUploads(cardId, display.id, uploadable, nextMetas, isRemoteUploadOn(), queuedByPage.current, deletingGroups.current, suppressedAutoUpload.current);
      if (queuedNow > 0) notify.info(queuedNow === 1 ? "已加入上传队列，图片后台续传" : `已加入上传队列（${queuedNow} 份），图片后台续传`);
      setLocalCard(loaded.local);
      setRemoteCard(loaded.remote);
      setBatches(nextBatches);
      setMetas(nextMetas);
      const scanList = await authFetch(`/api/scanner/card/${cardId}/scans`);
      if (scanList.ok) {
        const rows = (await scanList.json()) as Array<{ recordId: string; createdAt: string; scanQuality: number | null }>;
        if (revision === reloadRevision.current) {
          setScans(rows.map(row => ({ recordId: row.recordId, createdAt: row.createdAt, scanQuality: row.scanQuality })));
        }
      }
      return revision === reloadRevision.current
        ? { batches: nextBatches, metas: nextMetas, card: display, waitingSessions: [], confirmed: true }
        : unconfirmed;
    } catch (e) {
      if (revision === reloadRevision.current) setError(e instanceof Error ? e.message : "加载失败");
      return unconfirmed;
    } finally {
      if (revision === reloadRevision.current) setLoading(false);
    }
  }, [cardId, activeSessions, channel, abnormalKey, isRemoteUploadOn, enrichSessionMeta, localExam, normalizedExamServerUrl, remoteBoundExamId]);

  useEffect(() => { if (sessions.length) void reload(); }, [reload, sessions.length]);

  // 等待中的会话：桥接进程还在送纸 / 识别时没人会来叫醒本页，定时重拉直到服务端收尾。
  // 一次 503 / 网络失败后 waitingSessions 与 reload 引用都不变，必须自己再排下一轮，
  // 否则等待页会永远停住，错误也被等待界面遮住。
  useEffect(() => {
    if (waitingSessions.length === 0) return;
    const timer = setTimeout(() => {
      setWaitingAttempt(current => current + 1);
      void reload();
    }, 3000);
    return () => clearTimeout(timer);
  }, [waitingSessions, reload, waitingAttempt]);

  const stopWaitingScan = useCallback(async (): Promise<boolean> => {
    if (stoppingWait || waitingSessions.length === 0) return waitingSessions.length === 0;
    setStoppingWait(true);
    try {
      for (const sessionId of waitingSessions) {
        let response: Response;
        try {
          response = await channel.request(`/api/scanner/scan/${sessionId}/cancel`, { method: "POST" });
        } catch (error) {
          // 网络失败时 authFetch 会拒绝；没有这层 catch 就只剩一条未处理的 rejection，设备照旧在送纸。
          console.error("[scanner] 停止在途批次失败", error);
          notify.error("未能确认扫描仪已停止，请检查设备是否还在送纸");
          return false;
        }
        if (!response.ok) {
          notify.error("未能确认扫描仪已停止，请检查设备是否还在送纸");
          return false;
        }
      }
      // 取消后服务端保留已扫页面，按收尾会话重新加载即可继续查看。
      const refreshed = await reload();
      if (!refreshed.confirmed || refreshed.waitingSessions.length > 0) {
        notify.info("扫描仪仍在收尾，请稍候再返回");
        return false;
      }
      return true;
    } finally {
      setStoppingWait(false);
    }
  }, [channel, reload, stoppingWait, waitingSessions]);

  /** 在途批次还在送纸时离开：先停设备并确认，再返回工作台，否则新工作台拿不到这个会话，
   *  后台可能继续落页，用户还能再开一批。停止失败就留在本页（已有提示）。 */
  const leavePage = useCallback(async () => {
    if (waitingSessions.length > 0 && !await stopWaitingScan()) return;
    onBack();
  }, [waitingSessions, stopWaitingScan, onBack]);

  const sessionLayouts = useMemo(() => {
    const localFingerprint = localCard ? cardFingerprint(localCard) : null;
    const remoteFingerprint = remoteCard ? cardFingerprint(remoteCard) : null;
    const localPageCount = localCard ? buildLayout(localCard).pages.length : 0;
    const remotePageCount = remoteCard ? buildLayout(remoteCard).pages.length : 0;
    const map: Record<string, { pageCount: number; layoutStale: boolean }> = {};
    for (const { sessionId } of activeSessions) {
      map[sessionId] = matchingLayoutPageCount({
        cardVersion: localCard && metas[sessionId]?.layoutFingerprint === layoutFingerprint(localCard)
          ? localFingerprint : metas[sessionId]?.cardVersion ?? null,
        localFingerprint, localPageCount, remoteFingerprint, remotePageCount,
        observedMaxLayoutPage: observedLayoutPageCount(batches[sessionId]),
      });
    }
    return map;
  }, [activeSessions, batches, metas, localCard, remoteCard]);
  const layoutStale = Object.values(sessionLayouts).some(entry => entry.layoutStale);
  const groups = useMemo(() => {
    if (!card) return [];
    return activeSessions.flatMap(({ sessionId }) => buildPostprocessGroups(
      batches[sessionId] ?? { results: [], failures: [] },
      sessionId,
      sessionLayouts[sessionId]?.pageCount ?? 0,
    ));
  }, [batches, activeSessions, sessionLayouts, card]);
  const queue = useMemo(() => buildPostprocessQueue(groups), [groups]);
  const activeSessionGroups = useMemo(
    () => active ? groups.filter((group) => group.sessionId === active.sessionId) : [],
    [active, groups],
  );
  const activeGroupIndex = active
    ? activeSessionGroups.findIndex((group) => group.groupId === active.groupId)
    : -1;
  const navigateActiveGroup = (direction: -1 | 1) => {
    const target = activeSessionGroups[activeGroupIndex + direction];
    if (target) setActive(target);
  };

  const handleQueueCurrent = useCallback((sessionId: string, groupId: string, itemId?: string) => {
    setQueueCurrent({ sessionId, groupId, itemId });
  }, []);

  /** 从异常队列直接切到「卡查看与改分」时，active 可能还停在上一张卷或为空；
   *  顶栏切换要把当前队列项同步过去，否则看到的是过期卷。 */
  const handleViewChange = useCallback((next: View) => {
    if (next === "correction" && view === "queue" && queueCurrent) {
      // 队列项已随刷新消失时也要清掉旧 active，否则会打开并落盘一张早已过期的卷。
      const group = groups.find(entry =>
        entry.sessionId === queueCurrent.sessionId && entry.groupId === queueCurrent.groupId) ?? null;
      setActive(group);
      // 队列的题号高亮不应带进顶栏切换；否则会滚到上一张卷的题目。
      setHighlight(null);
    }
    setView(next);
  }, [groups, queueCurrent, view]);

  // 闪退重载后回到上次停留的卷/视图；组已不存在时静默忽略，仍停在结果页。
  useEffect(() => {
    if (resumeAppliedRef.current || groups.length === 0) return;
    resumeAppliedRef.current = true;
    const saved = readPostprocessView(cardId, userId, normalizedExamId, normalizedExamSource, normalizedExamServerUrl);
    if (!saved) return;
    const group = groups.find(entry => entry.sessionId === saved.sessionId && entry.groupId === saved.groupId);
    if (!group) return;
    pendingRestoredView.current = saved.view;
    setActive(group);
    setView(saved.view);
    if (saved.view === "queue") setFocusIssue({ sessionId: saved.sessionId, groupId: saved.groupId, itemId: saved.itemId });
    setResumedFromCrash(true);
  }, [groups, cardId, userId, normalizedExamId, normalizedExamSource, normalizedExamServerUrl]);

  // 只记住具体卷和队列当前位置。停在扫描结果时清掉，避免下次重载误报「已恢复上次停留的卷」。
  // 结果页的首次渲染发生在恢复读完之前，那时不能清，否则崩溃标记会被自己抹掉。
  const resumeTarget = view === "queue" ? queueCurrent : view === "correction" ? active : null;
  useEffect(() => {
    if (view === "results") {
      if (!resumeAppliedRef.current) return;
      if (pendingRestoredView.current && pendingRestoredView.current !== "results") return;
      clearPostprocessView(cardId, userId, normalizedExamId, normalizedExamSource, normalizedExamServerUrl);
      return;
    }
    if (pendingRestoredView.current === view) pendingRestoredView.current = null;
    if (!resumeTarget) return;
    writePostprocessView(cardId, {
      view,
      sessionId: resumeTarget.sessionId,
      groupId: resumeTarget.groupId,
      ...("itemId" in resumeTarget && resumeTarget.itemId ? { itemId: resumeTarget.itemId } : {}),
    }, userId, normalizedExamId, normalizedExamSource, normalizedExamServerUrl);
  }, [cardId, view, resumeTarget, userId, normalizedExamId, normalizedExamSource, normalizedExamServerUrl]);

  // 定位请求是一次性的：离开队列视图后就过期了，再回来应停在刚才那一条（queueCurrent），
  // 而不是最初点开的那条。
  useEffect(() => {
    if (view !== "queue") setFocusIssue(null);
  }, [view]);
  const issueGroups = useMemo(() => new Set(queue.map(item => `${item.sessionId}/${item.groupId}`)).size, [queue]);
  const uploaded = useMemo(() => Object.values(batches).flatMap(b => b.results).filter(r => r.saved).length, [batches]);
  const remoteCancelledUploadCount = useMemo(() => activeSessions.reduce((count, { sessionId }) => {
    if (metas[sessionId]?.status !== "cancelled") return count;
    const uploadCardId = card?.id ?? cardId;
    return count + (batches[sessionId]?.results ?? [])
      .filter(result => {
        const key = `${sessionId}/${result.groupId}`;
        return !result.saved
          && result.needsReviewCount === 0
          && !queuedByPage.current.has(key)
          && !isGroupQueued(cardId, sessionId, result.groupId)
          && !scannerUploadManager.hasGroupUpload(uploadCardId, result.groupId, sessionId);
      }).length;
  }, 0), [batches, card?.id, cardId, metas, queueRevision, activeSessions]);

  /**
   * 仅本地模式的「保存成绩入库」：扫描完成后本页会自动接管工作台视图，
   * 原 ScannerPanel done 视图里的保存按钮不再可见，这里必须把它接回来，
   * 否则一批正常卷看起来「正常」却从未写进成绩表（validate 只演算不落库）。
   */
  async function saveAllLocal() {
    if (isRemoteSelectedExam || isRemoteModeSelected()) {
      notify.error(
        isRemoteModeSelected()
          ? "当前为上传服务器模式，请先配置有效的远端服务器地址后再上传，不会写入本机考试成绩"
          : "当前选中远端考试，本地存储仅作暂存预览，不会写入本机考试成绩；请切换为上传服务器或返回选择本机考试"
      );
      return;
    }
    setSavingAll(true);
    try {
      let failures = 0;
      let savedGroups = 0;
      for (const { sessionId } of activeSessions) {
        // 存疑卷一起提交（issue #352）：低置信度只作为复核标记，不拦入库。
        // failures 里的那些没有学号或没有完整页，本来就不在 results 里，跟着提交只会写出无主成绩。
        const groupIds = (batches[sessionId]?.results ?? [])
          .filter(row => !row.saved)
          .map(row => row.groupId);
        if (!groupIds.length) continue;
        const saved = await channel.saveResults(sessionId, groupIds);
        failures += saved.failures.length;
        savedGroups += groupIds.length;
      }
      if (!savedGroups) {
        notify.info("没有待入库的试卷");
      } else {
        notify.success(failures ? `已提交 ${savedGroups} 份试卷，另有 ${failures} 份待处理` : `本批 ${savedGroups} 份试卷已写成本机正式成绩`);
      }
      await reload();
    } catch (e) {
      notify.error(e instanceof Error ? e.message : "保存成绩失败");
    } finally {
      setSavingAll(false);
    }
  }

  /** 远端取消批次不会自动首传：老师点按钮后只补传已完成识别且没有异常的正常卷。 */
  async function saveAllRemote() {
    setSavingAll(true);
    try {
      const uploadCardId = card?.id ?? cardId;
      let queued = 0;
      let missingVersion = false;
      for (const { sessionId } of activeSessions) {
        if (metas[sessionId]?.status !== "cancelled") continue;
        for (const result of batches[sessionId]?.results ?? []) {
          if (result.saved || result.needsReviewCount > 0) continue;
          const outcome = queueCleanGroup(cardId, uploadCardId, sessionId, metas[sessionId], result, queuedByPage.current);
          if (outcome === "queued") queued += 1;
          if (outcome === "missing-version") missingVersion = true;
        }
      }
      if (missingVersion) {
        notify.error("本机会话没有扫描时的答题卡版本，已停止补传，避免按新版面上传旧识别结果");
      } else if (queued === 0) {
        notify.info("没有需要上传的正常卷");
      } else {
        setQueueRevision(value => value + 1);
        notify.info(queued === 1 ? "已加入上传队列，图片后台续传" : `已加入上传队列（${queued} 份），图片后台续传`);
      }
    } finally {
      setSavingAll(false);
    }
  }

  async function handleRetryGroups(targets: Array<{ sessionId: string; groupIds: string[] }>, regrade = false) {
    const remote = isRemoteModeSelected() || isRemoteSelectedExam;
    if (remote && regrade && (!isRemoteUploadOn() || (normalizedExamServerUrl && normalizedExamServerUrl !== readServerUrl()))) throw new Error("请先连接原上传服务器");
    let version = "";
    let latestRemoteCard: AnswerCard | null = null;
    let needsLocalCardImport = false;
    let localCardImported = false;
    if (remote && regrade) {
      const { local, remote: latest } = await loadPostprocessCards(cardId, localExam);
      if (!latest || latest.id !== cardId) throw new Error("请连接原服务器，同步最新答案后再重判");
      if (!local || layoutFingerprint(latest) !== layoutFingerprint(local)) throw new Error("答题卡版式已变化，请先核对原卷");
      version = gradingVersion(latest);
      latestRemoteCard = latest;
      needsLocalCardImport = gradingVersion(local) !== version;
    }
    let official = 0;
    const outcome = await runGroupBatches(targets, async (sessionId, groupIds) => {
      if (remote && regrade) {
        // 先核对/重判已上传到远端服务器的正式成绩；只有远端确认成功或本就未上传的卷，
        // 才同步本机答题卡与预览缓存，避免远端失败时本机已被写成新分而服务端仍为旧分。
        const uploadedOkIds: string[] = [];
        const pendingIds: string[] = [];
        const failedResults: Array<{ groupId: string; ok: boolean; message?: string }> = [];
        const queue = [...groupIds];
        async function remoteWorker() {
          while (queue.length > 0) {
            const groupId = queue.shift()!;
            const student = batches[sessionId]?.results.find(row => row.groupId === groupId)?.studentId;
            if (!student) {
              failedResults.push({ groupId, ok: false, message: "找不到原卷学号" });
              continue;
            }
            try {
              const score = await scannerUploadManager.regradeUploaded(cardId, sessionId, groupId, student, version, remoteBoundExamId);
              if (score) {
                official++;
                uploadedOkIds.push(groupId);
              } else {
                pendingIds.push(groupId);
              }
            } catch (error) {
              failedResults.push({ groupId, ok: false, message: error instanceof Error ? error.message : "服务器重判失败" });
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(4, groupIds.length) }, remoteWorker));
        const localCacheIds = [...uploadedOkIds, ...pendingIds];
        if (!localCacheIds.length) return { results: failedResults };
        try {
          if (needsLocalCardImport && !localCardImported && latestRemoteCard) {
            await importCardLocally(latestRemoteCard);
            localCardImported = true;
          }
          const response = await channel.request(`/api/scanner/session/${encodeURIComponent(sessionId)}/regrade`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ groupIds: localCacheIds, cacheOnly: true }),
          });
          const data = await response.json();
          if (!response.ok) throw new Error(data.message || "本机预览缓存同步失败");
          return {
            ...data,
            results: [...failedResults, ...(Array.isArray(data.results) ? data.results : [])],
          };
        } catch (localErr) {
          const reason = localErr instanceof Error ? localErr.message : "本机预览缓存同步失败";
          return {
            results: [
              ...failedResults,
              ...uploadedOkIds.map(groupId => ({ groupId, ok: true })),
              ...pendingIds.map(groupId => ({ groupId, ok: false, message: reason })),
            ],
            warnings: uploadedOkIds.length
              ? [`服务器已重判 ${uploadedOkIds.length} 份正式成绩，但本机预览缓存同步失败（${reason}），请稍后刷新`]
              : undefined,
          };
        }
      }
      const url = regrade ? `/api/scanner/session/${encodeURIComponent(sessionId)}/regrade` : channel.retryGroupsUrl(sessionId);
      const response = await channel.request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groupIds, ...(remote ? { previewOnly: true } : {}) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || "批次处理失败");
      return data;
    });
    await reload();
    if (official) outcome.messages.push(`服务器已重判 ${official} 份正式成绩`);
    return outcome;
  }

  async function handleDelete(targets: Array<{ sessionId: string; groupIds: string[] }>, force: boolean) {
    if (!targets.some(target => target.groupIds.length)) throw new Error("没有选中的卷子");
    const uploadCardId = card?.id ?? cardId;
    if (!force) {
      const uploadBlocked = targets.reduce((count, { sessionId, groupIds }) => count + groupIds.filter(groupId =>
        scannerUploadManager.localGroupDeleteBlock(uploadCardId, groupId, sessionId) !== null,
      ).length, 0);
      if (uploadBlocked) throw uploadDeleteBlocked(uploadBlocked);
    }

    const keys = targets.flatMap(({ sessionId, groupIds }) => groupIds.map(groupId => `${sessionId}/${groupId}`));
    keys.forEach(key => deletingGroups.current.add(key));
    let deleted = 0;
    const changedBatches: Record<string, ScanBatchResponse> = {};
    const emptiedSessions = new Set<string>();
    const previewOnly = isRemoteModeSelected() || isRemoteSelectedExam;
    try {
      // 分批释放与删除：前一批请求失败时，后续批次的上传保持原状态。
      for (const { sessionId, groupIds } of targets) {
        if (!groupIds.length) continue;
        for (const groupId of groupIds) {
          const gate = scannerUploadManager.releaseGroupForLocalDelete(uploadCardId, groupId, sessionId, { force });
          if (!gate.ok) {
            if (!force) throw uploadDeleteBlocked(1);
            throw new Error(gate.message);
          }
          if (gate.forgetLedger) {
            forgetQueuedGroup(cardId, sessionId, groupId);
            queuedByPage.current.delete(`${sessionId}/${groupId}`);
            if (force) suppressedAutoUpload.current.add(`${sessionId}/${groupId}`);
          }
        }
        const res = await channel.request(channel.deleteGroupsUrl(sessionId), {
          method: "DELETE", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ groupIds, force, ...(previewOnly ? { previewOnly: true } : {}) }),
        });
        const data = await res.json() as ScanBatchResponse & { blocked?: string[]; message?: string; deletedGroups?: number };
        if (res.status === 409 && data.blocked?.length) {
          const blocked = data.blocked.map(groupId => {
            const group = groups.find(entry => entry.sessionId === sessionId && entry.groupId === groupId);
            return group?.studentId ?? `组 ${groupId}`;
          });
          throw Object.assign(new Error("所选卷中有已保存或待处理的记录，不能直接删除"), { blocked });
        }
        if (!res.ok) throw new Error(data.message || `删除失败（HTTP ${res.status}）`);
        deleted += data.deletedGroups ?? groupIds.length;
        changedBatches[sessionId] = data;
        if (!data.results.length && !data.failures.length && !data.reviewCards?.length) emptiedSessions.add(sessionId);
      }
      notify.success(`已删除 ${deleted} 组扫描记录`);
    } finally {
      // 即使后续批次删除失败或刷新出错，已成功删除的卷也要马上从选择列表移除。
      if (Object.keys(changedBatches).length) {
        const discarded = readPreviewDiscards(cardId);
        setBatches(current => ({ ...current, ...Object.fromEntries(Object.entries(changedBatches)
          .map(([sid, batch]) => [sid, omitPreviewDiscardedGroups(batch, discarded, sid)])) }));
        if (sessions.some(({ sessionId }) => !emptiedSessions.has(sessionId))) await reload(emptiedSessions);
        else ++reloadRevision.current;
      }
      keys.forEach(key => deletingGroups.current.delete(key));
      if (emptiedSessions.size) {
        if (resumeTarget && emptiedSessions.has(resumeTarget.sessionId)) {
          clearPostprocessView(cardId, userId, normalizedExamId, normalizedExamSource, normalizedExamServerUrl);
        }
        setActive(current => current && emptiedSessions.has(current.sessionId) ? null : current);
        onSessionsEmptied?.(emptiedSessions);
      }
    }
  }

  async function handleDeleteSession(sessionId: string) {
    if ((batches[sessionId]?.results.length ?? 0) > 0) {
      throw new Error("该批次仍保留答卷，不能直接清理会话");
    }
    const response = await channel.request(`/api/scanner/scan/${sessionId}`, { method: "DELETE" });
    const data = await response.json().catch(() => ({} as { message?: string }));
    if (!response.ok) throw new Error(data.message || "清理空会话失败");
    setRemovedSessions(previous => new Set(previous).add(sessionId));
    onSessionRemoved?.(sessionId);
    notify.success("空扫描批次已清理");
  }

  /**
   * 处理完一条之后重拉。首传已在 reload 里对全部识别成功的组排队（存疑卷也算）。
   * 这里只补「还没传过」的失败/冲突保留份；已经传过的组不再建第二份回执。
   */
  async function syncAfterFix(sessionId: string, groupId: string) {
    const key = `${sessionId}/${groupId}`;
    suppressedAutoUpload.current.delete(key);
    const wasAbnormal = abnormalSeen.current.has(key);
    const alreadyQueued = queuedByPage.current.has(key) || isGroupQueued(cardId, sessionId, groupId)
      || scannerUploadManager.hasGroupUpload(cardId, groupId, sessionId);
    const fresh = await reload();
    if (!isRemoteUploadOn() || !fresh.card) return;
    let batch = fresh.batches[sessionId];
    let meta = fresh.metas[sessionId];
    if (!batch || !meta) {
      try {
        batch = omitPreviewDiscardedGroups(await channel.results(sessionId), readPreviewDiscards(cardId), sessionId);
        meta = enrichSessionMeta(await loadSessionMeta(sessionId));
      } catch (error) {
        notify.error(error instanceof Error ? error.message : "读取保留卷失败，未能补传");
        return;
      }
    }
    const result = batch?.results.find(entry => entry.groupId === groupId);
    if (!result || !meta) {
      if (wasAbnormal) notify.error("没有找到可补传的识别结果");
      else if (alreadyQueued) notify.info("该卷已随本批上传，本机改动不再重复上传；服务器成绩请走 Web 成绩修改。");
      return;
    }
    // 只修完一部分问题就保存时同样不得补传：与首传口径一致，存疑题必须全部复核。
    if (result.needsReviewCount > 0) {
      notify.info(`该卷仍有 ${result.needsReviewCount} 题存疑待复核，复核完成后再补传`);
      return;
    }
    const inPage = sessionId in fresh.batches;
    const queuedNow = queueCleanGroup(cardId, fresh.card.id, sessionId, meta, result, queuedByPage.current);
    if (queuedNow === "queued") {
      notify.info("已加入上传队列，图片后台续传");
      return;
    }
    if (queuedNow === "error") {
      notify.error("加入上传队列失败");
      return;
    }
    if (queuedNow === "missing-version" && !inPage) {
      notify.error("本机会话没有扫描时的答题卡版本，已停止补传，避免按新版面上传旧识别结果");
      return;
    }
    if (alreadyQueued) {
      // 重复上传同一份考卷会被服务端当成第二份原卷，反而撤掉已保存的成绩，
      // 所以本机改分只留本机记录，服务器侧要改请走 Web 成绩修改。
      notify.info("该卷已随本批上传，本机改动不再重复上传；服务器成绩请走 Web 成绩修改。");
    }
  }

  function continueScan() {
    // 主动去扫下一批时清掉停留位置，避免新批次完成后跳回旧卷。
    clearPostprocessView(cardId, userId, normalizedExamId, normalizedExamSource, normalizedExamServerUrl);
    onContinueScan?.();
  }

  const localObjectiveBlocks = useMemo(
    () => (localCard?.bodyBlocks ?? []).filter((block): block is ObjectiveBlock => block.type === "objective"),
    [localCard],
  );
  const answerRows = useMemo(
    () => localObjectiveBlocks.flatMap((block) => objectiveQuestionDefinitions(block).map((definition) => ({ blockId: block.id, ...definition }))),
    [localObjectiveBlocks],
  );

  // 打开编辑器时的卡结构快照：保存前与最新卡比对，结构或答案被并发修改时拒绝把旧草稿套上去。
  const answersSnapshotRef = useRef<{ fingerprint: string; signature: string; answeredQuestions: Set<number> } | null>(null);
  function answerStructureSignature(source: AnswerCard): string {
    const rows = source.bodyBlocks
      .filter((block): block is ObjectiveBlock => block.type === "objective")
      .flatMap((block) => objectiveQuestionDefinitions(block).map((definition) => ({
        questionNumber: definition.questionNumber, optionCount: definition.optionCount, mode: definition.mode,
      })))
      .sort((a, b) => a.questionNumber - b.questionNumber);
    return JSON.stringify(rows);
  }

  function openAnswersEditor() {
    if (!localCard) return;
    const draft: Record<number, string[]> = {};
    const answeredQuestions = new Set<number>();
    for (const block of localCard.bodyBlocks) {
      if (block.type !== "objective") continue;
      for (const [questionNumber, options] of Object.entries(normalizeObjectiveAnswerKey(block))) {
        const num = Number(questionNumber);
        draft[num] = [...options];
        if (options.length > 0) answeredQuestions.add(num);
      }
    }
    answersSnapshotRef.current = {
      fingerprint: cardFingerprint(localCard),
      signature: answerStructureSignature(localCard),
      answeredQuestions,
    };
    setAnswerDraft(draft);
    setAnswersOpen(true);
  }

  function toggleAnswerOption(questionNumber: number, option: string, mode: string) {
    setAnswerDraft((prev) => {
      const current = prev[questionNumber] ?? [];
      if (mode === "single") return { ...prev, [questionNumber]: [option] };
      const next = current.includes(option) ? current.filter((item) => item !== option) : [...current, option].sort();
      return { ...prev, [questionNumber]: next };
    });
  }

  async function saveLocalAnswers() {
    if (!localCard || savingAnswers) return;
    // 只拦截「原本有答案却被清空」的题；原本未设答案的题允许保持未设，避免改一题被其余空题卡死。
    const previouslyAnswered = answersSnapshotRef.current?.answeredQuestions;
    const cleared = answerRows.find((row) => previouslyAnswered?.has(row.questionNumber) && !(answerDraft[row.questionNumber]?.length));
    if (cleared) {
      notify.error(`第 ${cleared.questionNumber} 题原有答案已被清空，请至少保留一个选项（清空答案请回制卡器处理）`);
      return;
    }
    setSavingAnswers(true);
    try {
      // 以服务端当前本机卡为准取 revision 再写，避免用页面打开时的旧副本覆盖并发修改。
      const freshResponse = await authFetch(`/api/cards/${encodeURIComponent(cardId)}`);
      if (!freshResponse.ok) throw new Error("读取本机答题卡失败，请重试");
      const fresh = await freshResponse.json() as AnswerCard;
      // 打开期间卡结构或既有答案被并发改过（另一窗口/同步导入/页面 reload 换卡）时，
      // 旧草稿按题号套写会把答案写错题或漏掉新题：直接中止，请重新打开编辑器。
      const snapshot = answersSnapshotRef.current;
      if (!snapshot || snapshot.signature !== answerStructureSignature(fresh) || snapshot.fingerprint !== cardFingerprint(fresh)) {
        throw new Error("答题卡已变化（题号结构或既有答案与打开编辑器时不一致），已停止保存，请重新打开标准答案编辑");
      }
      const updated: AnswerCard = JSON.parse(JSON.stringify(fresh));
      for (const block of updated.bodyBlocks) {
        if (block.type !== "objective") continue;
        const questions = normalizeObjectiveQuestions(block);
        for (const question of questions) question.answerKey = [...(answerDraft[question.questionNumber] ?? [])];
        block.questions = questions;
        block.answerKey = normalizeObjectiveAnswerKey(block);
      }
      const saveResponse = await authFetch(`/api/cards/${encodeURIComponent(cardId)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updated),
      });
      const savedBody = await saveResponse.json().catch(() => null);
      if (!saveResponse.ok) throw new Error(savedBody?.message || "保存标准答案失败");
      setAnswersOpen(false);
      await reload();
      notify.success("标准答案已保存到本机答题卡。本机批次请在结果页全选后点「按最新答案重判」刷新；已上传服务器的正式成绩仍以服务器答案为准，请在网页端成绩修改中改答案后拉取重判。");
    } catch (error) {
      notify.error(error instanceof Error ? error.message : "保存标准答案失败");
    } finally {
      setSavingAnswers(false);
    }
  }

  if (sessions.length === 0) return (
    <main className="flex h-[100dvh] flex-col bg-background">
      <header className="flex h-page-header shrink-0 items-center gap-3 border-b border-border-subtle bg-card px-5">
        <Button variant="ghost" size="icon-sm" onClick={onBack} aria-label="返回扫描"><ArrowLeft size={18} /></Button>
        <strong className="truncate text-base font-semibold">{cardTitle} · 扫描后处理</strong>
      </header>
      <EmptyState className="flex-1" title="本机扫描记录已清空" action={<>
        <Button variant="outline" onClick={onBack}>返回工作台</Button>
        {onContinueScan && <Button icon={<Play size={15} />} onClick={continueScan}>继续扫描</Button>}
      </>} />
    </main>
  );
  if (loading && !card) return <div className="flex h-[100dvh] items-center justify-center bg-background"><Spinner size={24} /></div>;
  if (waitingSessions.length > 0) {
    return (
      <div className="flex h-[100dvh] flex-col items-center justify-center gap-4 bg-background px-6 text-center">
        <Spinner size={24} />
        <div className="flex flex-col gap-1">
          <p className="m-0 text-sm font-medium text-foreground">上一批扫描还没有结束</p>
          <p className="m-0 text-sm text-muted-foreground">扫描仪仍在送纸或识别中，结束后会自动打开后处理。</p>
          <p className="m-0 text-xs text-muted-foreground">停止这一批会保留已扫页面，可以在这里继续查看。</p>
          {error && <p role="alert" className="m-0 text-xs text-destructive-fg">上次自动刷新失败：{error}（会继续重试）</p>}
        </div>
        <div className="flex items-center gap-2">
          <Button variant="outline" icon={<ArrowLeft size={16} />} onClick={() => void leavePage()} disabled={stoppingWait}>返回扫描</Button>
          <Button onClick={() => void stopWaitingScan()} disabled={stoppingWait}>停止这一批</Button>
          {error && <Button variant="outline" onClick={() => void reload()} disabled={loading}>重试</Button>}
        </div>
      </div>
    );
  }
  if (!card) {
    return (
      <div className="flex h-[100dvh] flex-col items-center justify-center gap-3 bg-background px-6 text-sm text-destructive-fg">
        <p className="m-0">{error || "加载失败"}</p>
        <div className="flex items-center gap-2">
          <Button variant="outline" onClick={onBack} aria-label="返回扫描" icon={<ArrowLeft size={16} />}>返回扫描</Button>
          <Button onClick={() => void reload()}>重试</Button>
        </div>
      </div>
    );
  }

  const sessionWarnings = [...new Set(Object.values(metas).flatMap(meta => meta.warnings ?? []))];
  if (layoutStale) sessionWarnings.push("答题卡已更换，缺页按本次实际扫到的页核对。");

  return (
    <main className="flex h-[100dvh] min-w-0 flex-col overflow-hidden bg-background">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border-subtle bg-card px-3 py-2 sm:h-page-header sm:flex-nowrap sm:gap-3 sm:px-5 sm:py-0">
        <Button variant="ghost" size="icon-sm" onClick={() => void leavePage()} aria-label="返回扫描"><ArrowLeft size={18} /></Button>
        <div className="flex min-w-0 flex-1 flex-col">
          <strong className="truncate text-base font-semibold">{cardTitle} · 扫描后处理</strong>
          <span className="truncate text-xs tabular-nums text-muted-foreground">
            已扫 {groups.length} 组 · 正常 {groups.length - issueGroups} · 异常 {issueGroups} · 已入库 {uploaded}
          </span>
        </div>
        <SegmentedControl
          className="order-last w-full justify-center sm:order-none sm:w-auto"
          aria-label="后处理视图"
          value={view}
          onValueChange={handleViewChange}
          items={[
            { value: "results", label: "扫描结果" },
            { value: "correction", label: "卡查看与改分" },
            { value: "queue", label: <span className="flex items-center gap-1.5">异常处理{queue.length > 0 && <Badge tone="danger" className="h-[18px] px-1.5 text-[10.5px] tabular-nums">{queue.length}</Badge>}</span> },
          ]}
        />
        {localCard && (
          <Button
            variant="outline"
            size="sm"
            aria-expanded={answersOpen}
            onClick={() => { if (answersOpen) setAnswersOpen(false); else openAnswersEditor(); }}
            disabled={savingAnswers}
          >
            {answersOpen ? "收起标准答案" : "修改标准答案"}
          </Button>
        )}
        {onContinueScan && (
          <Button variant="primary" size="sm" icon={<Play size={15} />} onClick={continueScan}>
            继续扫描
          </Button>
        )}
      </header>
      <div ref={onUploadRegion} className="shrink-0" />
      {resumedFromCrash && (
        <div role="status" className="flex items-center gap-2 border-b border-info-border bg-info-soft px-5 py-2 text-sm text-info-fg">
          已恢复上次停留的卷；本机草稿可用时会恢复未保存的订正，请核对后保存。
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setResumedFromCrash(false)}>知道了</Button>
        </div>
      )}
      {sessionWarnings.length > 0 && (
        <div role="status" className="flex flex-col gap-2 border-b border-warning-border bg-warning-soft px-5 py-3 text-sm text-foreground">
          {sessionWarnings.map(warning => (
            <div key={warning} className="flex items-start gap-2">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span className="min-w-0 flex-1 break-words">{warning}</span>
            </div>
          ))}
        </div>
      )}
      {answersOpen && localCard && (
        <section aria-label="修改标准答案" className="flex max-h-[48dvh] shrink-0 flex-col gap-2 overflow-y-auto border-b border-border-subtle bg-card px-5 py-3">
          <p className="m-0 text-xs text-muted-foreground">
            修改本机答题卡的标准答案并保存后，在结果页全选点「按最新答案重判」即可按新答案刷新本机批次。已上传到远端服务器的正式成绩以服务器答案为准，请在网页端「成绩修改」中修改答案，再回扫描端拉取服务端最新答案后重判；待上传卷上传时服务器同样按服务器答案判分。
          </p>
          {answerRows.length === 0 && <p className="m-0 text-sm text-muted-foreground">该答题卡没有客观题，无需修改标准答案。</p>}
          {answerRows.map((row) => (
            <div key={`${row.blockId}-${row.questionNumber}`} className="flex flex-wrap items-center gap-2">
              <span className="min-w-24 text-sm text-foreground">第 {row.questionNumber} 题{row.mode === "multiple" ? "（多选）" : row.mode === "indefinite" ? "（不定项）" : ""}</span>
              {"ABCDEFGHIJKLMNOPQRSTUVWXYZ".slice(0, row.optionCount).split("").map((option) => {
                const selected = (answerDraft[row.questionNumber] ?? []).includes(option);
                return (
                  <Button
                    key={option}
                    variant={selected ? "primary" : "outline"}
                    size="sm"
                    aria-pressed={selected}
                    aria-label={`第 ${row.questionNumber} 题答案 ${option}`}
                    onClick={() => toggleAnswerOption(row.questionNumber, option, row.mode)}
                    disabled={savingAnswers}
                  >
                    {option}
                  </Button>
                );
              })}
              <span className="text-xs tabular-nums text-muted-foreground">当前：{(answerDraft[row.questionNumber] ?? []).join(" ") || "未选"}</span>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <Button variant="primary" size="sm" onClick={() => void saveLocalAnswers()} disabled={savingAnswers || answerRows.length === 0} loading={savingAnswers}>
              保存本机标准答案
            </Button>
            <Button variant="outline" size="sm" onClick={() => setAnswersOpen(false)} disabled={savingAnswers}>取消</Button>
          </div>
        </section>
      )}
      {view === "results" && (
        <PostprocessResultsView
          groups={groups}
          channel={channel}
          sessions={activeSessions}
          remote={isRemoteUploadOn()}
          onDelete={handleDelete}
          onDeleteSession={handleDeleteSession}
          onRetryGroups={handleRetryGroups}
          onRegradeGroups={targets => handleRetryGroups(targets, true)}
          onSaveAll={isRemoteModeSelected()
            ? (isRemoteUploadOn() && remoteCancelledUploadCount > 0 ? saveAllRemote : undefined)
            : (isRemoteSelectedExam ? undefined : saveAllLocal)}
          saveAllBusy={savingAll}
          saveAllLabel={isRemoteModeSelected() ? "上传正常卷" : "保存成绩入库"}
          saveAllTip={isRemoteModeSelected()
            ? (isRemoteUploadOn()
                ? `把 ${remoteCancelledUploadCount} 份取消批次中的正常卷加入远端上传队列`
                : "请先配置有效的远端服务器地址后再上传")
            : undefined}
          saveAllCount={isRemoteModeSelected() ? remoteCancelledUploadCount : undefined}
          onOpen={group => {
            setActive(group);
            if (group.issues.length) {
              setFocusIssue({ sessionId: group.sessionId, groupId: group.groupId });
              setView("queue");
            } else {
              setView("correction");
            }
          }}
        />
      )}
      {active && view === "correction" && (
        <div className="flex min-h-0 flex-1 flex-col" data-postprocess-correction>
          <PostprocessCorrectionView
            key={`${active.sessionId}/${active.groupId}`}
            channel={channel}
            sessionId={active.sessionId}
            groupId={active.groupId}
            initialSaved={(isRemoteModeSelected() || isRemoteSelectedExam) ? false : active.saved}
            draftOnly={isRemoteModeSelected() || isRemoteSelectedExam}
            highlightQuestion={highlight}
            visible={view === "correction"}
            userId={userId}
            hasPrevGroup={activeGroupIndex > 0}
            hasNextGroup={activeGroupIndex >= 0 && activeGroupIndex < activeSessionGroups.length - 1}
            onNavigateGroup={navigateActiveGroup}
            onUploadAbandoned={() => queuedByPage.current.delete(`${active.sessionId}/${active.groupId}`)}
            onSaved={() => syncAfterFix(active.sessionId, active.groupId)}
          />
        </div>
      )}
      {view === "correction" && !active && (
        <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">先在「扫描结果」里选一张卷子</div>
      )}
      {view === "queue" && (
        <PostprocessQueueView
          queue={queue}
          channel={channel}
          forcePreviewOnly={isRemoteSelectedExam || isRemoteModeSelected()}
          examIdForSession={sessionId => (normalizedExamSource === "remote" ? null : (localBoundExamId ?? metas[sessionId]?.examId ?? null))}
          scans={scans}
          layoutPageCountFor={sessionId => sessionLayouts[sessionId]?.pageCount ?? 0}
          focus={focusIssue ?? queueCurrent}
          onCurrentChange={handleQueueCurrent}
          onResolved={syncAfterFix}
          onPreviewDiscard={(sessionId, groupId) => rememberPreviewDiscard(cardId, sessionId, groupId)}
          onDelete={handleDelete}
          onJumpToCorrection={(sessionId, groupId, questionNumber) => {
            const group = groups.find(entry => entry.sessionId === sessionId && entry.groupId === groupId) ?? null;
            setActive(group);
            setHighlight(questionNumber ?? null);
            setView("correction");
          }}
        />
      )}
    </main>
  );
}

function uploadDeleteBlocked(count: number): Error & { uploadBlocked: number } {
  return Object.assign(new Error("所选卷尚未上传完成或上传记录异常，请到扫描结果确认删除。"), { uploadBlocked: count });
}

function isRemoteNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const row = error as { remoteNotFound?: boolean; status?: number };
  return row.remoteNotFound === true || row.status === 404;
}

/** 远端 404 不再挡住本机批次；其它远端错误仍交给页面上的返回和重试。 */
async function loadPostprocessCards(cardId: string, localExam: boolean): Promise<{ local: AnswerCard | null; remote: AnswerCard | null }> {
  let remote: AnswerCard | null = null;
  let local: AnswerCard | null = null;
  try {
    const synced = await fetchCardDetailSynced(cardId, localExam);
    if (synced.source === "remote") remote = synced.card as AnswerCard;
    else local = synced.card as AnswerCard;
  } catch (error) {
    if (!isRemoteNotFound(error)) throw error;
  }
  if (!local) {
    const response = await authFetch(`/api/cards/${encodeURIComponent(cardId)}`);
    if (response.ok) local = await response.json() as AnswerCard;
    else if (!remote) {
      let message = "答题卡不存在";
      try {
        const body = await response.json() as { message?: string };
        if (body.message) message = body.message;
      } catch { /* 用上面的默认文案 */ }
      throw new Error(message);
    }
  }
  return { local, remote };
}

type QueueOutcome = "queued" | "skipped" | "missing-version" | "error";

function queueCleanGroup(
  cardId: string,
  uploadCardId: string,
  sessionId: string,
  meta: SessionMeta | undefined,
  result: ScanBatchResult,
  queued: Set<string>,
): QueueOutcome {
  // 这里只服务远端补传。本机 result.saved 只说明本机考试接住了成绩，不是远端回执。
  if (!result.studentId) return "skipped";
  const key = `${sessionId}/${result.groupId}`;
  if (queued.has(key) || isGroupQueued(cardId, sessionId, result.groupId)) return "skipped";
  if (scannerUploadManager.hasGroupUpload(uploadCardId, result.groupId, sessionId)) {
    queued.add(key);
    return "skipped";
  }
  if (!meta?.cardVersion) return "missing-version";
  try {
    queueGroupUpload({ ...meta, cardId: uploadCardId, cardVersion: meta.cardVersion }, sessionId, result);
  } catch (error) {
    notify.error(error instanceof Error ? error.message : "创建或恢复上传任务失败");
    return "error";
  }
  queued.add(key);
  return "queued";
}

function ensureFirstUploads(
  cardId: string,
  uploadCardId: string,
  batches: Record<string, ScanBatchResponse>,
  metas: Record<string, SessionMeta>,
  remote: boolean,
  queued: Set<string>,
  deleting: ReadonlySet<string>,
  suppressed: ReadonlySet<string> = new Set(),
): number {
  if (!remote) return 0;
  let count = 0;
  let missingVersion = false;
  for (const [sessionId, batch] of Object.entries(batches)) {
    for (const result of batch.results) {
      // 存疑卷在老师确认前不得自动上传；确认后的补传走 syncAfterFix。
      if (result.needsReviewCount > 0) continue;
      const key = `${sessionId}/${result.groupId}`;
      if (deleting.has(key) || suppressed.has(key)) continue;
      const outcome = queueCleanGroup(cardId, uploadCardId, sessionId, metas[sessionId], result, queued);
      if (outcome === "queued") count += 1;
      if (outcome === "missing-version") missingVersion = true;
      if (outcome === "error") notify.error("加入上传队列失败");
    }
  }
  if (missingVersion) notify.error("本机会话没有扫描时的答题卡版本，已停止补传，避免按新版面上传旧识别结果");
  return count;
}

function readIdSet(key: string): Set<string> {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []);
  } catch {
    return new Set();
  }
}

function writeIdSet(key: string, values: Set<string>): void {
  try { localStorage.setItem(key, JSON.stringify([...values])); } catch { /* 配额满时仍保留内存集合 */ }
}
