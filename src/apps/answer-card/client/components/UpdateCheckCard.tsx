/**
 * 版本更新检查卡（Issue #321）。
 *
 * 放在 components/ 平铺、两端共用：管理员控制台看的是部署服务器的结论，扫描端看的是
 * 本机内嵌服务端的结论，两边读同一个 `GET /api/app/update/status`、渲染同一套文案，
 * 免得出现「管理台说有新版本、扫描端说已是最新」。
 *
 * 这里只查询、只提示，没有下载与安装：安装包未做代码签名，静默替换的风险不该由一个开关承担。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, RefreshCw } from "lucide-react";
import { fetchJson } from "../auth/api";
import { Badge, Button, Card, CardContent, CardHeader, CardTitle, ControlRow, Switch } from "./ui/v2";
import type { UpdateState, UpdateStatus } from "../../../../shared/updateCheck";

export type UpdateCheckView = {
  ok: boolean;
  enabled: boolean;
  installed: {
    version: string | null;
    source: "build-info" | "package.json" | null;
    reason: string | null;
  };
  status: UpdateStatus;
};

const STATE_TONE: Record<UpdateState, "success" | "warning" | "neutral" | "info"> = {
  available: "warning",
  current: "success",
  unavailable: "neutral",
  unchecked: "neutral",
};

const STATE_LABEL: Record<UpdateState, string> = {
  available: "发现新版本",
  current: "已是最新",
  unavailable: "暂时无法确定",
  unchecked: "尚未检查",
};

/** 缺依据一律「—」：这里没有可猜的默认值，把未知渲染成数字会被当成事实。 */
function dash(value: string | null | undefined): string {
  return value && value.trim() !== "" ? value : "—";
}

/** 429 限流响应体里带着最新的检查结论；fetchJson 会把响应体字段并到 error 上。 */
function statusFromError(error: unknown): UpdateStatus | null {
  if (!error || typeof error !== "object" || !("status" in error)) return null;
  const candidate = (error as { status?: unknown }).status;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
  const state = (candidate as { state?: unknown }).state;
  return typeof state === "string" ? (candidate as UpdateStatus) : null;
}

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
}

/** 距上次检查多久：管理员要判断的是「这个结论还新不新」，只给绝对时刻还得自己心算。 */
function fmtSince(iso: string | null | undefined): string {
  if (!iso) return "";
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return "";
  const minutes = Math.floor((Date.now() - then) / 60000);
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}

const SOURCE_LABEL: Record<NonNullable<UpdateCheckView["installed"]["source"]>, string> = {
  "build-info": "取自构建信息",
  "package.json": "取自 package.json",
};

export function UpdateCheckCard({ showAutoCheckSwitch = false }: { showAutoCheckSwitch?: boolean }) {
  const [view, setView] = useState<UpdateCheckView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [savingSwitch, setSavingSwitch] = useState(false);

  const busy = checking || savingSwitch;
  // 新的读取或手动操作开始后，之前的状态响应和报错都已过期。
  const refreshId = useRef(0);
  const load = useCallback(async () => {
    const id = ++refreshId.current;
    try {
      const data = await fetchJson<UpdateCheckView>("/api/app/update/status");
      if (id !== refreshId.current) return;
      setView(data);
      setLoadError(null);
      setActionMessage(null);
    } catch (error) {
      if (id !== refreshId.current) return;
      // 读不到结论也要把卡片留着：这块界面的用处就是交代「现在知不知道有没有新版本」。
      // 清掉旧的操作提示，让这次读取错误成为最新可见的反馈。
      setLoadError(error instanceof Error ? error.message : "更新状态读取失败");
      setActionMessage(null);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 页面恢复可见时刷新本机状态：后台定时检查可能刚更新了结论，
  // 这里只读本机 status，不会再次访问发布源。
  useEffect(() => {
    if (busy) return;
    const refreshWhenVisible = () => {
      if (document.visibilityState === "visible") void load();
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => document.removeEventListener("visibilitychange", refreshWhenVisible);
  }, [busy, load]);

  const handleCheck = useCallback(async () => {
    refreshId.current++;
    setChecking(true);
    setActionMessage(null);
    setLoadError(null);
    try {
      const data = await fetchJson<UpdateCheckView>("/api/app/update/check", { method: "POST" });
      setView(data);
      setLoadError(null);
    } catch (error) {
      const message = error instanceof Error ? error.message : "检查新版本失败";
      // 429 带着后台刚写入的最新结论：有视图就合并进界面；初次读取失败没有视图时重新读本机状态。
      const latestStatus = statusFromError(error);
      if (latestStatus) {
        setView((previous) => previous ? { ...previous, status: latestStatus } : previous);
        if (!view) await load();
      }
      setActionMessage(message);
    } finally {
      setChecking(false);
    }
  }, [load, view]);

  const handleToggle = useCallback(async (next: boolean) => {
    refreshId.current++;
    setSavingSwitch(true);
    setActionMessage(null);
    setLoadError(null);
    try {
      // 更新检查自有的开关走专用接口：全局设置页保存时会整份回写草稿，
      // 页面上不渲染的键若留在草稿里，会把别处刚改的值按旧快照盖回去。
      // PUT 直接返回最新的完整视图，不需要再补一次 GET。
      const data = await fetchJson<UpdateCheckView>("/api/app/update/enabled", {
        method: "PUT",
        body: JSON.stringify({ enabled: next }),
      });
      setView(data);
      setLoadError(null);
    } catch (error) {
      setActionMessage(error instanceof Error ? error.message : "保存设置失败");
    } finally {
      setSavingSwitch(false);
    }
  }, []);

  const status = view?.status ?? null;
  const state: UpdateState = status?.state ?? "unchecked";
  const installed = view?.installed ?? null;
  const since = fmtSince(status?.checkedAt);

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          版本更新检查
          <Badge tone={STATE_TONE[state]}>{STATE_LABEL[state]}</Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-xs text-muted-foreground">
          只查询有没有更新的正式版本，不会自动下载安装。关闭后不再定时联网，仍可手动点「立即检查」。
        </p>

        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm sm:grid-cols-4">
          <div>
            <dt className="text-xs text-muted-foreground">本机版本</dt>
            <dd
              className="mt-0.5 font-medium tabular-nums"
              title={installed?.source ? SOURCE_LABEL[installed.source] : (installed?.reason ?? "本次运行读不到版本依据")}
            >
              {dash(installed?.version)}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">最新版本</dt>
            <dd className="mt-0.5 font-medium tabular-nums">{dash(status?.latestVersion)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">发布时间</dt>
            <dd className="mt-0.5 tabular-nums">{fmtDateTime(status?.publishedAt)}</dd>
          </div>
          <div>
            <dt className="text-xs text-muted-foreground">上次检查</dt>
            <dd className="mt-0.5 tabular-nums">
              {status?.checkedAt ? `${fmtDateTime(status.checkedAt)}${since ? `（${since}）` : ""}` : "—"}
            </dd>
          </div>
        </dl>

        {state === "available" && (
          <div className="flex flex-col gap-1" role="status">
            <p className="text-sm text-warning-foreground">
              有可用新版本 {dash(status?.latestVersion)}。请到发布页下载安装包，核对随包的 SHA256 清单后再升级。
            </p>
            {status?.assetNames && status.assetNames.length > 0 && (
              <p className="text-xs text-muted-foreground break-words">
                本次发布包含：{status.assetNames.join("、")}
              </p>
            )}
          </div>
        )}
        {state === "unavailable" && (
          <p className="text-sm text-muted-foreground" role="status">
            {status?.reason ?? "本次检查没有得出结论"}
          </p>
        )}
        {(loadError || actionMessage) && (
          <p className="text-sm text-destructive-fg" role="alert">
            {actionMessage ?? loadError}
          </p>
        )}

        {showAutoCheckSwitch && (
          <ControlRow
            reverse
            control={<Switch checked={view?.enabled === true} disabled={busy || !view} onCheckedChange={(c) => void handleToggle(c)} />}
            label="自动检查新版本"
            description="开启后每台服务器与扫描端各自定期联网查询一次；关闭只停掉定时查询。"
          />
        )}

        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => void handleCheck()} disabled={busy}>
            <RefreshCw className={checking ? "animate-spin" : undefined} />
            {checking ? "检查中…" : "立即检查"}
          </Button>
          {(state === "available" || state === "current") && status?.latestUrl && (
            <a
              href={status.latestUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-sm text-primary underline-offset-4 hover:underline"
            >
              <ExternalLink className="size-3.5" />
              打开发布页
            </a>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
