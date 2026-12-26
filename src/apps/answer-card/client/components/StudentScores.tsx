import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeft, BarChart3, BrainCircuit, CalendarRange, ChevronDown, FileText, LineChart, Radar, RefreshCw, Shield, Sparkles, TrendingUp } from "lucide-react";
import { fetchJson } from "../auth/api";
import type { StudentExamScore, StudentQuestionScore } from "../auth/types";
import type { StudentTrendPoint, AiAnalysisResponse } from "../../../../shared/types";
import { GradeLadder } from "./GradeLadder";
import { StudentTrendChart } from "./StudentTrendChart";
import { StudentSubjectRadar } from "./StudentSubjectRadar";
import { StudentAiPanel } from "./StudentAiPanel";
import { StudentSemesterComparison } from "./StudentSemesterComparison";
import { StudentExamPaper } from "./StudentExamPaper";
import { Button, Badge, Card, CardContent, CardDescription, CardHeader, CardTitle, EmptyState, Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Tabs, TabsContent, TabsList, TabsTrigger } from "./ui/v2";

interface ScoresResponse {
  studentId: number;
  name: string;
  scores: StudentExamScore[];
}

interface ExamDetailResponse {
  examId: number;
  questions: StudentQuestionScore[];
}

type TabId = "trend" | "subjects" | "semester" | "ai" | "ladder";

const TABS: { id: TabId; label: string; icon: React.ReactNode }[] = [
  { id: "trend", label: "趋势分析", icon: <LineChart size={16} /> },
  { id: "subjects", label: "学科对比", icon: <Radar size={16} /> },
  { id: "semester", label: "学期对比", icon: <CalendarRange size={16} /> },
  { id: "ai", label: "AI 分析", icon: <Sparkles size={16} /> },
  { id: "ladder", label: "成绩天梯", icon: <TrendingUp size={16} /> },
];

function fmtDate(iso: string): string {
  try {
    return new Date(iso).toLocaleDateString("zh-CN");
  } catch {
    return iso;
  }
}

export function StudentScores() {
  const [screen, setScreen] = useState<"list" | "detail" | "paper">("list");
  const [paperFrom, setPaperFrom] = useState<"list" | "detail">("list");
  const [activeTab, setActiveTab] = useState<TabId>("trend");
  const [data, setData] = useState<ScoresResponse | null>(null);
  const [expandedExamId, setExpandedExamId] = useState<number | null>(null);
  const [selectedExamId, setSelectedExamId] = useState<number | null>(null);
  const [examDetails, setExamDetails] = useState<Record<number, StudentQuestionScore[]>>({});
  const [trends, setTrends] = useState<StudentTrendPoint[]>([]);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");
  const [trendError, setTrendError] = useState("");
  const [aiProviderId, setAiProviderId] = useState(0);
  const [aiModel, setAiModel] = useState("");
  const [aiResults, setAiResults] = useState<Record<number, AiAnalysisResponse>>({});
  const scoreRequest = useRef(0);
  const scoreAbort = useRef<AbortController | null>(null);
  const detailRequest = useRef(0);
  const detailAbort = useRef<AbortController | null>(null);
  const sortedExams = data
    ? [...data.scores].sort((a, b) => String(b.graded_at).localeCompare(String(a.graded_at)))
    : [];

  const loadScores = useCallback(async (mode: "initial" | "silent" = "silent") => {
    const request = ++scoreRequest.current;
    scoreAbort.current?.abort();
    const controller = new AbortController();
    scoreAbort.current = controller;
    if (mode === "initial") setBusy(true);
    else setRefreshing(true);
    setError("");
    try {
      const scoreResult = await fetchJson<ScoresResponse>("/api/scores/me", { signal: controller.signal });
      if (request !== scoreRequest.current) return;
      setData(scoreResult);
      const validExamIds = new Set(scoreResult.scores.map((exam) => exam.exam_id));
      detailRequest.current += 1;
      detailAbort.current?.abort();
      setExamDetails({});
      setAiResults((previous) => Object.fromEntries(
        Object.entries(previous).filter(([id]) => validExamIds.has(Number(id))),
      ));
      setExpandedExamId((previous) => previous !== null && validExamIds.has(previous) ? previous : null);
    } catch (err) {
      if (request !== scoreRequest.current) return;
      setError(err instanceof Error ? err.message : "加载成绩失败");
      if (mode === "initial") setData(null);
    }

    try {
      const trendResult = await fetchJson<StudentTrendPoint[]>("/api/scores/me/trends", { signal: controller.signal });
      if (request !== scoreRequest.current) return;
      setTrends(Array.isArray(trendResult) ? trendResult : []);
      setTrendError("");
    } catch (err) {
      if (request !== scoreRequest.current) return;
      if (mode === "initial") setTrends([]);
      setTrendError(err instanceof Error ? err.message : "趋势数据加载失败");
    } finally {
      if (request === scoreRequest.current) {
        setBusy(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadScores("initial");
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void loadScores("silent");
    };
    const refreshOnFocus = () => void loadScores("silent");
    document.addEventListener("visibilitychange", refreshWhenVisible);
    window.addEventListener("focus", refreshOnFocus);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void loadScores("silent");
    }, 30_000);
    return () => {
      scoreRequest.current += 1;
      scoreAbort.current?.abort();
      detailRequest.current += 1;
      detailAbort.current?.abort();
      document.removeEventListener("visibilitychange", refreshWhenVisible);
      window.removeEventListener("focus", refreshOnFocus);
      window.clearInterval(timer);
    };
  }, [loadScores]);

  function toggleExamDetail(examId: number) {
    if (expandedExamId === examId) {
      setExpandedExamId(null);
      return;
    }
    setExpandedExamId(examId);
  }

  useEffect(() => {
    if (expandedExamId === null || !data?.scores.some(exam => exam.exam_id === expandedExamId)) return;
    void loadDetail(expandedExamId);
    return () => {
      detailRequest.current += 1;
      detailAbort.current?.abort();
    };
  }, [expandedExamId, data]);

  async function loadDetail(examId: number) {
    const request = ++detailRequest.current;
    detailAbort.current?.abort();
    const controller = new AbortController();
    detailAbort.current = controller;
    try {
      const detail = await fetchJson<ExamDetailResponse>(`/api/scores/me/exams/${examId}`, { signal: controller.signal });
      if (request === detailRequest.current) setExamDetails((prev) => ({ ...prev, [examId]: detail.questions }));
    } catch (err) {
      if (request === detailRequest.current) setError(err instanceof Error ? err.message : "加载明细失败");
    }
  }

  const enterDetail = (id: number) => {
    setSelectedExamId(id);
    setExpandedExamId(null);
    setScreen("detail");
  };
  const backToList = () => setScreen("list");

  /** v54: 原卷/答案入口只在后端 paper_visible=1 时出现，前端不再自行判断公布状态 */
  const openPaper = (examId: number, from: "list" | "detail") => {
    setSelectedExamId(examId);
    setExpandedExamId(null);
    setPaperFrom(from);
    setScreen("paper");
  };
  const backFromPaper = () => setScreen(paperFrom === "detail" ? "detail" : "list");

  // ── 列表页：考试卡片画廊（第一级）──
  if (screen === "list") {
    return (
      <div className="flex flex-col gap-5">
        <div className="flex items-center justify-between rounded-lg border border-border-subtle bg-card px-4 py-3 text-xs text-muted-foreground">
          <span className="inline-flex items-center gap-2"><Shield size={14} />仅展示本人成绩</span>
          <Button variant="ghost" size="sm" onClick={() => void loadScores(data ? "silent" : "initial")} disabled={busy || refreshing}>
            <RefreshCw size={16} />{refreshing ? "刷新中…" : "刷新"}
          </Button>
        </div>
        {error && <div className="rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">{error}</div>}
        {trendError && <div className="rounded-md border border-warning-border bg-warning-soft px-3 py-2 text-sm text-warning-foreground">趋势数据暂时不可用：{trendError}</div>}

        {!data ? (
          busy ? <p className="text-sm text-muted-foreground">加载中…</p> : null
        ) : data.scores.length === 0 ? (
          <EmptyState icon={<BarChart3 />} title="暂无成绩记录" description="考试阅卷落库后，可在此查看各场考试得分与逐题明细。" />
        ) : (
          <>
            <div className="grid w-full grid-cols-[repeat(auto-fill,minmax(248px,1fr))] items-stretch gap-4">
              {sortedExams.map((exam) => {
                // 满分来自后端 full_score（答题卡分值投影 / 逐题满分合计）。
                // 不再用「实际得分」推断，也不硬编码 100 —— 未知时按 null 处理。
                const full = exam.full_score != null && exam.full_score > 0 ? exam.full_score : null;
                const rate = full != null ? Math.round((exam.total_score / full) * 100) : null;
                return (
                  <Card
                    key={exam.exam_id}
                    interactive
                    className="flex h-[150px] cursor-pointer flex-col justify-between overflow-hidden p-4"
                    onClick={() => enterDetail(exam.exam_id)}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <CardTitle className="truncate text-base" title={exam.exam_name}>{exam.exam_name}</CardTitle>
                        <CardDescription className="mt-0.5 truncate text-xs">{exam.subject ?? "综合"} · {fmtDate(exam.graded_at)}</CardDescription>
                      </div>
                      {rate != null && <Badge tone={rate >= 85 ? "success" : rate >= 60 ? "neutral" : "danger"} dot>{rate >= 85 ? "优势" : rate >= 60 ? "稳定" : "待提升"}</Badge>}
                    </div>
                    <div className="flex items-end justify-between gap-2">
                      <div className="flex items-baseline gap-1">
                        <strong className="text-3xl font-bold tabular-nums text-foreground">{exam.total_score}</strong>
                        <span className="text-sm text-muted-foreground">{full != null ? `/ ${full}` : "/ 未设置满分"}</span>
                      </div>
                      {exam.paper_visible === 1 && (
                        <Button
                          variant="outline"
                          size="sm"
                          className="gap-1"
                          onClick={(event) => { event.stopPropagation(); openPaper(exam.exam_id, "list"); }}
                        >
                          <FileText size={14} />查看原卷
                        </Button>
                      )}
                    </div>
                  </Card>
                );
              })}
            </div>

            <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as TabId)} className="flex flex-col gap-4">
              <TabsList>
                {TABS.map((tab) => (
                  <TabsTrigger key={tab.id} value={tab.id}>{tab.icon}{tab.label}</TabsTrigger>
                ))}
              </TabsList>
              <TabsContent value="trend"><StudentTrendChart trends={trends} /></TabsContent>
              <TabsContent value="subjects"><StudentSubjectRadar /></TabsContent>
              <TabsContent value="semester"><StudentSemesterComparison /></TabsContent>
              <TabsContent value="ai">
                <StudentAiPanel
                  exams={sortedExams}
                  providerId={aiProviderId}
                  model={aiModel}
                  onSelectionChange={(providerId, model) => { setAiProviderId(providerId); setAiModel(model); }}
                />
              </TabsContent>
              <TabsContent value="ladder"><GradeLadder /></TabsContent>
            </Tabs>
          </>
        )}
      </div>
    );
  }

  // ── 原卷页：原卷图片 + 逐题正确答案（第三级，列表或详情均可进入）──
  if (screen === "paper" && selectedExamId !== null) {
    const paperExam = data?.scores.find((s) => s.exam_id === selectedExamId);
    return (
      <StudentExamPaper
        examId={selectedExamId}
        examName={paperExam?.exam_name ?? ""}
        onBack={backFromPaper}
      />
    );
  }

  // ── 详情页：单场考试逐科/逐题（第二级）──
  const selectedExam = data?.scores.find((s) => s.exam_id === selectedExamId);
  if (!selectedExam) {
    return (
      <div className="flex flex-col gap-5">
        <Button variant="ghost" size="sm" onClick={backToList} className="self-start gap-1.5"><ArrowLeft size={16} />返回考试列表</Button>
        <EmptyState icon={<BarChart3 />} title="未找到该场考试" description="请返回列表重新选择。" action={<Button variant="primary" size="sm" onClick={backToList}>返回列表</Button>} />
      </div>
    );
  }
  // 满分以后端 full_score 为准；未知时不虚构（不回落 100），得分率也标为未知
  const full = selectedExam.full_score != null && selectedExam.full_score > 0 ? selectedExam.full_score : null;
  const scoreRate = full != null ? selectedExam.total_score / full : null;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between rounded-lg border border-border-subtle bg-card px-4 py-3">
        <Button variant="ghost" size="sm" onClick={backToList} className="gap-1.5"><ArrowLeft size={16} />返回考试列表</Button>
        <div className="flex items-center gap-2">
          {selectedExam.paper_visible === 1 && (
            <Button variant="outline" size="sm" onClick={() => openPaper(selectedExam.exam_id, "detail")} className="gap-1.5">
              <FileText size={16} />查看答案解析
            </Button>
          )}
          <Badge tone="neutral" dot>仅本人</Badge>
        </div>
      </div>
      {error && <div className="rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">{error}</div>}

      <Card>
        <CardHeader>
          <div><CardTitle>{selectedExam.exam_name} · 逐科成绩</CardTitle><p className="mt-1 text-sm text-muted-foreground">该场考试的得分与逐题明细</p></div>
          {scoreRate != null && <Badge tone={scoreRate >= 0.85 ? "success" : scoreRate >= 0.6 ? "neutral" : "danger"} dot>{scoreRate >= 0.85 ? "优势" : scoreRate >= 0.6 ? "稳定" : "待提升"}</Badge>}
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader><TableRow><TableHead>科目</TableHead><TableHead numeric>得分</TableHead><TableHead numeric>满分</TableHead><TableHead numeric>得分率</TableHead><TableHead>评价</TableHead><TableHead numeric>明细</TableHead></TableRow></TableHeader>
            <TableBody>
              <TableRow clickable onClick={() => void toggleExamDetail(selectedExam.exam_id)}>
                <TableCell>{selectedExam.subject || "综合"}</TableCell>
                <TableCell numeric><span className="tabular-nums">{selectedExam.total_score}</span></TableCell>
                <TableCell numeric><span className="tabular-nums">{full ?? "未知"}</span></TableCell>
                <TableCell numeric><span className="tabular-nums">{scoreRate != null ? `${Math.round(scoreRate * 100)}%` : "—"}</span></TableCell>
                <TableCell>{scoreRate != null ? <Badge tone={scoreRate >= 0.85 ? "success" : scoreRate >= 0.6 ? "neutral" : "danger"} dot>{scoreRate >= 0.85 ? "优势" : scoreRate >= 0.6 ? "稳定" : "待提升"}</Badge> : <span className="text-xs text-muted-foreground">未设置满分</span>}</TableCell>
                <TableCell numeric><ChevronDown size={16} className={expandedExamId === selectedExam.exam_id ? "rotate-180" : ""} /></TableCell>
              </TableRow>
            </TableBody>
          </Table>
          {expandedExamId === selectedExam.exam_id && examDetails[selectedExam.exam_id] && (
            <div className="mt-4 rounded-md border border-border-subtle bg-secondary p-3">
              <Table>
                <TableHeader><TableRow><TableHead>题号</TableHead><TableHead numeric>得分</TableHead><TableHead numeric>满分</TableHead><TableHead>类型</TableHead></TableRow></TableHeader>
                <TableBody>{examDetails[selectedExam.exam_id].map((q, i) => <TableRow key={`${q.question_id ?? q.question_number}_${i}`}><TableCell>{q.question_number ?? q.question_id ?? "—"}</TableCell><TableCell numeric>{q.score}</TableCell><TableCell numeric>{q.max_score}</TableCell><TableCell>{q.score_type}</TableCell></TableRow>)}</TableBody>
              </Table>
              <div className="mt-3">
                <AiAnalysisForExam
                  key={selectedExam.exam_id}
                  examId={selectedExam.exam_id}
                  providerId={aiProviderId}
                  model={aiModel}
                  result={aiResults[selectedExam.exam_id]}
                  onResult={(value) => setAiResults((previous) => ({ ...previous, [selectedExam.exam_id]: value }))}
                />
              </div>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

/** 内联的按考试 AI 分析组件 */
function AiAnalysisForExam({ examId, providerId, model, result, onResult }: {
  examId: number;
  providerId: number;
  model: string;
  result?: AiAnalysisResponse;
  onResult: (value: AiAnalysisResponse) => void;
}) {
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState(false);
  const request = useRef(0);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => {
    request.current += 1;
    abort.current?.abort();
  }, []);

  async function generate() {
    if (result && !expanded) {
      setExpanded(true);
      return;
    }
    if (generating) return;
    const seq = ++request.current;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setGenerating(true);
    setError("");
    try {
      const body: Record<string, unknown> = { model: model || undefined };
      if (providerId > 0) body.providerId = providerId;
      const value = await fetchJson<AiAnalysisResponse>(`/api/scores/me/exams/${examId}/ai-analysis`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (seq === request.current) {
        onResult(value);
        setExpanded(true);
      }
    } catch (err) {
      if (seq === request.current) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === request.current) setGenerating(false);
    }
  }

  return (
    <div className="flex flex-col gap-1">
      <Button
        variant="ghost"
        size="sm"
        type="button"
        onClick={() => void generate()}
        disabled={generating}
        loading={generating}
        icon={<BrainCircuit className="size-4" />}
        className="self-start"
      >
        {generating ? "分析中..." : result ? "AI 分析结果" : "AI 分析"}
      </Button>
      {error && <span className="text-xs text-destructive-fg">{error}</span>}
      {expanded && result && (
        <div className="flex flex-col gap-1 rounded-md border border-accent-border bg-accent px-3.5 py-2.5 text-xs leading-relaxed text-secondary-foreground">
          <p className="m-0"><strong className="font-semibold text-foreground">{result.report.overallJudgement}</strong></p>
          {result.report.weakPoints.length > 0 && (
            <div>
              <span className="font-medium text-foreground">薄弱点：</span>
              {result.report.weakPoints.join("；")}
            </div>
          )}
          {result.report.teachingSuggestions.length > 0 && (
            <div>
              <span className="font-medium text-foreground">建议：</span>
              {result.report.teachingSuggestions.join("；")}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
