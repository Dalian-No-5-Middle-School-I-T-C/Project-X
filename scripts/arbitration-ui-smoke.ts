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
for (const name of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLAnchorElement", "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLFormElement", "DocumentFragment", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "getComputedStyle", "MutationObserver"]) {
  install(name, name === "window" ? dom.window : (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

const { createRoot } = await import("react-dom/client");
const { DisputeManagePage } = await import("../src/apps/answer-card/client/components/DisputeManagePage");
const root = createRoot(document.getElementById("root")!);
const pending = ["甲", "乙"].map((studentName, index) => ({
  studentName, studentNumber: String(index + 1), cropId: String(index + 1),
  blockTitle: "解答题", originalPages: [], cropImageUrl: "/crop.png", scores: [],
  status: "pending", questionNumbers: [1], questions: [{ number: 1, maxScore: 5, step: 1 }]
}));
install("fetch", async (url: string, options?: RequestInit) => {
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
  for (const [key, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
}
