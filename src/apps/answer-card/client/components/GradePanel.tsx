import React, { useState, useEffect, useCallback, useRef } from "react";
import { AlertTriangle, ArrowLeft, CheckCircle2, ChevronDown, ChevronLeft, ChevronRight, ClipboardList, X, ZoomIn, ZoomOut, RotateCw, RotateCcw, PenLine, Save } from "lucide-react";
import { fetchJson, mediaUrl } from "../auth/api";
import { ScorePad } from "./ScorePad";
import { QuestionScorePad } from "./QuestionScorePad";
import { AnnotationOverlay } from "./AnnotationOverlay";
import type { RecentReviewedCrop, ReviewBlockCropItem, ReviewAnnotation, ReviewSession, ReviewSubmitResult } from "../../../../shared/types";
import { Button, EmptyState, Kbd, Spinner } from "./ui/v2";
import { cn } from "../lib/utils";
import { retryMediaTicketImage } from "../lib/mediaTicketRetry";

interface Props {
  examId: number;
  blockId: string;
  teacherId: number;
  onBack: () => void;
}

export function GradePanel(props: Props) {
  // 切换题块时隔离旧会话的在途回包、快捷键和改票状态。
  return <GradeSession key={`${props.teacherId}:${props.examId}:${props.blockId}`} {...props} />;
}

function GradeSession({ examId, blockId, onBack }: Props) {
  const [queue, setQueue] = useState<ReviewBlockCropItem[]>([]);
  const [currentIndex, setCurrentIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [rotation, setRotation] = useState(0);
  // v1.9.0: 自动检测设备类型：触摸设备(PAD/手机)默认手写，桌面端默认文字批注
  const [annotateMode, setAnnotateMode] = useState<"text" | "drawing" | false>(false);
  const isTouchDevice = typeof window !== "undefined" && ("ontouchstart" in window || navigator.maxTouchPoints > 0);
  const [draftScores, setDraftScores] = useState<Record<string, number>>({});
  const [questionDrafts, setQuestionDrafts] = useState<Record<string, Record<string, string>>>({});
  const [recentReviews, setRecentReviews] = useState<RecentReviewedCrop[]>([]);
  const [recentOpen, setRecentOpen] = useState(false);
  const [amendTarget, setAmendTarget] = useState<RecentReviewedCrop | null>(null);
  const [saving, setSaving] = useState(false);
  const [claiming, setClaiming] = useState(false);
  /** 手动「领取下一份」与提交后的自动续领共用这把在途锁。 */
  const claimingRef = useRef(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [annotations, setAnnotations] = useState<ReviewAnnotation[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [errorTone, setErrorTone] = useState<"success" | "error">("error");
  /** 分数已经入库后的降级/争议提示独立于领卷状态，保留到教师显式关闭。 */
  const [submissionWarning, setSubmissionWarning] = useState<string | null>(null);
  const [scoringMode, setScoringMode] = useState<"block_total" | "per_question" | null>(null);
  const imageRef = useRef<HTMLDivElement>(null);

  // 改票临时覆盖工作区，已批卷始终不进入待评队列。
  const current = amendTarget ?? queue[currentIndex];
  const navigationLocked = Boolean(amendTarget) || saving;
  const [selectedPartId, setSelectedPartId] = useState<string | null>(null);
  const parts = current?.reviewImages;
  const part = parts?.find(image => image.id === selectedPartId) ?? parts?.[0] ?? current;
  const partLabel = (index: number, page: number) => `${parts?.[index]?.label ?? "作文"}第 ${index + 1} 段（第 ${page} 页）`;
  const supportsPerQuestion = Boolean(parts?.length && current.questionNumbers.length === 1);
  const currentScore = current ? (draftScores[current.id] ?? current.score ?? 0) : 0;
  const maxScore = current?.maxScore ?? 0;
  // 是否已为本卷显式选过分数（防止未选分时误提交 0 分）
  const hasEnteredScore = current ? draftScores[current.id] !== undefined : false;
  const perQuestionEntries = Object.entries(current?.questionMaxScores ?? {})
    .filter(([, questionMax]) => Number(questionMax) > 0);
  const supportsPerQuestionList = scoringMode === "per_question" && perQuestionEntries.length > 0;
  const questionValue = (number: string): string => {
    if (!current) return "";
    return questionDrafts[current.id]?.[number] ?? "";
  };
  const setQuestionValue = (number: string, value: string) => {
    if (!current) return;
    const next = { ...questionDrafts, [current.id]: { ...questionDrafts[current.id], [number]: value } };
    setQuestionDrafts(next);
    saveSession(currentIndex, draftScores, amendTarget ? queue[currentIndex]?.id : current.id, next);
  };
  const perQuestionComplete = supportsPerQuestionList && perQuestionEntries.every(([number]) => {
    const raw = questionValue(number);
    return raw.trim() !== "" && Number.isFinite(Number(raw));
  });

  const pendingSession = useRef(Promise.resolve());
  const sessionUrl = `/api/review-session/exams/${examId}/blocks/${encodeURIComponent(blockId)}`;
  const fetchQueue = useCallback(async () => {
    const res = await fetchJson<{ data: { entries: ReviewBlockCropItem[] } }>(
      `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(blockId)}?mine=1`
    );
    return res.data.entries;
  }, [examId, blockId]);

  const appendClaimedPaper = useCallback((paper: ReviewBlockCropItem) => {
    setQueue((prev) => {
      if (prev.some((item) => item.id === paper.id)) return prev;
      setCurrentIndex(prev.length);
      return [...prev, paper];
    });
  }, []);

  // Issue #174: 从试卷池领取下一份（题块总分模式同样走池，避免重复批阅）
  const claimNext = useCallback(async () => {
    if (claimingRef.current || navigationLocked) return;
    claimingRef.current = true;
    setClaiming(true);
    setError(null);
    try {
      const res = await fetchJson<{ ok: boolean; data?: ReviewBlockCropItem; error?: string }>(
        `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(blockId)}/claim`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) }
      );
      if (!res.ok || !res.data) throw new Error(res.error ?? "领卷失败");
      appendClaimedPaper(res.data);
    } catch (err: any) {
      setError(err.message);
    } finally {
      claimingRef.current = false;
      setClaiming(false);
    }
  }, [examId, blockId, appendClaimedPaper, navigationLocked]);

  // 提交后队列清空时自动续领一份；池里没有卷只提示批完，不当作错误。
  // 与手动领取共用 claimingRef：并发两次领取会在服务端预留两份卷，后到的响应若直接
  // 覆盖队列，先领到的那份就此消失在界面里，直到领取超时才回到池中。
  const autoClaimNext = useCallback(async () => {
    if (claimingRef.current) return;
    claimingRef.current = true;
    setClaiming(true);
    try {
      const res = await fetchJson<{ ok: boolean; data?: ReviewBlockCropItem; error?: string }>(
        `/api/review-pool/exams/${examId}/blocks/${encodeURIComponent(blockId)}/claim`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) }
      );
      if (res.ok && res.data) {
        appendClaimedPaper(res.data);
        setError(null);
        return;
      }
      setError("本题块暂无可领取的试卷，已全部批完。");
      setErrorTone("success");
    } catch (err) {
      const message = err instanceof Error ? err.message : "自动续领失败";
      if (/暂无可用试卷|没有可领取/.test(message)) {
        setError("本题块暂无可领取的试卷，已全部批完。");
        setErrorTone("success");
      } else {
        setError(message);
        setErrorTone("error");
      }
    } finally {
      claimingRef.current = false;
      setClaiming(false);
    }
  }, [examId, blockId, appendClaimedPaper]);

  // 选分、翻页和提交都写同一个会话，按操作顺序落库。
  const saveSession = useCallback((idx: number, scores: Record<string, number>, cropId?: string, questions = questionDrafts) => {
    const body = JSON.stringify({ currentIndex: idx, positionJson: { zoom, rotation, cropId }, draftScores: supportsPerQuestionList ? questions : scores });
    pendingSession.current = pendingSession.current
      .then(() => fetchJson<void>(sessionUrl, { method: "PUT", body }))
      .catch(() => { setError("阅卷进度未保存，请检查连接后重试。"); setErrorTone("error"); });
  }, [sessionUrl, zoom, rotation, supportsPerQuestionList, questionDrafts]);

  // 加载批注
  const activePartId = useRef<string | undefined>(undefined);
  const loadAnnotations = useCallback(async (cropId: string) => {
    try {
      const res = await fetchJson<{ ok: boolean; data: ReviewAnnotation[] }>(
        `/api/review-annotations?cropId=${encodeURIComponent(cropId)}`
      );
      if (activePartId.current === cropId && res.ok) setAnnotations(res.data);
    } catch { if (activePartId.current === cropId) setAnnotations([]); }
  }, []);

  useEffect(() => {
    let active = true;
    // 队列、草稿与评分方式必须同时就绪。不能先按总分模式保存逐题草稿。
    setLoadError(null);
    void Promise.all([
      fetchQueue(),
      fetchJson<{ data: ReviewSession | null }>(sessionUrl),
      fetchJson<{ ok: boolean; data?: { scoringMode?: string } }>(
        `/api/block-grading-config/exams/${examId}/blocks/${encodeURIComponent(blockId)}`
      ),
    ]).then(([entries, { data }, config]) => {
      if (!active) return;
      const mode = config.data?.scoringMode;
      if (!config.ok || (mode !== "block_total" && mode !== "per_question")) {
        throw new Error("无法确认本题块的评分方式");
      }
      const savedIndex = entries.findIndex(entry => entry.id === data?.positionJson?.cropId);
      setQueue(entries);
      setCurrentIndex(savedIndex >= 0 ? savedIndex : Math.max(0, Math.min(data?.currentIndex ?? 0, entries.length - 1)));
      const loadedDrafts = data?.draftScores ?? {};
      setQuestionDrafts(Object.fromEntries(Object.entries(loadedDrafts).filter(
        (entry): entry is [string, Record<string, string>] => !!entry[1] && typeof entry[1] === "object"
          && !Array.isArray(entry[1]) && Object.values(entry[1]).every(value => typeof value === "string")
      )));
      setDraftScores(Object.fromEntries(
        Object.entries(loadedDrafts).filter((entry): entry is [string, number] => typeof entry[1] === "number")
      ));
      setScoringMode(mode);
    }).catch((err: unknown) => {
      if (active) setLoadError(err instanceof Error ? err.message : "请检查网络连接");
    });
    return () => { active = false; };
  }, [fetchQueue, sessionUrl, examId, blockId, loadAttempt]);

  const loadRecentReviews = useCallback(async () => {
    try {
      const res = await fetchJson<{ ok: boolean; data: RecentReviewedCrop[] }>(
        `/api/review/exams/${examId}/blocks/${encodeURIComponent(blockId)}/recent-reviewed?limit=20`
      );
      if (res.ok) setRecentReviews(res.data.filter((item) => item.canAmend));
    } catch {
      // 改票列表只是辅助入口，读取失败不打断正常批阅。
    }
  }, [examId, blockId]);

  useEffect(() => { void loadRecentReviews(); }, [loadRecentReviews]);

  function startAmendment(item: RecentReviewedCrop) {
    if (navigationLocked || claimingRef.current || queue.some(entry => entry.id === item.id)) return;
    setAmendTarget(item);
    setError(null);
    setRecentOpen(false);
    if (scoringMode === "block_total") {
      setDraftScores((prev) => ({ ...prev, [item.id]: item.myLastVote.score }));
    } else if (item.myLastVote.questionScores) {
      setQuestionDrafts((prev) => ({
        ...prev,
        [item.id]: Object.fromEntries(
          Object.entries(item.myLastVote.questionScores!).map(([number, score]) => [number, String(score)])
        ),
      }));
    }
  }

  // 当前切块变化时加载批注
  useEffect(() => {
    activePartId.current = part?.id;
    setAnnotations([]);
    if (part) loadAnnotations(part.id);
    return () => { activePartId.current = undefined; };
  }, [part?.id, loadAnnotations]);

  // 导航
  const goTo = useCallback((index: number) => {
    if (navigationLocked) return;
    const clamped = Math.max(0, Math.min(queue.length - 1, index));
    setCurrentIndex(clamped);
    setZoom(1);
    setRotation(0);
    setAnnotateMode(false);
    saveSession(clamped, draftScores, queue[clamped]?.id);
  }, [queue, draftScores, saveSession, navigationLocked]);

  // 分数变化
  const handleScoreChange = useCallback((score: number) => {
    if (!current) return;
    const newScores = { ...draftScores, [current.id]: score };
    setDraftScores(newScores);
    saveSession(currentIndex, newScores, amendTarget ? queue[currentIndex]?.id : current.id);
  }, [current, amendTarget, queue, currentIndex, draftScores, saveSession]);

  const finishCrop = useCallback((cropId: string) => {
    const remainingDrafts = { ...questionDrafts };
    delete remainingDrafts[cropId];
    setQuestionDrafts(remainingDrafts);
    const remainingScores = { ...draftScores };
    delete remainingScores[cropId];
    setDraftScores(remainingScores);
    if (amendTarget) {
      setAmendTarget(null);
      saveSession(currentIndex, remainingScores, queue[currentIndex]?.id, remainingDrafts);
      return;
    }
    setQueue((prev) => prev.filter((item) => item.id !== cropId));
    setCurrentIndex(0);
    saveSession(0, remainingScores, undefined, remainingDrafts);
  }, [draftScores, questionDrafts, saveSession, amendTarget, currentIndex, queue]);

  // 保存并下一份
  const handleSubmit = useCallback(async (scoreOverride?: number) => {
    if (!current || saving || current.reviewIssue) return;
    if (scoreOverride === undefined && draftScores[current.id] === undefined) {
      setError("请先选择分数再提交，避免误提交 0 分");
      setErrorTone("error");
      return;
    }
    if (scoringMode === "per_question" && !supportsPerQuestion) {
      setError("本题块采用逐题评分，不能在这里提交题块总分。");
      return;
    }
    setSaving(true);
    setError(null);

    try {
      const score = scoreOverride ?? draftScores[current.id] ?? 0;
      const isAmendment = amendTarget?.id === current.id;
      const res = await fetchJson<ReviewSubmitResult>(
        `/api/review/exams/${examId}/block-crops/${encodeURIComponent(current.id)}/${isAmendment ? "amend" : "submit"}`,
        {
          method: "POST",
          body: JSON.stringify({
            scores: current.questionNumbers.map((q: any) => ({
              questionNumber: Number(q),
              scoreType: current.blockType || "subjective",
              ...(scoringMode === "per_question" ? { score } : {}),
            })),
            ...(scoringMode === "per_question" ? {} : { blockTotalScore: score }),
            ...(isAmendment ? { expectedVersion: amendTarget.expectedVersion } : { status: "reviewed" }),
          }),
        }
      );

      if (res.ok) {
        const warnings: string[] = [];
        if (res.rankingsRecalculated === false) {
          warnings.push(`分数已保存，但排名/赋分重算失败：${res.rankingError ?? "未知错误"}，请稍后联系管理员重算`);
        } else if (res.assignedScoresRecalculated === false) {
          warnings.push(`分数已保存，但赋分重算失败：${res.assignedScoreError ?? "未知错误"}，请稍后联系管理员重算`);
        }
        if (res.disputed) {
          warnings.push(`该卷已标记为争议：${res.disputeReason ?? "等待仲裁"}`);
        }
        if (warnings.length > 0) setSubmissionWarning(warnings.join("；"));
        void loadRecentReviews();

        finishCrop(current.id);
        if (!isAmendment) void fetchQueue().then((entries) => {
          setQueue(entries);
          if (entries.length === 0) void autoClaimNext();
        }).catch((err: Error) => setError(err.message));
      }
    } catch (err: any) {
      setError(err.message);
    }
    setSaving(false);
  }, [current, saving, draftScores, examId, currentIndex, queue.length, maxScore, goTo, saveSession, scoringMode, supportsPerQuestion, fetchQueue, autoClaimNext, amendTarget, loadRecentReviews, finishCrop]);

  // 逐题评分：按权威逐题满分逐项提交，全部填齐才能交卷。
  const handleSubmitPerQuestion = useCallback(async () => {
    if (!current || saving || current.reviewIssue) return;
    const entries = Object.entries(current.questionMaxScores ?? {})
      .filter(([, questionMax]) => Number(questionMax) > 0);
    if (entries.length === 0) return;
    const drafts = questionDrafts[current.id] ?? {};
    const readValue = (number: string) => drafts[number] ?? "";
    const missing = entries.filter(([number]) => {
      const raw = readValue(number);
      return raw.trim() === "" || !Number.isFinite(Number(raw));
    });
    if (missing.length > 0) {
      setError(`请先填写第 ${missing.map(([number]) => number).join("、")} 题分数`);
      setErrorTone("error");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const isAmendment = amendTarget?.id === current.id;
      const res = await fetchJson<ReviewSubmitResult>(
        `/api/review/exams/${examId}/block-crops/${encodeURIComponent(current.id)}/${isAmendment ? "amend" : "submit"}`,
        {
          method: "POST",
          body: JSON.stringify({
            scores: entries.map(([number]) => ({
              questionNumber: Number(number),
              scoreType: current.blockType || "subjective",
              score: Number(readValue(number)),
            })),
            ...(isAmendment ? { expectedVersion: amendTarget.expectedVersion } : { status: "reviewed" }),
          }),
        }
      );
      if (!res.ok) throw new Error("提交失败，请刷新后重试");
      const warnings: string[] = [];
      if (res.rankingsRecalculated === false) {
        warnings.push(`分数已保存，但排名/赋分重算失败：${res.rankingError ?? "未知错误"}，请联系管理员重算`);
      } else if (res.assignedScoresRecalculated === false) {
        warnings.push(`分数已保存，但赋分重算失败：${res.assignedScoreError ?? "未知错误"}，请联系管理员重算`);
      }
      if (res.disputed) warnings.push(`该卷已标记为争议：${res.disputeReason ?? "等待仲裁"}`);
      if (warnings.length > 0) setSubmissionWarning(warnings.join("；"));
      void loadRecentReviews();
      finishCrop(current.id);
      if (!isAmendment) void fetchQueue().then((remaining) => {
        setQueue(remaining);
        if (remaining.length === 0) void autoClaimNext();
      }).catch((err: Error) => setError(err.message));
    } catch (err) {
      setError(err instanceof Error ? err.message : "提交失败");
      setErrorTone("error");
    }
    setSaving(false);
  }, [current, saving, examId, questionDrafts, draftScores, saveSession, fetchQueue, autoClaimNext, amendTarget, loadRecentReviews, finishCrop]);

  // 缩放
  const zoomIn = () => setZoom((z) => Math.min(4, z + 0.25));
  const zoomOut = () => setZoom((z) => Math.max(0.25, z - 0.25));

  // 旋转
  const rotateCW = () => setRotation((r) => (r + 90) % 360);
  const rotateCCW = () => setRotation((r) => (r - 90 + 360) % 360);

  // 滚轮缩放
  const handleWheel = useCallback((e: React.WheelEvent) => {
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      if (e.deltaY < 0) zoomIn();
      else zoomOut();
    }
  }, []);

  // 保存批注
  const handleSaveAnnotation = useCallback(async (ann: any) => {
    if (!part) return;
    try {
      await fetchJson(`/api/review-annotations`, {
        method: "POST",
        body: JSON.stringify({
          cropId: part.id,
          type: ann.type,
          dataJson: ann.dataJson,
          positionX: ann.x,
          positionY: ann.y,
          width: ann.w,
          height: ann.h,
        }),
      });
      loadAnnotations(part.id);
    } catch { /* silent */ }
  }, [part, loadAnnotations]);

  // 快捷键
  useEffect(() => {
    if (!scoringMode) return;
    const handler = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && (e.target.isContentEditable || e.target.closest("input, textarea, select, [data-cancel-amendment]"))) return;
      if (e.key === "Enter" && !saving && current) {
        e.preventDefault();
        if (supportsPerQuestionList) void handleSubmitPerQuestion();
        else void handleSubmit();
      }
      if (e.key === "ArrowLeft" && currentIndex > 0) {
        goTo(currentIndex - 1);
      }
      if (e.key === "ArrowRight" && currentIndex < queue.length - 1) {
        goTo(currentIndex + 1);
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [scoringMode, currentIndex, queue.length, saving, current, handleSubmit, handleSubmitPerQuestion, supportsPerQuestionList, goTo]);

  if (loadError !== null) {
    return (
      <div className="flex flex-col items-center gap-4 p-6">
        <p role="alert" className="text-sm text-destructive-fg">阅卷数据加载失败，草稿已保留。{loadError}</p>
        <div className="flex gap-2">
          <Button variant="outline" icon={<ArrowLeft />} onClick={onBack}>返回</Button>
          <Button variant="primary" onClick={() => setLoadAttempt(n => n + 1)}>重新加载</Button>
        </div>
      </div>
    );
  }
  if (!scoringMode) return <div role="status" className="flex justify-center p-6"><Spinner size={20} /></div>;

  // 批完最后一份卷子时队列为空，但这个入口仍要保留：手滑点错后得有地方改票。
  const recentReviewsPanel = !amendTarget && recentReviews.length > 0 ? (
    <div className="mb-3 rounded-lg border border-border-subtle bg-secondary p-2.5">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 text-sm font-medium text-foreground"
        onClick={() => setRecentOpen((open) => !open)}
        aria-expanded={recentOpen}
      >
        <span>最近已批 · 可改票（{recentReviews.length}）</span>
        <ChevronDown className={cn("size-4 shrink-0 transition-transform", recentOpen && "rotate-180")} />
      </button>
      {recentOpen && (
        <div className="mt-2 flex max-h-48 flex-col gap-1.5 overflow-auto">
          {recentReviews.map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={saving || claiming || queue.some(entry => entry.id === item.id)}
              onClick={() => startAmendment(item)}
              className="flex items-center justify-between gap-2 rounded-md border border-border-subtle bg-card px-2 py-1.5 text-left text-xs hover:border-border-strong"
            >
              <span className="min-w-0 flex-1 truncate">
                {item.studentName || item.studentNumber || item.id}
              </span>
              <span className="shrink-0 tabular-nums text-muted-foreground">{item.myLastVote.score} 分</span>
            </button>
          ))}
        </div>
      )}
    </div>
  ) : null;

  const submissionWarningPanel = submissionWarning ? (
    <div
      className="flex items-start gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-sm text-warning-foreground"
      role="alert"
    >
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span className="min-w-0 flex-1">{submissionWarning}</span>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label="关闭提交警告"
        onClick={() => setSubmissionWarning(null)}
      >
        <X />
      </Button>
    </div>
  ) : null;

  if (!amendTarget && queue.length === 0) {
    return (
      <div className="p-6">
        <Button variant="outline" icon={<ArrowLeft />} onClick={onBack}>返回</Button>
        <div className="mt-6 flex items-center justify-center">
          <Button variant="primary" loading={claiming} onClick={() => void claimNext()}>
            {claiming ? "领取中..." : "从试卷池领取试卷"}
          </Button>
        </div>
        {submissionWarningPanel && <div className="mt-4">{submissionWarningPanel}</div>}
        <EmptyState
          className="mt-4"
          icon={<ClipboardList />}
          title={error || "暂无待阅切块"}
        />
        {recentReviewsPanel && <div className="mt-4">{recentReviewsPanel}</div>}
      </div>
    );
  }

  return (
    <div className="flex h-screen flex-col overflow-hidden">
      {/* 顶部栏 */}
      <div className="flex min-h-13 items-center gap-3 border-b border-border-subtle px-4 py-2">
        {amendTarget ? (
          <Button variant="outline" data-cancel-amendment disabled={saving} onClick={() => {
            setError(null);
            finishCrop(amendTarget.id);
          }}>取消改票</Button>
        ) : <Button variant="outline" icon={<ArrowLeft />} onClick={onBack}>返回</Button>}
        <div className="min-w-0 flex-1 truncate text-base font-medium text-foreground">
          {current?.blockTitle || blockId}
        </div>
        <div className="text-sm font-medium text-muted-foreground tabular-nums">
          {amendTarget ? "改票中" : `${currentIndex + 1} / ${queue.length}`}
        </div>
        <button
          type="button"
          onClick={() => void claimNext()}
          disabled={claiming || navigationLocked}
          className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-border bg-secondary px-3 py-1.5 text-[13px] text-foreground disabled:cursor-default disabled:opacity-50"
        >
          {claiming ? "领取中..." : "领取下一份"}
        </button>
      </div>

      {/* 主体 — PAD/移动端响应式：<900px 上下分栏，≥900px 左右分栏 */}
      <div className="grid flex-1 grid-cols-1 grid-rows-[55%_45%] overflow-hidden min-[900px]:grid-cols-[1.2fr_0.8fr] min-[900px]:grid-rows-1">
        {/* 左侧: 图片区 */}
        <div className="flex flex-col overflow-hidden bg-secondary">
          {/* 学生信息 */}
          {current && (
            <div className="flex gap-4 px-4 py-2 text-sm text-muted-foreground">
              <span>{current.studentName || `学生${current.studentId}`}</span>
              {current.studentNumber && <span>考号: {current.studentNumber}</span>}
            </div>
          )}

          {parts && parts.length > 1 && <div className="flex flex-wrap gap-2 px-4 pb-2">
            {parts.map((image, index) => <Button key={image.id} size="sm"
              variant={image.id === part?.id ? "primary" : "outline"}
              aria-pressed={image.id === part?.id} onClick={() => setSelectedPartId(image.id)}>
              {partLabel(index, image.pageNumber)}
            </Button>)}
          </div>}
          {current?.reviewIssue && <p role="alert">{current.reviewIssue}</p>}
          {/* 图片区域 */}
          <div
            ref={imageRef}
            className="relative flex flex-1 items-start justify-center overflow-auto p-4"
            onWheel={handleWheel}
          >
            {current && part && !current.reviewIssue && (
              <div
                className="relative origin-center transition-transform duration-(--px-dur-2) ease-standard"
                // 动态缩放/旋转（EXECUTION-PLAN §1.3 允许的动态值内联）
                style={{ transform: `scale(${zoom}) rotate(${rotation}deg)` }}
              >
                <img
                  src={mediaUrl(part.imageUrl)}
                  alt={parts?.length ? partLabel(parts.findIndex(p => p.id === part.id), part.pageNumber) : current.blockTitle || "作答切块"}
                  className="block max-h-[65vh] max-w-full"
                  draggable={false}
                  // 跨源模式回看早期切块时，缓存的票据可能已被服务端淘汰 → 重签一次再试
                  onError={(event) => { retryMediaTicketImage(event.currentTarget); }}
                />
                <AnnotationOverlay
                  key={part.id}
                  cropId={part.id}
                  imageWidth={part.widthPx || 800}
                  imageHeight={part.heightPx || 600}
                  mode={annotateMode}
                  existingAnnotations={annotations}
                  onSaveAnnotation={handleSaveAnnotation}
                />
              </div>
            )}
          </div>

          {/* 工具栏 */}
          <div className="flex min-h-12 items-center gap-2 border-t border-border-subtle px-4 py-2">
            <Button variant="ghost" size="icon" aria-label="上一份" onClick={() => goTo(currentIndex - 1)} disabled={navigationLocked || currentIndex <= 0}>
              <ChevronLeft />
            </Button>
            <Button variant="ghost" size="icon" aria-label="下一份" onClick={() => goTo(currentIndex + 1)} disabled={navigationLocked || currentIndex >= queue.length - 1}>
              <ChevronRight />
            </Button>
            <div className="h-5 w-px bg-border" aria-hidden />
            <Button variant="ghost" size="icon" aria-label="缩小" onClick={zoomOut}><ZoomOut /></Button>
            <span className="min-w-10 text-center text-xs text-muted-foreground tabular-nums">
              {Math.round(zoom * 100)}%
            </span>
            <Button variant="ghost" size="icon" aria-label="放大" onClick={zoomIn}><ZoomIn /></Button>
            <div className="h-5 w-px bg-border" aria-hidden />
            <Button variant="ghost" size="icon" aria-label="逆时针旋转" onClick={rotateCCW}><RotateCcw /></Button>
            <Button variant="ghost" size="icon" aria-label="顺时针旋转" onClick={rotateCW}><RotateCw /></Button>
            <div className="h-5 w-px bg-border" aria-hidden />
            <Button
              variant="ghost"
              size="icon"
              aria-label="批注"
              aria-pressed={Boolean(annotateMode)}
              className={cn(annotateMode && "bg-primary text-primary-foreground hover:bg-primary-hover hover:text-primary-foreground")}
              onClick={() => setAnnotateMode(annotateMode ? false : (isTouchDevice ? "drawing" : "text"))}
            >
              <PenLine />
            </Button>
          </div>
        </div>

        {/* 右侧: 打分面板 */}
        <div className="flex flex-col overflow-auto border-l border-border-subtle p-4">
          {supportsPerQuestionList ? (
            <div className="flex flex-col gap-3">
              <p className="text-sm text-muted-foreground">逐题评分：满分合计 {maxScore} 分</p>
              {perQuestionEntries.map(([number, questionMax]) => (
                <div key={number} className="flex flex-col gap-2 rounded-lg border border-border-subtle bg-secondary p-3">
                  <div className="flex items-baseline justify-between gap-2 text-sm">
                    <span className="font-medium text-foreground">第 {number} 题</span>
                    <span className="text-xs text-muted-foreground">满分 {questionMax} 分</span>
                  </div>
                  <QuestionScorePad
                    maxScore={Number(questionMax)}
                    step={current?.hasHalfPoint === 1 ? 0.5 : 1}
                    value={questionValue(number)}
                    onChange={(value) => setQuestionValue(number, value)}
                    disabled={saving}
                  />
                </div>
              ))}
            </div>
          ) : scoringMode === "per_question" && !supportsPerQuestion ? (
            <div className="rounded-lg bg-destructive-soft px-3.5 py-3 text-base text-destructive-fg">
              本题块采用「逐题评分」，但没有可用的逐题满分契约。请刷新后重试；仍无契约请联系管理员检查题块配置。
            </div>
          ) : (
            <ScorePad
              key={`${blockId}:${current?.id ?? "empty"}`}
              maxScore={maxScore}
              hasHalfPoint={current?.hasHalfPoint === 1}
              currentScore={currentScore}
              entered={hasEnteredScore}
              onScoreChange={handleScoreChange}
              onSubmit={handleSubmit}
              disabled={saving}
            />
          )}

          <div className="flex-1" />

          {/* 最近已批 · 限时改票 */}
          {recentReviewsPanel}
          {amendTarget && (
            <div className="mb-3 flex items-center gap-2 rounded-lg bg-info-soft px-3 py-2 text-sm text-info-foreground" role="status">
              <ClipboardList className="size-4 shrink-0" />
              正在改票：{amendTarget.studentName || amendTarget.studentNumber || amendTarget.id}，提交后覆盖本人最后一票。
            </div>
          )}

          {/* 错误提示 */}
          {submissionWarningPanel && <div className="mb-3">{submissionWarningPanel}</div>}
          {error && (
            <div
              className={cn(
                "mb-3 flex items-center gap-2 rounded-lg px-3 py-2 text-sm",
                errorTone === "success"
                  ? "bg-success-soft text-success-foreground"
                  : "bg-destructive-soft text-destructive-fg",
              )}
              role="status"
            >
              {errorTone === "success"
                ? <CheckCircle2 className="size-4 shrink-0" aria-hidden />
                : <AlertTriangle className="size-4 shrink-0" aria-hidden />}
              {error}
            </div>
          )}

          {/* 操作按钮 */}
          <Button
            variant="primary"
            block
            className="mb-2 min-h-14 text-lg [touch-action:manipulation]"
            icon={<Save className="size-5" />}
            loading={saving}
            disabled={!current || Boolean(current.reviewIssue) || saving
              || (supportsPerQuestionList
                ? !perQuestionComplete
                : (scoringMode === "per_question" && !supportsPerQuestion) || !hasEnteredScore)}
            onClick={() => { if (supportsPerQuestionList) void handleSubmitPerQuestion(); else void handleSubmit(); }}
          >
            {saving ? "保存中..." : amendTarget ? "提交改票" : "保存并下一份"}
          </Button>

          <div className="flex flex-wrap items-center justify-center gap-1.5 text-xs text-muted-foreground">
            <Kbd>Enter</Kbd> {amendTarget ? "提交改票" : <>保存并下一份 · <Kbd>←</Kbd> <Kbd>→</Kbd> 翻页</>} · 滚轮 缩放
          </div>
        </div>
      </div>
    </div>
  );
}
