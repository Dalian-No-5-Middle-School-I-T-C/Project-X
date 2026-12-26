import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const dom = new JSDOM('<div id="root"></div>', { url: "https://projectx.test" });
const originals = new Map<string, PropertyDescriptor | undefined>();
function install(name: string, value: unknown) {
  originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
install("window", dom.window);
for (const name of [
  "document", "navigator", "localStorage", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement",
  "HTMLFormElement", "Node", "NodeFilter", "Element", "CustomEvent", "Event", "KeyboardEvent",
  "DocumentFragment", "getComputedStyle", "MutationObserver",
]) install(name, (dom.window as unknown as Record<string, unknown>)[name]);
install("IS_REACT_ACT_ENVIRONMENT", true);
install("requestAnimationFrame", (callback: FrameRequestCallback) => dom.window.setTimeout(() => callback(0), 0));
install("cancelAnimationFrame", (handle: number) => dom.window.clearTimeout(handle));
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
const normalTimeout = dom.window.setTimeout.bind(dom.window);
dom.window.setTimeout = ((callback: TimerHandler, delay?: number, ...args: unknown[]) => {
  return normalTimeout(callback, delay && delay >= 1000 && delay <= 10_000 ? 1 : delay, ...args);
}) as typeof dom.window.setTimeout;

const itemKey = "a".repeat(64);
const firstVersion = "b".repeat(64);
let currentVersion = firstVersion;
let aiEnabled = true;
let includeQuestionImage = false;
let staleJobs = false;
let resumeJob = false;
let holdPost = false;
let releasePost: ((response: Response) => void) | null = null;
let parentRefreshes = 0;
const requests: Array<{ path: string; method: string; body?: Record<string, unknown>; signal?: AbortSignal | null; credentials?: RequestCredentials }> = [];
const explanation = {
  itemRef: "request-q2",
  hint: "先将等式两边同时减去 3。",
  steps: ["得到 2x=8。", "两边同时除以 2，得到 x=4。", "将 x=4 代回原式验证。"],
  observations: [{ text: "B 对应 3，代回后左边为 9。", evidenceRefs: ["question", "studentResponse"] }],
  evidenceRefs: ["question", "grading", "studentResponse", "publishedAnswer"],
  limitations: ["选项记录不能证明当时的计算过程。"],
  retryPrompt: "再解一次，并将结果代回原式。",
};
function makeJob(status: "running" | "completed" = "running", version = currentVersion) {
  return {
    jobId: "job-2", itemKey, version, status, model: "synthetic-model", promptVersion: "mistake-v1",
    ...(status === "completed" ? { result: explanation } : {}), pollAfterMs: 1500,
  };
}
install("fetch", async (input: string, init?: RequestInit) => {
  const url = new URL(input, dom.window.location.href);
  const method = init?.method ?? "GET";
  const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
  requests.push({ path: url.pathname + url.search, method, body, signal: init?.signal, credentials: init?.credentials });
  if (url.pathname.endsWith("/study")) return Response.json({
    itemKey, version: currentVersion, question: { stem: "若 2x + 3 = 11，x 为多少？", ...(includeQuestionImage ? { imageUrl: `/api/scores/me/mistakes/${itemKey}/study/question-image?v=paper1` } : {}) },
    grading: { score: 0, maxScore: 4 }, selectedOptions: ["B"], publishedAnswer: "C（4）",
    aiEnabled, unavailableReason: aiEnabled ? null : "学校暂未开放 AI 讲解。",
    activeJob: resumeJob ? makeJob("running") : null,
  });
  if (url.pathname.endsWith("/question-image")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { headers: { "Content-Type": "image/jpeg" } });
  if (url.pathname.endsWith("/feedback")) return Response.json({ ok: true });
  if (url.pathname.endsWith("/explanation") && method === "POST") {
    if (holdPost) {
      holdPost = false;
      return new Promise<Response>(resolve => { releasePost = resolve; });
    }
    return Response.json(makeJob("running"), { status: 202 });
  }
  if (url.pathname.includes("/explanation/job-2")) return staleJobs
    ? Response.json({ code: "EXPLANATION_STALE", message: "教师已撤回原题材料。" }, { status: 409 })
    : Response.json(makeJob("completed"));
  if (url.pathname === "/api/scores/me") return Response.json({
    studentId: 7, name: "合成学生", features: { mistakesEnabled: true },
    scores: [{ exam_id: 12, exam_name: "阶段测验", subject: "数学", total_score: 2, full_score: 6,
      graded_at: "2026-12-20T00:00:00Z", paper_visible: 1 }],
  });
  if (url.pathname === "/api/scores/me/trends") return Response.json([]);
  if (url.pathname.endsWith("/paper")) return Response.json({
    examId: 12, examName: "阶段测验", subject: "数学", answerKeyMode: "text", hasOriginalPaper: false,
    showOriginalPaper: 0, pages: [], answers: [{ questionNumber: 2, answerText: "C（4）", pageIndex: null }],
  });
  const item = {
    itemKey, version: currentVersion, examId: 12, examName: "阶段测验", subject: "数学", examDate: "2026-12-20",
    cardId: "CARD1", questionId: "Q2", blockId: "B2", scoreType: "objective", questionNumber: 2,
    score: 0, maxScore: 4, lostPoints: 4, status: "confirmed", progress: "review", paperVisible: true,
  };
  if (url.pathname === `/api/scores/me/mistakes/${itemKey}`) return Response.json({ ...item, selectedOptions: '["B"]' });
  if (url.pathname === "/api/scores/me/mistakes") return Response.json({
    items: [item], examsWithoutQuestionDetails: [], total: 1, page: 1, pageCount: 1, pageSize: 30,
    summary: { confirmedCount: 1, pendingCount: 0, reviewCount: 1, correctedCount: 0, masteredCount: 0, lostPoints: 4 },
  });
  throw new Error(`Unexpected test request ${method} ${url.pathname}`);
});
const { createRoot } = await import("react-dom/client");
const { MistakeStudy } = await import("../src/apps/answer-card/client/components/MistakeStudy");
const document = dom.window.document;
const root = createRoot(document.getElementById("root")!);
let checks = 0;
function check(value: unknown, message: string) { assert.ok(value, message); checks++; }
function text() { return document.body.textContent ?? ""; }
function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    item => !item.closest(".hidden") && item.textContent?.trim() === label,
  );
  assert.ok(found, `Button ${label} exists`);
  return found;
}
function modelPosts() { return requests.filter(request => request.method === "POST" && request.path.endsWith("/explanation")); }
async function mount(key: string, active = true) {
  await act(async () => root.render(createElement(MistakeStudy, {
    key, itemKey, version: currentVersion, examId: 12, questionNumber: 2, active,
    onRefresh: () => { parentRefreshes++; },
  })));
}
function writeTextarea(element: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(dom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(element, value);
  element.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
}
try {
  await mount("normal");
  check(text().includes("若 2x + 3 = 11") && modelPosts().length === 0,
    "Opening a study shows authorized question material without a model request");
  check(!text().includes("C（4）") && !text().includes(explanation.hint) && !text().includes(explanation.steps[1]),
    "Answers, hints and full explanations start collapsed");
  await act(async () => button("重做后对照作答与答案").click());
  check(text().includes("C（4）") && text().includes("0/4") && text().includes("本人选项记录 B"),
    "The student's recorded response, published answer and official score are shown as facts");
  await act(async () => button("收起作答与答案").click());
  await act(async () => { button("给我提示").click(); button("给我提示").click(); });
  await act(async () => new Promise(resolve => setTimeout(resolve, 30)));
  check(modelPosts().length === 1 && modelPosts()[0].body?.version === currentVersion,
    "Rapid repeated clicks create one request with the current version");
  check(Object.keys(modelPosts()[0].body ?? {}).join(",") === "version",
    "The request does not send local redo work, scores, answers or credentials");
  check(text().includes(explanation.hint) && !text().includes(explanation.steps[1]) && !text().includes(explanation.observations[0].text),
    "Hint mode displays only the hint while the full solution remains collapsed");
  await act(async () => button("展开完整讲解").click());
  check(modelPosts().length === 1 && text().includes(explanation.steps[1]) && text().includes(explanation.observations[0].text),
    "Expanding a completed explanation rechecks the job without invoking the model again");
  check(text().includes("本题题干") && text().includes("本人作答") && text().includes(explanation.limitations[0])
    && text().includes("synthetic-model") && text().includes("mistake-v1"),
  "The solution identifies evidence, limitations, model and prompt version");
  await act(async () => button("讲解有误或不清楚").click());
  const feedback = [...document.querySelectorAll<HTMLTextAreaElement>("textarea")].find(el => el.id.endsWith("-feedback"));
  assert.ok(feedback);
  await act(async () => writeTextarea(feedback, "第二步需要核对。"));
  await act(async () => button("提交讲解反馈").click());
  const sent = requests.find(request => request.path.endsWith("/job-2/feedback"));
  check(sent?.body?.reason === "incorrect" && sent.body.comment === "第二步需要核对。" && text().includes("反馈已记录"),
    "Feedback is linked to the reviewed explanation job and includes the selected reason");

  staleJobs = true;
  await act(async () => button("查看完整讲解").click());
  check(parentRefreshes === 1 && !text().includes(explanation.steps[1]) && !text().includes("C（4）")
    && text().includes("教师已撤回原题材料"),
  "A stale job removes its answer and explanation and asks the notebook to refresh");

  staleJobs = false;
  resumeJob = true;
  const postsBeforeResume = modelPosts().length;
  await mount("resumed");
  await act(async () => new Promise(resolve => setTimeout(resolve, 30)));
  check(modelPosts().length === postsBeforeResume && !text().includes(explanation.hint),
    "A saved running job resumes polling without creating a model request or revealing a solution");
  await act(async () => button("给我提示").click());
  check(modelPosts().length === postsBeforeResume && text().includes(explanation.hint),
    "The student can open the recovered job after another authorization check");

  resumeJob = false;
  aiEnabled = false;
  await mount("disabled");
  check(text().includes("学校暂未开放 AI 讲解") && document.querySelector("textarea")
    && ![...document.querySelectorAll("button")].some(el => el.textContent?.trim() === "给我提示"),
  "The redo and answer comparison remain available when AI is disabled");

  aiEnabled = true;
  await mount("old");
  holdPost = true;
  await act(async () => button("给我提示").click());
  const heldRequest = modelPosts().at(-1)!;
  currentVersion = "c".repeat(64);
  await mount("new");
  const release = releasePost as ((response: Response) => void) | null;
  assert.ok(release);
  await act(async () => release(Response.json(makeJob("completed", firstVersion))));
  check(heldRequest.signal?.aborted && !text().includes(explanation.hint),
    "Changing the fact version cancels waiting and discards a late old explanation");

  includeQuestionImage = true;
  await mount("image");
  check(document.querySelector("img")?.src.startsWith("blob:")
    && requests.some(request => request.path.includes("/study/question-image?v=paper1") && request.credentials === "include"),
  "Question images use an authenticated request and a temporary image URL");
  includeQuestionImage = false;

  const { StudentScores } = await import("../src/apps/answer-card/client/components/StudentScores");
  await act(async () => root.render(createElement(StudentScores)));
  await act(async () => button("我的错题本").click());
  await act(async () => button("复习").click());
  const redo = document.querySelector<HTMLTextAreaElement>("textarea");
  assert.ok(redo);
  await act(async () => writeTextarea(redo, "保留这次重做思路"));
  await act(async () => button("查看原卷与答案").click());
  check(requests.some(request => request.path.endsWith("/exams/12/paper")),
    "The notebook opens the permitted paper for the matching exam");
  await act(async () => button("返回成绩").click());
  const restoredRedo = document.querySelector<HTMLTextAreaElement>("textarea");
  check(text().includes("当前状态：待复习") && restoredRedo?.value === "保留这次重做思路",
    "Returning from the paper restores the selected notebook item and redo draft");
  console.log(`PASS ${checks} mounted mistake study UI checks`);
} finally {
  await act(async () => root.unmount());
  dom.window.close();
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}
