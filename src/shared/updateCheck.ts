/**
 * 「发现新版本」的共享契约（Issue #321）。
 *
 * 为什么放在 shared：服务端取最新发布、管理员控制台与扫描端提示卡读的是同一份判据，
 * 各写一套就会出现「管理台说有新版本、扫描端说已是最新」。本文件只做类型与纯计算，
 * 不碰网络、不碰数据库，两端都能引用。
 *
 * 口径与 buildInfo 一致：拿不到依据的字段为 null，界面显示「—」并说明原因，
 * 不用当前时间顶替检查时刻、也不在版本未知时断言「已是最新」。
 */

/** 结构版本号：字段含义变化时递增，读取端按白名单判定，避免旧记录被当成新语义读。 */
export const UPDATE_CHECK_SCHEMA = 1;

/** 发布来源写死在本仓库，不接受请求传参：能指定任意 URL 就等于给服务端开了出站代理。 */
export const RELEASE_REPO = "Dalian-No-5-Middle-School-I-T-C/Project-X";
export const LATEST_RELEASE_API_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
export const LATEST_RELEASE_PAGE_URL = `https://github.com/${RELEASE_REPO}/releases/latest`;

/**
 * 兜底值不是版本号。
 * `readServerVersion()` 取不到 package.json 时返回 `0.0.0`，若拿它比对，
 * 任何最新发布都比它大，管理员会永远看到「有新版本」——这正是这条判据要避免的误报。
 */
const UNKNOWN_VERSION_SENTINEL = "0.0.0";

export type VersionParts = {
  major: number;
  minor: number;
  patch: number;
  /** `2.8.0-rc.1` 的 `rc.1`；无预发布标记为 null。 */
  prerelease: string | null;
};

/**
 * 接受 `2.7.1`、`v2.7.1`、`V1.9.6`（仓库里真实存在过大写 V 的标签）与带预发布标记的形式。
 * 不接受只有两段的 `2.7`：历史包里有这种写法，但补齐成 `2.7.0` 会把「没说清」读成「说清了」，
 * 所以判为无法确定，交给调用方说明原因。
 */
export function parseVersion(raw: unknown): VersionParts | null {
  if (typeof raw !== "string") return null;
  const text = raw.trim().replace(/^[vV]/, "");
  if (!text || text === UNKNOWN_VERSION_SENTINEL) return null;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(text);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return { major, minor, patch, prerelease: match[4] ?? null };
}

/** 本机版本是否足以判断新旧；取不到、或取到兜底值时为 false。 */
export function isVersionComparable(raw: unknown): raw is string {
  return parseVersion(raw) !== null;
}

/**
 * SemVer 预发布标识比较：按点拆分逐段判断。
 * - 纯数字段按数值比较（`rc.2` 低于 `rc.10`，按字符串比会反）；
 * - 数字段低于非数字段（`1.0.0-1` < `1.0.0-alpha`）；
 * - 非数字段按 ASCII 字符串比较；
 * - 前缀完全相同时，段数少的更低（`rc.2` < `rc.2.1`）。
 */
function comparePrerelease(left: string, right: string): number {
  const leftParts = left.split(".");
  const rightParts = right.split(".");
  const length = Math.min(leftParts.length, rightParts.length);
  for (let index = 0; index < length; index += 1) {
    const a = leftParts[index];
    const b = rightParts[index];
    if (a === b) continue;
    const aNumeric = /^\d+$/.test(a);
    const bNumeric = /^\d+$/.test(b);
    if (aNumeric && bNumeric) {
      const an = Number(a);
      const bn = Number(b);
      if (an !== bn) return an > bn ? 1 : -1;
      continue;
    }
    if (aNumeric !== bNumeric) return aNumeric ? -1 : 1;
    return a < b ? -1 : 1;
  }
  if (leftParts.length === rightParts.length) return 0;
  return leftParts.length > rightParts.length ? 1 : -1;
}

/**
 * 返回 `a - b` 的符号；任一侧无法解析时返回 null（调用方必须走「无法确定」分支）。
 * 预发布版本低于同号正式版，与 semver 一致；同号且都有预发布标记时按 SemVer 规则比较。
 */
export function compareVersions(a: unknown, b: unknown): number | null {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return null;
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return comparePrerelease(left.prerelease, right.prerelease);
}

/** 随包文件名的收录上限：结论要落库，不封顶就会顶爆读取端的记录上限而整条被判为不可用。 */
export const MAX_ASSET_NAMES = 12;
export const MAX_ASSET_NAME_CHARS = 120;

/** `GET /repos/{owner}/{repo}/releases/latest` 响应里我们要用的子集。 */
export type LatestRelease = {
  tag: string;
  /** 从 tag 解析出来的版本号，已去掉前缀 v。 */
  version: string;
  name: string | null;
  /** ISO-8601；GitHub 没给时为 null，界面显示「—」而不是猜测。 */
  publishedAt: string | null;
  /** 发布页链接；接口没给 html_url 时用仓库发布页兜底，保证「去看看」始终点得动。 */
  url: string;
  /** 随包文件名，用于说明这次发布提供了什么（安装包、校验清单）。 */
  assetNames: string[];
};

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function isoDateTime(value: unknown): string | null {
  const raw = text(value);
  if (!raw) return null;
  const parsed = new Date(raw);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * 发布页链接只接受 https 的 http(s) 地址，其它一律回落到仓库发布页。
 * 两个原因：这个值会从接口一路渲染成界面里的 `href`，`javascript:` 之类的写法进去就是
 * 现成的点击即执行；而扫描端壳只放行 `https:` 外链（`electron/main.cjs` 的 F-5 闸门），
 * 放进一个 http 地址，「打开发布页」在打包版里会静默点不动。
 */
function releaseLink(value: unknown): string {
  const raw = text(value);
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === "https:" && parsed.hostname) return parsed.toString();
    } catch {
      // 落回兜底地址：界面需要一个始终点得动的入口，而不是一个空链接。
    }
  }
  return LATEST_RELEASE_PAGE_URL;
}

/**
 * 把 GitHub 返回的任意 JSON 收敛成 `LatestRelease | null`。
 *
 * 只接受「tag 里带得出一个可比较的版本号」这一种情况：草稿和预发布不会出现在
 * `/releases/latest` 里，但万一来源换了口径（自定义代理返回旧结构），
 * 与其拿一个读不懂的 tag 断言有新版本，不如判为没有可用信息。
 */
export function normalizeLatestRelease(raw: unknown): LatestRelease | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  // 只接受正式发布：GitHub 的 latest 接口会过滤草稿与预发布，自定义镜像未必，
  // 明确标记为草稿/预发布或 tag 自带预发布后缀的记录一律忽略。
  if (data.draft === true || data.prerelease === true) return null;
  const tag = text(data.tag_name);
  if (!tag) return null;
  const parts = parseVersion(tag);
  if (!parts || parts.prerelease !== null) return null;
  const assets = Array.isArray(data.assets) ? data.assets : [];
  // 随包文件名要落库，所以这里就限死数量与长度：不封顶的话一份异常长的资产清单会让落库结论
  // 超过读取上限，整条记录被判为「没有结论」，新鲜度闸门随之失效，定时器就会反复联网。
  const assetNames = assets
    .map((asset) => (asset && typeof asset === "object" ? text((asset as Record<string, unknown>).name) : null))
    .filter((name): name is string => name !== null)
    .slice(0, MAX_ASSET_NAMES)
    .map((name) => name.slice(0, MAX_ASSET_NAME_CHARS));
  const version = tag.replace(/^[vV]/, "");
  return {
    tag,
    version,
    name: text(data.name),
    publishedAt: isoDateTime(data.published_at) ?? isoDateTime(data.created_at),
    url: releaseLink(data.html_url),
    assetNames,
  };
}

export type UpdateState =
  /** 这台实例还没成功查到过最新发布（开关刚打开、或从未触发）。 */
  | "unchecked"
  /** 有比本机更新的正式发布。 */
  | "available"
  /** 本机版本不小于最新发布。 */
  | "current"
  /** 最近一次检查没拿到可用结论：网络不通、返回不认识、本机版本判不出来。 */
  | "unavailable";

/**
 * 落库与接口返回的都是这一份结论；界面按 state 分支渲染，缺依据的格子显示「—」。
 * `latest*` 在 unavailable 时保留上一次的值没有意义，所以由 `buildUpdateStatus` 统一清空。
 */
export type UpdateStatus = {
  schema: number;
  state: UpdateState;
  /** 最近一次**得到结论**的时刻（available/current/unavailable 都算得到结论）。 */
  checkedAt: string | null;
  /** 本机版本，判据来源；null 表示这台实例说不出自己是什么版本。 */
  currentVersion: string | null;
  latestVersion: string | null;
  latestTag: string | null;
  latestUrl: string | null;
  publishedAt: string | null;
  assetNames: string[];
  /** unavailable / unchecked 时的说明文案；有结论时为 null。 */
  reason: string | null;
};

export function emptyUpdateStatus(reason: string): UpdateStatus {
  return {
    schema: UPDATE_CHECK_SCHEMA,
    state: "unchecked",
    checkedAt: null,
    currentVersion: null,
    latestVersion: null,
    latestTag: null,
    latestUrl: null,
    publishedAt: null,
    assetNames: [],
    reason,
  };
}

/** 检查失败：保留「没结论」这件事本身，不把旧结论接着当成当前结论展示。 */
export function unavailableUpdateStatus(input: {
  checkedAt: string;
  currentVersion: string | null;
  reason: string;
}): UpdateStatus {
  return {
    schema: UPDATE_CHECK_SCHEMA,
    state: "unavailable",
    checkedAt: input.checkedAt,
    currentVersion: input.currentVersion,
    latestVersion: null,
    latestTag: null,
    latestUrl: null,
    publishedAt: null,
    assetNames: [],
    reason: input.reason,
  };
}

/**
 * 拿到最新发布后与本机版本比一次。
 * 调用方必须给得出一份可用的发布记录；问不到发布时走 `unavailableUpdateStatus`，不在这里充数。
 * 本机版本判不出来时同样落到 unavailable——「有新版本」和「已是最新」都需要一个可信的基准。
 */
export function resolvedUpdateStatus(input: {
  checkedAt: string;
  currentVersion: string | null;
  release: LatestRelease;
}): UpdateStatus {
  const { checkedAt, release } = input;
  const current = input.currentVersion;
  // 本机可以是预发布版本（如 2.8.0-rc.1）与正式版比较；发布侧必须是正式版，
  // 避免绕过归一化拿草稿/预发布记录直接算出「发现新版本」。
  const releaseParts = parseVersion(release.version);
  if (!releaseParts || releaseParts.prerelease !== null) {
    return unavailableUpdateStatus({
      checkedAt,
      currentVersion: current,
      reason: "最新发布记录不是正式版本，无法作为升级依据",
    });
  }
  const order = compareVersions(current, release.version);
  if (order === null) {
    return unavailableUpdateStatus({
      checkedAt,
      currentVersion: current,
      reason: "本机版本号无法确定（取不到 package.json 或格式不认识），无法与最新发布比较",
    });
  }
  return {
    schema: UPDATE_CHECK_SCHEMA,
    state: order < 0 ? "available" : "current",
    checkedAt,
    currentVersion: current,
    latestVersion: release.version,
    latestTag: release.tag,
    latestUrl: release.url,
    publishedAt: release.publishedAt,
    assetNames: release.assetNames,
    reason: null,
  };
}

/** 认识的 state 白名单；库里躺着别的写法一律当作没有记录。 */
const UPDATE_STATES: UpdateState[] = ["unchecked", "available", "current", "unavailable"];
function asUpdateState(value: unknown): UpdateState | null {
  return typeof value === "string" && (UPDATE_STATES as string[]).includes(value) ? (value as UpdateState) : null;
}

/**
 * 把落库的 JSON 收敛成 `UpdateStatus | null`：结构版本不认识、state 不认识、时间字段坏掉都判为没有记录，
 * 让界面回到「还没检查过」而不是把半截数据渲染成结论。
 */
export function normalizeUpdateStatus(raw: unknown): UpdateStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const data = raw as Record<string, unknown>;
  if (data.schema !== UPDATE_CHECK_SCHEMA) return null;
  const state = asUpdateState(data.state);
  if (!state) return null;
  const checkedAt = data.checkedAt === null ? null : isoDateTime(data.checkedAt);
  if (state !== "unchecked" && !checkedAt) return null;
  const assetNames = Array.isArray(data.assetNames)
    ? data.assetNames.filter((name): name is string => typeof name === "string" && name.trim() !== "")
    : [];
  const currentVersion = text(data.currentVersion);
  const latestVersion = text(data.latestVersion);
  let resolvedState = state;
  if (state === "available" || state === "current") {
    const order = compareVersions(currentVersion, latestVersion);
    // 有结论的记录必须两侧都对得上：`state` 与两个版本号不一致时按版本重算，
    // 否则界面会出现「已是最新」旁边挂着一个更高的版本号，而这种自相矛盾的结论
    // 恰恰是管理员最需要信任的时刻。缺任一侧、或库存的最新版本是预发布时判为没有可用记录，
    // 避免旧版本或自定义镜像写入的预发布结论一直被当作正式版升级提示。
    if (!latestVersion || order === null || parseVersion(latestVersion)?.prerelease != null) return null;
    resolvedState = order < 0 ? "available" : "current";
  }
  const hasRelease = resolvedState === "available" || resolvedState === "current";
  return {
    schema: UPDATE_CHECK_SCHEMA,
    state: resolvedState,
    checkedAt,
    currentVersion,
    latestVersion: hasRelease ? latestVersion : null,
    latestTag: hasRelease ? text(data.latestTag) : null,
    latestUrl: hasRelease ? releaseLink(data.latestUrl) : null,
    publishedAt: hasRelease ? isoDateTime(data.publishedAt) : null,
    assetNames: hasRelease ? assetNames : [],
    reason: resolvedState === "current" ? null : text(data.reason),
  };
}

/**
 * 用运行期的本机版本复核一遍已存结论（Issue #321 评审）。
 *
 * 落库的结论记录的是「检查那一刻的本机版本」。管理员装完新包重启后，12 小时有效期内
 * 界面会出现「本机版本 2.8.0」与徽标「发现新版本 2.8.0」并列——同一个数字既是被装的版本
 * 又是待装的版本。这里按当前运行版本重算一次状态，让升级本身就把结论纠正过来，
 * 不必等到下一次联网。两侧版本都判不出来时保持原样，不猜。
 */
export function reconcileStatusWithInstalled(status: UpdateStatus, installedVersion: string | null): UpdateStatus {
  if (status.state !== "available" && status.state !== "current") return status;
  if (!status.latestVersion || !status.checkedAt) return status;
  if (installedVersion && installedVersion === status.currentVersion) return status;
  const order = compareVersions(installedVersion, status.latestVersion);
  if (order === null) {
    // 本机版本现在判得出来了却和记录里的对不上，说明这台实例刚换过包：结论作废比硬留着更诚实。
    return unavailableUpdateStatus({
      checkedAt: status.checkedAt,
      currentVersion: installedVersion,
      reason: "本机版本已变化，上一次的检查结论不再适用，请重新检查",
    });
  }
  return { ...status, currentVersion: installedVersion, state: order < 0 ? "available" : "current" };
}

/** 检查失败的原因只带类别，不带目标主机与内网地址（与控制台其余端点的脱敏口径一致）。 */
export const UPDATE_REASON_NETWORK = "无法连接发布页（网络不通或被拦截）";
export const UPDATE_REASON_TIMEOUT = "检查发布页超时";
export const UPDATE_REASON_REJECTED = "发布页返回未被接受（限流或服务不可用）";
export const UPDATE_REASON_BAD_PAYLOAD = "发布页返回的内容不认识";
export const UPDATE_REASON_TOO_LARGE = "发布页返回的内容过大，按不可信内容忽略";
