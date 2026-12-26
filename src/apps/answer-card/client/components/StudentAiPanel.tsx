import { useState } from "react";
import { AlertCircle, BarChart3, RefreshCw } from "lucide-react";
import { fetchJson } from "../auth/api";
import type { AiAnalysisResponse } from "../../../../shared/types";
import { Badge, Button } from "./ui/v2";

export function StudentAiPanel() {
  const [analysis, setAnalysis] = useState<AiAnalysisResponse | null>(null);
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState("");

  async function generateOverview() {
    if (generating) return;
    setGenerating(true);
    setError("");
    try {
      const result = await fetchJson<AiAnalysisResponse>("/api/scores/me/ai-analysis", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      setAnalysis(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setGenerating(false);
    }
  }

  return (
    <div className="flex min-w-0 flex-col gap-3 rounded-lg border border-border-subtle bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2 text-base font-semibold text-foreground">
          <BarChart3 className="size-4 text-primary" />成绩概览（系统统计）
        </div>
        <Button
          variant="outline"
          size="sm"
          type="button"
          onClick={() => void generateOverview()}
          disabled={generating}
          loading={generating}
          icon={<RefreshCw className="size-4" />}
        >
          {generating ? "正在生成…" : analysis ? "更新成绩概览" : "生成成绩概览"}
        </Button>
      </div>

      <p className="m-0 text-sm text-muted-foreground">
        根据已公布成绩与班级统计整理趋势和复习方向，不调用 AI，也不判断具体题目的失分原因。
      </p>

      {error && !generating && (
        <div role="alert" className="flex items-start gap-2 rounded-md border border-destructive-border bg-destructive-soft px-3 py-2 text-sm text-destructive-fg">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {analysis && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1 rounded-md border border-accent-border bg-accent px-3 py-2.5">
            <strong className="text-base font-semibold text-foreground">
              {analysis.report.overallJudgement}
            </strong>
            <span className="text-xs text-muted-foreground">
              统计时间：{" "}
              <span className="tabular-nums">
                {new Date(analysis.generatedAt).toLocaleString()}
              </span>
            </span>
          </div>

          <div className="flex flex-col gap-1.5 rounded-md border border-border-subtle bg-card p-3">
            <h4 className="m-0 text-sm font-semibold text-foreground">整体表现</h4>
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
                  {analysis.report.weakPoints.map((item, index) => (
                    <li key={index} className="text-sm text-secondary-foreground">{item}</li>
                  ))}
                </ul>
              )}
            </div>
            <div className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border-subtle bg-card p-3">
              <h4 className="m-0 text-sm font-semibold text-foreground">复习建议</h4>
              {analysis.report.teachingSuggestions.length === 0 ? (
                <p className="m-0 text-sm text-muted-foreground">暂无</p>
              ) : (
                <ul className="m-0 flex list-disc flex-col gap-1 pl-4">
                  {analysis.report.teachingSuggestions.map((item, index) => (
                    <li key={index} className="text-sm text-secondary-foreground">{item}</li>
                  ))}
                </ul>
              )}
            </div>
          </div>

          {analysis.report.caveats.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {analysis.report.caveats.map((item, index) => (
                <Badge key={index} tone="warning">{item}</Badge>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
