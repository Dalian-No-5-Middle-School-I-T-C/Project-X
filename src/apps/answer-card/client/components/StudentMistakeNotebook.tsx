import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowLeft, BookOpen, Check, RotateCcw, Sparkles } from "lucide-react";
import { fetchJson } from "../auth/api";
import { Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, EmptyState } from "./ui/v2";

type ProgressStatus = "review" | "corrected" | "mastered";
type ListStatus = "all" | ProgressStatus | "pending";

interface MistakeItem {
  itemKey: string | null;
  version: string | null;
  examId: number;
  examName: string;
  subject: string | null;
  examDate: string;
  cardId: string | null;
  questionId: string | null;
  blockId: string | null;
  scoreType: string;
  questionNumber: number;
  score: number;
  maxScore: number;
  lostPoints: number;
  status: "confirmed" | "pending";
  progress: ProgressStatus;
  paperVisible: boolean;
  knowledgePoints?: string[];
}

interface MistakeDetail extends MistakeItem {
  itemKey: string;
  version: string;
  selectedOptions: string | null;
}

interface MistakeResponse {
  items: MistakeItem[];
  availableKnowledgePoints?: string[];
  examsWithoutQuestionDetails: Array<{
    examId: number;
    examName: string;
    subject: string | null;
    examDate: string;
  }>;
  summary: {
    confirmedCount: number;
    pendingCount: number;
    reviewCount: number;
    correctedCount: number;
    masteredCount: number;
    lostPoints: number;
  };
  total: number;
  page: number;
  pageSize: number;
  pageCount: number;
}

export interface MistakeStudyProps {
  itemKey: string;
  version: string;
  examId: number;
  questionNumber: number;
  active: boolean;
  onRefresh: () => void;
}

export interface StudentMistakeNotebookProps {
  initialExamId?: number;
  active?: boolean;
  exams: Array<{ exam_id: number; exam_name: string; subject: string | null }>;
  onBack: () => void;
  onOpenPaper: (examId: number) => void;
  renderStudy?: (props: MistakeStudyProps) => ReactNode;
}

const STATUS_LABELS: Record<ListStatus, string> = {
  review: "待复习",
  corrected: "已订正",
  mastered: "已掌握",
  pending: "待确认",
  all: "全部",
};

const PROGRESS_LABELS: Record<ProgressStatus, string> = {
  review: "待复习",
  corrected: "已订正",
  mastered: "已掌握",
};

function scoreTypeLabel(value: string): string {
  if (value === "objective") return "客观题";
  if (value === "subjective") return "主观题";
  return value || "题目";
}

export function StudentMistakeNotebook({
  initialExamId,
  active = true,
  exams,
  onBack,
  onOpenPaper,
  renderStudy,
}: StudentMistakeNotebookProps) {
  const [status, setStatus] = useState<ListStatus>("review");
  const [examId, setExamId] = useState(initialExamId ? String(initialExamId) : "all");
  const [subject, setSubject] = useState("all");
  const [scoreType, setScoreType] = useState("all");
  const [knowledgePoint, setKnowledgePoint] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<MistakeResponse | null>(null);
  const [detail, setDetail] = useState<MistakeDetail | null>(null);
  const [busy, setBusy] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const listController = useRef<AbortController | null>(null);
  const detailController = useRef<AbortController | null>(null);
  const saveController = useRef<AbortController | null>(null);
  const currentDetail = useRef<MistakeDetail | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;

  const selectDetail = useCallback((next: MistakeDetail | null) => {
    currentDetail.current = next;
    setDetail(next);
  }, []);

  const closeDetail = useCallback(() => {
    detailController.current?.abort();
    saveController.current?.abort();
    selectDetail(null);
    setDetailLoading(false);
    setSaving(false);
  }, [selectDetail]);

  const load = useCallback(async () => {
    if (!activeRef.current) return;
    listController.current?.abort();
    const controller = new AbortController();
    listController.current = controller;
    setBusy(true);
    setError("");
    try {
      const params = new URLSearchParams({ status, page: String(page), pageSize: "30" });
      if (examId !== "all") params.set("examId", examId);
      if (subject !== "all") params.set("subject", subject);
      if (scoreType !== "all") params.set("scoreType", scoreType);
      if (knowledgePoint) params.set("knowledgePoint", knowledgePoint);
      const next = await fetchJson<MistakeResponse>(`/api/scores/me/mistakes?${params}`, { signal: controller.signal });
      if (controller.signal.aborted || !activeRef.current) return;
      const lastPage = Math.max(1, next.pageCount);
      if (page > lastPage) {
        setPage(lastPage);
        return;
      }
      setData(next);
      // Revalidate an open item as well. Publication, grading and review changes
      // must also invalidate a study that is already on screen.
      const opened = currentDetail.current;
      if (opened) {
        try {
          const fresh = await fetchJson<MistakeDetail>(`/api/scores/me/mistakes/${opened.itemKey}`, { signal: controller.signal });
          if (!controller.signal.aborted && activeRef.current && currentDetail.current?.itemKey === opened.itemKey) {
            selectDetail(fresh);
          }
        } catch (err) {
          if (controller.signal.aborted || !activeRef.current) return;
          if (currentDetail.current?.itemKey === opened.itemKey) selectDetail(null);
          setError(err instanceof Error ? err.message : "题目记录已变化，请重新打开");
        }
      }
    } catch (err) {
      if (controller.signal.aborted || !activeRef.current) return;
      setData(null);
      selectDetail(null);
      setError(err instanceof Error ? err.message : "错题清单加载失败");
    } finally {
      if (!controller.signal.aborted && activeRef.current) setBusy(false);
    }
  }, [examId, page, status, subject, scoreType, knowledgePoint, selectDetail]);

  useEffect(() => {
    if (!active) {
      setDetailLoading(false);
      setSaving(false);
      return;
    }
    void load();
    const refresh = () => { if (document.visibilityState !== "hidden") void load(); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    const timer = window.setInterval(refresh, 30_000);
    return () => {
      listController.current?.abort();
      detailController.current?.abort();
      saveController.current?.abort();
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
      window.clearInterval(timer);
    };
  }, [active, load]);

  function resetSelection() {
    closeDetail();
    setPage(1);
    setData(null);
  }

  async function openDetail(item: MistakeItem) {
    if (!item.itemKey || !activeRef.current) return;
    detailController.current?.abort();
    const controller = new AbortController();
    detailController.current = controller;
    setDetailLoading(true);
    setError("");
    try {
      const next = await fetchJson<MistakeDetail>(`/api/scores/me/mistakes/${item.itemKey}`, { signal: controller.signal });
      if (controller.signal.aborted || !activeRef.current) return;
      selectDetail(next);
    } catch (err) {
      if (controller.signal.aborted || !activeRef.current) return;
      setError(err instanceof Error ? err.message : "错题详情加载失败");
      selectDetail(null);
    } finally {
      if (!controller.signal.aborted && activeRef.current) setDetailLoading(false);
    }
  }

  async function saveProgress(nextStatus: ProgressStatus) {
    const opened = currentDetail.current;
    if (!opened || saving) return;
    const controller = new AbortController();
    saveController.current = controller;
    setSaving(true);
    setError("");
    try {
      const saved = await fetchJson<{ status: ProgressStatus; version: string }>(
        `/api/scores/me/mistakes/${opened.itemKey}/progress`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ version: opened.version, status: nextStatus }),
          signal: controller.signal,
        },
      );
      if (controller.signal.aborted || !activeRef.current) return;
      if (currentDetail.current?.itemKey === opened.itemKey && currentDetail.current.version === opened.version) {
        selectDetail({ ...opened, version: saved.version, progress: saved.status });
      }
      await load();
    } catch (err) {
      if (controller.signal.aborted || !activeRef.current) return;
      // Remove the old item before reloading so an outdated explanation is hidden.
      selectDetail(null);
      setError(err instanceof Error ? err.message : "复习状态保存失败，请刷新后重试");
    } finally {
      if (!controller.signal.aborted && activeRef.current) setSaving(false);
    }
  }

  const subjects = [...new Set(exams.map((item) => item.subject).filter((value): value is string => Boolean(value)))];
  const knowledgePoints = data?.availableKnowledgePoints ?? [];

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="ghost" size="sm" onClick={onBack} className="gap-1.5"><ArrowLeft size={16} />返回成绩</Button>
          <div className="min-w-0">
            <h2 className="m-0 truncate text-lg font-semibold text-foreground">我的错题本</h2>
            <p className="m-0 text-xs text-muted-foreground">只收录本人已公布考试的有效逐题失分</p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="sr-only" htmlFor="mistake-exam-filter">筛选考试</label>
          <select
            id="mistake-exam-filter"
            value={examId}
            onChange={(event) => { resetSelection(); setExamId(event.target.value); }}
            className="h-9 min-w-0 max-w-full rounded-md border border-border-subtle bg-card px-2 text-sm text-foreground"
          >
            <option value="all">全部考试</option>
            {exams.map((item) => <option key={item.exam_id} value={item.exam_id}>{item.exam_name}</option>)}
          </select>
          <label className="sr-only" htmlFor="mistake-subject-filter">筛选学科</label>
          <select
            id="mistake-subject-filter"
            value={subject}
            onChange={(event) => { resetSelection(); setSubject(event.target.value); }}
            className="h-9 min-w-0 max-w-full rounded-md border border-border-subtle bg-card px-2 text-sm text-foreground"
          >
            <option value="all">全部学科</option>
            {subjects.map((item) => <option key={item} value={item}>{item}</option>)}
          </select>
          <label className="sr-only" htmlFor="mistake-type-filter">筛选题型</label>
          <select
            id="mistake-type-filter"
            value={scoreType}
            onChange={(event) => { resetSelection(); setScoreType(event.target.value); }}
            className="h-9 min-w-0 max-w-full rounded-md border border-border-subtle bg-card px-2 text-sm text-foreground"
          >
            <option value="all">全部题型</option>
            <option value="objective">客观题</option>
            <option value="subjective">主观题</option>
          </select>
          <label className="sr-only" htmlFor="mistake-knowledge-filter">筛选知识点</label>
          <select
            id="mistake-knowledge-filter"
            value={knowledgePoint}
            onChange={(event) => { resetSelection(); setKnowledgePoint(event.target.value); }}
            className="h-9 min-w-0 max-w-full rounded-md border border-border-subtle bg-card px-2 text-sm text-foreground"
          >
            <option value="">全部知识点</option>
            {knowledgePoint && !knowledgePoints.includes(knowledgePoint) && <option value={knowledgePoint}>{knowledgePoint}</option>}
            {knowledgePoints.map(point => <option key={point} value={point}>{point}</option>)}
          </select>
        </div>
      </div>

      {error && <div role="alert" className="rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">{error}</div>}

      <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
        <Card><CardContent className="p-3"><span className="text-xs text-muted-foreground">已确认失分题</span><strong className="mt-1 block text-xl tabular-nums">{data?.summary.confirmedCount ?? "—"}</strong></CardContent></Card>
        <Card><CardContent className="p-3"><span className="text-xs text-muted-foreground">待阅卷确认</span><strong className="mt-1 block text-xl tabular-nums">{data?.summary.pendingCount ?? "—"}</strong></CardContent></Card>
        <Card><CardContent className="p-3"><span className="text-xs text-muted-foreground">待复习</span><strong className="mt-1 block text-xl tabular-nums">{data?.summary.reviewCount ?? "—"}</strong></CardContent></Card>
        <Card><CardContent className="p-3"><span className="text-xs text-muted-foreground">已确认失分</span><strong className="mt-1 block text-xl tabular-nums">{data?.summary.lostPoints ?? "—"} 分</strong></CardContent></Card>
      </div>

      {(status === "review" || status === "all") && (data?.examsWithoutQuestionDetails.length ?? 0) > 0 && (
        <div className="rounded-md border border-warning-border bg-warning-soft px-3 py-2.5 text-sm text-warning-foreground">
          <strong>这些考试还没有逐题成绩</strong>
          <p className="mb-1 mt-1">目前只能查看总分，无法判断具体失分题；系统不会把缺少的逐题记录补成零分。</p>
          <ul className="m-0 list-disc pl-5">
            {data!.examsWithoutQuestionDetails.map((exam) => (
              <li key={exam.examId}>{exam.examName}{exam.subject ? ` · ${exam.subject}` : ""}</li>
            ))}
          </ul>
        </div>
      )}

      <div className="flex flex-wrap gap-2" role="group" aria-label="筛选复习状态">
        {(["review", "corrected", "mastered", "pending", "all"] as const).map((value) => (
          <Button key={value} variant={status === value ? "primary" : "outline"} size="sm" onClick={() => { resetSelection(); setStatus(value); }}>
            {STATUS_LABELS[value]}
          </Button>
        ))}
      </div>

      {detailLoading ? (
        <p role="status" className="text-sm text-muted-foreground">正在核对题目记录…</p>
      ) : detail ? (
        <Card>
          <CardHeader>
            <div className="flex min-w-0 flex-col gap-1">
              <CardTitle>{detail.examName} · 第 {detail.questionNumber} 题</CardTitle>
              <CardDescription>{detail.subject ?? "综合"} · {scoreTypeLabel(detail.scoreType)} · 得分 {detail.score}/{detail.maxScore}，失 {detail.maxScore - detail.score} 分</CardDescription>
            </div>
            <Button variant="ghost" size="sm" onClick={closeDetail} className="gap-1.5"><ArrowLeft size={14} />返回清单</Button>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="rounded-md border border-accent-border bg-accent px-3 py-2.5 text-sm text-secondary-foreground">
              请先独立重做，再按掌握情况更新复习状态。此处自评不会修改考试成绩。
            </div>
            {renderStudy ? renderStudy({
              itemKey: detail.itemKey,
              version: detail.version,
              examId: detail.examId,
              questionNumber: detail.questionNumber,
              active,
              onRefresh: () => void load(),
            }) : (
              <div className="rounded-md border border-border-subtle bg-secondary px-3 py-3 text-sm text-muted-foreground">
                题目材料由考试原卷入口提供；如果学校未开放原卷，仍可记录复习状态。
              </div>
            )}
            <div className="flex flex-wrap items-center gap-2 border-t border-border-subtle pt-3">
              <span className="mr-auto text-sm text-muted-foreground">当前状态：{PROGRESS_LABELS[detail.progress]}</span>
              {detail.paperVisible && (
                <Button variant="outline" size="sm" onClick={() => onOpenPaper(detail.examId)} className="gap-1.5">
                  <BookOpen size={15} />查看原卷与答案
                </Button>
              )}
              <Button variant="outline" size="sm" disabled={saving || detail.progress === "review"} onClick={() => void saveProgress("review")} className="gap-1.5">
                <RotateCcw size={14} />待复习
              </Button>
              <Button variant="outline" size="sm" disabled={saving || detail.progress === "corrected"} onClick={() => void saveProgress("corrected")} className="gap-1.5">
                <Check size={14} />已订正
              </Button>
              <Button variant="primary" size="sm" disabled={saving || detail.progress === "mastered"} onClick={() => void saveProgress("mastered")} className="gap-1.5">
                <Sparkles size={14} />已掌握
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : busy ? (
        <p className="text-sm text-muted-foreground">正在加载错题清单…</p>
      ) : !data || data.items.length === 0 ? (
        <EmptyState
          icon={<BookOpen />}
          title={
            status === "pending"
              ? "当前没有待确认题目"
              : status === "review"
                ? "暂时没有待复习题目"
              : scoreType !== "all" || knowledgePoint
                ? "没有符合条件的错题"
              : (data?.examsWithoutQuestionDetails.length ?? 0) > 0
                  ? "这些考试暂无逐题明细"
                  : "没有符合条件的错题"
          }
          description={
            (data?.examsWithoutQuestionDetails.length ?? 0) > 0
              ? "逐题成绩到达后，错题本会按实际分数更新。"
              : "清单只根据已经公布的逐题成绩更新。"
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          {data.items.map((item, index) => (
            <Card key={item.itemKey ?? `${item.examId}-${item.scoreType}-${item.questionNumber}-${index}`} interactive={item.status === "confirmed"}>
              <CardContent className="flex items-center gap-3 p-3">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <strong className="text-sm text-foreground">{item.examName} · 第 {item.questionNumber} 题</strong>
                    <Badge tone={item.status === "pending" ? "warning" : item.progress === "mastered" ? "success" : "neutral"}>
                      {item.status === "pending" ? "待确认" : PROGRESS_LABELS[item.progress]}
                    </Badge>
                  </div>
                  <p className="mb-0 mt-1 text-xs text-muted-foreground">
                    {item.subject ?? "综合"} · {scoreTypeLabel(item.scoreType)} · {item.status === "pending" ? "阅卷待确认，暂不计算失分" : `${item.score}/${item.maxScore} 分 · 失 ${item.lostPoints} 分`}
                  </p>
                  {(item.knowledgePoints?.length ?? 0) > 0 && (
                    <p className="mb-0 mt-1 text-xs text-muted-foreground">
                      当前卡片知识点标注 · {item.knowledgePoints!.join("、")}
                    </p>
                  )}
                </div>
                {item.status === "confirmed" && (
                  <Button variant="outline" size="sm" onClick={() => void openDetail(item)}>复习</Button>
                )}
              </CardContent>
            </Card>
          ))}
        </div>
      )}
      {!detail && !detailLoading && data && data.pageCount > 1 && (
        <nav aria-label="错题分页" className="flex flex-wrap items-center justify-center gap-3">
          <Button size="sm" variant="outline" disabled={busy || page <= 1} onClick={() => setPage(current => current - 1)}>上一页</Button>
          <span className="text-sm text-muted-foreground">第 {data.page} / {data.pageCount} 页，共 {data.total} 题</span>
          <Button size="sm" variant="outline" disabled={busy || page >= data.pageCount} onClick={() => setPage(current => current + 1)}>下一页</Button>
        </nav>
      )}
    </div>
  );
}
