import { useState, useEffect, useRef } from "react";
import { KnowledgeTagList } from "./KnowledgeTagList";
import { BrainCircuit } from "lucide-react";
import { authFetch, fetchJson, mediaUrl } from "../auth/api";
import {
  Button,
  ControlRow,
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  Checkbox,
  RadioGroup,
  RadioGroupItem,
  Textarea,
  UploadZone,
} from "./ui/v2";

interface Props {
  cardId: string;
  open: boolean;
  onClose: () => void;
  hasExistingPaper?: boolean;
  existingFilename?: string;
  onUploaded?: () => void;
}

interface KnowledgePointItem {
  question_number: number;
  points: string[];
}

interface PaperPage {
  pageIndex: number;
  filename: string;
}

type PaperInfo = { pages?: PaperPage[]; question_range?: string | null; extra_notes?: string | null };
type KnowledgePointResponse = { questionNumber?: number; question_number?: number; points: string[] };
type QuestionTextCandidate = { questionNumber: number; text: string };

function normalizeKnowledgePoints(items: KnowledgePointResponse[] | undefined): KnowledgePointItem[] {
  return (items ?? []).flatMap(item => {
    const number = item.question_number ?? item.questionNumber;
    return typeof number === "number" && Number.isFinite(number) && number > 0
      ? [{ question_number: number, points: item.points }]
      : [];
  });
}

export function PaperUploadPanel({ cardId, open, onClose, onUploaded }: Props) {
  const [pages, setPages] = useState<PaperPage[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [questionRange, setQuestionRange] = useState<"all" | "custom">("all");
  const [customRange, setCustomRange] = useState("");
  const [extraNotes, setExtraNotes] = useState("");
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [knowledgePoints, setKnowledgePoints] = useState<KnowledgePointItem[]>([]);
  const [existingKnowledgePoints, setExistingKnowledgePoints] = useState<KnowledgePointItem[]>([]);
  const [questionTextCandidates, setQuestionTextCandidates] = useState<QuestionTextCandidate[]>([]);
  const [candidateVersion, setCandidateVersion] = useState<string | null>(null);
  const [confirmedCandidateNumbers, setConfirmedCandidateNumbers] = useState<Set<number>>(new Set());
  const [analysisVersion, setAnalysisVersion] = useState<string | null>(null);
  const [confirmedKnowledgeNumbers, setConfirmedKnowledgeNumbers] = useState<Set<number>>(new Set());
  const [missingQuestions, setMissingQuestions] = useState<number[]>([]);
  const [manualQuestionNumber, setManualQuestionNumber] = useState("");
  const [manualQuestionText, setManualQuestionText] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const sessionRef = useRef(0);
  const analyzeAbortRef = useRef<AbortController | null>(null);

  const cardUrl = `/api/cards/${cardId}`;
  const resetAnalysis = () => {
    setKnowledgePoints([]);
    setQuestionTextCandidates([]);
    setCandidateVersion(null);
    setConfirmedCandidateNumbers(new Set());
    setAnalysisVersion(null);
    setConfirmedKnowledgeNumbers(new Set());
    setMissingQuestions([]);
    setManualQuestionNumber("");
    setManualQuestionText("");
    setAnalyzeError(null);
  };

  const toggleQuestion = (current: Set<number>, number: number, checked: boolean) => {
    const next = new Set(current);
    if (checked) next.add(number); else next.delete(number);
    return next;
  };

  async function loadPages(session: number) {
    const info = await fetchJson<PaperInfo>(`${cardUrl}/paper/info`);
    if (sessionRef.current === session) setPages(info.pages ?? []);
  }

  useEffect(() => {
    const session = ++sessionRef.current;
    analyzeAbortRef.current?.abort();
    analyzeAbortRef.current = null;
    setUploading(false);
    setAnalyzing(false);
    setSaving(false);
    if (!open) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setLoadError(null);
    setPages([]);
    setQuestionRange("all");
    setCustomRange("");
    setExtraNotes("");
    setUploadError(null);
    setAnalyzeError(null);
    setSaveError(null);
    setKnowledgePoints([]);
    setExistingKnowledgePoints([]);
    setQuestionTextCandidates([]);
    setCandidateVersion(null);
    setConfirmedCandidateNumbers(new Set());
    setAnalysisVersion(null);
    setConfirmedKnowledgeNumbers(new Set());
    setMissingQuestions([]);
    setManualQuestionNumber("");
    setManualQuestionText("");

    void Promise.all([
      fetchJson<PaperInfo>(`${cardUrl}/paper/info`, { signal }),
      fetchJson<{ points: KnowledgePointResponse[] }>(`${cardUrl}/knowledge-points`, { signal }),
    ]).then(([info, saved]) => {
      if (signal.aborted || sessionRef.current !== session) return;
      const range = info.question_range?.trim() ?? "";
      const custom = range !== "" && range !== "全部";
      setPages(info.pages ?? []);
      setQuestionRange(custom ? "custom" : "all");
      setCustomRange(custom ? range : "");
      setExtraNotes(info.extra_notes ?? "");
      setExistingKnowledgePoints(normalizeKnowledgePoints(saved.points));
    }).catch((error) => {
      if (!signal.aborted && sessionRef.current === session) {
        setLoadError(error instanceof Error ? error.message : "读取原卷信息失败");
      }
    }).finally(() => {
      if (!signal.aborted && sessionRef.current === session) setLoading(false);
    });
    return () => {
      sessionRef.current += 1;
      controller.abort();
      analyzeAbortRef.current?.abort();
      analyzeAbortRef.current = null;
    };
  }, [open, cardUrl, loadAttempt]);

  if (!open) return null;

  const handleFiles = async (files: File[]) => {
    if (files.length === 0 || loading || loadError) return;
    const session = sessionRef.current;
    setUploading(true);
    setUploadError(null);
    try {
      const formData = new FormData();
      for (const file of files) formData.append("files", file);

      const res = await authFetch(`/api/cards/${cardId}/paper`, {
        method: "POST",
        body: formData,
      });

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || err.message || "上传失败");
      }
      if (sessionRef.current !== session) return;
      await loadPages(session);
      if (sessionRef.current === session) onUploaded?.();
    } catch (err: any) {
      if (sessionRef.current === session) setUploadError(err.message || "上传失败");
    } finally {
      if (sessionRef.current === session) setUploading(false);
    }
  };

  const handleDeletePage = async (pageIndex: number) => {
    const session = sessionRef.current;
    try {
      await authFetch(`/api/cards/${cardId}/paper/page/${pageIndex}`, { method: "DELETE" });
      if (sessionRef.current === session) await loadPages(session);
    } catch { /* ignore */ }
  };

  const handleDelete = async () => {
    const session = sessionRef.current;
    try {
      await authFetch(`/api/cards/${cardId}/paper`, { method: "DELETE" });
      if (sessionRef.current === session) setPages([]);
    } catch {
      // ignore
    }
  };

  const handleAnalyze = async () => {
    if (analyzing || loading || loadError) return;
    const session = sessionRef.current;
    analyzeAbortRef.current?.abort();
    const controller = new AbortController();
    analyzeAbortRef.current = controller;
    setAnalyzing(true);
    setAnalyzeError(null);
    try {
      const range = questionRange === "all" ? "全部" : customRange.trim();
      if (!range) {
        setAnalyzeError("请输入题目范围");
        return;
      }

      const confirming = questionRange === "custom" && candidateVersion !== null;
      if (confirming && confirmedCandidateNumbers.size === 0) {
        setAnalyzeError("请至少勾选一道教师确认题干");
        return;
      }
      const confirmedQuestionText = confirming
        ? Object.fromEntries(questionTextCandidates
          .filter((candidate) => confirmedCandidateNumbers.has(candidate.questionNumber))
          .map((candidate) => [String(candidate.questionNumber), candidate.text]))
        : undefined;
      const res = await authFetch(`/api/cards/${cardId}/knowledge-points/analyze`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          questionRange: range,
          extraNotes: extraNotes.trim(),
          ...(confirming ? { version: candidateVersion, confirmedQuestionText } : {}),
        }),
      });

      if (!res.ok) {
        const err = await res.json();
        if (res.status === 409) resetAnalysis();
        throw new Error(err.message || err.error || "分析失败");
      }

      const data = await res.json();
      if (controller.signal.aborted || sessionRef.current !== session) return;

      if (data.needsConfirmation) {
        setQuestionTextCandidates(data.questionTextCandidates ?? []);
        setCandidateVersion(data.version ?? null);
        setConfirmedCandidateNumbers(new Set());
        setMissingQuestions(data.missingQuestions ?? []);
        setKnowledgePoints([]);
        setAnalysisVersion(null);
        return;
      }

      // Check if backend returned a placeholder (AI not fully implemented)
      if (data.message && data.knowledgePoints?.length === 0) {
        setAnalyzeError(data.message);
        return;
      }

      const suggestions = normalizeKnowledgePoints(data.knowledgePoints);
      setKnowledgePoints(suggestions);
      const existing = normalizeKnowledgePoints(data.existingPoints);
      setConfirmedKnowledgeNumbers(new Set(suggestions
        .filter((item) => !existing.some((old) => old.question_number === item.question_number))
        .map((item) => item.question_number)));
      setAnalysisVersion(data.version ?? null);
      setExistingKnowledgePoints(existing);
      setQuestionTextCandidates([]);
      setCandidateVersion(null);
      setMissingQuestions(data.missingQuestions ?? []);
    } catch (err: any) {
      if (!controller.signal.aborted && sessionRef.current === session) {
        setAnalyzeError(err.message || "分析失败");
      }
    } finally {
      if (analyzeAbortRef.current === controller) analyzeAbortRef.current = null;
      if (sessionRef.current === session) setAnalyzing(false);
    }
  };

  const handleSave = async () => {
    if (saving || loading || loadError) return;
    const session = sessionRef.current;
    const range = questionRange === "all" ? "全部" : customRange.trim();
    if (!range) { setSaveError("请填写自定义题目范围"); return; }
    setSaving(true);
    setSaveError(null);
    try {
      // Save question range + notes
      const infoRes = await authFetch(`/api/cards/${cardId}/paper/info`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ questionRange: range, extraNotes: extraNotes.trim() }),
      });
      if (!infoRes.ok) {
        const err = await infoRes.json().catch(() => ({} as { error?: string; message?: string }));
        throw new Error(err.error || err.message || "保存原卷信息失败");
      }

      // Save knowledge points
      const confirmedKnowledgePoints = knowledgePoints.filter((question) =>
        confirmedKnowledgeNumbers.has(question.question_number));
      if (confirmedKnowledgePoints.length > 0) {
        if (!analysisVersion) throw new Error("分析结果已过期，请重新分析并确认");
        const flatPoints = confirmedKnowledgePoints.flatMap((q) =>
          q.points.map((p) => ({
            question_number: q.question_number,
            point_text: p,
          }))
        );

        const kpRes = await authFetch(`/api/cards/${cardId}/knowledge-points`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            version: analysisVersion,
            confirmedQuestions: confirmedKnowledgePoints.map((question) => question.question_number),
            points: flatPoints,
          }),
        });
        if (!kpRes.ok) {
          const err = await kpRes.json().catch(() => ({} as { error?: string; message?: string }));
          if (kpRes.status === 409) resetAnalysis();
          throw new Error(err.error || err.message || "保存知识点失败");
        }
        const saved = await fetchJson<{ points: KnowledgePointResponse[] }>(`${cardUrl}/knowledge-points`);
        setExistingKnowledgePoints(normalizeKnowledgePoints(saved.points));
      }

      if (sessionRef.current === session) onClose();
    } catch (err) {
      if (sessionRef.current === session) setSaveError(err instanceof Error ? err.message : "保存失败");
    } finally {
      if (sessionRef.current === session) setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent size="md">
        <DialogHeader>
          <DialogTitle>原卷信息</DialogTitle>
          <p className="m-0 text-sm text-muted-foreground">原卷上传与知识点分析均为可选，不影响答题卡导出。可稍后再补充。</p>
        </DialogHeader>

        <DialogBody className="flex flex-col gap-6">
          {loading && <p role="status" className="m-0 text-sm text-muted-foreground">正在读取原卷与知识点…</p>}
          {loadError && (
            <div className="flex items-center gap-2">
              <p role="alert" className="m-0 text-sm text-destructive-fg">读取原卷信息失败：{loadError}</p>
              <Button size="sm" variant="outline" onClick={() => setLoadAttempt(attempt => attempt + 1)}>重试加载</Button>
            </div>
          )}
          {/* 导入文件区（支持多页） */}
          <section className="flex flex-col gap-2">
            <h4 className="m-0 text-base font-medium text-foreground">导入文件</h4>
            <UploadZone
              accept=".docx,.pdf,.jpg,.jpeg,.png,.bmp,.tif,.tiff,.webp"
              maxSize={50 * 1024 * 1024}
              multiple
              onFiles={handleFiles}
              disabled={uploading || loading || !!loadError}
              label={uploading ? "上传中..." : "拖拽文件到此处，或点击选择"}
              sublabel="DOCX、PDF、JPEG、PNG、BMP、TIFF 或 WebP，单个文件最大 50MB"
            />
            {pages.length > 0 && (
              <div className="mt-1 flex flex-col gap-2">
                {pages.map((p) => (
                  <div
                    key={p.pageIndex}
                    className="flex items-center justify-between gap-3 rounded-lg border border-border-subtle bg-secondary px-3 py-2.5"
                  >
                    <span className="truncate text-sm text-foreground">
                      第 <span className="tabular-nums">{p.pageIndex}</span> 页 · {p.filename}
                    </span>
                    <div className="flex shrink-0 gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => window.open(mediaUrl(`${cardUrl}/paper?page=${p.pageIndex}`), "_blank", "noopener")}
                      >
                        查看
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-destructive-fg"
                        onClick={() => void handleDeletePage(p.pageIndex)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                ))}
                <Button
                  size="sm"
                  variant="ghost"
                  className="self-start text-destructive-fg"
                  onClick={() => void handleDelete()}
                >
                  删除全部原卷
                </Button>
              </div>
            )}
            {uploadError && <p className="m-0 text-xs text-destructive-fg">{uploadError}</p>}
          </section>

          {/* 题目范围 */}
          <section className="flex flex-col gap-2">
            <h4 className="m-0 text-base font-medium text-foreground">
              题目范围 <span className="text-destructive" aria-hidden>*</span>
            </h4>
            <RadioGroup
              value={questionRange}
              disabled={loading || !!loadError || analyzing || saving}
              onValueChange={(value) => {
                setQuestionRange(value as "all" | "custom");
                resetAnalysis();
              }}
            >
              <ControlRow
                htmlFor="paper-range-all"
                control={<RadioGroupItem id="paper-range-all" value="all" />}
                label="全部题目"
              />
              <ControlRow
                htmlFor="paper-range-custom"
                control={<RadioGroupItem id="paper-range-custom" value="custom" />}
                label="自定义范围"
              />
            </RadioGroup>
            {questionRange === "custom" && (
              <Input
                type="text"
                placeholder="请用明确题号，如：1-15、18、13.1"
                aria-label="自定义题目范围"
                value={customRange}
                disabled={analyzing || saving}
                onChange={(e) => { setCustomRange(e.target.value); resetAnalysis(); }}
              />
            )}
          </section>

          {/* 特别描述 */}
          <section className="flex flex-col gap-2">
            <h4 className="m-0 text-base font-medium text-foreground">特别描述（可选）</h4>
            <Textarea
              placeholder="如：本次考试重点考察力学综合运用能力..."
              aria-label="特别描述"
              value={extraNotes}
              disabled={loading || !!loadError}
              onChange={(e) => setExtraNotes(e.target.value)}
              rows={3}
            />
          </section>

          {/* AI 分析区 */}
          <section className="flex flex-col gap-2">
            <h4 className="m-0 text-base font-medium text-foreground">AI 知识点分析</h4>
            {analyzeError && <p className="m-0 text-xs text-destructive-fg">{analyzeError}</p>}
            {missingQuestions.length > 0 && (
              <p className="m-0 text-xs text-muted-foreground">
                未识别到题干或未确认题号：{missingQuestions.join("、")}
              </p>
            )}
            {questionTextCandidates.length > 0 && (
              <div className="flex flex-col gap-3 rounded-md border border-border p-3">
                <h4 className="m-0 text-sm font-semibold">核对原卷文字后，勾选要分析的题目</h4>
                {questionTextCandidates.map((candidate) => (
                  <label key={candidate.questionNumber} className="flex flex-col gap-1 text-sm">
                    <span className="flex items-center gap-2">
                      <Checkbox
                        checked={confirmedCandidateNumbers.has(candidate.questionNumber)}
                        onCheckedChange={(checked) => setConfirmedCandidateNumbers((current) =>
                          toggleQuestion(current, candidate.questionNumber, checked === true))}
                      />
                      第 {candidate.questionNumber} 题
                    </span>
                    <Textarea
                      aria-label={`第${candidate.questionNumber}题题干`}
                      value={candidate.text}
                      onChange={(event) => setQuestionTextCandidates((current) => current.map((item) =>
                        item.questionNumber === candidate.questionNumber
                          ? { ...item, text: event.target.value }
                          : item))}
                      rows={4}
                    />
                  </label>
                ))}
              </div>
            )}
            {questionRange === "custom" && candidateVersion && (
              <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                <h4 className="m-0 text-sm font-semibold">补充教师确认题干</h4>
                <div className="flex gap-2">
                  <Input
                    aria-label="补充题号"
                    type="number"
                    min="0"
                    step="0.1"
                    placeholder="题号"
                    value={manualQuestionNumber}
                    onChange={(event) => setManualQuestionNumber(event.target.value)}
                  />
                  <Button type="button" variant="outline" onClick={() => {
                    const number = Number(manualQuestionNumber);
                    const text = manualQuestionText.trim();
                    if (!Number.isFinite(number) || number <= 0 || !text) return;
                    setQuestionTextCandidates((current) => current.some((item) => item.questionNumber === number)
                      ? current.map((item) => item.questionNumber === number ? { ...item, text } : item)
                      : [...current, { questionNumber: number, text }].sort((a, b) => a.questionNumber - b.questionNumber));
                    setConfirmedCandidateNumbers((current) => toggleQuestion(current, number, true));
                    setManualQuestionNumber("");
                    setManualQuestionText("");
                  }}>添加并确认</Button>
                </div>
                <Textarea
                  aria-label="补充题干"
                  placeholder="粘贴或输入该题完整题干"
                  value={manualQuestionText}
                  onChange={(event) => setManualQuestionText(event.target.value)}
                  rows={4}
                />
              </div>
            )}
            {existingKnowledgePoints.length > 0 && (
              <div>
                <p className="m-0 mb-2 text-xs text-muted-foreground">勾选已有标注题目的新结果后，保存时会替换该题知识点。</p>
                <KnowledgeTagList questions={existingKnowledgePoints} onChange={() => {}} editable={false} />
              </div>
            )}
            <Button
              variant="primary"
              className="self-start"
              icon={<BrainCircuit />}
              loading={analyzing}
              disabled={loading || !!loadError || pages.length === 0}
              onClick={() => void handleAnalyze()}
            >
              {analyzing ? "分析中..." : candidateVersion ? "确认题干并分析" : questionRange === "custom" ? "查看题目候选" : "开始分析"}
            </Button>
            {knowledgePoints.length > 0 && (
              <div className="flex flex-col gap-2 rounded-md border border-border p-3">
                <h4 className="m-0 text-sm font-semibold">勾选要保存的建议</h4>
                {knowledgePoints.map((suggestion) => (
                  <label key={suggestion.question_number} className="flex items-start gap-2 text-sm">
                    <Checkbox
                      checked={confirmedKnowledgeNumbers.has(suggestion.question_number)}
                      onCheckedChange={(checked) => setConfirmedKnowledgeNumbers((current) =>
                        toggleQuestion(current, suggestion.question_number, checked === true))}
                    />
                    <span>
                      第 {suggestion.question_number} 题：{suggestion.points.join("、")}
                      {existingKnowledgePoints.some((item) => item.question_number === suggestion.question_number) && (
                        <span className="block text-xs text-muted-foreground">
                          已有标注：{existingKnowledgePoints.find((item) => item.question_number === suggestion.question_number)?.points.join("、")}；勾选后才会替换
                        </span>
                      )}
                    </span>
                  </label>
                ))}
              </div>
            )}
            {knowledgePoints.length > 0 && (
              <div className="mt-1 flex flex-col gap-2">
                <KnowledgeTagList
                  questions={knowledgePoints}
                  onChange={setKnowledgePoints}
                  editable
                />
                <Button
                  size="sm"
                  variant="ghost"
                  className="self-start"
                  loading={analyzing}
                  disabled={loading || !!loadError || pages.length === 0}
                  onClick={() => void handleAnalyze()}
                >
                  重新分析
                </Button>
              </div>
            )}
          </section>
        </DialogBody>

        {/* 底部按钮 */}
        <DialogFooter>
          {saveError && <p className="m-0 mr-auto text-xs text-destructive-fg">{saveError}</p>}
          <Button variant="outline" onClick={onClose}>关闭</Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={loading || !!loadError || pages.length === 0}
            onClick={() => void handleSave()}
          >
            {saving ? "保存中..." : "保存全部"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
