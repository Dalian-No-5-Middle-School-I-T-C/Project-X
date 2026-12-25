// v1.6.0: API 基础地址支持运行时配置
// Web 端优先级: localStorage > VITE_PROJECTX_API_BASE > 空（相对路径）
// 扫描端始终使用本机相对路径；远端服务器仅供 scanner upload API 使用。
import {
  API_KEYS_BY_SERVER_KEY,
  API_KEY_OWNER_KEY,
  LEGACY_API_KEY_UNOWNED_SENTINEL,
  normalizeServerUrl,
  readServerUrl,
} from "../lib/scannerMode";
import { assertCredentialTransportAllowed } from "../lib/remoteCredentialTransport";
import { MEDIA_TICKET_MAX_PER_USER } from "../../../../shared/mediaTicketLimits";
function getViteEnv(): Record<string, string | undefined> | undefined {
  try { return (import.meta as unknown as { env?: Record<string, string | undefined> })?.env; } catch { return undefined; }
}
function isScannerBuild(): boolean {
  const env = getViteEnv();
  if (!env) return true; // Node/tsx 无 env 时视为 scanner：本地优先，保证离线回退与冒烟可用
  return env.VITE_BUILD_TARGET === "scanner";
}
function getApiBase(): string {
  if (isScannerBuild()) return "";
  return readServerUrl() || (getViteEnv()?.VITE_PROJECTX_API_BASE ?? "").replace(/\/+$/, "");
}

/**
 * 安全（R32）：跨机明文 HTTP 上不发凭据。
 *
 * 只管**运行时填写**的服务器地址（`projectx_server_url`）：那是老师在界面上敲进去的，
 * 少写一个 `s` 就变成明文，扫描端已有勾选入口可以显式放行。
 * `VITE_PROJECTX_API_BASE` 不在此列——它是部署方在构建期写死的选择，
 * 内网明文部署的 Web 端不该被一个没有界面无从勾选的闸门堵死。
 */
function assertRuntimeConfiguredTransportAllowed(): void {
  if (isScannerBuild()) return;
  const runtimeBase = readServerUrl();
  if (runtimeBase) assertCredentialTransportAllowed(runtimeBase);
}

// 安全审计（F-6 + 审查 P1-4）：API Key 按归一化服务器地址分槽存储并带 30 天过期时间；
// 兼容旧单槽 `projectx_api_key`（仅在未记录归属服务器或归属匹配目标服务器时回退，绝不把 A 服密钥串发给 B 服）。
const API_KEY_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000;

type StoredKeyEntry = { v: 1; k: string; exp: number };

function normalizeKeyScopeUrl(url?: string | null): string {
  const normalized = normalizeServerUrl(url);
  if (!normalized) return "";
  try {
    const parsed = new URL(normalized);
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
  } catch {
    return normalized.replace(/\/+$/, "");
  }
}

function readLegacyApiKeyEntry(): StoredKeyEntry | null {
  const raw = localStorage.getItem("projectx_api_key");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { v?: number; k?: string; exp?: number };
    if (parsed?.v === 1 && typeof parsed.k === "string") {
      if (typeof parsed.exp === "number" && Date.now() > parsed.exp) {
        localStorage.removeItem("projectx_api_key");
        localStorage.removeItem(API_KEY_OWNER_KEY);
        return null;
      }
      return { v: 1, k: parsed.k, exp: typeof parsed.exp === "number" ? parsed.exp : Date.now() + API_KEY_EXPIRE_MS };
    }
  } catch { /* 旧格式纯字符串，按未过期处理 */ }
  return { v: 1, k: raw, exp: Date.now() + API_KEY_EXPIRE_MS };
}

function readPerServerKeyMap(): Record<string, StoredKeyEntry> {
  try {
    const raw = localStorage.getItem(API_KEYS_BY_SERVER_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, StoredKeyEntry>)
      : {};
  } catch {
    return {};
  }
}

function writePerServerKeyMap(map: Record<string, StoredKeyEntry>): void {
  try {
    if (Object.keys(map).length === 0) localStorage.removeItem(API_KEYS_BY_SERVER_KEY);
    else localStorage.setItem(API_KEYS_BY_SERVER_KEY, JSON.stringify(map));
  } catch {
    /* ignore */
  }
}

export function getStoredApiKey(serverUrl?: string | null): string | null {
  try {
    const currentConfigured = normalizeKeyScopeUrl(readServerUrl());
    const scope = normalizeKeyScopeUrl(serverUrl !== undefined ? serverUrl : currentConfigured);
    if (scope) {
      const map = readPerServerKeyMap();
      const entry = map[scope];
      if (entry && entry.v === 1 && typeof entry.k === "string") {
        if (typeof entry.exp === "number" && Date.now() > entry.exp) {
          delete map[scope];
          writePerServerKeyMap(map);
        } else {
          return entry.k;
        }
      }
      const rawLegacyOwner = localStorage.getItem(API_KEY_OWNER_KEY);
      if (rawLegacyOwner === LEGACY_API_KEY_UNOWNED_SENTINEL) return null;
      const legacyOwner = normalizeKeyScopeUrl(rawLegacyOwner);
      if (legacyOwner) {
        if (legacyOwner !== scope) return null;
      } else {
        // 旧版单槽未记录归属地址时，只允许当前已配置的服务器地址读取；归属不明确或切服目标禁止回退读取，防止串钥。
        if (!currentConfigured || currentConfigured !== scope) return null;
      }
      return readLegacyApiKeyEntry()?.k ?? null;
    }
    // 未指定服务器地址（空 scope）时，只要旧单槽已明确归属某台服务器或已被标为无主，绝不泄露该密钥。
    if (localStorage.getItem(API_KEY_OWNER_KEY)) return null;
    return readLegacyApiKeyEntry()?.k ?? null;
  } catch {
    return null;
  }
}

export function storeApiKey(key: string | null, serverUrl?: string | null): void {
  try {
    const currentConfigured = normalizeKeyScopeUrl(readServerUrl());
    const scope = normalizeKeyScopeUrl(serverUrl !== undefined ? serverUrl : currentConfigured);
    const map = readPerServerKeyMap();
    const rawLegacyOwner = localStorage.getItem(API_KEY_OWNER_KEY);
    const legacyOwner = rawLegacyOwner && rawLegacyOwner !== LEGACY_API_KEY_UNOWNED_SENTINEL
      ? normalizeKeyScopeUrl(rawLegacyOwner)
      : "";
    const preserveTarget = legacyOwner || (!rawLegacyOwner ? currentConfigured : "");
    if (preserveTarget && scope && preserveTarget !== scope && !map[preserveTarget]) {
      const legacy = readLegacyApiKeyEntry();
      if (legacy) {
        map[preserveTarget] = legacy;
        writePerServerKeyMap(map);
        localStorage.setItem(API_KEY_OWNER_KEY, preserveTarget);
      }
    }
    if (!key) {
      if (scope) {
        delete map[scope];
        writePerServerKeyMap(map);
      }
      const effectiveRawOwner = localStorage.getItem(API_KEY_OWNER_KEY);
      const effectiveLegacyOwner = effectiveRawOwner && effectiveRawOwner !== LEGACY_API_KEY_UNOWNED_SENTINEL
        ? normalizeKeyScopeUrl(effectiveRawOwner)
        : "";
      if (!scope || effectiveLegacyOwner === scope || (!effectiveRawOwner && currentConfigured === scope)) {
        localStorage.removeItem("projectx_api_key");
        if (scope) localStorage.setItem(API_KEY_OWNER_KEY, scope);
        else localStorage.removeItem(API_KEY_OWNER_KEY);
      }
      return;
    }
    const entry: StoredKeyEntry = { v: 1, k: key, exp: Date.now() + API_KEY_EXPIRE_MS };
    if (scope) {
      map[scope] = entry;
      writePerServerKeyMap(map);
      localStorage.setItem(API_KEY_OWNER_KEY, scope);
    } else {
      localStorage.removeItem(API_KEY_OWNER_KEY);
    }
    localStorage.setItem("projectx_api_key", JSON.stringify(entry));
  } catch {
    /* ignore */
  }
}

function getRemoteScannerBase(): string {
  // v2.5.6：统一归一化，杜绝「192.168.1.100:5174」这类缺 scheme 的地址
  // 让 fetch 抛 TypeError、请求发不出去却让服务端无日志可查。
  return readServerUrl();
}

let scannerRemoteGatePromise: Promise<void> | null = null;

/**
 * 本地壳在第一次远端请求前先让主进程装好 Chromium 编码限制。
 *
 * 请求一创建，accepted encodings 就固定了；等 onBeforeRequest 看到它再补
 * Network.setAcceptedEncodings 改不回来，只能取消这一发。这里先把限制装好，
 * 让后续 fetch 从创建时就只接受 gzip/deflate。远端壳加载前已装好，直接跳过；
 * 非 Electron 页面（Vite 开发页）没有这条路由，404 视为不需要。
 */
export function ensureScannerRemoteGate(): Promise<void> {
  if (scannerRemoteGatePromise) return scannerRemoteGatePromise;
  if (typeof window === "undefined" || !isScannerBuild()) return Promise.resolve();
  const hostname = (window as { location?: { hostname?: string } }).location?.hostname ?? "";
  const localShell = hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1" || hostname === "[::1]";
  if (!localShell) return Promise.resolve();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  scannerRemoteGatePromise = fetch("/api/app/brotli-gate", {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: "{}",
    signal: controller.signal,
  }).then(async (res) => {
    if (res.status === 404) return;
    if (res.ok) return;
    let message = "扫描端安全通道未就绪";
    try {
      const body = (await res.json()) as { message?: string };
      if (body?.message) message = body.message;
    } catch { /* keep default */ }
    throw Object.assign(new Error(message), { code: "BROTLI_GATE_UNAVAILABLE" });
  }).catch((error) => {
    scannerRemoteGatePromise = null;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw Object.assign(new Error("扫描端安全通道准备超时"), { code: "BROTLI_GATE_UNAVAILABLE" });
    }
    throw error;
  }).finally(() => clearTimeout(timer));
  return scannerRemoteGatePromise;
}

let authToken: string | null = null;

export function apiUrl(url: string): string {
  const base = getApiBase();
  if (!base || /^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return url;
  }
  return url.startsWith("/") ? `${base}${url}` : `${base}/${url}`;
}

export function getAuthToken(): string | null {
  // 安全审计（P1）：认证主通道为 HttpOnly Cookie。同源部署下登录响应不携带 token，
  // 此处的内存 token 仅存在于跨域 API 模式（getApiBase() 非空、无法共享 Cookie）时，
  // 从登录响应一次性取得并仅存于内存 —— 绝不写入 localStorage，避免 XSS 窃取长期令牌。
  return authToken;
}

export function setAuthToken(token: string | null): void {
  authToken = token;
}

function notifyUnauthorized(): void {
  setAuthToken(null);
  // 安全（R30）：会话失效时把已签发的媒体票据一并丢掉，别让缓存继续产出注定 401 的 URL。
  ticketCache.clear();
  window.dispatchEvent(new Event("projectx:unauthorized"));
}

/** 跨域 API 模式（getApiBase() 非空）：无法共享 HttpOnly Cookie，需用内存 token 兜底。 */
function isCrossOriginApiMode(): boolean {
  return Boolean(getApiBase());
}

/**
 * 这条请求会不会自己带出凭据（安全 R32 评审 B5）。
 *
 * 原先闸门挂在「本机已存有 token / API Key」上，于是**第一次登录**恰好漏在外面：
 * 那时两者都为空，而登录请求的 body 里就是明文账号口令——配置了跨机 http 地址的
 * Web 端会把管理员口令直接发出去，正是 R32 要挡的那件事。
 * 所以判据不能看「本机存了什么」，要看「这条请求要发什么」。
 *
 * 仍按「带凭据才拦」而不是无条件拦：`/api/app/health` 这类无凭据探测要能继续发出去，
 * 界面才分得清「服务器不可达」与「服务器可达但凭据被闸门挡下」（见 remoteCredentialTransport 的口径说明）。
 *
 * 三种 body 形态分开判：
 *  - JSON 字符串按**带引号的键名 + 冒号**匹配，所以 `{"note":"password"}` 这种值里含字的不会被误判；
 *  - `URLSearchParams` 序列化出来是 `password=xxx`（没有引号），只能按键名判；
 *  - `FormData` 同理按键名，且只看键不看值。
 */
const CREDENTIAL_BODY_PATTERN = /"(password|oldPassword|newPassword|confirmPassword|initialPassword|api_key|apiKey|token|authorization)"\s*:/i;
const CREDENTIAL_KEY_PATTERN = /(password|passwd|api_?key|authorization|token)/i;

export function bodyCarriesCredentials(body: unknown): boolean {
  if (typeof body === "string") return CREDENTIAL_BODY_PATTERN.test(body);
  if (body instanceof URLSearchParams) {
    for (const key of body.keys()) if (CREDENTIAL_KEY_PATTERN.test(key)) return true;
    return false;
  }
  if (typeof FormData !== "undefined" && body instanceof FormData) {
    for (const key of body.keys()) if (CREDENTIAL_KEY_PATTERN.test(key)) return true;
  }
  return false;
}

/** 本次请求是否需要先过传输安全闸门（凭据随请求外发，或本机已有凭据会被附上）。 */
function requestSendsCredentials(opts: { token?: string | null; apiKey?: string | null; body?: unknown }): boolean {
  return Boolean(opts.token || opts.apiKey) || bodyCarriesCredentials(opts.body);
}

export async function fetchJson<T>(url: string, options?: RequestInit): Promise<T> {
  const token = getAuthToken();
  const crossOrigin = isCrossOriginApiMode();
  // v1.6.0: 同时支持 Api-Key header
  const storedApiKey = isScannerBuild() ? null : getStoredApiKey();
  if (crossOrigin && requestSendsCredentials({ token, apiKey: storedApiKey, body: options?.body })) {
    assertRuntimeConfiguredTransportAllowed();
  }
  const headers = new Headers(options?.headers);
  // 安全审计（P1）：同源部署下认证主通道 = HttpOnly Cookie（credentials: include），
  // 不携带 Bearer；仅跨域 API 模式（Cookie 无法跨站点携带）才附加内存 token 的 Bearer。
  if (token && crossOrigin && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (storedApiKey && !headers.has("X-Api-Key")) {
    headers.set("X-Api-Key", storedApiKey);
  }
  // 字符串 body 一律按 JSON 发送：fetch 对字符串默认给 text/plain，express.json()
  // 只解析 application/json，缺此头会导致 req.body 为空、后端 400（如全局设置保存）。
  if (typeof options?.body === "string" && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const response = await fetch(apiUrl(url), { ...options, headers, credentials: "include" });
  if (!response.ok) {
    let message = response.statusText;
    let body: Record<string, unknown> | null = null;
    try {
      body = (await response.json()) as Record<string, unknown>;
      if (typeof body.message === "string") message = body.message;
      else if (typeof body.error === "string") message = body.error;
    } catch {
      const text = await response.text().catch(() => "");
      if (text) message = text;
    }
    const error = new Error(message) as Error & { status?: number };
    error.status = response.status;
    if (body) Object.assign(error, body);
    // P1-3: 全局记录 API 错误，即使调用方 .catch(() => {}) 也不会完全吞掉
    console.warn(`[API] ${options?.method ?? "GET"} ${url} 失败 (${response.status}): ${message}`);
    if (response.status === 401 && !url.includes("/api/auth/login")) {
      notifyUnauthorized();
    }
    throw error;
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function authFetch(url: string, options?: RequestInit): Promise<Response> {
  const token = getAuthToken();
  const crossOrigin = isCrossOriginApiMode();
  const storedApiKey = isScannerBuild() ? null : getStoredApiKey();
  // 安全（R32）：闸门失败要变成 rejected promise，不能同步抛——调用方普遍只 .catch 异步错误。
  // 判据同 `fetchJson`：登录/改密这类「本机还没有令牌但 body 里带口令」的请求同样要过闸门（评审 B5）。
  if (crossOrigin && requestSendsCredentials({ token, apiKey: storedApiKey, body: options?.body })) {
    try {
      assertRuntimeConfiguredTransportAllowed();
    } catch (error) {
      return Promise.reject(error);
    }
  }
  const headers = new Headers(options?.headers);
  if (token && crossOrigin && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  if (storedApiKey && !headers.has("X-Api-Key")) {
    headers.set("X-Api-Key", storedApiKey);
  }
  // 安全审计（F-6/P1）：认证主通道 = HttpOnly Cookie。credentials: include 使服务端
  // Set-Cookie 的 projectx_auth_token 自动随请求发送；仅跨域 API 模式附加内存 token 的 Bearer。
  return fetch(apiUrl(url), { ...options, headers, credentials: "include" });
}

function deriveServerBaseFromApiUrl(resolved: string, fallbackBase: string): string {
  try {
    const parsed = new URL(resolved);
    // 使用 lastIndexOf("/api/") 以兼容部署前缀本身包含 `/api/` 的反向代理路径（如 `/api/school-b/api/...`）。
    const apiIdx = parsed.pathname.lastIndexOf("/api/");
    if (apiIdx >= 0) {
      const prefix = parsed.pathname.slice(0, apiIdx).replace(/\/+$/, "");
      return `${parsed.origin}${prefix}`;
    }
    const pathname = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
  } catch {
    return fallbackBase;
  }
}

export function isResolvedUrlMatchingServerBase(resolvedUrl: string, serverBase: string): boolean {
  const normBase = normalizeKeyScopeUrl(serverBase);
  if (!normBase) return false;
  try {
    const target = new URL(resolvedUrl);
    const base = new URL(normBase);
    if (target.origin !== base.origin) return false;
    const basePath = base.pathname.replace(/\/+$/, "");
    const targetPath = target.pathname;
    if (basePath && targetPath !== basePath && !targetPath.startsWith(`${basePath}/`)) {
      return false;
    }
    const relativePath = basePath ? targetPath.slice(basePath.length) : targetPath;
    // 相对路径含 `/api/` 时必须直接以唯一的 `/api/` 开头，防止把根路径密钥发往同域子路径部署（如 `/school-b/api/...` 或 `/api/school-b/api/...`）。
    if (relativePath.includes("/api/") && relativePath.lastIndexOf("/api/") !== 0) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** 扫描端专用：仅把远程上传请求发送到配置的 Project-X 服务器。 */
export async function remoteScannerFetch(
  url: string,
  options?: RequestInit,
  opts?: { serverBase?: string },
): Promise<Response> {
  const isAbsolute = /^[a-z][a-z0-9+.-]*:/i.test(url);
  const base = getRemoteScannerBase();
  if (!isAbsolute && !base) {
    throw new Error("未配置远端服务器地址");
  }
  const resolved = isAbsolute
    ? url
    : `${base}${url.startsWith("/") ? url : `/${url}`}`;

  const headers = new Headers(options?.headers);
  let keyScope: string;
  if (opts?.serverBase !== undefined) {
    keyScope = normalizeKeyScopeUrl(opts.serverBase);
    if (!keyScope || !isResolvedUrlMatchingServerBase(resolved, keyScope)) {
      throw new Error("远端请求目标与服务器基址不一致，拒绝发送凭据");
    }
  } else {
    keyScope = isAbsolute ? deriveServerBaseFromApiUrl(resolved, base) : base;
  }
  const apiKey = headers.has("X-Api-Key") ? null : getStoredApiKey(keyScope);
  const wantsCredential = Boolean(apiKey) || headers.has("X-Api-Key") || headers.has("Authorization");
  // 安全（R32）：跨机明文 HTTP 上不发凭据。不带凭据的探测（健康检查）仍然放行，
  // 这样界面还能区分「服务器不可达」与「服务器可达但凭据被拦下」。
  if (wantsCredential) {
    assertCredentialTransportAllowed(isAbsolute ? resolved : base);
  }
  // 先装好 Chromium 编码限制，再让 fetch 创建远端请求。
  await ensureScannerRemoteGate();
  if (apiKey && !headers.has("X-Api-Key")) {
    headers.set("X-Api-Key", apiKey);
  }
  return fetch(resolved, { ...options, headers });
}

/**
 * 为无法在请求头携带凭据的场景（PDF、图片、SSE、下载）追加 URL 凭据。
 *
 * 安全（R30）：优先使用「单次资源票据」`?mt=`——它由 `/api/auth/media-ticket` 签发，
 * 只绑定「当前用户 + 这一条只读路径 + 时限」。主会话令牌 `?token=` 保留为兜底
 * （同步渲染的 `<img src>` 拿不到异步票据时），但服务端已把它限制在只读媒体白名单内，
 * 泄漏一条 URL 不再等于交出全部接口的只读权限。
 */
const ticketCache = new Map<string, { ticket: string; expiresAt: number }>();

/**
 * 客户端票据缓存上限与服务端 `PROJECTX_MEDIA_TICKET_MAX_PER_USER` 对齐（P2 返修）。
 *
 * 服务端在「单账号已有 N 张票据」时签发第 N+1 张会淘汰最早过期的那张；客户端若不限存，
 * 第 10 张图之后回看第 1 张仍会命中那张**服务端已经丢弃**的票据 URL，请求直接 401。
 * 浏览器读不到运维的环境变量，这里拿到的是默认档位——方向是安全的：客户端存得比服务端
 * 允许得更少，就绝不会留着一条注定失败的票据。
 */
const TICKET_CACHE_CAP = Math.max(1, MEDIA_TICKET_MAX_PER_USER);

function rememberTicket(pathname: string, ticket: string, expiresAt: number): void {
  ticketCache.set(pathname, { ticket, expiresAt });
  // 与服务端同一策略：按「最早过期」淘汰，而不是 Map 插入序——TTL 相同时两者等价，
  // 但显式按过期时间选，未来支持差异化 TTL 时不会悄悄退化成「淘汰最近才签的那张」。
  while (ticketCache.size > TICKET_CACHE_CAP) {
    let oldestPath: string | undefined;
    let oldestExpiry = Number.POSITIVE_INFINITY;
    for (const [path, entry] of ticketCache) {
      if (path === pathname) continue;
      if (entry.expiresAt < oldestExpiry) {
        oldestExpiry = entry.expiresAt;
        oldestPath = path;
      }
    }
    if (oldestPath === undefined) break;
    ticketCache.delete(oldestPath);
  }
}

function pathnameOf(resolvedUrl: string): string {
  try {
    return new URL(resolvedUrl, typeof location !== "undefined" ? location.href : "http://localhost").pathname;
  } catch {
    return resolvedUrl.split("?")[0];
  }
}

/**
 * @param force 忽略缓存里的旧票强制重签（票据被服务端撤销/驱逐后的补救路径）。
 *              force 时不回落旧票——回落等于让调用方再撞一次 401。
 */
async function ensureMediaTicket(pathname: string, force = false): Promise<string | null> {
  const cached = ticketCache.get(pathname);
  if (!force && cached && cached.expiresAt - Date.now() > 15_000) return cached.ticket;
  const fallback = force ? null : cached?.ticket ?? null;
  try {
    const issued = await fetchJson<{ ticket: string; expiresAt: number }>(
      "/api/auth/media-ticket",
      { method: "POST", body: JSON.stringify({ path: pathname }) }
    );
    if (issued?.ticket) {
      rememberTicket(pathname, issued.ticket, Number(issued.expiresAt));
      return issued.ticket;
    }
  } catch (error) {
    console.warn(`[media-ticket] 为 ${pathname} 签发票据失败，本次回落 URL 令牌`, error);
  }
  return fallback;
}

function appendQuery(url: string, key: string, value: string): string {
  const sep = url.includes("?") ? "&" : "?";
  return `${url}${sep}${key}=${encodeURIComponent(value)}`;
}

/**
 * 剥掉 URL 上已有的 URL 凭据（`mt` / `token`），其余查询参数原样保留。
 * 重签/补签的入口可能拿到「已经拼过一次凭据」的 URL（例如直接来自 `img.src`），
 * 再 append 一次就会得到两个 `mt=`：Express 把重复键解析成数组，服务端按非法票据拒绝。
 */
function stripUrlCredentials(url: string): string {
  try {
    const parsed = new URL(url, typeof location !== "undefined" ? location.href : "http://localhost");
    parsed.searchParams.delete("mt");
    parsed.searchParams.delete("token");
    return parsed.toString();
  } catch {
    return url;
  }
}

/**
 * 安全（R32）：跨机明文 HTTP 下不把凭据写进 URL——URL 会进浏览器历史、代理与访问日志，
 * 明文链路上还会被同网段直接读到。这里宁可让资源请求吃 401，也不外送令牌。
 */
function isRuntimeTransportAllowed(): boolean {
  try {
    assertRuntimeConfiguredTransportAllowed();
    return true;
  } catch {
    return false;
  }
}

/** 异步取得票据后再拼 URL：下载、window.open、EventSource 等可控时机都应走这一条。 */
export async function ticketedMediaUrl(url: string): Promise<string> {
  const resolved = stripUrlCredentials(apiUrl(url));
  if (!isCrossOriginApiMode()) return resolved; // 同源：HttpOnly Cookie 足够，URL 里不留任何凭据
  if (!isRuntimeTransportAllowed()) return resolved;
  const pathname = pathnameOf(resolved);
  const ticket = await ensureMediaTicket(pathname);
  if (ticket) return appendQuery(resolved, "mt", ticket);
  const token = getAuthToken();
  return token ? appendQuery(resolved, "token", token) : resolved;
}

/**
 * 同步版本（`<img src>` / `<a href>` 字面量）。
 * 命中缓存则用票据；未命中时先回落 `?token=`，同时后台补签一张，下一次渲染即用票据。
 */
export function urlWithToken(url: string): string {
  const token = getAuthToken();
  const resolved = apiUrl(url);
  if (!token) return resolved;
  if (!isRuntimeTransportAllowed()) return resolved;
  const cached = ticketCache.get(pathnameOf(resolved));
  if (cached && cached.expiresAt > Date.now()) {
    return appendQuery(resolved, "mt", cached.ticket);
  }
  void ensureMediaTicket(pathnameOf(resolved));
  return appendQuery(resolved, "token", token);
}

/** 退出登录/令牌失效时清空票据缓存，避免继续携带已作废的凭据。 */
export function clearMediaTicketCache(): void {
  ticketCache.clear();
}

/** 丢弃某个资源的缓存票据（资源加载 401/403 时用，别让下次渲染继续端出同一张废票）。 */
export function invalidateMediaTicket(url: string): void {
  const resolved = apiUrl(url);
  if (!isCrossOriginApiMode()) return;
  ticketCache.delete(pathnameOf(resolved));
}

/**
 * 重新签发并返回新的资源 URL（P2 返修）：`<img onerror>` 这类「浏览器自己发请求、
 * 拿不到响应码」的场景无法主动探测权限问题，只能在失败后换一张票重试。
 * 入参允许是「已经带过 mt/token 的 URL」（例如直接来自 `img.src`），内部会先剥掉旧凭据。
 * 同源模式下没有票据概念，原样返回。
 */
export async function resignMediaTicketUrl(url: string): Promise<string> {
  if (!isCrossOriginApiMode()) return apiUrl(url);
  const resolved = stripUrlCredentials(apiUrl(url));
  const pathname = pathnameOf(resolved);
  ticketCache.delete(pathname);
  const fresh = await ensureMediaTicket(pathname, true);
  if (fresh) return appendQuery(resolved, "mt", fresh);
  const token = getAuthToken();
  return token ? appendQuery(resolved, "token", token) : resolved;
}

/** P1-14: 媒体资源URL（图片、PDF iframe等）。
 *  同源请求依靠 httpOnly cookie 认证，不暴露 token 在 URL 中；
 *  跨源请求（远端 API 模式）才追加 URL 凭据。 */
export function mediaUrl(url: string): string {
  const base = getApiBase();
  // 同源：cookies 自动发送，不需要 token
  if (!base) return apiUrl(url);
  // 跨源：需要 URL 凭据（优先单次票据）
  return urlWithToken(url);
}
