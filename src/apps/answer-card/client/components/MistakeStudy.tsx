import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Flag, Lightbulb, RefreshCw } from "lucide-react";
import { authFetch, fetchJson } from "../auth/api";
import type { MistakeStudyProps } from "./StudentMistakeNotebook";
import { Badge, Button } from "./ui/v2";

type Explanation = {
  itemRef: string;
  hint: string;
  steps: string[];
  observations: Array<{ text: string; evidenceRefs: string[] }>;
  evidenceRefs: string[];
  limitations: string[];
  retryPrompt: string;
};

type ExplanationJob = {
  jobId: string;
  itemKey: string;
  version: string;
  status: "running" | "completed" | "failed";
  model?: string | null;
  promptVersion?: string;
  generatedAt?: string;
  result?: Explanation;
  error?: { code?: string; message: string };
  pollAfterMs?: number;
};

type StudyMaterial = {
  itemKey: string;
  version: string;
  question: { stem: string; imageUrl?: string | null } | null;
  grading: { score: number; maxScore: number };
  selectedOptions: string[] | null;
  publishedAnswer: string | null;
  aiEnabled: boolean;
  unavailableReason: string | null;
  activeJob?: ExplanationJob | null;
};

const EVIDENCE_LABELS: Record<string, string> = {
  question: "本题题干",
  grading: "考试得分",
  studentResponse: "本人作答",
  publishedAnswer: "教师开放答案",
};

function evidenceLabel(refs: string[]): string {
  return refs.map(ref => EVIDENCE_LABELS[ref] ?? ref).join("、");
}

function isStaleError(error: unknown): boolean {
  const status = (error as { status?: number } | null)?.status;
  return status === 401 || status === 403 || status === 404 || status === 409;
}

function AuthorizedQuestionImage({ url, questionNumber, active }: { url: string; questionNumber: number; active: boolean }) {
  const [image, setImage] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    let objectUrl: string | null = null;
    setImage(null);
    setFailed(false);
    void (async () => {
      try {
        // Use the normal authenticated request path so a cross-origin student
        // session never needs to place its credential in a new media URL.
        const response = await authFetch(url, { signal: controller.signal });
        if (!response.ok || !response.headers.get("Content-Type")?.startsWith("image/")) throw new Error("Image unavailable");
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        objectUrl = URL.createObjectURL(blob);
        setImage(objectUrl);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      }
    })();
    return () => {
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [active, url]);
  if (failed) return <p role="status" className="mb-0 mt-2 text-xs text-muted-foreground">原题图片暂时无法读取，请刷新材料或通过原卷入口回看。</p>;
  if (!image) return <p role="status" className="mb-0 mt-2 text-xs text-muted-foreground">正在读取本题原题图片…</p>;
  return <img src={image} alt={`第 ${questionNumber} 题已确认原题区域`} onError={() => setFailed(true)} className="mt-2 block h-auto max-w-full rounded-md" />;
}

/** Re-entering the study reads current authorized evidence without invoking AI. */
export function MistakeStudy({ itemKey, version, questionNumber, active = true, onRefresh }: MistakeStudyProps) {
  const [material, setMaterial] = useState<StudyMaterial | null>(null);
  const [loading, setLoading] = useState(true);
  const [job, setJob] = useState<ExplanationJob | null>(null);
  const [starting, setStarting] = useState(false);
  const [view, setView] = useState<"hint" | "full" | null>(null);
  const [showAnswer, setShowAnswer] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [pollPaused, setPollPaused] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [feedbackReason, setFeedbackReason] = useState<"incorrect" | "unclear" | "other">("incorrect");
  const [feedbackComment, setFeedbackComment] = useState("");
  const [feedbackBusy, setFeedbackBusy] = useState(false);
  const [feedbackSent, setFeedbackSent] = useState(false);
  const refreshParent = useRef(onRefresh);
  refreshParent.current = onRefresh;
  const current = useRef({ itemKey, version, active });
  current.current = { itemKey, version, active };
  const requestController = useRef<AbortController | null>(null);
  const feedbackController = useRef<AbortController | null>(null);
  const comparisonController = useRef<AbortController | null>(null);
  const requesting = useRef(false);
  const id = useId();
  const base = `/api/scores/me/mistakes/${encodeURIComponent(itemKey)}`;

  const invalidate = useCallback((message: string) => {
    setMaterial(null);
    setJob(null);
    setView(null);
    setShowAnswer(false);
    setFeedbackOpen(false);
    setError(message);
    refreshParent.current();
  }, []);

  const matches = useCallback((value: { itemKey: string; version: string }) => {
    return value.itemKey === itemKey && value.version === version;
  }, [itemKey, version]);

  const readMaterial = useCallback(async (signal: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      const next = await fetchJson<StudyMaterial>(`${base}/study`, { signal });
      if (signal.aborted || !current.current.active) return;
      if (!matches(next)) {
        invalidate("题目成绩或材料已更新，正在刷新错题记录。");
        return;
      }
      setMaterial(next);
      setPollPaused(false);
      if (next.activeJob && matches(next.activeJob)) setJob(next.activeJob);
      else setJob(null);
    } catch (err) {
      if (signal.aborted || !current.current.active) return;
      setMaterial(null);
      setJob(null);
      setView(null);
      setShowAnswer(false);
      setError(err instanceof Error ? err.message : "题目材料暂时无法读取，请稍后刷新。");
      if (isStaleError(err)) refreshParent.current();
    } finally {
      if (!signal.aborted && current.current.active) setLoading(false);
    }
  }, [base, matches, invalidate]);

  useEffect(() => {
    if (!active) return;
    let controller = new AbortController();
    setMaterial(null);
    setJob(null);
    setView(null);
    setShowAnswer(false);
    setFeedbackOpen(false);
    setFeedbackSent(false);
    void readMaterial(controller.signal);
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      requestController.current?.abort();
      requesting.current = false;
      setStarting(false);
      controller.abort();
      controller = new AbortController();
      setView(null);
      setShowAnswer(false);
      void readMaterial(controller.signal);
    };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      controller.abort();
      requestController.current?.abort();
      feedbackController.current?.abort();
      comparisonController.current?.abort();
      requesting.current = false;
      setStarting(false);
      setFeedbackBusy(false);
      setComparing(false);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [active, readMaterial]);

  useEffect(() => {
    if (!active || !material || job?.status !== "running" || pollPaused) return;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const next = await fetchJson<ExplanationJob>(`${base}/explanation/${encodeURIComponent(job.jobId)}`, { signal: controller.signal });
        if (controller.signal.aborted || !current.current.active) return;
        if (!matches(next)) {
          invalidate("这份讲解对应的题目版本已变化，请重新打开题目。");
          return;
        }
        setJob(next);
      } catch (err) {
        if (controller.signal.aborted || !current.current.active) return;
        if (isStaleError(err)) invalidate(err instanceof Error ? err.message : "讲解记录已失效。");
        else {
          setPollPaused(true);
          setError(err instanceof Error ? err.message : "讲解进度暂时无法读取，请刷新进度。");
        }
      }
    };
    const wait = Math.max(1000, Math.min(10_000, job.pollAfterMs ?? 1500));
    const timer = window.setTimeout(() => void poll(), wait);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [active, base, job, material, matches, pollPaused, invalidate]);

  async function compareAnswers() {
    if (showAnswer) { setShowAnswer(false); return; }
    if (comparing || !active) return;
    const controller = new AbortController();
    comparisonController.current?.abort();
    comparisonController.current = controller;
    setComparing(true);
    setError("");
    try {
      const next = await fetchJson<StudyMaterial>(`${base}/study`, { signal: controller.signal });
      if (controller.signal.aborted || !current.current.active) return;
      if (!matches(next)) {
        invalidate("成绩或答案已更新，请重新打开题目后对照。");
        return;
      }
      setMaterial(next);
      if (job && next.activeJob?.jobId !== job.jobId) {
        setJob(next.activeJob && matches(next.activeJob) ? next.activeJob : null);
        setView(null);
      }
      setShowAnswer(true);
    } catch (err) {
      if (controller.signal.aborted || !current.current.active) return;
      if (isStaleError(err)) invalidate(err instanceof Error ? err.message : "当前答案已不可见。");
      else setError(err instanceof Error ? err.message : "答案暂时无法读取，请稍后重试。");
    } finally {
      if (!controller.signal.aborted && current.current.active) setComparing(false);
    }
  }

  async function requestExplanation(nextView: "hint" | "full") {
    if (!material?.aiEnabled || requesting.current || !active) return;
    requesting.current = true;
    setStarting(true);
    setError("");
    setPollPaused(false);
    const controller = new AbortController();
    requestController.current?.abort();
    requestController.current = controller;
    try {
      // Checking an existing job does not create a second model request.
      const next = job && job.status !== "failed"
        ? await fetchJson<ExplanationJob>(`${base}/explanation/${encodeURIComponent(job.jobId)}`, { signal: controller.signal })
        : await fetchJson<ExplanationJob>(`${base}/explanation`, {
          method: "POST",
          body: JSON.stringify({ version }),
          signal: controller.signal,
        });
      if (controller.signal.aborted || !current.current.active) return;
      if (!matches(next)) {
        invalidate("题目版本已更新，请刷新后再请求讲解。");
        return;
      }
      setView(nextView);
      setJob(next);
      setFeedbackSent(false);
    } catch (err) {
      if (controller.signal.aborted || !current.current.active) return;
      if (isStaleError(err)) invalidate(err instanceof Error ? err.message : "当前材料不能用于讲解。");
      else setError(err instanceof Error ? err.message : "AI 讲解暂不可用，仍可继续重做和记录复习状态。");
    } finally {
      if (requestController.current === controller) {
        if (!controller.signal.aborted && current.current.active) setStarting(false);
        requesting.current = false;
      }
    }
  }

  async function sendFeedback() {
    if (!job || job.status !== "completed" || feedbackBusy) return;
    const controller = new AbortController();
    feedbackController.current = controller;
    setFeedbackBusy(true);
    setError("");
    try {
      await fetchJson(`${base}/explanation/${encodeURIComponent(job.jobId)}/feedback`, {
        method: "POST",
        body: JSON.stringify({ reason: feedbackReason, comment: feedbackComment.trim() }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || !current.current.active) return;
      setFeedbackSent(true);
      setFeedbackOpen(false);
    } catch (err) {
      if (controller.signal.aborted || !current.current.active) return;
      if (isStaleError(err)) invalidate(err instanceof Error ? err.message : "讲解记录已更新，请重新打开。");
      else setError(err instanceof Error ? err.message : "反馈提交失败，请稍后重试。");
    } finally {
      if (!controller.signal.aborted && current.current.active) setFeedbackBusy(false);
    }
  }

  const result = job?.status === "completed" ? job.result : null;

  return (
    <section aria-label={`第 ${questionNumber} 题复习与讲解`} className="flex min-w-0 flex-col gap-4">
      {loading ? <p role="status" className="m-0 text-sm text-muted-foreground">正在核对本题可用材料…</p> : material?.question ? (
        <div className="rounded-md border border-border-subtle bg-card px-3 py-3">
          <h3 className="mb-2 mt-0 text-sm font-semibold text-foreground">本题原题</h3>
          {material.question.stem && <p className="m-0 whitespace-pre-wrap break-words text-sm text-foreground">{material.question.stem}</p>}
          {material.question.imageUrl && <AuthorizedQuestionImage url={material.question.imageUrl} questionNumber={questionNumber} active={active} />}
        </div>
      ) : <p className="m-0 text-sm text-muted-foreground">{material?.unavailableReason ?? "本题暂无可展示的已确认原题材料，可通过已开放的原卷入口回看。"}</p>}

      <label htmlFor={`${id}-redo`} className="flex flex-col gap-2 text-sm text-foreground">
        <span className="font-medium">先独立重做</span>
        <textarea id={`${id}-redo`} rows={4} value={draft} onChange={event => setDraft(event.target.value)} maxLength={12_000}
          placeholder="写下你的思路或重新作答，再对照材料检查。"
          className="min-h-28 w-full resize-y rounded-md border border-border-subtle bg-card px-3 py-2 text-sm text-foreground" />
        <span className="text-xs text-muted-foreground">重做草稿仅保留在本次页面中，不参与评分。</span>
      </label>

      {material && !loading && (
        <div className="flex flex-col gap-2">
          <Button variant="outline" size="sm" className="self-start" onClick={() => void compareAnswers()} loading={comparing} aria-expanded={showAnswer}>
            {showAnswer ? "收起作答与答案" : "重做后对照作答与答案"}
          </Button>
          {showAnswer && (
            <div className="rounded-md border border-border-subtle bg-secondary px-3 py-3 text-sm text-foreground">
              <p className="mb-2 mt-0">考试记录得分 {material.grading.score}/{material.grading.maxScore}</p>
              <p className="mb-2 mt-0">本人选项记录 {material.selectedOptions === null ? "暂无可用记录" : material.selectedOptions.length ? material.selectedOptions.join("、") : "记录为空"}</p>
              <p className="m-0 whitespace-pre-wrap break-words">教师开放的文字答案 {material.publishedAnswer ?? "暂无"}</p>
            </div>
          )}
        </div>
      )}

      {!loading && material && (
        <div className="flex flex-col gap-3 rounded-md border border-accent-border bg-accent px-3 py-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="m-0 mr-auto text-sm font-semibold text-foreground">按需查看 AI 讲解</h3>
            <Badge tone="neutral" className="max-w-full truncate" title={job?.model ?? undefined}>{job?.model ?? "仅在主动请求后调用"}</Badge>
          </div>
          {material.aiEnabled ? (
            <div className="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" loading={starting} onClick={() => void requestExplanation("hint")}><Lightbulb size={15} />给我提示</Button>
              <Button variant="outline" size="sm" loading={starting} onClick={() => void requestExplanation("full")}>查看完整讲解</Button>
            </div>
          ) : <p className="m-0 text-sm text-muted-foreground">{material.unavailableReason ?? "学校暂未开放 AI 讲解，仍可使用原题、重做和复习自评。"}</p>}
          {job?.status === "running" && <p role="status" className="m-0 text-sm text-muted-foreground">正在生成本题讲解，可以先返回清单，稍后打开本题继续查看。</p>}
          {pollPaused && <Button size="sm" variant="ghost" className="self-start" onClick={() => { setError(""); setPollPaused(false); }}><RefreshCw size={15} />刷新讲解进度</Button>}
          {job?.status === "failed" && <p role="status" className="m-0 text-sm text-destructive-fg">{job.error?.message ?? "本次讲解未生成，可稍后主动重试。"}</p>}
          {view && result && (
            <div className="flex flex-col gap-3 text-sm text-foreground">
              <div><h4 className="mb-1 mt-0 text-sm font-semibold">本题提示</h4><p className="m-0 whitespace-pre-wrap break-words">{result.hint}</p></div>
              {view === "hint" ? <Button variant="ghost" size="sm" className="self-start" onClick={() => void requestExplanation("full")}>展开完整讲解</Button> : (
                <>
                  <div><h4 className="mb-1 mt-0 text-sm font-semibold">分步讲解</h4><ol className="mb-0 mt-1 list-decimal space-y-2 pl-5">{result.steps.map((step, index) => <li key={index} className="whitespace-pre-wrap break-words">{step}</li>)}</ol></div>
                  {result.observations.length > 0 && <div><h4 className="mb-1 mt-0 text-sm font-semibold">根据现有材料的观察</h4><ul className="mb-0 mt-1 list-disc space-y-2 pl-5">{result.observations.map((observation, index) => <li key={index}><span className="whitespace-pre-wrap break-words">{observation.text}</span><span className="mt-1 block text-xs text-muted-foreground">依据 {evidenceLabel(observation.evidenceRefs)}</span></li>)}</ul></div>}
                  <p className="m-0 whitespace-pre-wrap break-words">再做一次 {result.retryPrompt}</p>
                </>
              )}
              <p className="m-0 text-xs text-muted-foreground">本次讲解依据 {evidenceLabel(result.evidenceRefs)}</p>
              {result.limitations.length > 0 && <div className="rounded-md border border-warning-border bg-warning-soft px-3 py-2 text-warning-foreground"><h4 className="mb-1 mt-0 text-sm font-semibold">材料与讲解限制</h4><ul className="m-0 list-disc space-y-1 pl-5">{result.limitations.map((limitation, index) => <li key={index} className="whitespace-pre-wrap break-words">{limitation}</li>)}</ul></div>}
              <p className="m-0 break-words text-xs text-muted-foreground">使用模型 {job?.model ?? "未提供"}{job?.promptVersion ? ` · 讲解版本 ${job.promptVersion}` : ""}。AI 讲解供复习参考，考试得分以成绩记录为准。</p>
              <Button variant="ghost" size="sm" className="self-start" onClick={() => setFeedbackOpen(current => !current)} aria-expanded={feedbackOpen}><Flag size={15} />讲解有误或不清楚</Button>
            </div>
          )}
          {feedbackSent && <p role="status" className="m-0 text-sm text-muted-foreground">反馈已记录，并关联本题与本次讲解版本。</p>}
          {feedbackOpen && result && (
            <div className="flex flex-col gap-2 border-t border-border-subtle pt-3">
              <label htmlFor={`${id}-reason`} className="text-sm text-foreground">反馈类型</label>
              <select id={`${id}-reason`} value={feedbackReason} onChange={event => setFeedbackReason(event.target.value as typeof feedbackReason)} className="rounded-md border border-border-subtle bg-card px-3 py-2 text-sm text-foreground">
                <option value="incorrect">讲解有误</option><option value="unclear">讲解不清楚</option><option value="other">其他问题</option>
              </select>
              <label htmlFor={`${id}-feedback`} className="text-sm text-foreground">补充说明（可选）</label>
              <textarea id={`${id}-feedback`} rows={3} maxLength={1000} value={feedbackComment} onChange={event => setFeedbackComment(event.target.value)} className="w-full rounded-md border border-border-subtle bg-card px-3 py-2 text-sm text-foreground" />
              <Button size="sm" variant="outline" className="self-start" loading={feedbackBusy} onClick={() => void sendFeedback()}>提交讲解反馈</Button>
            </div>
          )}
        </div>
      )}
      {error && <div role="alert" className="rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">{error}</div>}
      {!material && !loading && <Button variant="outline" size="sm" className="self-start" onClick={() => { const controller = new AbortController(); requestController.current = controller; void readMaterial(controller.signal); }}><RefreshCw size={15} />重新读取材料</Button>}
    </section>
  );
}
