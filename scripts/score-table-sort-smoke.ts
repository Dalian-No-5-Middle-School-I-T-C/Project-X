import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const dom = new JSDOM("<main></main>", { url: "https://review.test/" });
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

const { createRoot } = await import("react-dom/client");
const { ScoreTable } = await import("../src/apps/answer-card/client/components/ScoreTable");
const host = document.querySelector("main")!;
const root = createRoot(host);

const rows = [
  {
    rank: 2, studentId: 2, studentNumber: "S2", studentName: "乙",
    className: "一班", classId: 1, gradeName: "高一",
    totalScore: 80, assignedScore: null, gradeRank: 2, classRank: 2,
    rankChange: 0, prevRank: 2, prevExamName: "上次",
    displayValue: 50, objectiveScore: 80, subjectiveScore: 0, needsReview: false,
  },
  {
    rank: 1, studentId: 1, studentNumber: "S1", studentName: "甲",
    className: "一班", classId: 1, gradeName: "高一",
    totalScore: 100, assignedScore: null, gradeRank: 1, classRank: 1,
    rankChange: 0, prevRank: 1, prevExamName: "上次",
    displayValue: 90, objectiveScore: 100, subjectiveScore: 0, needsReview: false,
  },
  {
    rank: 0, studentId: 3, studentNumber: "S3", studentName: "未排名",
    className: "一班", classId: 1, gradeName: "高一",
    totalScore: 0, assignedScore: null, gradeRank: null, classRank: null,
    rankChange: null, prevRank: null, prevExamName: null,
    displayValue: null, objectiveScore: 0, subjectiveScore: 0, needsReview: false,
  },
];

globalThis.fetch = async () => Response.json({
  examName: "排序验证",
  subject: "数学",
  hasAssignedScore: false,
  totalCount: rows.length,
  rows,
});

async function flush() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function verifyDescendingKeepsMissingLast(classId: string | undefined, header: "年排" | "班排") {
  await act(async () => {
    root.render(createElement(ScoreTable, {
      key: `${classId ?? "all"}:${header}`,
      examId: 1,
      classId,
    }));
  });
  await flush();
  const sortButton = [...host.querySelectorAll("button")]
    .find((button) => button.textContent?.trim() === header);
  assert.ok(sortButton, `存在 ${header} 排序按钮`);
  await act(async () => sortButton.click());
  const names = [...host.querySelectorAll("tbody tr")]
    .map((row) => row.textContent ?? "");
  assert.ok(names.length === 3, `${header} 应渲染三名学生`);
  assert.ok(names[0].includes("乙") && names[1].includes("甲") && names[2].includes("未排名"),
    `${header} 降序时空名次必须继续置底，实际顺序：${names.join(" / ")}`);
}

try {
  await verifyDescendingKeepsMissingLast(undefined, "年排");
  await verifyDescendingKeepsMissingLast("1", "班排");
  console.log("PASS score-table-sort: 年排/班排降序空值置底");
} finally {
  await act(async () => root.unmount());
  dom.window.close();
}
