import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://arbitration.test" });
Object.defineProperty(dom.window.document, "visibilityState", { configurable: true, get: () => "visible" });
const globals = new Map<string, PropertyDescriptor | undefined>();
function install(name: string, value: unknown) {
  globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
for (const name of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLAnchorElement", "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLFormElement", "HTMLImageElement", "DocumentFragment", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "getComputedStyle", "MutationObserver"]) {
  install(name, name === "window" ? dom.window : (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;
URL.createObjectURL = () => "blob:arbitration-original-page";
URL.revokeObjectURL = () => {};

const { createRoot } = await import("react-dom/client");
const { DisputeManagePage } = await import("../src/apps/answer-card/client/components/DisputeManagePage");
const root = createRoot(document.getElementById("root")!);
const pending = ["甲", "乙"].map((studentName, index) => ({
  studentName, studentNumber: String(index + 1), cropId: String(index + 1),
  blockTitle: "解答题",
  originalPages: index === 0 ? [{ pageNumber: 1, imageUrl: "/original-page.png" }] : [],
  cropImageUrl: "/crop.png", scores: [],
  status: "pending", questionNumbers: [1], questions: [{ number: 1, maxScore: 5, step: 1 }]
}));
const originalGate = Promise.withResolvers<void>();
let originalRequests = 0;
install("fetch", async (url: string, options?: RequestInit) => {
  if (url.endsWith("/original-page.png")) {
    originalRequests += 1;
    await originalGate.promise;
    return new Response(new Blob(["original-page"], { type: "image/png" }), {
      status: 200, headers: { "Content-Type": "image/png" },
    });
  }
  if (options?.method === "POST") {
    const current = pending.shift()!;
    assert.equal(url, `/api/review-arbitration/crops/${current.cropId}/resolve`);
    return Response.json(current.cropId === "1"
      ? { ok: true, rankingsRecalculated: false, rankingError: "排名任务超时" }
      : { ok: true, rankingsRecalculated: true, assignedScoresRecalculated: false, assignedScoreError: "赋分任务超时" });
  }
  return Response.json({ ok: true, data: pending, canArbitrate: true });
});

async function click(label: string) {
  const button = Array.from(document.querySelectorAll("button")).find(item => item.textContent === label);
  assert.ok(button && !button.disabled, label);
  await act(async () => button.click());
}
async function score() {
  const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "4");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
try {
  await act(async () => root.render(createElement(DisputeManagePage, { examId: 1 })));
  await click("处理");
  await click("查看第 1 页原卷");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(originalRequests, 1);
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /正在加载原卷页/);
  await click("收起第 1 页原卷");
  assert.doesNotMatch(document.querySelector('[role="dialog"]')!.textContent!, /正在加载原卷页/,
    "加载中收起原卷后应立即移除加载提示");
  originalGate.resolve();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(document.querySelector('img[alt="争议卷原卷第 1 页"]'), null,
    "请求在收起后才返回时不得把原卷图片重新挂回页面");
  await click("查看第 1 页原卷");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.ok(document.querySelector('img[alt="争议卷原卷第 1 页"]'));
  await click("收起第 1 页原卷");
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  assert.equal(document.querySelector('img[alt="争议卷原卷第 1 页"]'), null,
    "收起已加载原卷后必须移除图片内容");
  await score();
  await click("仲裁并下一份");
  assert.match(document.querySelector('[role="dialog"] [role="alert"]')!.textContent!, /甲.*已保存.*排名任务超时.*管理员/);
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /仲裁 — 乙/);
  await score();
  await click("提交仲裁");
  assert.match(document.querySelector('[role="dialog"] [role="alert"]')!.textContent!, /乙.*已保存.*赋分任务超时.*管理员/);
  assert.equal(document.querySelector<HTMLInputElement>('[role="dialog"] input')!.disabled, true);
  assert.equal(pending.length, 0);
  console.log("仲裁跳转和留在原卷均展示重算失败，已保存的分数不会重复提交");
} finally {
  await act(async () => root.unmount());
  // Radix 卸载后在下一轮事件循环恢复焦点，等它用完 JSDOM 的 Event。
  await new Promise(resolve => setTimeout(resolve, 0));
  dom.window.close();
  URL.createObjectURL = originalCreateObjectUrl;
  URL.revokeObjectURL = originalRevokeObjectUrl;
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
}
