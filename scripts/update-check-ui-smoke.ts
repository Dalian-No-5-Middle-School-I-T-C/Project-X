/**
 * 版本更新检查卡（Issue #321）的挂载回归。
 *
 * 这块界面同时出现在管理员控制台和扫描端「扫描设置」里，两端看到的是同一份结论，
 * 所以要钉住的是渲染结果与交互结果：
 *  - 四种状态各自的标题徽标、缺依据的格子显示「—」而不是 0 或 undefined。
 *  - 「发现新版本」时才给发布页链接，且链接带 rel=noopener（扫描端靠它把外链交给系统浏览器）。
 *  - 点「立即检查」真的发 POST、返回的新结论会刷新界面；被限流时保留上一次结论并显示提示。
 *  - 开关状态取自库里的值，拨动它 PUT 的是更新检查专用开关接口。
 *
 * 运行：npm run verify:update-check-ui
 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://update.test" });
Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, get: () => "visible" });
const globals = new Map<string, PropertyDescriptor | undefined>();
function install(name: string, value: unknown) {
  globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
for (const name of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLAnchorElement", "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLFormElement", "DocumentFragment", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "getComputedStyle", "MutationObserver"]) {
  install(name, name === "window" ? dom.window : (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
install("matchMedia", (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
}));

type Recorded = { url: string; method: string; body: string };
const calls: Recorded[] = [];
/** 状态响应、检查响应、保存响应各自单独设，缺省时按失败返回，逼每个用例显式给出自己要演的那份数据。 */
let statusPayload: Record<string, unknown> = {};
let statusFailure: { status: number; body: Record<string, unknown> } | null = null;
let enabledResponse: Record<string, unknown> = { ok: true, enabled: false };
let checkResponse: { ok: boolean; status: number; body: Record<string, unknown> } = { ok: true, status: 200, body: {} };

install("fetch", async (url: string, options?: { method?: string; body?: BodyInit | null }) => {
  const path = String(url).split("?")[0];
  const method = options?.method ?? "GET";
  calls.push({ url: path, method, body: typeof options?.body === "string" ? options.body : "" });
  const json = path === "/api/app/update/status"
    ? (statusFailure ? statusFailure.body : statusPayload)
    : path === "/api/app/update/check"
      ? checkResponse.body
      : enabledResponse;
  const statusFailureForPath = path === "/api/app/update/status" && statusFailure ? statusFailure : null;
  const okFlag = statusFailureForPath
    ? false
    : path === "/api/app/update/check" ? checkResponse.ok : true;
  const status = statusFailureForPath
    ? statusFailureForPath.status
    : path === "/api/app/update/check" ? checkResponse.status : 200;
  return {
    ok: okFlag,
    status,
    statusText: okFlag ? "OK" : "Error",
    headers: { get: () => null },
    json: async () => json,
    text: async () => JSON.stringify(json),
  };
});

const { createRoot } = await import("react-dom/client");
const { UpdateCheckCard } = await import("../src/apps/answer-card/client/components/UpdateCheckCard");

let failures = 0;
function ok(condition: boolean, label: string): void {
  if (!condition) {
    failures += 1;
    console.error(`  ✗ ${label}`);
    return;
  }
  console.log(`  ✓ ${label}`);
}

const CHECKED_AT = "2026-11-20T09:00:00.000Z";

function view(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ok: true,
    enabled: false,
    installed: { version: "2.7.1", source: "package.json", reason: null },
    status: {
      schema: 1,
      state: "unchecked",
      checkedAt: null,
      currentVersion: "2.7.1",
      latestVersion: null,
      latestTag: null,
      latestUrl: null,
      publishedAt: null,
      assetNames: [],
      reason: "尚未检查过新版本",
    },
    ...over,
  };
}

function statusOf(over: Record<string, unknown>) {
  return (view({ status: { ...(view().status as object), ...over } }) as { status: unknown }).status;
}

const mounted: Array<{ host: HTMLElement; unmount: () => void }> = [];

async function render(props: Record<string, unknown> = {}, payload = view()): Promise<string> {
  statusPayload = payload;
  const host = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(createElement(UpdateCheckCard, props)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  mounted.push({ host, unmount: () => act(() => root.unmount()) });
  return host.textContent ?? "";
}

function click(element: Element | null): void {
  assert.ok(element, "待点击的控件应存在");
  act(() => {
    element!.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function findButton(host: HTMLElement, text: string): HTMLButtonElement | null {
  return Array.from(host.querySelectorAll("button")).find((b) => (b.textContent ?? "").includes(text)) ?? null;
}

// ── 1. 尚未检查 ──────────────────────────────────────────
console.log("\n── 还没检查过");
{
  const text = await render();
  ok(text.includes("版本更新检查"), "卡片标题渲染");
  ok(text.includes("尚未检查"), "状态徽标说明还没查过，而不是「已是最新」");
  ok(text.includes("2.7.1"), "本机版本渲染出来");
  ok((text.match(/—/g) ?? []).length >= 3, "最新发布、发布时间、上次检查三格都留「—」，没有可猜的默认值");
  ok(!text.includes("undefined") && !text.includes("null"), "无 undefined / null 字面串漏到界面");
  ok(text.includes("只查询有没有更新的正式版本"), "交代清楚不会自动下载安装");
}

// ── 2. 发现新版本 ────────────────────────────────────────
console.log("\n── 发现新版本");
let host = mounted[mounted.length - 1].host;
{
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  const payload = view({
    status: statusOf({
      state: "available",
      checkedAt: CHECKED_AT,
      latestVersion: "2.8.0",
      latestTag: "v2.8.0",
      latestUrl: "https://github.com/Dalian-No-5-Middle-School-I-T-C/Project-X/releases/tag/v2.8.0",
      publishedAt: "2026-11-20T08:00:00.000Z",
      assetNames: ["答题卡扫描端-2.8.0-ia32.msi", "SHA256SUMS.txt"],
      reason: null,
    }),
  });
  const text = await render({}, payload);
  host = mounted[mounted.length - 1].host;
  ok(text.includes("发现新版本"), "徽标切到「发现新版本」");
  ok(text.includes("2.8.0"), "最新版本号渲染");
  ok(text.includes("有可用新版本 2.8.0"), "提示里带出版本号");
  ok(text.includes("答题卡扫描端-2.8.0-ia32.msi") && text.includes("SHA256SUMS.txt"),
    "随包文件名在「发现新版本」时展示，运维不用离开应用去发布页确认内容");
  const link = host.querySelector("a");
  ok(link?.getAttribute("href")?.endsWith("/releases/tag/v2.8.0") === true, "发布页链接指向返回的地址");
  ok(String(link?.getAttribute("rel")).includes("noopener"), "外链带 rel=noopener");
  ok(link?.getAttribute("target") === "_blank", "外链在新窗口打开（扫描端交给系统浏览器）");
  ok(/\d{4}\/\d{1,2}\/\d{1,2}/.test(text), "发布时间按本地时刻展开，不甩原始 ISO 串");
  ok(!text.includes(CHECKED_AT), "不把原始 ISO 串直接显示给管理员");
}

// ── 3. 已是最新 ──────────────────────────────────────────
console.log("\n── 已是最新");
{
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  const payload = view({
    status: statusOf({
      state: "current",
      checkedAt: CHECKED_AT,
      latestVersion: "2.7.1",
      latestTag: "v2.7.1",
      latestUrl: "https://github.com/Dalian-No-5-Middle-School-I-T-C/Project-X/releases/tag/v2.7.1",
      publishedAt: "2026-11-01T08:00:00.000Z",
      reason: null,
    }),
  });
  const text = await render({}, payload);
  ok(text.includes("已是最新"), "徽标切到「已是最新」");
  ok(!text.includes("有可用新版本"), "已是最新时不催升级");
}

// ── 4. 无法确定与缺依据 ──────────────────────────────────
console.log("\n── 查不到（内网出不去）");
{
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  const payload = view({
    status: statusOf({
      state: "unavailable",
      checkedAt: CHECKED_AT,
      latestVersion: null,
      latestTag: null,
      latestUrl: null,
      publishedAt: null,
      reason: "无法连接发布页（网络不通或被拦截）",
    }),
  });
  const text = await render({}, payload);
  host = mounted[mounted.length - 1].host;
  ok(text.includes("暂时无法确定"), "失败落到「无法确定」，不显示成「已是最新」");
  ok(text.includes("无法连接发布页"), "把原因如实摆出来");
  ok(host.querySelectorAll("a").length === 0, "没有结论时不给可点的发布链接");
  const dashes = (text.match(/—/g) ?? []).length;
  ok(dashes >= 2, `缺依据的格子留「—」（${dashes} 处），不补一个看起来像数字的东西`);
}

// ── 5. 本机版本也判不出来 ────────────────────────────────
console.log("\n── 本机版本未知");
{
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  const payload = view({
    installed: { version: null, source: null, reason: "取不到 package.json，且本次运行没有构建信息" },
    status: statusOf({ state: "unavailable", checkedAt: CHECKED_AT, reason: "本机版本号无法确定（取不到 package.json 或格式不认识），无法与最新发布比较" }),
  });
  const text = await render({}, payload);
  host = mounted[mounted.length - 1].host;
  ok(!text.includes("0.0.0"), "不拿兜底值 0.0.0 顶替本机版本");
  ok(text.includes("本机版本号无法确定"), "说明为什么给不出结论");
  const installedCell = host.querySelector("dd");
  ok(installedCell?.textContent === "—", "本机版本一格显示「—」");
}

// ── 6. 点「立即检查」 ────────────────────────────────────
console.log("\n── 立即检查的交互");
{
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  calls.length = 0;
  const before = view();
  const after = view({
    status: statusOf({
      state: "available",
      checkedAt: CHECKED_AT,
      latestVersion: "2.8.0",
      latestTag: "v2.8.0",
      latestUrl: "https://github.com/Dalian-No-5-Middle-School-I-T-C/Project-X/releases/tag/v2.8.0",
      publishedAt: "2026-11-20T08:00:00.000Z",
      reason: null,
    }),
  });
  statusPayload = before;
  checkResponse = { ok: true, status: 200, body: after };
  const hostEl = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(hostEl);
  const root = createRoot(hostEl);
  await act(async () => { root.render(createElement(UpdateCheckCard, {})); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok((hostEl.textContent ?? "").includes("尚未检查"), "点击前是尚未检查");
  click(findButton(hostEl, "立即检查"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok(calls.some((c) => c.method === "POST" && c.url === "/api/app/update/check"), "点按钮真的发出 POST /api/app/update/check");
  ok((hostEl.textContent ?? "").includes("发现新版本"), "检查返回的新结论刷新到界面");
  ok((hostEl.textContent ?? "").includes("2.8.0"), "刷新后能看到新版本号");

  // 限流：保留上一次结论，只把提示顶出来
  const hitsBefore = calls.length;
  checkResponse = { ok: false, status: 429, body: { ok: false, throttled: true, retryAfterSeconds: 42, message: "刚刚已经检查过，请稍后再试" } };
  click(findButton(hostEl, "立即检查"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok((hostEl.textContent ?? "").includes("刚刚已经检查过"), "限流提示原样显示服务端文案");
  ok((hostEl.textContent ?? "").includes("发现新版本"), "被限流时不抹掉上一次的有效结论");
  ok(calls.length === hitsBefore + 1, "本次点击只发了一次请求");
  act(() => root.unmount());
  hostEl.remove();

  // 后台刚查到新版、界面还停在「尚未检查」时点立即检查：429 带回的最新结论要刷新到卡片上。
  const staleHost = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(staleHost);
  const staleRoot = createRoot(staleHost);
  statusPayload = before;
  await act(async () => { staleRoot.render(createElement(UpdateCheckCard, {})); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok((staleHost.textContent ?? "").includes("尚未检查"), "后台已有结论但卡片初读时仍未检查");
  calls.length = 0;
  checkResponse = { ok: false, status: 429, body: {
    ok: false, throttled: true, retryAfterSeconds: 42, message: "刚刚已经检查过，请稍后再试",
    status: statusOf({
      state: "available", checkedAt: CHECKED_AT, latestVersion: "2.8.0", latestTag: "v2.8.0",
      latestUrl: "https://github.com/Dalian-No-5-Middle-School-I-T-C/Project-X/releases/tag/v2.8.0",
      publishedAt: "2026-11-20T08:00:00.000Z", reason: null,
    }),
  } };
  click(findButton(staleHost, "立即检查"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok((staleHost.textContent ?? "").includes("发现新版本") && (staleHost.textContent ?? "").includes("2.8.0"),
    "429 响应带着的最新结论刷新到卡片，不再停留在「尚未检查」");
  ok((staleHost.textContent ?? "").includes("刚刚已经检查过"), "同时显示限流提示");
  ok(calls.length === 1 && calls[0].method === "POST", "利用 429 返回体刷新，不再额外发 GET");
  // 页面恢复可见时只读本机状态：后台刚写入新结论后切回页面即可看到。
  statusPayload = after;
  calls.length = 0;
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok(calls.some((c) => c.method === "GET" && c.url === "/api/app/update/status"), "页面恢复可见时重新读取本机状态");
  ok(!calls.some((c) => c.url === "/api/app/update/check"), "恢复可见的刷新不会再次访问发布源");
  act(() => staleRoot.unmount());
  staleHost.remove();
}

// ── 6b. 初次读取失败后的后续报错不被旧提示挡住 ──────────
console.log("\n── 报错提示优先级");
{
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  calls.length = 0;
  statusFailure = { status: 503, body: { ok: false, error: "状态读取失败" } };
  const hostEl = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(hostEl);
  const root = createRoot(hostEl);
  await act(async () => { root.render(createElement(UpdateCheckCard, {})); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok((hostEl.textContent ?? "").includes("状态读取失败"), "初次读取失败显示加载错误");
  statusFailure = null;
  statusPayload = view();
  checkResponse = { ok: false, status: 502, body: { message: "检查失败的新原因" } };
  click(findButton(hostEl, "立即检查"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok((hostEl.textContent ?? "").includes("检查失败的新原因"), "后续操作的新报错优先展示，不被旧 loadError 挡住");

  // 反过来：旧的操作提示也不能挡住后来发生的状态刷新错误。
  statusFailure = null;
  statusPayload = view();
  checkResponse = { ok: false, status: 429, body: { ok: false, throttled: true, retryAfterSeconds: 30, message: "刚刚已经检查过，请稍后再试",
    status: statusOf({ state: "available", checkedAt: CHECKED_AT, latestVersion: "2.8.0", latestTag: "v2.8.0",
      latestUrl: "https://github.com/Dalian-No-5-Middle-School-I-T-C/Project-X/releases/tag/v2.8.0",
      publishedAt: "2026-11-20T08:00:00.000Z", reason: null }) } };
  click(findButton(hostEl, "立即检查"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  ok((hostEl.textContent ?? "").includes("刚刚已经检查过"), "限流提示出现");
  statusFailure = { status: 503, body: { ok: false, error: "刷新状态失败" } };
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  const refreshFailedText = hostEl.textContent ?? "";
  ok(refreshFailedText.includes("刷新状态失败") && !refreshFailedText.includes("刚刚已经检查过"),
    "恢复可见后的新读取错误优先展示，不被旧的限流提示挡住");
  statusFailure = null;
  act(() => root.unmount());
  hostEl.remove();
}

// ── 7. 开关 ──────────────────────────────────────────────
console.log("\n── 自动检查开关");
{
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  calls.length = 0;
  const payload = view({ enabled: true });
  statusPayload = payload;
  enabledResponse = view({ enabled: false });
  const hostEl = dom.window.document.createElement("div");
  dom.window.document.body.appendChild(hostEl);
  const root = createRoot(hostEl);
  await act(async () => { root.render(createElement(UpdateCheckCard, { showAutoCheckSwitch: true })); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  const switchEl = hostEl.querySelector('[role="switch"]');
  ok(switchEl !== null, "开关渲染出来");
  ok(switchEl?.getAttribute("aria-checked") === "true", "库里的开关状态反映到界面");
  // 模拟切回页面时已读到旧开关，但响应在用户保存之后才送达。
  const originalFetch = globalThis.fetch;
  let releaseRefresh!: () => void;
  const delayed = new Promise<void>((resolve) => { releaseRefresh = resolve; });
  let refreshStarted = false;
  globalThis.fetch = async (...args) => {
    const response = await originalFetch(...args);
    if (args[0] === "/api/app/update/status") {
      refreshStarted = true;
      await delayed;
    }
    return response;
  };
  await act(async () => {
    dom.window.document.dispatchEvent(new dom.window.Event("visibilitychange"));
  });
  globalThis.fetch = originalFetch;
  ok(refreshStarted, "切回页面时发起了状态刷新");
  calls.length = 0;
  click(switchEl);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 30)); });
  const save = calls.find((c) => c.method === "PUT" && c.url === "/api/app/update/enabled");
  ok(Boolean(save), "拨动开关走更新检查专用接口，不再借全局设置整份回写");
  ok(save?.body.includes('"enabled":false') === true, `写入的是关闭态：${save?.body}`);
  ok(!calls.some((c) => c.method === "GET" && c.url === "/api/app/update/status"),
    "开关保存后直接使用 PUT 返回体，不额外补一次 GET");
  ok(hostEl.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "false",
    "开关界面立即反映 PUT 返回的最新状态");

  await act(async () => { releaseRefresh(); });
  ok(hostEl.querySelector('[role="switch"]')?.getAttribute("aria-checked") === "false",
    "旧刷新晚于保存返回时，开关保持关闭");

  // 不传 showAutoCheckSwitch 时不该出现开关：控制台以外没有配置入口的地方才这么用
  for (const m of mounted) m.unmount();
  mounted.length = 0;
  const plain = await render({}, view({ enabled: true }));
  ok(!plain.includes("自动检查新版本"), "默认不显示开关，由调用方显式开启");
}

assert.equal(failures, 0, `${failures} 项渲染断言失败`);
console.log("\n版本更新检查卡：全部断言通过。");

for (const [name, descriptor] of globals) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete (globalThis as Record<string, unknown>)[name];
}
