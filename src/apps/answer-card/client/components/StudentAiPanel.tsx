import { useEffect, useMemo, useState } from "react";
import { AlertCircle, BrainCircuit, RefreshCw, Sparkles } from "lucide-react";
import { fetchJson } from "../auth/api";
import type { AiAnalysisResponse, AiAnalysisStatus } from "../../../../shared/types";
import {
  Badge,
  Button,
  SegmentedControl,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  type SegmentedItem,
} from "./ui/v2";

type AnalysisMode = "single" | "overall";

const ANALYSIS_MODES: SegmentedItem<AnalysisMode>[] = [
  { value: "single", label: "单场分析" },
  { value: "overall", label: "整体分析" },
];

/** 内置 LLM 服务在 Select 里的哨兵值（Radix Select 不接受空字符串 value）。 */
const BUILTIN_PROVIDER = "0";
/** 无可用模型时的占位项值，避免 Radix Select 收到空 value。 */
const NO_MODEL = "__none__";

export function StudentAiPanel() {
  const [status, setStatus] = useState<AiAnalysisStatus | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState(0);
  const [selectedModel, setSelectedModel] = useState("");
  const [analysisMode, setAnalysisMode] = useState<AnalysisMode>("single");
  const [analysis, setAnalysis] = useState<AiAnalysisResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState("");

  const systemProviders = status?.providers ?? [];

  const availableModels = useMemo(
    () => status?.models.filter((m) => m.available) ?? [],
    [status]
  );

  const hasBuiltin = availableModels.length > 0;
  const aiAvailable = status?.available ?? false;

  async function loadStatus() {
    setLoadingStatus(true);
    setError("");
    try {
      const nextStatus = await fetchJson<AiAnalysisStatus>("/api/analysis/ai/status");
      setStatus(nextStatus);

      if (nextStatus.providers.length > 0) {
        setSelectedProviderId(nextStatus.providers[0].id);
        setSelectedModel(nextStatus.providers[0].models?.[0] ?? "");
      } else {
        setSelectedProviderId(0);
        const preferred = nextStatus.models.find((m) => m.available && m.id === nextStatus.defaultModel)
          ?? nextStatus.models.find((m) => m.available);
        setSelectedModel(preferred?.id ?? "");
      }
    } catch (err) {
      setStatus({
        available: false,
        reason: err instanceof Error ? err.message : String(err),
        defaultModel: null,
        models: [],
        providers: [],
      });
    } finally {
      setLoadingStatus(false);
    }
  }

  useEffect(() => { void loadStatus(); }, []);

  async function generateAnalysis() {
    setGenerating(true);
    setError("");
    setAnalysis(null);
    try {
      const body: Record<string, unknown> = { model: selectedModel || undefined };
      if (selectedProviderId > 0) body.providerId = selectedProviderId;

      if (analysisMode === "single") {
        // Single exam mode: prompt user to select an exam
        // For now, we'll make it request from the teacher's existing endpoint
        // In a real implementation, we'd have a dropdown for exam selection
        setError("请先在「成绩列表」中选择一场考试，然后使用 AI 分析。");
        setGenerating(false);
        return;
      }

      // Overall analysis: new endpoint for student personal analysis
      const result = await fetchJson<AiAnalysisResponse>("/api/scores/me/ai-analysis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      setAnalysis(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  }

  function handleProviderChange(value: string) {
    const pid = Number(value);
    setSelectedProviderId(pid);
    if (pid === 0) {
      const preferred = availableModels.find((m) => m.id === status?.defaultModel) ?? availableModels[0];
      setSelectedModel(preferred?.id ?? "");
    } else {
      const prov = systemProviders.find((p) => p.id === pid);
      setSelectedModel(prov?.models?.[0] ?? "");
    }
  }

  const providerModels =
    selectedProviderId === 0
      ? availableModels.map((m) => ({ value: m.id, label: m.label }))
      : (systemProviders.find((p) => p.id === selectedProviderId)?.models ?? []).map(
          (m) => ({ value: m, label: m }),
        );

  const modelSelectDisabled =
    generating || (selectedProviderId === 0 && availableModels.length === 0);

  const canGenerate = Boolean((aiAvailable || selectedProviderId > 0) && (selectedModel || selectedProviderId > 0) && !generating);

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border-subtle bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-base font-semibold text-foreground">
          <Sparkles className="size-4 text-primary" /> AI 成绩分析
        </div>
        <Button
          variant="ghost"
          size="sm"
          type="button"
          onClick={() => void loadStatus()}
          disabled={loadingStatus}
          loading={loadingStatus}
          icon={<RefreshCw className="size-4" />}
        >
          刷新
        </Button>
      </div>

      {/* 服务商与模式 */}
      <div className="flex flex-col gap-3 rounded-md border border-border-subtle bg-secondary p-3">
        <SegmentedControl
          value={analysisMode}
          onValueChange={setAnalysisMode}
          items={ANALYSIS_MODES}
          size="sm"
          aria-label="分析模式"
          className="self-start"
        />

        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={String(selectedProviderId)}
            onValueChange={handleProviderChange}
            disabled={generating}
          >
            <SelectTrigger className="w-44" aria-label="AI 服务商">
              <SelectValue placeholder="选择服务商" />
            </SelectTrigger>
            <SelectContent>
              {hasBuiltin && (
                <SelectItem value={BUILTIN_PROVIDER}>内置 LLM 服务</SelectItem>
              )}
              {systemProviders.map((p) => (
                <SelectItem key={p.id} value={String(p.id)}>
                  {p.name}（{p.providerType}）
                </SelectItem>
              ))}
              {!hasBuiltin && systemProviders.length === 0 && (
                <SelectItem value={BUILTIN_PROVIDER}>暂无可用服务商</SelectItem>
              )}
            </SelectContent>
          </Select>

          <Select
            value={selectedModel || NO_MODEL}
            onValueChange={(v) => setSelectedModel(v === NO_MODEL ? "" : v)}
            disabled={modelSelectDisabled}
          >
            <SelectTrigger className="w-44" aria-label="模型">
              <SelectValue placeholder="暂无模型" />
            </SelectTrigger>
            <SelectContent>
              {providerModels.length === 0 ? (
                <SelectItem value={NO_MODEL}>暂无模型</SelectItem>
              ) : (
                providerModels.map((m) => (
                  <SelectItem key={m.value} value={m.value}>
                    {m.label}
                  </SelectItem>
                ))
              )}
            </SelectContent>
          </Select>

          <Button
            variant="primary"
            size="sm"
            icon={<BrainCircuit className="size-4" />}
            onClick={() => void generateAnalysis()}
            disabled={!canGenerate}
            loading={generating}
          >
            {analysisMode === "single" ? "在成绩列表中选择" : "整体分析"}
          </Button>
        </div>

        {analysisMode === "single" && (
          <p className="m-0 text-xs text-muted-foreground">
            单场分析：请在「成绩列表」中展开某场考试后，点击该场次的 AI 分析按钮使用。
          </p>
        )}

        </div>

      {!aiAvailable && systemProviders.length === 0 && (
        <div className="flex items-start gap-2 rounded-md border border-warning-border bg-warning-soft px-3 py-2 text-sm text-warning-foreground">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>
            {loadingStatus
              ? "检测中…"
              : status?.reason || "No AI service is available. Ask an administrator to configure it in Global Settings"}
          </span>
        </div>
      )}

      {error && !loadingStatus && (
        <div className="flex items-start gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* 分析结果 */}
      {analysis && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1 rounded-md border border-accent-border bg-accent px-3 py-2.5">
            <strong className="text-base font-semibold text-foreground">
              {analysis.report.overallJudgement}
            </strong>
            <span className="text-xs text-muted-foreground">
              {analysis.model} ·{" "}
              <span className="tabular-nums">
                {new Date(analysis.generatedAt).toLocaleString()}
              </span>
            </span>
          </div>

          <div className="flex flex-col gap-1.5 rounded-md border border-border-subtle bg-card p-3">
            <h4 className="m-0 text-sm font-semibold text-foreground">整体评价</h4>
            <p className="m-0 text-sm text-secondary-foreground">
              {analysis.report.distributionInsight || "暂无"}
            </p>
          </div>

          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border-subtle bg-card p-3">
              <h4 className="m-0 text-sm font-semibold text-foreground">薄弱点</h4>
              {analysis.report.weakPoints.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">暂无</p>
              ) : (
                <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
                  {analysis.report.weakPoints.map((item, i) => (
                    <li key={i} className="text-sm text-secondary-foreground">
                      {item}
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border-subtle bg-card p-3">
              <h4 className="m-0 text-sm font-semibold text-foreground">学习建议</h4>
              {analysis.report.teachingSuggestions.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">暂无</p>
              ) : (
                <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
                  {analysis.report.teachingSuggestions.map((item, i) => (
                    <li key={i} className="text-sm text-secondary-foreground">
                      {item}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {analysis.report.caveats.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {analysis.report.caveats.map((item, i) => (
                <Badge key={i} tone="warning">
                  {item}
                </Badge>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
