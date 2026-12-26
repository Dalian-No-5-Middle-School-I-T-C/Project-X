import { useState } from "react";
import { BrainCircuit } from "lucide-react";
import { fetchJson } from "../auth/api";
import { Button, Checkbox } from "./ui/v2";
import { KnowledgeTagList } from "./KnowledgeTagList";

type KnowledgeQuestion = { question_number: number; points: string[] };
type QuestionTextCandidate = { questionNumber: number; text: string };

/** Teacher confirmation and selective save for knowledge analysis from card editing. */
export function KnowledgeAnalysisInline({ cardId, onDone }: {
  cardId: string;
  onDone: (points: KnowledgeQuestion[]) => void;
}) {
  const [questionRange, setQuestionRange] = useState<"all" | "custom">("all");
  const [customRange, setCustomRange] = useState("");
  const [extraNotes, setExtraNotes] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [candidates, setCandidates] = useState<QuestionTextCandidate[]>([]);
  const [candidateVersion, setCandidateVersion] = useState<string | null>(null);
  const [checkedCandidates, setCheckedCandidates] = useState<Set<number>>(new Set());
  const [missingQuestions, setMissingQuestions] = useState<number[]>([]);
  const [manualQuestionNumber, setManualQuestionNumber] = useState("");
  const [manualQuestionText, setManualQuestionText] = useState("");
  const [suggestions, setSuggestions] = useState<KnowledgeQuestion[]>([]);
  const [checkedSuggestions, setCheckedSuggestions] = useState<Set<number>>(new Set());
  const [analysisVersion, setAnalysisVersion] = useState<string | null>(null);
  const [existing, setExisting] = useState<KnowledgeQuestion[]>([]);

  const range = questionRange === "all" ? "全部" : customRange.trim();
  const resetAnalysis = () => {
    setCandidates([]);
    setCandidateVersion(null);
    setCheckedCandidates(new Set());
    setSuggestions([]);
    setCheckedSuggestions(new Set());
    setAnalysisVersion(null);
    setMissingQuestions([]);
    setError(null);
  };

  const toggle = (current: Set<number>, number: number, checked: boolean) => {
    const next = new Set(current);
    if (checked) next.add(number); else next.delete(number);
    return next;
  };

  const handleAnalyze = async () => {
    setAnalyzing(true);
    setError(null);
    if (!range) { setError("请输入明确的题号范围"); setAnalyzing(false); return; }
    try {
      const confirming = questionRange === "custom" && candidateVersion !== null;
      if (confirming && checkedCandidates.size === 0) {
        setError("请至少勾选一道教师确认题干");
        return;
      }
      const confirmedQuestionText = confirming
        ? Object.fromEntries(candidates
          .filter((candidate) => checkedCandidates.has(candidate.questionNumber))
          .map((candidate) => [String(candidate.questionNumber), candidate.text]))
        : undefined;
      const res = await fetchJson<{
        needsConfirmation?: boolean;
        version?: string;
        questionTextCandidates?: QuestionTextCandidate[];
        missingQuestions?: number[];
        knowledgePoints?: Array<{ questionNumber?: number; question_number?: number; points?: string[] }>;
        existingPoints?: Array<{ question_number: number; points: string[] }>;
      }>(`/api/cards/${cardId}/knowledge-points/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          questionRange: range,
          extraNotes: extraNotes.trim(),
          ...(confirming ? { version: candidateVersion, confirmedQuestionText } : {}),
        }),
      });
      if (res.needsConfirmation) {
        setCandidates(res.questionTextCandidates ?? []);
        setCandidateVersion(res.version ?? null);
        setCheckedCandidates(new Set());
        setMissingQuestions(res.missingQuestions ?? []);
        setSuggestions([]);
        setAnalysisVersion(null);
        return;
      }
      const points = (res.knowledgePoints ?? []).flatMap((item) => {
        const rawNumber = item.question_number ?? item.questionNumber;
        const number = typeof rawNumber === "number" ? rawNumber : Number(rawNumber);
        const cleaned = Array.isArray(item.points)
          ? item.points.filter((point): point is string => typeof point === "string" && point.trim() !== "").map((point) => point.trim())
          : [];
        return Number.isFinite(number) && number > 0 && cleaned.length
          ? [{ question_number: number, points: cleaned }]
          : [];
      });
      const prior = (res.existingPoints ?? []).map((point) => ({
        question_number: point.question_number,
        points: point.points,
      }));
      setSuggestions(points);
      const previouslyAnnotated = new Set(prior.map((point) => point.question_number));
      setCheckedSuggestions(new Set(points
        .filter((point) => !previouslyAnnotated.has(point.question_number))
        .map((point) => point.question_number)));
      setAnalysisVersion(res.version ?? null);
      setExisting(prior);
      setCandidates([]);
      setCandidateVersion(null);
      setMissingQuestions(res.missingQuestions ?? []);
      if (points.length === 0) setError("没有得到可确认的知识点，请检查原卷题干或调整范围后重试");
    } catch (e: any) {
      if (e?.status === 409) resetAnalysis();
      setError(e?.message || "AI 服务暂时不可用，请检查配置后重试");
    } finally {
      setAnalyzing(false);
    }
  };

  const handleSave = async () => {
    if (!analysisVersion || checkedSuggestions.size === 0) {
      setError("请至少勾选一题知识点后保存");
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const selected = suggestions.filter((item) => checkedSuggestions.has(item.question_number));
      await fetchJson(`/api/cards/${cardId}/knowledge-points`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          version: analysisVersion,
          confirmedQuestions: selected.map((item) => item.question_number),
          points: selected.flatMap((item) => item.points.map((point) => ({
            question_number: item.question_number,
            point_text: point,
          }))),
        }),
      });
      const saved = await fetchJson<{ points: KnowledgeQuestion[] }>(`/api/cards/${cardId}/knowledge-points`);
      onDone(saved.points ?? []);
      setSuggestions([]);
      setAnalysisVersion(null);
    } catch (e: any) {
      if (e?.status === 409) resetAnalysis();
      setError(e?.message || "知识点保存失败，请重试");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-col gap-2">
      <h4 className="text-sm font-semibold">题目范围 *</h4>
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name="kpRangeInline" disabled={analyzing || saving} checked={questionRange === "all"} onChange={() => {
          setQuestionRange("all"); resetAnalysis();
        }} />
        全部题目
      </label>
      <label className="flex items-center gap-2 text-sm">
        <input type="radio" name="kpRangeInline" disabled={analyzing || saving} checked={questionRange === "custom"} onChange={() => {
          setQuestionRange("custom"); resetAnalysis();
        }} />
        自定义范围
      </label>
      {questionRange === "custom" && (
        <input type="text" className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
          placeholder="请用明确题号，如：1-5、7、13.1" disabled={analyzing || saving} value={customRange} onChange={(e) => {
            setCustomRange(e.target.value); resetAnalysis();
          }} />
      )}
      <textarea className="w-full rounded-md border border-border bg-background px-3 py-2 text-sm text-foreground outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
        placeholder="特别描述（可选）" value={extraNotes} onChange={(e) => setExtraNotes(e.target.value)} rows={2} />
      {missingQuestions.length > 0 && <p className="text-sm text-muted-foreground">未识别到题干或未确认题号：{missingQuestions.join("、")}</p>}
      {candidates.length > 0 && (
        <section className="flex flex-col gap-2 rounded-md border border-border p-3">
          <h4 className="m-0 text-sm font-semibold">核对题干后勾选要分析的题目</h4>
          {candidates.map((candidate) => (
            <label key={candidate.questionNumber} className="flex flex-col gap-1 text-sm">
              <span className="flex items-center gap-2">
                <Checkbox checked={checkedCandidates.has(candidate.questionNumber)}
                  onCheckedChange={(checked) => setCheckedCandidates((current) =>
                    toggle(current, candidate.questionNumber, checked === true))} />
                第 {candidate.questionNumber} 题
              </span>
              <textarea aria-label={`第${candidate.questionNumber}题题干`} className="min-h-20 w-full rounded-md border border-border bg-background px-3 py-2"
                value={candidate.text} onChange={(event) => setCandidates((current) => current.map((item) =>
                  item.questionNumber === candidate.questionNumber ? { ...item, text: event.target.value } : item))} />
            </label>
          ))}
        </section>
      )}
      {questionRange === "custom" && candidateVersion && (
        <section className="flex flex-col gap-2 rounded-md border border-border p-3">
          <h4 className="m-0 text-sm font-semibold">补充教师确认题干</h4>
          <div className="flex gap-2">
            <input aria-label="补充题号" type="number" min="0" step="0.1"
              className="w-28 rounded-md border border-border bg-background px-3 py-2 text-sm"
              placeholder="题号" value={manualQuestionNumber}
              onChange={(event) => setManualQuestionNumber(event.target.value)} />
            <Button type="button" variant="outline" onClick={() => {
              const number = Number(manualQuestionNumber);
              if (!Number.isFinite(number) || number <= 0 || !manualQuestionText.trim()) return;
              setCandidates((current) => current.some((item) => item.questionNumber === number)
                ? current.map((item) => item.questionNumber === number ? { ...item, text: manualQuestionText.trim() } : item)
                : [...current, { questionNumber: number, text: manualQuestionText.trim() }].sort((a, b) => a.questionNumber - b.questionNumber));
              setCheckedCandidates((current) => toggle(current, number, true));
              setManualQuestionNumber("");
              setManualQuestionText("");
            }}>添加并确认</Button>
          </div>
          <textarea aria-label="补充题干" className="min-h-20 w-full rounded-md border border-border bg-background px-3 py-2"
            placeholder="粘贴或输入该题完整题干" value={manualQuestionText}
            onChange={(event) => setManualQuestionText(event.target.value)} />
        </section>
      )}
      {existing.length > 0 && (
        <section>
          <p className="text-xs text-muted-foreground">勾选已有标注题目的新结果后，保存时会替换该题知识点。</p>
          <KnowledgeTagList questions={existing} onChange={() => {}} editable={false} />
        </section>
      )}
      {suggestions.length > 0 && (
        <section className="flex flex-col gap-2">
          <h4 className="m-0 text-sm font-semibold">确认要保存的分析结果</h4>
          {suggestions.map((suggestion) => (
            <label key={suggestion.question_number} className="flex items-start gap-2 text-sm">
              <Checkbox checked={checkedSuggestions.has(suggestion.question_number)}
                onCheckedChange={(checked) => setCheckedSuggestions((current) =>
                  toggle(current, suggestion.question_number, checked === true))} />
              <span>
                第 {suggestion.question_number} 题：{suggestion.points.join("、")}
                {existing.some((item) => item.question_number === suggestion.question_number) && (
                  <span className="block text-xs text-muted-foreground">已有标注：{existing.find((item) => item.question_number === suggestion.question_number)?.points.join("、")}；勾选后才会替换</span>
                )}
              </span>
            </label>
          ))}
          <KnowledgeTagList questions={suggestions} onChange={setSuggestions} editable />
        </section>
      )}
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button variant="primary" type="button" onClick={analysisVersion ? handleSave : handleAnalyze} disabled={analyzing || saving}
        icon={<BrainCircuit size={16} />}>
        {analyzing ? "分析中..." : saving ? "保存中..." : analysisVersion ? "保存已勾选知识点" : candidates.length > 0 ? "确认题干并分析" : questionRange === "custom" ? "查看题目候选" : "开始分析"}
      </Button>
      {analyzing && <p className="mt-1 text-xs text-muted-foreground">正在调用 AI 分析，约需 10-30 秒...</p>}
    </div>
  );
}
