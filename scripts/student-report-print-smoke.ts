import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const dom = new JSDOM('<div id="root"><div id="clipped"></div></div>', { url: "https://review.test/" });
for (const name of [
  "window", "document", "navigator", "localStorage", "HTMLElement",
  "HTMLAnchorElement", "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement",
  "HTMLTextAreaElement", "HTMLFormElement", "HTMLDivElement", "HTMLSpanElement",
  "HTMLImageElement", "SVGElement", "SVGSVGElement", "DocumentFragment", "Element",
  "Node", "NodeFilter", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent",
  "getComputedStyle", "MutationObserver",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: (dom.window as unknown as Record<string, unknown>)[name],
  });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
});
(dom.window.Element.prototype as unknown as { scrollIntoView?: () => void }).scrollIntoView = () => {};
(dom.window as unknown as { matchMedia: typeof window.matchMedia }).matchMedia = (() => ({
  matches: false,
  media: "",
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() { return false; },
})) as typeof window.matchMedia;

globalThis.fetch = async (input) => {
  const url = String(input);
  if (url.includes("/trend")) return Response.json([]);
  if (url.includes("/knowledge-points/")) return Response.json({ weaknesses: [] });
  throw new Error(`unexpected request: ${url}`);
};

const { createRoot } = await import("react-dom/client");
const { StudentReportPrintBatch } = await import("../src/apps/answer-card/client/components/StudentReportPrint");
const host = document.querySelector("#clipped")!;
const root = createRoot(host);

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

try {
  await act(async () => {
    root.render(createElement(StudentReportPrintBatch, {
      targets: [1, 2].map((studentId) => ({
        examId: 1,
        examName: "打印隔离回归",
        studentId,
        studentName: `学生${studentId}`,
        studentNumber: `S${studentId}`,
        totalScore: studentId === 1 ? 88 : 76,
        objectiveScore: 60,
        subjectiveScore: studentId === 1 ? 28 : 16,
      })),
      onClose: () => {},
    }));
  });
  for (let attempt = 0; attempt < 20 && !document.querySelector("[data-report-print-visible]"); attempt += 1) {
    await flush();
  }
  const printCopy = document.querySelector("[data-report-print-visible]");
  assert.ok(printCopy, "报告全部加载后生成打印副本");
  assert.equal(printCopy.parentElement, document.body, "打印副本必须直接挂到 body，脱离应用外壳的 overflow 容器链");
  assert.equal(printCopy.closest("#root"), null, "打印副本不能位于应用根容器内");
  assert.equal(printCopy.children.length, 2, "批量打印保留每名学生一份报告");
  assert.match(printCopy.textContent ?? "", /学生1/);
  assert.match(printCopy.textContent ?? "", /学生2/);
  assert.equal(document.body.dataset.reportPrintActive, "true", "加载完成后启用打印态隔离");

  await act(async () => root.unmount());
  await flush();
  assert.equal(document.querySelector("[data-report-print-visible]"), null, "关闭后移除打印副本");
  assert.equal(document.body.dataset.reportPrintActive, undefined, "关闭后恢复普通页面打印行为");
  console.log("PASS student-report-print: body 级打印副本与多份报告隔离");
} finally {
  await act(async () => root.unmount());
  dom.window.close();
}
