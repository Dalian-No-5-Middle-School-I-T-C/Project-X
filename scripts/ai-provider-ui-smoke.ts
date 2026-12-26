/** Exercise teacher provider choices and the student's statistics overview through mounted components. */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const dom = new JSDOM('<div id="root"></div>', { url: "https://projectx.test" });
const originals = new Map<string, PropertyDescriptor | undefined>();
const install = (name: string, value: unknown) => {
  originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
};
install("window", dom.window);
for (const name of ["document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "HTMLFormElement", "Node", "NodeFilter",
  "Element", "CustomEvent", "Event", "KeyboardEvent", "DocumentFragment", "getComputedStyle", "MutationObserver"]) {
  install(name, (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
const requests: { path: string; body?: Record<string, unknown> }[] = [];
install("fetch", async (url: string, init?: RequestInit) => {
  const path = new URL(url, dom.window.location.href).pathname;
  const body = init?.body ? JSON.parse(String(init.body)) : undefined;
  requests.push({ path, body });
  if (path === "/api/scores/me/ai-analysis") {
    return Response.json({
      generatedAt: "2026-12-20T10:00:00.000Z", model: "system-statistics-v1",
      report: { overallJudgement: "统计结果已更新", distributionInsight: "根据已公布成绩计算。",
        weakPoints: [], teachingSuggestions: ["复习已确认的失分题。"], caveats: [] },
    });
  }
  if (path.endsWith("/status")) {
    return Response.json({ available: true, defaultModel: "builtin-gemini",
      providers: [{ id: 9, name: "Shared DeepSeek", providerType: "deepseek", models: ["campus-model"], isActive: true }],
      models: [{ id: "builtin-gemini", provider: "gemini", label: "Built-in Gemini", available: true }] });
  }
  if (init?.method === "POST") return Response.json({ jobId: 123, status: "queued" });
  return Response.json({ job: null });
});
const { createRoot } = await import("react-dom/client");
const { AnalysisAiPanel } = await import("../src/apps/answer-card/client/components/AnalysisAiPanel");
const { StudentAiPanel } = await import("../src/apps/answer-card/client/components/StudentAiPanel");
const document = dom.window.document;
const root = createRoot(document.getElementById("root")!);
let checks = 0;
try {
  for (const context of [{ examId: 1 }, { groupId: 2 }]) {
    for (const builtin of [true, false]) {
      await act(async () => root.render(createElement(AnalysisAiPanel, { ...context, key: JSON.stringify({ context, builtin }) })));
      if (builtin) {
        const trigger = document.querySelector<HTMLElement>('[aria-label="AI 服务商"]')!;
        assert.ok(trigger);
        await act(async () => trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
        const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')]
          .find(item => item.textContent?.includes("内置 LLM 服务"));
        assert.ok(option, "Built-in choice must remain available alongside administrator providers");
        await act(async () => option.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
      }
      const button = [...document.querySelectorAll<HTMLButtonElement>("button")]
        .find(item => item.textContent?.trim() === "生成分析");
      assert.ok(button && !button.disabled, "Generate button must be enabled");
      await act(async () => button.click());
      const request = requests.filter(item => item.body).at(-1);
      assert.equal(request?.path, "groupId" in context ? "/api/exam-groups/2/ai-analysis" : "/api/analysis/exams/1/ai-analysis");
      assert.equal(request?.body?.providerId, builtin ? 0 : 9);
      assert.equal(request?.body?.model, builtin ? "builtin-gemini" : "campus-model");
      checks++;
    }
  }
  const before = requests.length;
  await act(async () => root.render(createElement(StudentAiPanel)));
  assert.equal(requests.length, before, "Opening the statistics overview needs no model configuration");
  assert.equal(document.querySelector('[aria-label="AI 服务商"]'), null);
  const overview = [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find(item => item.textContent?.trim() === "生成成绩概览");
  assert.ok(overview && !overview.disabled);
  await act(async () => overview.click());
  assert.deepEqual(requests.slice(before), [{ path: "/api/scores/me/ai-analysis", body: {} }]);
  assert.ok(document.body.textContent?.includes("统计结果已更新"));
  checks++;
  console.log(`PASS ${checks} mounted AI provider UI checks`);
} finally {
  await act(async () => root.unmount());
  dom.window.close();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}
