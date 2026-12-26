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
for (const name of [
  "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "HTMLFormElement",
  "Node", "NodeFilter", "Element", "CustomEvent", "Event", "KeyboardEvent", "DocumentFragment",
  "getComputedStyle", "MutationObserver",
]) {
  install(name, (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const itemKey = "a".repeat(64);
const version = "b".repeat(64);
let savedProgress = "review";
let pageCount = 1;
let delayNextList: ((response: Response) => void) | null = null;
let holdNextList = false;
const requests: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
install("fetch", async (url: string, init?: RequestInit) => {
  const parsed = new URL(url, dom.window.location.href);
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
  const method = init?.method ?? "GET";
  requests.push({ path: parsed.pathname + parsed.search, method, body });
  if (parsed.pathname === "/api/scores/me/ai-analysis") {
    return Response.json({
      generatedAt: "2026-12-20T10:00:00.000Z",
      model: "system-statistics-v1",
      report: {
        overallJudgement: "各科成绩较为均衡",
        distributionInsight: "基于最近 3 场考试的成绩数据统计。",
        weakPoints: [],
        reviewRisks: [],
        teachingSuggestions: ["保持练习"],
        nextActions: [],
        questionActions: [],
        caveats: ["本报告基于已公布成绩与班级统计生成，不调用 AI。"],
      },
      toolCalls: [],
    });
  }
  if (parsed.pathname.endsWith("/progress")) {
    savedProgress = String(body?.status);
    return Response.json({ itemKey, version, status: savedProgress });
  }
  if (parsed.pathname === `/api/scores/me/mistakes/${itemKey}`) {
    return Response.json({
      itemKey, version, examId: 12, examName: "阶段测验", subject: "数学", examDate: "2026-12-20",
      cardId: "CARD1", questionId: "Q1", blockId: "B1", scoreType: "objective", questionNumber: 2,
      score: 0, maxScore: 2, lostPoints: 2, status: "confirmed", progress: savedProgress,
      paperVisible: true, selectedOptions: '["B"]',
    });
  }
  if (holdNextList) {
    holdNextList = false;
    return new Promise<Response>(resolve => { delayNextList = resolve; });
  }
  const status = parsed.searchParams.get("status");
  const page = Number(parsed.searchParams.get("page") ?? 1);
  const pending = {
    itemKey: null, version: null, examId: 12, examName: "阶段测验", subject: "数学", examDate: "2026-12-20",
    cardId: "CARD1", questionId: "Q6", blockId: "B6", scoreType: "subjective", questionNumber: 6,
    score: 0, maxScore: 4, lostPoints: 0, status: "pending", progress: "review", paperVisible: false,
    knowledgePoints: ["几何"],
  };
  const mistake = {
    itemKey, version, examId: 12, examName: "阶段测验", subject: "数学", examDate: "2026-12-20",
    cardId: "CARD1", questionId: "Q1", blockId: "B1", scoreType: "objective", questionNumber: 2,
    score: 0, maxScore: 2, lostPoints: 2, status: "confirmed", progress: "review", paperVisible: true,
    knowledgePoints: ["解方程"],
  };
  const selectedType = parsed.searchParams.get("scoreType");
  const selectedKnowledge = parsed.searchParams.get("knowledgePoint");
  const items = (status === "pending" ? [pending] : [mistake]).filter(item =>
    (!selectedType || item.scoreType === selectedType)
    && (!selectedKnowledge || item.knowledgePoints.includes(selectedKnowledge)),
  );
  return Response.json({
    items,
    availableKnowledgePoints: ["几何", "解方程"],
    examsWithoutQuestionDetails: [
      { examId: 13, examName: "暂无逐题明细考试", subject: "数学", examDate: "2026-12-18" },
    ],
    summary: { confirmedCount: 1, pendingCount: 1, reviewCount: 1, correctedCount: 0, masteredCount: 0, lostPoints: 2 },
    total: items.length ? pageCount * 30 : 0, page, pageSize: 30, pageCount: items.length ? pageCount : 0,
  });
});

const { createRoot } = await import("react-dom/client");
const { StudentMistakeNotebook } = await import("../src/apps/answer-card/client/components/StudentMistakeNotebook");
const document = dom.window.document;
const root = createRoot(document.getElementById("root")!);
let checks = 0;
const check = (condition: unknown, message: string) => {
  assert.ok(condition, message);
  checks++;
};
let openedPaper = 0;
try {
  await act(async () => root.render(createElement(StudentMistakeNotebook, {
    exams: [{ exam_id: 12, exam_name: "阶段测验", subject: "数学" }],
    onBack: () => {},
    onOpenPaper: (examId: number) => { openedPaper = examId; },
  })));
  check(document.body.textContent?.includes("我的错题本") && document.body.textContent?.includes("第 2 题"),
    "The notebook shows the current student's mistake list");
  check(document.body.textContent?.includes("这些考试还没有逐题成绩")
    && document.body.textContent?.includes("暂无逐题明细考试"),
  "The notebook distinguishes exams that have totals but no per-question results");
  check(!document.body.textContent?.includes('["B"]') && !document.body.textContent?.includes("参考答案"),
    "Answers and prior selections stay hidden before opening a study detail");

  const reviewButton = [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === "复习");
  assert.ok(reviewButton);
  await act(async () => reviewButton.click());
  check(document.body.textContent?.includes("请先独立重做") && document.body.textContent?.includes("查看原卷与答案"),
    "The detail supports redo first and shows the allowed paper link");
  const paperButton = [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.includes("查看原卷与答案"));
  assert.ok(paperButton);
  await act(async () => paperButton.click());
  check(openedPaper === 12, "The paper link opens the matching exam");

  const masteredButton = [...document.querySelectorAll<HTMLButtonElement>("button")]
    .filter((button) => button.textContent?.includes("已掌握")).at(-1);
  assert.ok(masteredButton);
  await act(async () => masteredButton.click());
  check(requests.some((request) => request.method === "PUT" && request.body?.status === "mastered"
    && request.body?.version === version),
  "The UI persists self-assessment with the current item version");
  check(document.body.textContent?.includes("当前状态：已掌握"), "The detail shows the saved progress state");

  const pendingButton = [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === "待确认");
  assert.ok(pendingButton);
  await act(async () => pendingButton.click());
  check(document.body.textContent?.includes("待确认") && document.body.textContent?.includes("第 6 题")
    && ![...document.querySelectorAll("button")].some((button) => button.textContent?.trim() === "复习"),
  "Unresolved review rows are visibly separate and cannot be opened as confirmed mistakes");

  pageCount = 2;
  const allButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "全部");
  assert.ok(allButton);
  await act(async () => allButton.click());
  const nextButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "下一页");
  assert.ok(nextButton);
  await act(async () => nextButton.click());
  check(requests.some(request => request.path.includes("page=2")) && document.body.textContent?.includes("第 2 / 2 页"),
    "The notebook can load mistakes beyond the first page");
  const previousButton = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "上一页");
  assert.ok(previousButton);
  holdNextList = true;
  await act(async () => previousButton.click());
  const pendingAgain = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "待确认");
  assert.ok(pendingAgain);
  await act(async () => pendingAgain.click());
  const releaseOldList = delayNextList as ((response: Response) => void) | null;
  assert.ok(releaseOldList);
  await act(async () => releaseOldList(Response.json({
    items: [], examsWithoutQuestionDetails: [], total: 0, page: 1, pageCount: 0, pageSize: 30,
    summary: { confirmedCount: 0, pendingCount: 0, reviewCount: 0, correctedCount: 0, masteredCount: 0, lostPoints: 0 },
  })));
  check(document.body.textContent?.includes("第 6 题") && !document.body.textContent?.includes("当前没有待确认题目"),
    "An older list response cannot replace the results of a newer filter selection");

  const allForFilters = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "全部");
  assert.ok(allForFilters);
  await act(async () => allForFilters.click());
  const pageForFilters = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "下一页");
  assert.ok(pageForFilters);
  await act(async () => pageForFilters.click());
  const typeFilter = document.querySelector<HTMLSelectElement>("#mistake-type-filter");
  assert.ok(typeFilter);
  await act(async () => {
    typeFilter.value = "objective";
    typeFilter.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  const typeRequest = new URL(requests.at(-1)!.path, dom.window.location.href);
  check(typeRequest.searchParams.get("scoreType") === "objective" && typeRequest.searchParams.get("page") === "1"
    && document.body.textContent?.includes("第 2 题") && document.body.textContent?.includes("当前卡片知识点标注"),
  "Changing the question type resets pagination and displays current-card revision annotations");
  const knowledgeFilter = document.querySelector<HTMLSelectElement>("#mistake-knowledge-filter");
  assert.ok(knowledgeFilter);
  await act(async () => {
    knowledgeFilter.value = "解方程";
    knowledgeFilter.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  const knowledgeRequest = new URL(requests.at(-1)!.path, dom.window.location.href);
  check(knowledgeRequest.searchParams.get("knowledgePoint") === "解方程"
    && knowledgeRequest.searchParams.get("scoreType") === "objective"
    && knowledgeRequest.searchParams.get("page") === "1"
    && document.body.textContent?.includes("第 2 题"),
  "The UI combines knowledge and type filters in the request and renders the matching question");
  const openFiltered = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "复习");
  assert.ok(openFiltered);
  await act(async () => openFiltered.click());
  check(document.body.textContent?.includes("请先独立重做"), "A filtered result can open its study detail");
  await act(async () => {
    typeFilter.value = "subjective";
    typeFilter.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  check(!document.body.textContent?.includes("请先独立重做") && !document.body.textContent?.includes("第 2 题")
    && document.body.textContent?.includes("没有符合条件的错题"),
  "Changing a filter closes the old study and shows an empty incompatible combination");

  const { StudentAiPanel } = await import("../src/apps/answer-card/client/components/StudentAiPanel");
  await act(async () => root.render(createElement(StudentAiPanel)));
  check(document.body.textContent?.includes("成绩概览（系统统计）")
    && !document.body.textContent?.includes("AI 服务商")
    && !document.body.textContent?.includes("暂无可用 AI 服务"),
  "The overall score overview does not depend on AI provider configuration");
  const overviewButton = [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.trim() === "生成成绩概览");
  assert.ok(overviewButton);
  await act(async () => overviewButton.click());
  check(requests.some((request) => request.path === "/api/scores/me/ai-analysis" && request.method === "POST")
    && document.body.textContent?.includes("各科成绩较为均衡")
    && !document.body.textContent?.includes("system-statistics-v1"),
  "The system-generated score overview loads without presenting a model as the source");
  console.log(`PASS ${checks} mounted student mistake UI checks`);
} finally {
  await act(async () => root.unmount());
  dom.window.close();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}
