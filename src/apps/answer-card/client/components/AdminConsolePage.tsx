import { useState, useEffect, useCallback, type ReactNode } from "react";
import { AlertTriangle, CheckCircle2, RefreshCw } from "lucide-react";
import { fetchJson } from "../auth/api";
import { cn } from "../lib/utils";
import type { BuildInfo } from "../../../../shared/buildInfo";
import { Button, Checkbox, Field, Input, Switch, Card } from "./ui/v2";
import { UpdateCheckCard } from "./UpdateCheckCard";

interface Props {
  onBack: () => void;
}

// ── 类型（与后端 console.ts / data-retention.ts 响应对齐） ──

type Summary = {
  exams: { total: number; formal: number; quiz: number; reviewEnabled: number };
  answerCards: { total: number; active: number };
  users: { total: number; teachers: number; students: number; admins: number };
  grading: { cropsTotal: number; cropsGraded: number; completionRate: number };
  generatedAt?: string;
};

type ActivityEvent = { entityType: string; action: string; count: number; lastAt: string | null };
type Activity = { source: string; events?: ActivityEvent[]; recentExams?: Array<{ day: string; cnt: number }>; recentCards?: Array<{ day: string; cnt: number }> };

type Distribution = Record<string, number>;
type Preferences = { scoreDisplayMode: Distribution; showTabBar: Distribution; theme: Distribution; colorScheme: Distribution; track: Distribution };

type AiUsage = {
  available: boolean;
  reason?: string;
  providerCalls?: { count: number; success: number; failed: number } | null;
  totals?: { runs: number; success: number; failed: number; pending: number; totalTokensIn: number; totalTokensOut: number; avgLatencyMs: number };
  byFeature?: Array<{ feature: string; count: number; success: number; failed: number; pending: number; successRate: number; avgLatencyMs: number; totalTokens: number }>;
};

type DataQuality = {
  originalPaperAttachment: { withOriginal: number; total: number; rate: number };
  gradingCompletion: { graded: number; total: number; rate: number | string };
  scanSuccessRate: number | "not_available";
  manualModificationRate: number | "not_available";
};

type RetentionPolicy = { id: number; name: string; retainDays: number; autoArchive: number; autoDelete: number };
type SoftDeletedExam = { examId: number; examName: string | null; subject: string | null; status: string | null; deletedAt: string | null; archivedAt: string | null };

/** GET /api/admin/console/build：构建期写入的 build-info + 运行期进程信息，两者来源不同。 */
type BuildStatus = {
  ok: boolean;
  build: BuildInfo | null;
  buildInfoFile: string | null;
  reason?: string | null;
  runtime?: {
    now: string;
    startedAt: string;
    uptimeSeconds: number;
    node: string;
    platform: string;
  };
};

// ── 工具 ──

function fmtNum(n: number | null | undefined): string {
  if (n == null) return "0";
  return n.toLocaleString("zh-CN");
}

function fmtPct(n: number | string | null | undefined): string {
  if (n === "not_available") return "—";
  if (typeof n !== "number") return "—";
  return `${n}%`;
}

/** 已完成调用（成功+失败）占比；无已完成调用时显示 —（进行中/中断不计入成功率） */
function rateOf(success: number, failed: number): string {
  const completed = success + failed;
  return completed > 0 ? `${Math.round((success / completed) * 1000) / 10}%` : "—";
}

/** 服务器返回的是 UTC ISO；按浏览器所在时区展开成完整时刻，缺依据一律 —，不用当前时间顶替。 */
function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

/** 进程运行时长，用于区分「包已就位」与「服务已重启」。 */
function fmtUptime(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "—";
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  // 刚重启的服务要说「多少秒」，落到「0 分」会被读成没有数据，恰好丢掉最该看得见的时刻。
  if (minutes > 0) return `${minutes} 分`;
  return `${Math.floor(seconds)} 秒`;
}

function DistBar({ label, dist }: { label: string; dist: Distribution }) {
  const entries = Object.entries(dist).sort((a, b) => b[1] - a[1]);
  const total = entries.reduce((s, [, c]) => s + c, 0);
  return (
    <div className="flex flex-col gap-1">
      <div className="text-xs font-medium text-foreground">{label}</div>
      {entries.length === 0 && <div className="text-xs text-muted-foreground">暂无数据</div>}
      {entries.map(([k, c]) => (
        <div key={k} className="flex items-center gap-2 text-xs">
          <span className="w-24 shrink-0 truncate text-muted-foreground">{k === "null" ? "（未设置）" : k}</span>
          <div className="h-2 flex-1 overflow-hidden rounded-sm bg-secondary">
            <div
              className="h-full bg-[var(--px-accent-bg)]"
              style={{ width: total > 0 ? `${Math.round((c / total) * 100)}%` : "0%" }}
            />
          </div>
          <span className="w-14 shrink-0 text-right tabular-nums text-foreground">{fmtNum(c)}</span>
        </div>
      ))}
    </div>
  );
}

function StatTile({ label, value, hint }: { label: string; value: ReactNode; hint?: string }) {
  return (
    <div className="flex flex-col gap-0.5 rounded-md border border-border-subtle bg-secondary px-3 py-2.5">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="text-xl font-semibold tabular-nums text-foreground">{value}</div>
      {hint && <div className="text-[11px] text-muted-foreground">{hint}</div>}
    </div>
  );
}

function Banner({ tone, children }: { tone: "success" | "error"; children: ReactNode }) {
  return (
    <div
      className={cn(
        "flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm",
        tone === "success"
          ? "border-border bg-secondary text-foreground"
          : "border-destructive-border bg-secondary text-destructive-fg"
      )}
    >
      {tone === "success" ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
      {children}
    </div>
  );
}

function SectionCard({ title, desc, children }: { title: string; desc?: string; children: ReactNode }) {
  return (
    <Card className="flex flex-col gap-4 p-5">
      <div>
        <div className="text-sm font-semibold text-foreground">{title}</div>
        {desc && <p className="mt-0.5 text-xs text-muted-foreground">{desc}</p>}
      </div>
      {children}
    </Card>
  );
}

// ── 主组件 ──

export function AdminConsolePage({ onBack }: Props) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [activity, setActivity] = useState<Activity | null>(null);
  const [preferences, setPreferences] = useState<Preferences | null>(null);
  const [aiUsage, setAiUsage] = useState<AiUsage | null>(null);
  const [dataQuality, setDataQuality] = useState<DataQuality | null>(null);
  const [policies, setPolicies] = useState<RetentionPolicy[]>([]);
  const [softDeleted, setSoftDeleted] = useState<SoftDeletedExam[] | null>(null);
  const [restoreSelected, setRestoreSelected] = useState<Set<number>>(() => new Set());
  const [restoringBatch, setRestoringBatch] = useState(false);
  const [restoringExamId, setRestoringExamId] = useState<number | null>(null);
  const [build, setBuild] = useState<BuildStatus | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [msg, setMsg] = useState<{ tone: "success" | "error"; text: string } | null>(null);

  const load = useCallback(async () => {
    const tryFetch = async <T,>(path: string): Promise<T | null> => {
      try {
        const res = await fetchJson<{ ok: boolean; error?: string } & T>(path);
        if (res && (res as any).ok === false) return null;
        return res as unknown as T;
      } catch {
        return null;
      }
    };

    const [s, a, p, ai, dq, pol, sd, bd] = await Promise.all([
      tryFetch<Summary>("/api/admin/console/summary"),
      tryFetch<Activity>("/api/admin/console/activity"),
      tryFetch<Preferences>("/api/admin/console/preferences"),
      tryFetch<AiUsage>("/api/admin/console/ai-usage"),
      tryFetch<DataQuality>("/api/admin/console/data-quality"),
      tryFetch<{ ok: boolean; data: RetentionPolicy[] }>("/api/admin/data-retention-policies"),
      tryFetch<{ exams: SoftDeletedExam[] }>("/api/admin/console/soft-deleted-exams"),
      tryFetch<BuildStatus>("/api/admin/console/build"),
    ]);
    setSummary(s);
    setActivity(a);
    setPreferences(p);
    setAiUsage(ai);
    setDataQuality(dq);
    setPolicies(pol?.data ?? []);
    const deletedExams = sd?.exams ?? null;
    setSoftDeleted(deletedExams);
    setRestoreSelected((previous) => {
      if (!deletedExams) return new Set();
      const remaining = new Set(deletedExams.map((exam) => exam.examId));
      return new Set([...previous].filter((id) => remaining.has(id)));
    });
    setBuild(bd?.ok ? bd : null);
  }, []);

  useEffect(() => { load(); }, [load, refreshTick]);

  const savePolicy = async (policy: RetentionPolicy) => {
    setMsg(null);
    try {
      await fetchJson(`/api/admin/data-retention-policies/${policy.id}`, {
        method: "PUT",
        body: JSON.stringify({
          retainDays: policy.retainDays,
          autoArchive: policy.autoArchive ? 1 : 0,
          autoDelete: policy.autoDelete ? 1 : 0,
        }),
      });
      setMsg({ tone: "success", text: "保留策略已更新" });
      setRefreshTick((t) => t + 1);
    } catch (e: any) {
      setMsg({ tone: "error", text: e?.message || "保存失败" });
    }
  };

  const restoreExam = async (examId: number) => {
    if (restoringBatch || restoringExamId !== null) return;
    setMsg(null);
    setRestoringExamId(examId);
    try {
      await fetchJson(`/api/admin/console/exams/${examId}/restore`, { method: "POST" });
      setRestoreSelected((previous) => {
        const next = new Set(previous);
        next.delete(examId);
        return next;
      });
      setMsg({ tone: "success", text: `考试 #${examId} 已恢复，对师生重新可见` });
      setRefreshTick((t) => t + 1);
    } catch (e: any) {
      setMsg({ tone: "error", text: e?.message || "恢复失败" });
    } finally {
      setRestoringExamId(null);
    }
  };

  const restoreSelectedExams = async () => {
    if (restoringBatch || restoringExamId !== null) return;
    const ids = [...restoreSelected];
    if (ids.length === 0) return;
    if (!window.confirm(`确认恢复选中的 ${ids.length} 场考试？恢复后师生重新可见。`)) return;
    setRestoringBatch(true);
    setMsg(null);
    let restored = 0;
    const failed: number[] = [];
    try {
      for (const examId of ids) {
        try {
          await fetchJson(`/api/admin/console/exams/${examId}/restore`, { method: "POST" });
          restored += 1;
        } catch {
          failed.push(examId);
        }
      }
    } finally {
      setRestoringBatch(false);
    }
    setRestoreSelected(new Set(failed));
    setRefreshTick((t) => t + 1);
    setMsg(failed.length
      ? { tone: "error", text: `已恢复 ${restored} 场，失败 ${failed.length} 场：${failed.map((id) => `#${id}`).join("、")}` }
      : { tone: "success", text: `已恢复 ${restored} 场考试，对师生重新可见` });
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="mb-1 flex items-center gap-2">
            <span className="text-base font-semibold text-foreground">管理员控制台</span>
            <span className="rounded-sm bg-secondary px-2 py-0.5 text-xs text-muted-foreground">仅系统管理员</span>
          </div>
          <p className="text-xs text-muted-foreground">平台聚合概览。所有数据均为聚合值，不包含个人明细。</p>
        </div>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setRefreshTick((t) => t + 1)}>
            <RefreshCw size={14} /> 刷新
          </Button>
          <Button variant="ghost" size="sm" onClick={onBack}>← 返回首页</Button>
        </div>
      </div>

      {msg && <Banner tone={msg.tone}>{msg.text}</Banner>}

      {/* 概览 */}
      <SectionCard title="平台概览" desc="现存答题卡指剔除演示数据后的有效答题卡；阅卷完成率按已评切块数统计。">
        {summary ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
            <StatTile label="考试总数" value={fmtNum(summary.exams.total)} hint={`${fmtNum(summary.exams.formal)} 大考，${fmtNum(summary.exams.quiz)} 晨测`} />
            <StatTile label="网阅考试数" value={fmtNum(summary.exams.reviewEnabled)} />
            <StatTile label="答题卡总数" value={fmtNum(summary.answerCards.total)} />
            <StatTile label="现存答题卡" value={fmtNum(summary.answerCards.active)} />
            <StatTile label="用户总数" value={fmtNum(summary.users.total)} hint={`${fmtNum(summary.users.teachers)} 教师，${fmtNum(summary.users.students)} 学生，${fmtNum(summary.users.admins)} 管理员`} />
            <StatTile label="阅卷完成率" value={fmtPct(summary.grading.completionRate)} hint={`${fmtNum(summary.grading.cropsGraded)} / ${fmtNum(summary.grading.cropsTotal)} 切块`} />
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">概览加载失败或暂无数据。</p>
        )}
      </SectionCard>

      {/* 服务器版本与更新时间 */}
      <SectionCard
        title="服务器版本与更新时间"
        desc="「构建时间」是这套程序打包出来的时刻，来自发布包内的构建信息；「本次启动」是这台服务器进程真正起来的时刻。构建时间已更新而启动时间更早，说明新包到位了但服务还没重启。"
      >
        {build ? (
          <div className="flex flex-col gap-3">
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
              <StatTile label="版本" value={build.build?.version ?? "—"} />
              <StatTile label="构建时间" value={fmtDateTime(build.build?.builtAt)} />
              <StatTile label="构建提交" value={build.build?.commitShort ?? "—"} />
              <StatTile label="本次启动" value={fmtDateTime(build.runtime?.startedAt)} />
              <StatTile label="已运行" value={fmtUptime(build.runtime?.uptimeSeconds)} />
              <StatTile label="运行环境" value={build.runtime?.platform ?? "—"} hint={build.runtime?.node} />
            </div>
            {build.reason && <p className="text-xs text-muted-foreground">{build.reason}</p>}
            {build.build?.commitDirty === true && (
              <p className="text-xs text-destructive-fg">这次构建的工作区有未提交改动，产物对应不到具体提交。</p>
            )}
            {build.build?.ciRunUrl && (
              <p className="text-xs">
                <a
                  className="text-accent-foreground underline underline-offset-2"
                  href={build.build.ciRunUrl}
                  target="_blank"
                  rel="noopener"
                >
                  查看这次构建的流水线记录
                </a>
                {build.build.ciRef ? ` · ${build.build.ciRef}` : ""}
              </p>
            )}
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">构建信息加载失败，或服务端未提供该接口。</p>
        )}
      </SectionCard>

      {/* 版本更新检查（Issue #321）：与上面那块是两件事——「服务器版本与更新时间」说这台机器跑的是
          哪次构建，这一块说发布页上有没有更新的正式版。 */}
      <UpdateCheckCard showAutoCheckSwitch />

      {/* 近期活动 */}
      <SectionCard title="实体生命周期" >
        {activity ? (
          activity.source === "entity_lifecycle_events" && activity.events ? (
            activity.events.length === 0 ? (
              <p className="text-xs text-muted-foreground">暂无生命周期事件。</p>
            ) : (
              <div className="flex flex-col gap-1.5">
                {activity.events.map((e) => (
                  <div key={`${e.entityType}-${e.action}`} className="flex items-center justify-between rounded-md border border-border-subtle bg-secondary px-3 py-2 text-sm">
                    <span className="text-foreground">
                      {e.entityType} · <span className="font-medium">{e.action}</span>
                    </span>
                    <span className="flex items-center gap-3 text-xs text-muted-foreground">
                      <span className="tabular-nums">{fmtNum(e.count)} 次</span>
                      {e.lastAt && <span className="tabular-nums">{String(e.lastAt).slice(0, 10)}</span>}
                    </span>
                  </div>
                ))}
              </div>
            )
          ) : (
            <div className="flex flex-col gap-1.5">
              <p className="text-xs text-muted-foreground">事件表尚未启用，仅展示近 14 日创建统计。</p>
              {[...(activity.recentExams ?? []), ...(activity.recentCards ?? [])].length === 0 && (
                <p className="text-xs text-muted-foreground">暂无创建记录。</p>
              )}
            </div>
          )
        ) : (
          <p className="text-xs text-muted-foreground">活动数据加载失败。</p>
        )}
      </SectionCard>

      {/* 偏好分布 */}
      <SectionCard title="用户偏好分布" desc="各设置项在全部用户中的取值分布。">
        {preferences ? (
          <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
            <DistBar label="成绩显示方式" dist={preferences.scoreDisplayMode} />
            <DistBar label="底部导航栏" dist={preferences.showTabBar} />
            <DistBar label="界面皮肤" dist={preferences.theme} />
            <DistBar label="明暗模式" dist={preferences.colorScheme} />
            <DistBar label="文理分科" dist={preferences.track} />
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">偏好分布加载失败。</p>
        )}
      </SectionCard>

      {/* AI 用量 */}
      <SectionCard title="AI 调用观测">
        {aiUsage ? (
          aiUsage.available && aiUsage.totals ? (
            <div className="flex flex-col gap-4">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
                <StatTile label="分析任务数" value={fmtNum(aiUsage.totals.runs)} />
                <StatTile label="成功率" value={rateOf(aiUsage.totals.success, aiUsage.totals.failed)} hint={`成功 ${fmtNum(aiUsage.totals.success)} · 失败 ${fmtNum(aiUsage.totals.failed)}${aiUsage.totals.pending > 0 ? ` · 进行中 ${fmtNum(aiUsage.totals.pending)}` : ""}`} />
                <StatTile label="平均延迟" value={aiUsage.totals.avgLatencyMs > 0 ? `${fmtNum(aiUsage.totals.avgLatencyMs)} ms` : "—"} />
                <StatTile label="输入 Token" value={fmtNum(aiUsage.totals.totalTokensIn)} />
                <StatTile label="输出 Token" value={fmtNum(aiUsage.totals.totalTokensOut)} />
                {aiUsage.providerCalls && (
                  <StatTile label="模型服务调用" value={fmtNum(aiUsage.providerCalls.count)} hint={`成功 ${fmtNum(aiUsage.providerCalls.success)} · 失败 ${fmtNum(aiUsage.providerCalls.failed)}`} />
                )}
              </div>
              {aiUsage.byFeature && aiUsage.byFeature.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-border-subtle text-muted-foreground">
                        <th className="py-1.5 pr-3 font-medium">功能</th>
                        <th className="py-1.5 pr-3 font-medium">次数</th>
                        <th className="py-1.5 pr-3 font-medium">成功率</th>
                        <th className="py-1.5 pr-3 font-medium">平均延迟</th>
                        <th className="py-1.5 font-medium">Token 合计</th>
                      </tr>
                    </thead>
                    <tbody>
                      {aiUsage.byFeature.map((f) => (
                        <tr key={f.feature} className="border-b border-border-subtle/60 text-foreground">
                          <td className="py-1.5 pr-3">{f.feature}</td>
                          <td className="py-1.5 pr-3 tabular-nums">{fmtNum(f.count)}</td>
                          <td className="py-1.5 pr-3 tabular-nums">{rateOf(f.success, f.failed)}</td>
                          <td className="py-1.5 pr-3 tabular-nums">{f.avgLatencyMs > 0 ? `${fmtNum(f.avgLatencyMs)} ms` : "—"}</td>
                          <td className="py-1.5 tabular-nums">{fmtNum(f.totalTokens)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{aiUsage.reason ?? "暂无 AI 调用记录。"}</p>
          )
        ) : (
          <p className="text-xs text-muted-foreground">AI 用量加载失败。</p>
        )}
      </SectionCard>

      {/* 数据质量，扫描成功率/人工修改率因后端无独立扫描表沉淀，暂不可用 */}
      <SectionCard title="数据质量">
        {dataQuality ? (
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
            <StatTile label="原卷附着率" value={fmtPct(dataQuality.originalPaperAttachment.rate)} hint={`${fmtNum(dataQuality.originalPaperAttachment.withOriginal)} / ${fmtNum(dataQuality.originalPaperAttachment.total)} 答题卡`} />
            <StatTile label="阅卷完成率" value={fmtPct(typeof dataQuality.gradingCompletion.rate === "number" ? dataQuality.gradingCompletion.rate : 0)} hint={`${fmtNum(dataQuality.gradingCompletion.graded)} / ${fmtNum(dataQuality.gradingCompletion.total)} 切块`} />
            <StatTile label="扫描成功率" value={fmtPct(dataQuality.scanSuccessRate)} hint="暂不可用" />
            <StatTile label="人工修改率" value={fmtPct(dataQuality.manualModificationRate)} hint="暂不可用" />
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">数据质量加载失败。</p>
        )}
      </SectionCard>

      {/* 已清理考试（软删除恢复，#246） */}
      <SectionCard title="已清理考试" desc="被数据保留策略自动删除的考试，点击恢复后对师生重新可见。">
        {softDeleted == null ? (
          <p className="text-xs text-muted-foreground">已清理考试列表加载失败。</p>
        ) : softDeleted.length === 0 ? (
          <p className="text-xs text-muted-foreground">当前没有被保留策略清理的考试。</p>
        ) : (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={restoringBatch || restoringExamId !== null}
                onClick={() => setRestoreSelected(
                  restoreSelected.size === softDeleted.length ? new Set() : new Set(softDeleted.map((item) => item.examId))
                )}
              >
                {restoreSelected.size === softDeleted.length ? "取消全选" : "全选"}
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={restoreSelected.size === 0 || restoringBatch || restoringExamId !== null}
                loading={restoringBatch}
                onClick={() => void restoreSelectedExams()}
              >
                批量恢复（{restoreSelected.size}）
              </Button>
            </div>
            {softDeleted.map((e) => (
              <div key={e.examId} className="flex items-center justify-between gap-3 rounded-md border border-border-subtle bg-secondary px-3 py-2 text-sm">
                <Checkbox
                  checked={restoreSelected.has(e.examId)}
                  disabled={restoringBatch || restoringExamId !== null}
                  onCheckedChange={(checked) => setRestoreSelected((prev) => {
                    const next = new Set(prev);
                    if (checked === true) next.add(e.examId);
                    else next.delete(e.examId);
                    return next;
                  })}
                  aria-label={`选择考试 #${e.examId}`}
                />
                <span className="min-w-0 flex-1 truncate text-foreground">
                  #{e.examId} {e.examName ?? "（已删除考试）"}
                  {e.subject ? <span className="ml-2 text-xs text-muted-foreground">{e.subject}</span> : null}
                </span>
                <span className="flex items-center gap-3 text-xs text-muted-foreground">
                  {e.deletedAt && <span className="tabular-nums">删除于 {String(e.deletedAt).slice(0, 10)}</span>}
                  <Button
                    variant="outline"
                    size="sm"
                    loading={restoringExamId === e.examId}
                    disabled={restoringBatch || restoringExamId !== null}
                    onClick={() => void restoreExam(e.examId)}
                  >
                    恢复
                  </Button>
                </span>
              </div>
            ))}
          </div>
        )}
      </SectionCard>

      {/* 数据保留策略 */}
      <SectionCard title="数据保留策略" desc="各考试类型的数据保留天数与自动归档/删除策略。">
        {policies.length === 0 ? (
          <p className="text-xs text-muted-foreground">暂无保留策略或加载失败。</p>
        ) : (
          <div className="flex flex-col gap-3">
            {policies.map((p) => (
              <PolicyRow key={p.id} policy={p} onSave={savePolicy} />
            ))}
          </div>
        )}
      </SectionCard>
    </div>
  );
}

function PolicyRow({ policy, onSave }: { policy: RetentionPolicy; onSave: (p: RetentionPolicy) => Promise<void> }) {
  const [draft, setDraft] = useState<RetentionPolicy>(policy);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);

  const patch = (p: Partial<RetentionPolicy>) => {
    setDraft((d) => ({ ...d, ...p }));
    setDirty(true);
  };

  const save = async () => {
    setSaving(true);
    try {
      await onSave({ ...draft });
      setDirty(false);
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex flex-wrap items-end gap-3 rounded-md border border-border-subtle bg-secondary p-3.5">
      <div className="flex min-w-32 flex-col gap-1">
        <span className="text-xs text-muted-foreground">策略</span>
        <span className="text-sm font-medium text-foreground">{draft.name}</span>
      </div>
      <Field label="保留天数（0=永久）">
        <Input
          type="number"
          min={0}
          value={draft.retainDays}
          onChange={(e) => patch({ retainDays: Math.max(0, Number(e.target.value) || 0) })}
          className="w-24 text-center"
        />
      </Field>
      <div className="flex flex-col gap-1.5">
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <Switch checked={draft.autoArchive === 1} onCheckedChange={(c: boolean) => patch({ autoArchive: c ? 1 : 0 })} />
          到期自动归档
        </label>
        <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
          <Switch checked={draft.autoDelete === 1} onCheckedChange={(c: boolean) => patch({ autoDelete: c ? 1 : 0 })} />
          到期自动删除
        </label>
      </div>
      <Button variant={dirty ? "primary" : "outline"} size="sm" onClick={() => void save()} disabled={saving || !dirty}>
        {saving ? "保存中..." : "保存"}
      </Button>
    </div>
  );
}
