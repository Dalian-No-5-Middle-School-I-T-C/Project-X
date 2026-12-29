/**
 * 批量改分页真实组件挂载回归：预览绑定当次名单与操作，负分存量与后端同口径。
 * 用法: npm run verify:score-fix-ui
 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: "https://web.test" });
const globals = new Map<string, PropertyDescriptor | undefined>();
function install(name: string, value: unknown) {
  globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
class FakePointerEvent extends dom.window.MouseEvent {
  pointerId = 1;
  pointerType = "mouse";
  isPrimary = true;
  constructor(type: string, init?: MouseEventInit) {
    super(type, init);
  }
}
for (const name of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLButtonElement", "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLFormElement", "HTMLDivElement", "HTMLSpanElement", "HTMLImageElement", "SVGElement", "SVGSVGElement", "DocumentFragment", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "getComputedStyle", "MutationObserver"]) {
  install(name, name === "window" ? dom.window : (dom.window as unknown as Record<string, unknown>)[name]);
}
install("PointerEvent", FakePointerEvent);
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
install("matchMedia", (query: string) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
}));
(dom.window.Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
(dom.window.Element.prototype as unknown as { hasPointerCapture: () => boolean }).hasPointerCapture = () => false;
(dom.window.Element.prototype as unknown as { setPointerCapture: () => void }).setPointerCapture = () => {};
(dom.window.Element.prototype as unknown as { releasePointerCapture: () => void }).releasePointerCapture = () => {};

interface TestQuestion {
  score: number;
  maxScore: number;
  minimumScore?: number;
  mode?: string;
  optionCount?: number;
  answerKey?: string[];
  scoringRule?: Record<string, unknown> | null;
  step?: number;
}
const questionState = new Map<number, TestQuestion>();
const hits = [
  { id: 1, name: "学生甲", studentNumber: "S001" },
  { id: 2, name: "学生乙", studentNumber: "S002" },
];
const delayed = new Map<number, Promise<void>>();
const batchRequests: Array<{ studentIds: number[]; scores: unknown[] }> = [];
let batchWarning: string | undefined;
let individualWarning: string | undefined;
let answersWarning: string | undefined;

function studentPayload(id: number) {
  const hit = hits.find((item) => item.id === id)!;
  const state = questionState.get(id) ?? { score: 5, maxScore: 5 };
  const question: Record<string, unknown> = {
    id,
    question_number: 1,
    score_type: "objective",
    score: state.score,
    max_score: state.maxScore,
    ...(state.minimumScore !== undefined ? { minimumScore: state.minimumScore } : {}),
    mode: state.mode ?? "multiple",
    optionCount: state.optionCount ?? 4,
    answerKey: state.answerKey ?? ["A", "B"],
    ...(state.scoringRule !== null
      ? { scoringRule: state.scoringRule ?? { type: "per_selected_count", partialScores: { 1: 2 }, wrongOrExtraScore: -state.maxScore } }
      : {}),
    step: state.step ?? 1,
    blockType: "objective",
    manually_modified: 0,
    modified_at: null,
  };
  return {
    student: hit,
    totalScore: { objectiveScore: state.score, subjectiveScore: 0, totalScore: state.score, assignedScore: null, manuallyModified: false },
    questionScores: [question],
    recognition: {},
    scans: [],
    answerBlocks: [],
    cardId: "card-1",
  };
}

const jsonResponse = (body: unknown) => ({
  ok: true, status: 200, statusText: "OK",
  json: async () => body, text: async () => JSON.stringify(body),
});

const answerRequests: Array<{ cardId: string; revision: number; previewOnly?: boolean; confirmedExamIds?: number[] }> = [];
let revision = 7;
install("fetch", async (input: unknown, init?: RequestInit) => {
  const url = typeof input === "string" ? input : String((input as { url?: string })?.url ?? input);
  const method = init?.method ?? "GET";
  if (url.endsWith("/answers")) {
    if (method === "GET") return jsonResponse({ examId: 1, cardId: "shared", revision, questions: [
      { questionType: "objective", questionNumber: 1, mode: "single", optionCount: 4, score: 5, answerKey: [revision === 7 ? "A" : "B"] },
    ] });
    const request = JSON.parse(String(init?.body));
    answerRequests.push(request);
    if (request.previewOnly) return jsonResponse({ affected: [{ id: 1, name: "甲" }, { id: 2, name: "乙" }], revision });
    revision++;
    return jsonResponse({
      ok: true, updatedCount: 4,
      // 只发数组形态（不发拼接字符串），钉住客户端数组组装路径。
      ...(answersWarning ? { warnings: { assignedScoreErrors: [
        { examId: 1, error: "赋分公式缺少必要变量" },
        { examId: 2, error: "分组总分更新失败" },
      ] } } : {}),
    });
  }
  if (url.includes("/students/search")) return jsonResponse(hits);
  const scoreMatch = url.match(/\/api\/exams\/\d+\/student\/(\d+)\/scores$/);
  if (scoreMatch && method === "PUT") {
    return jsonResponse({
      ok: true, updatedCount: 1,
      ...(individualWarning ? { warnings: { assignedScoreError: individualWarning } } : {}),
    });
  }
  if (scoreMatch && method === "GET") {
    const id = Number(scoreMatch[1]);
    const wait = delayed.get(id);
    if (wait) {
      delayed.delete(id);
      await wait;
    }
    return jsonResponse(studentPayload(id));
  }
  if (url.endsWith("/scores/batch") && method === "POST") {
    batchRequests.push(JSON.parse(String(init?.body)));
    return jsonResponse({
      ok: true, updatedCount: 1, updatedStudents: 2,
      ...(batchWarning ? { warnings: { assignedScoreError: batchWarning } } : {})
    });
  }
  throw new Error(`Uncovered request: ${method} ${url}`);
});

const { createRoot } = await import("react-dom/client");
const { ScoreFixPage } = await import("../src/apps/answer-card/client/components/ScoreFixPage");

let failures = 0;
function ok(condition: unknown, label: string): void {
  if (condition) {
    console.log(`  ✓ ${label}`);
    return;
  }
  failures += 1;
  console.error(`  ✗ ${label}`);
}

async function settle(ms = 15) {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
}
function buttonByText(label: string): HTMLButtonElement {
  const buttons = [...document.querySelectorAll("button")];
  const button = buttons.find((node) => node.textContent?.trim() === label)
    ?? buttons.find((node) => node.textContent?.includes(label));
  assert(button, `缺少按钮：${label}`);
  return button as HTMLButtonElement;
}
function inputByLabel(label: string): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  assert(input, `缺少输入框：${label}`);
  return input;
}
async function typeInto(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
}
async function chooseOption(trigger: HTMLElement, label: string) {
  await act(async () => {
    trigger.dispatchEvent(new FakePointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
  });
  await settle();
  let option = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent?.trim() === label);
  if (!option) {
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    await settle();
    option = [...document.querySelectorAll('[role="option"]')].find((node) => node.textContent?.trim() === label);
  }
  assert(option, `缺少选项：${label}`);
  await act(async () => {
    option!.dispatchEvent(new FakePointerEvent("pointermove", { bubbles: true }));
    option!.dispatchEvent(new FakePointerEvent("pointerup", { bubbles: true }));
    (option as HTMLElement).click();
  });
  await settle();
}

let host: HTMLDivElement | null = null;
let root: ReturnType<typeof createRoot> | null = null;
async function mount(mode: "batch" | "score" = "batch") {
  if (root) act(() => root!.unmount());
  if (host) host.remove();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  const currentRoot = root;
  await act(async () => {
    currentRoot.render(createElement(ScoreFixPage, { examId: 1, examName: "批量改分验证", subject: "数学", onBack: () => {} }));
  });
  await settle();
  await act(async () => { buttonByText(mode === "batch" ? "批量送分 / 加分" : "个别改分").click(); });
  await settle();
}
async function searchStudents(inputLabel = "搜索批量改分学生") {
  await typeInto(inputByLabel(inputLabel), "学生");
  await act(async () => { buttonByText("搜索").click(); });
  await settle();
}
async function toggleStudent(id: number) {
  const checkbox = document.getElementById(`batch-student-${id}`);
  assert(checkbox, `缺少学生 ${id} 的复选框`);
  await act(async () => { (checkbox as HTMLElement).click(); });
  await settle();
}
async function loadQuestions() {
  await act(async () => { buttonByText("加载题目").click(); });
  await settle();
}

try {
  await mount();
  dom.window.confirm = () => true;
  await act(async () => { buttonByText("修改答案").click(); });
  for (const [option, expectedVersion] of [["B", 7], ["C", 8]] as const) {
    await act(async () => { buttonByText(option).click(); });
    await act(async () => { buttonByText("保存并重算").click(); });
    const [preview, commit] = answerRequests.splice(0);
    ok(preview?.previewOnly && preview.cardId === "shared" && preview.revision === expectedVersion &&
      commit?.cardId === "shared" && commit.revision === expectedVersion && commit.confirmedExamIds?.join() === "1,2",
      `预览、确认都使用加载到的卡和版本 ${expectedVersion}，保存后刷新版本`);
  }
  await mount();
  ok(!document.body.textContent?.includes("逐题操作"), "未选择学生时不显示逐题操作");

  // ── 1. 预览请求在途时增加学生：旧响应必须被丢弃 ──
  console.log("\n── 预览绑定名单快照");
  await searchStudents();
  await toggleStudent(1);
  await loadQuestions();
  await chooseOption(document.querySelector('[aria-label="第 1 题批量操作"]')!, "送分（满分）");
  let releaseFirst!: () => void;
  delayed.set(1, new Promise<void>((resolve) => { releaseFirst = resolve; }));
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle();
  await toggleStudent(2);
  await act(async () => { releaseFirst(); });
  await settle(40);
  ok(!document.body.textContent?.includes("目标分预览（提交前请核对）"), "请求在途时新增学生，旧预览不会写回");
  ok(buttonByText("提交批量修改").disabled, "没有与当前名单匹配的预览时不能提交");

  // ── 2. 预览请求在途时修改加分值：旧响应必须被丢弃，提交前比对快照 ──
  console.log("\n── 预览绑定操作快照");
  await chooseOption(document.querySelector('[aria-label="第 1 题批量操作"]')!, "加分");
  const amountInput = inputByLabel("第 1 题加分值");
  await typeInto(amountInput, "1");
  let releaseSecond!: () => void;
  const gate = new Promise<void>((resolve) => { releaseSecond = resolve; });
  delayed.set(1, gate);
  delayed.set(2, gate);
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle();
  await typeInto(inputByLabel("第 1 题加分值"), "2");
  await act(async () => { releaseSecond(); });
  await settle(40);
  ok(!document.body.textContent?.includes("目标分预览（提交前请核对）"), "请求在途时修改加分值，旧预览不会写回");
  ok(buttonByText("提交批量修改").disabled, "加分值变化后旧预览不能提交");

  // 重新生成预览后提交，名单与操作与快照一致。
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle(40);
  ok(document.body.textContent?.includes("目标分预览（提交前请核对）"), "重新生成后显示当前名单与操作的预览");
  ok(!buttonByText("提交批量修改").disabled, "预览与当前名单、操作一致时可提交");
  await act(async () => { buttonByText("提交批量修改").click(); });
  await settle();
  const confirm = buttonByText("确认提交");
  await act(async () => { confirm.click(); });
  await settle(40);
  ok(batchRequests.length === 1, "确认后发送一次批量提交");
  ok(JSON.stringify(batchRequests[0]?.studentIds) === JSON.stringify([1, 2]), "提交名单与预览快照一致");
  ok(JSON.stringify(batchRequests[0]?.scores) === JSON.stringify([
    { questionNumber: 1, scoreType: "objective", operation: "add", amount: 2 },
  ]), "提交操作与预览快照一致");
  batchWarning = "赋分公式缺少必要变量";
  await mount();
  await searchStudents();
  await toggleStudent(1);
  await loadQuestions();
  await chooseOption(document.querySelector('[aria-label="第 1 题批量操作"]')!, "送分（满分）");
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle(40);
  await act(async () => { buttonByText("提交批量修改").click(); });
  await settle();
  await act(async () => { buttonByText("确认提交").click(); });
  await settle(40);
  const degradationText = document.body.textContent ?? "";
  ok(degradationText.includes("原始成绩已保存") && degradationText.includes("赋分公式缺少必要变量"),
    "批量分数写入成功但赋分重算失败时，保留成功结果并显示降级警告");
  ok(degradationText.includes("相关赋分和分组总分可能仍是旧值"),
    "赋分降级警告明确说明仍需重新计算的影响范围");

  // ── 3. 合法负分存量：界面不再判为「目标分非法」 ──
  console.log("\n── 负分存量预览与后端同口径");
  batchWarning = undefined;
  await mount();
  questionState.set(1, { score: -1, maxScore: 5, minimumScore: -5 });
  questionState.set(2, { score: -1, maxScore: 5, minimumScore: -5 });
  await searchStudents();
  await toggleStudent(1);
  await loadQuestions();
  await chooseOption(document.querySelector('[aria-label="第 1 题批量操作"]')!, "送分（满分）");
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle(40);
  const previewFull = document.body.textContent ?? "";
  ok(previewFull.includes("目标分预览（提交前请核对）"), "-1 分存量可以生成送满分预览");
  ok(!previewFull.includes("目标分非法"), "-1 送满分不再显示目标分非法");
  ok(!buttonByText("提交批量修改").disabled, "-1 送满分整批可提交");

  await chooseOption(document.querySelector('[aria-label="第 1 题批量操作"]')!, "加分");
  await typeInto(inputByLabel("第 1 题加分值"), "2");
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle(40);
  const previewAdd = document.body.textContent ?? "";
  ok(previewAdd.includes("目标分预览（提交前请核对）") && !previewAdd.includes("目标分非法"), "-1 加 2 得到合法 1 分");
  ok(previewAdd.includes("1 / 5") || previewAdd.includes(" 1 "), "预览目标分显示 1");

  questionState.set(1, { score: -6, maxScore: 5, minimumScore: -5 });
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle(40);
  ok(document.body.textContent?.includes("目标分非法"), "低于允许下限的存量仍判为非法");
  ok(buttonByText("提交批量修改").disabled, "非法行禁用整批提交");

  // ── 4. 三选项一分多选题三位小数精度：0.667 + 0.33 = 0.997 不能四舍五入成 1 放行 ──
  console.log("\n── 三位小数批量预览与后端同精度");
  await mount();
  questionState.set(1, {
    score: 0.667,
    maxScore: 1,
    minimumScore: 0,
    mode: "multiple",
    optionCount: 3,
    answerKey: ["A", "B", "C"],
    scoringRule: null,
    step: 1 / 3,
  });
  await searchStudents();
  await toggleStudent(1);
  await loadQuestions();
  await chooseOption(document.querySelector('[aria-label="第 1 题批量操作"]')!, "加分");
  await typeInto(inputByLabel("第 1 题加分值"), "0.33");
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle(40);
  ok(document.body.textContent?.includes("目标分非法"), "0.667 + 0.33 = 0.997 保持三位小数判非法，不误舍入成 1");
  ok(buttonByText("提交批量修改").disabled, "0.997 非法预览禁用提交");
  await typeInto(inputByLabel("第 1 题加分值"), "0.333");
  await act(async () => { buttonByText("生成目标分预览").click(); });
  await settle(40);
  ok(!document.body.textContent?.includes("目标分非法"), "0.667 + 0.333 = 1 在 1/3 步进下合法");
  ok(!buttonByText("提交批量修改").disabled, "合法 1 分允许提交");

  // 学生明细请求晚到不能把已经切换到另一名学生的界面改回旧学生。
  console.log("\n── 学生明细请求代次");
  await mount("score");
  await searchStudents("搜索学生");
  let releaseStudentA!: () => void;
  delayed.set(1, new Promise<void>((resolve) => { releaseStudentA = resolve; }));
  await act(async () => { buttonByText("学生甲").click(); });
  await settle();
  await act(async () => { buttonByText("学生乙").click(); });
  await settle(30);
  await act(async () => { releaseStudentA(); });
  await settle(40);
  const selectedDetail = document.body.textContent ?? "";
  ok(selectedDetail.includes("学生乙") && selectedDetail.includes("S002"),
    "较早发出的学生甲明细晚到时不会覆盖已选择的学生乙");

  // ── 5. 个别改分与修改答案的赋分失败警告（与批量同口径，不再静默报成功） ──
  console.log("\n── 赋分失败警告透传");
  individualWarning = "赋分公式缺少必要变量";
  questionState.set(1, { score: 5, maxScore: 5 });
  await mount("score");
  await searchStudents("搜索学生");
  await act(async () => { buttonByText("学生甲").click(); });
  await settle(40);
  await chooseOption(document.querySelector('[aria-label="第 1 题得分"]')!, "3");
  await act(async () => { buttonByText("保存修改").click(); });
  await settle(40);
  const individualText = document.body.textContent ?? "";
  ok(individualText.includes("原始分已保存") && individualText.includes("赋分公式缺少必要变量"),
    "个别改分赋分重算失败时显示降级警告而非单纯成功");
  ok(individualText.includes("重新计算赋分"), "个别改分警告说明需重新计算赋分");
  individualWarning = undefined;

  answersWarning = "考试 #1: 赋分公式缺少必要变量；考试 #2: 分组总分更新失败";
  await mount();
  dom.window.confirm = () => true;
  await act(async () => { buttonByText("修改答案").click(); });
  await settle();
  await act(async () => { buttonByText("C").click(); });
  await act(async () => { buttonByText("保存并重算").click(); });
  await settle(40);
  const answersText = document.body.textContent ?? "";
  ok(answersText.includes("答案已保存") && answersText.includes("赋分重算失败"),
    "修改答案赋分重算失败时显示降级警告而非单纯成功");
  ok(answersText.includes("考试 #1") && answersText.includes("考试 #2"),
    "多场考试共用卡片时警告逐场列明失败考试");
  answersWarning = undefined;
} finally {
  if (root) act(() => root!.unmount());
  if (host) host.remove();
}

if (failures > 0) {
  console.error(`\n${failures} failed`);
  process.exit(1);
}
console.log("\nPASS score fix UI");
