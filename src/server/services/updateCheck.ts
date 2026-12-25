/**
 * 版本更新检查服务（Issue #321：建议增加自动更新选项）。
 *
 * 做到哪一步：只查「GitHub 上有没有比本机更新的正式发布」并把结论留在本机，
 * 不下载、不安装、不重启服务。安装包尚未代码签名，静默替换的风险由维护者自己承担，
 * 所以这条链路停在「提示」，让管理员自己决定什么时候装。
 *
 * 几个设计约束：
 *  - 目标地址固定为本仓库的 releases/latest，只允许环境变量 `PROJECTX_LATEST_RELEASE_URL`
 *    覆盖（自定义镜像与验收用）。请求体里不出现任何 URL 参数，避免管理接口变成出站代理。
 *  - 学校内网常常出不去，失败是常态而不是异常：每次检查都产出一条带原因的结论存进
 *    `system_settings`，界面按原因显示「—」，不拿旧结论冒充当前结论。
 *  - 开关默认关闭。没经过管理员同意就不让生产服务器主动连外网。
 */
import { getMysqlDb, buildUpsertSQL } from "../db";
import { databaseTimestamp } from "../db/timestamp";
import { readInstalledVersion } from "../lib/installedVersion";
import {
  LATEST_RELEASE_API_URL,
  UPDATE_REASON_BAD_PAYLOAD,
  UPDATE_REASON_NETWORK,
  UPDATE_REASON_REJECTED,
  UPDATE_REASON_TIMEOUT,
  UPDATE_REASON_TOO_LARGE,
  emptyUpdateStatus,
  normalizeLatestRelease,
  normalizeUpdateStatus,
  reconcileStatusWithInstalled,
  resolvedUpdateStatus,
  unavailableUpdateStatus,
  type UpdateStatus,
} from "../../shared/updateCheck";

/** 开关：`1` 才让定时器去查；手动「立即检查」不受它限制，管理员关着也能自己点一次。 */
export const UPDATE_CHECK_ENABLED_KEY = "update_check_enabled";
/** 上一次检查的结论（JSON）。重启后仍能显示上次结果，不用重新联网。 */
export const UPDATE_CHECK_RESULT_KEY = "update_check_last_result";

/** 定时器每 5 分钟醒一次，真实联网节奏由 `CHECK_INTERVAL_HOURS` 控制：开关改动能在几分钟内生效。 */
export const CHECK_TICK_MS = 5 * 60 * 1000;
export const CHECK_INTERVAL_HOURS = 12;
/** 手动检查的最小间隔，防止把管理接口当成刷 GitHub API 的按钮。 */
export const MANUAL_CHECK_MIN_INTERVAL_MS = 60 * 1000;
/** 上次检查没拿到结论时的重试窗口，比正常节奏短得多：内网恢复后不必白等 12 小时。 */
export const FAILED_RETRY_AFTER_HOURS = 1;
/** 结论写入时刻允许落在未来的容差；超出后按过期处理，时钟回拨不会让检查永久停摆。 */
const CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8 * 1000;
/** releases/latest 的正常响应在几十 KB 量级；超过上限说明指针被指到别处。 */
const MAX_RESPONSE_BYTES = 256 * 1024;
/** 落库的结论 JSON 上限：库里的值只可能是本模块写出的结论，超上限按脏数据忽略。 */
const MAX_STORED_STATUS_BYTES = 16 * 1024;

export type UpdateCheckView = {
  /** 管理员是否打开了自动检查。 */
  enabled: boolean;
  /** 本机的比对版本与依据；判不出来时 source 为 null。 */
  installed: { version: string | null; source: "build-info" | "package.json" | null; reason: string | null };
  /** 当前可展示的结论（可能是上一次检查留下的）。 */
  status: UpdateStatus;
};

/** 进程内的在途检查：并发请求复用同一次联网，不重复打 GitHub。 */
let inFlight: Promise<UpdateStatus> | null = null;
let lastAttemptAt = 0;

function releaseUrl(): string | null {
  const override = process.env.PROJECTX_LATEST_RELEASE_URL?.trim();
  const candidate = override || LATEST_RELEASE_API_URL;
  // 只放行 http/https，且拒绝带凭据的地址：环境变量被写坏时宁可判「没配置」，
  // 也不能让服务端拿 file:// 去读盘上的文件。
  if (!/^https?:\/\//i.test(candidate)) return null;
  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

/** 跳转上限：正常只有 GitHub 补斜杠之类的同源规范化，超过即视为异常来源。 */
const MAX_REDIRECT_HOPS = 5;

function discardResponseBody(response: Response): void {
  // 提前返回时把未读的响应体取消掉，避免占着连接直到垃圾回收。
  void response.body?.cancel().catch(() => {});
}

/**
 * 真发一次请求。返回 null 表示「没有可用的最新发布」，并给出原因；
 * 网络失败与返回内容不认识都归到这里，界面据此显示「—」而不是猜。
 *
 * 跳转手动逐跳处理：每一跳发出前都解析地址并校验协议、凭据与 origin，
 * 跨域目标在收到请求之前就被拒绝，不会先替它发出一次 GET；
 * 所有跳共用同一个超时预算，不能靠多跳把等待时间拉长。
 */
async function fetchLatestReleaseOnce(url: string): Promise<{ release: ReturnType<typeof normalizeLatestRelease>; reason: string | null }> {
  const askedOrigin = new URL(url).origin;
  const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  let current = url;
  let response: Response | null = null;
  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let target: URL;
    try {
      target = new URL(current);
    } catch {
      return { release: null, reason: UPDATE_REASON_REJECTED };
    }
    if ((target.protocol !== "http:" && target.protocol !== "https:")
      || target.username || target.password
      || target.origin !== askedOrigin) {
      return { release: null, reason: UPDATE_REASON_REJECTED };
    }
    let hopResponse: Response;
    try {
      hopResponse = await fetch(target.toString(), {
        headers: {
          Accept: "application/vnd.github+json",
          // GitHub REST 要求带 User-Agent，缺它直接被拒。
          "User-Agent": "Project-X-update-check",
        },
        signal,
        redirect: "manual",
      });
    } catch (error) {
      return { release: null, reason: isTimeoutError(error) ? UPDATE_REASON_TIMEOUT : UPDATE_REASON_NETWORK };
    }
    if (hopResponse.status >= 300 && hopResponse.status < 400) {
      const location = hopResponse.headers.get("location");
      discardResponseBody(hopResponse);
      if (!location) return { release: null, reason: UPDATE_REASON_REJECTED };
      try {
        current = new URL(location, target).toString();
      } catch {
        return { release: null, reason: UPDATE_REASON_REJECTED };
      }
      continue;
    }
    response = hopResponse;
    break;
  }
  if (!response) return { release: null, reason: UPDATE_REASON_REJECTED };
  if (!response.ok) {
    discardResponseBody(response);
    return { release: null, reason: UPDATE_REASON_REJECTED };
  }
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    discardResponseBody(response);
    return { release: null, reason: UPDATE_REASON_TOO_LARGE };
  }
  // 按解码后的实际字节判上限，而且边读边判：content-length 在压缩或分块传输下要么是被压缩的
  // 数字、要么干脆没有，等整份进内存再比大小就等于先让这台服务器吃下它。
  let body: string;
  try {
    body = await readCappedBody(response, MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error instanceof BodyTooLargeError) return { release: null, reason: UPDATE_REASON_TOO_LARGE };
    return { release: null, reason: isTimeoutError(error) ? UPDATE_REASON_TIMEOUT : UPDATE_REASON_NETWORK };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return { release: null, reason: UPDATE_REASON_BAD_PAYLOAD };
  }
  const release = normalizeLatestRelease(parsed);
  return release ? { release, reason: null } : { release: null, reason: UPDATE_REASON_BAD_PAYLOAD };
}

/** 响应体超过上限；与网络失败分开，界面才能说明是「内容过大」而不是「连不上」。 */
class BodyTooLargeError extends Error {}

async function readCappedBody(response: Response, cap: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    received += value.byteLength;
    if (received > cap) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLargeError("release payload too large");
    }
    chunks.push(value);
  }
  const merged = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8").decode(merged);
}

async function readSetting(key: string): Promise<string | null> {
  const row = await getMysqlDb().get<{ value: string | null }>(
    "SELECT value FROM system_settings WHERE `key` = ?",
    key
  );
  return row?.value ?? null;
}

async function writeSetting(key: string, value: string): Promise<void> {
  const db = getMysqlDb();
  const sql = buildUpsertSQL(db.dialect, "system_settings", ["key", "value", "updated_at"], ["key"], ["value", "updated_at"]);
  await db.run(sql, key, value, databaseTimestamp());
}

/** 写入自动检查开关。走更新检查专用入口，不让全局设置页整份回写覆盖。 */
export async function setUpdateCheckEnabled(enabled: boolean): Promise<void> {
  await writeSetting(UPDATE_CHECK_ENABLED_KEY, enabled ? "1" : "0");
}

/** 当前开关与已存结论；库还没有这条记录时返回「还没检查过」而不是空对象。 */
export async function getUpdateCheckView(): Promise<UpdateCheckView> {
  const [enabledRaw, storedRaw] = await Promise.all([
    readSetting(UPDATE_CHECK_ENABLED_KEY),
    readSetting(UPDATE_CHECK_RESULT_KEY),
  ]);
  const installed = readInstalledVersion();
  const stored = parseStoredStatus(storedRaw);
  return {
    enabled: enabledRaw === "1",
    installed,
    status: stored
      ? reconcileStatusWithInstalled(stored, installed.version)
      : emptyUpdateStatus("尚未检查过新版本"),
  };
}

async function performCheck(): Promise<UpdateStatus> {
  const checkedAt = new Date().toISOString();
  const installed = readInstalledVersion();
  const url = releaseUrl();
  let status: UpdateStatus;
  if (!url) {
    status = unavailableUpdateStatus({
      checkedAt,
      currentVersion: installed.version,
      reason: "发布页地址配置不可用（PROJECTX_LATEST_RELEASE_URL 不是 http/https 地址）",
    });
  } else {
    const { release, reason } = await fetchLatestReleaseOnce(url);
    if (!release) {
      status = unavailableUpdateStatus({ checkedAt, currentVersion: installed.version, reason: reason ?? UPDATE_REASON_NETWORK });
    } else {
      status = resolvedUpdateStatus({ checkedAt, currentVersion: installed.version, release });
    }
  }
  try {
    await writeSetting(UPDATE_CHECK_RESULT_KEY, JSON.stringify(status));
  } catch (error) {
    // 结论已经问到了，落库失败不该把这次成功的检查显示成失败：界面照常展示本次结果，
    // 代价只是重启后看不到这条历史。真实原因留在服务端日志里。
    console.error("[UpdateCheck] 结论落库失败，本次结果仅在当前进程内有效:", error);
  }
  if (status.state === "unavailable") {
    console.warn(`[UpdateCheck] 检查未得出结论: ${status.reason}`);
  } else {
    console.log(`[UpdateCheck] 本机 ${installed.version ?? "未知"} / 最新发布 ${status.latestVersion ?? "未知"} → ${status.state}`);
  }
  return status;
}

/**
 * 触发一次检查。并发调用共用同一次联网；返回的结论已经落库。
 * `force` 为 false 时受 `MANUAL_CHECK_MIN_INTERVAL_MS` 约束（管理接口的「立即检查」走这条）。
 */
export async function runUpdateCheck(input: { force?: boolean } = {}): Promise<{ status: UpdateStatus; throttled: boolean; retryAfterSeconds: number }> {
  if (inFlight) {
    return { status: await inFlight, throttled: false, retryAfterSeconds: 0 };
  }
  // 时钟被 NTP 或手动校正往回拨时 elapsed 会变成负数；负值不能当成「刚查过」，
  // 否则等待时间会覆盖整段回拨量，管理员可能几天都点不了「立即检查」。
  const elapsed = Date.now() - lastAttemptAt;
  if (!input.force && lastAttemptAt > 0 && elapsed >= 0 && elapsed < MANUAL_CHECK_MIN_INTERVAL_MS) {
    const view = await getUpdateCheckView();
    return {
      status: view.status,
      throttled: true,
      retryAfterSeconds: Math.ceil((MANUAL_CHECK_MIN_INTERVAL_MS - elapsed) / 1000),
    };
  }
  lastAttemptAt = Date.now();
  const task = performCheck().finally(() => { inFlight = null; });
  inFlight = task;
  return { status: await task, throttled: false, retryAfterSeconds: 0 };
}

/**
 * 定时器每醒一次做的事：开关关着就不联网，结论还新也不联网。
 * 单独导出是为了让回归能真调这一次，而不是靠读源码判断闸门写没写对。
 */
export async function runScheduledCheck(intervalHours: number = CHECK_INTERVAL_HOURS): Promise<{ ran: boolean; reason: string | null }> {
  if ((await readSetting(UPDATE_CHECK_ENABLED_KEY)) !== "1") {
    return { ran: false, reason: "自动检查未开启" };
  }
  const stored = await readSetting(UPDATE_CHECK_RESULT_KEY);
  const last = parseStoredStatus(stored);
  if (last?.checkedAt) {
    // 上次没拿到结论时按更短的窗口重试：内网通了以后不该再白等满 12 小时。
    const windowHours = last.state === "unavailable"
      ? Math.min(intervalHours, FAILED_RETRY_AFTER_HOURS)
      : intervalHours;
    // 主机时钟被 NTP 往回调后 checkedAt 会落在未来，年龄恒为负而永远「在有效期内」。
    // 只接受数分钟内的写入容差，未来超出这个范围的记录按过期重查。
    const ageMs = Date.now() - new Date(last.checkedAt).getTime();
    const withinWriteTolerance = ageMs >= -CLOCK_SKEW_TOLERANCE_MS;
    if (withinWriteTolerance && ageMs < windowHours * 60 * 60 * 1000) {
      return { ran: false, reason: "上次检查仍在有效期内" };
    }
  }
  await runUpdateCheck({ force: true });
  return { ran: true, reason: null };
}

/**
 * 落库结论的读取：读不懂就当没有记录，让下一次定时检查重查。
 * 这里必须往下走而不是抛出去——脏值留在库里时，抛错会让每次心跳都失败，
 * 这台机器就再也查不到新版本了，而界面上看着只是「很久没检查」。
 */
function parseStoredStatus(stored: string | null): UpdateStatus | null {
  if (!stored) return null;
  if (Buffer.byteLength(stored, "utf8") > MAX_STORED_STATUS_BYTES) {
    // 不吭声的话，运维只会看到界面一直是「尚未检查」，查不到是这条记录被拒了。
    console.warn(`[UpdateCheck] 落库的检查结论超过 ${MAX_STORED_STATUS_BYTES} 字节上限，按未检查处理`);
    return null;
  }
  try {
    return normalizeUpdateStatus(JSON.parse(stored));
  } catch {
    console.warn("[UpdateCheck] 落库的检查结论读不懂，按未检查处理并重新查询");
    return null;
  }
}

/**
 * 注册定时检查（服务启动时调用，与 `scheduleCleanup` 同一形态，调用方负责 `unref()`）。
 *
 * 每 5 分钟醒一次只为让「刚打开开关」尽快生效，真正联网的节奏由结论的新旧决定：
 * 结论还新就什么都不做，所以进程频繁重启不会变成反复打外网。
 */
export function scheduleUpdateCheck(intervalHours: number = CHECK_INTERVAL_HOURS): NodeJS.Timeout {
  return setInterval(() => {
    runScheduledCheck(intervalHours).catch((error) => {
      // 后台任务不能把异常抛回事件循环：那会让生产服务因为一次外网抖动而退出。
      console.error("[UpdateCheck] 定时检查异常:", error);
    });
  }, CHECK_TICK_MS);
}

/** 回归用：清掉进程内的在途与节流状态，让每个用例都从干净计时开始。 */
export function resetUpdateCheckRuntime(): void {
  inFlight = null;
  lastAttemptAt = 0;
}
