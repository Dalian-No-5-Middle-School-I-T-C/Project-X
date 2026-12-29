/**
 * PR #386 前端组件行为回归：
 * 1. ObjectiveEditor（DesignEditors.tsx）：题号输入框 Escape 取消不提交、Enter 非法保焦、Enter 合法仅提交一次；
 * 2. StudentAiPanel：单场模式考试被撤回自动切场时作废旧请求；整体分析模式下保留报告不被清空；
 * 3. PermissionManager：跨年级批量授权按班级自身所属年级写入且复位清理勾选。
 *
 * 用法: npm run verify:pr386-ui
 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import type { AnswerCard, ObjectiveBlock } from "../src/shared/types";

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
for (const name of [
  "window", "document", "navigator", "localStorage", "HTMLElement", "HTMLButtonElement",
  "HTMLInputElement", "HTMLSelectElement", "HTMLTextAreaElement", "HTMLFormElement",
  "HTMLDivElement", "HTMLSpanElement", "HTMLImageElement", "SVGElement", "SVGSVGElement",
  "DocumentFragment", "Element", "Node", "NodeFilter", "Event", "CustomEvent",
  "KeyboardEvent", "MouseEvent", "getComputedStyle", "MutationObserver", "AbortController",
]) {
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

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response>;
let activeFetchHandler: FetchHandler = async (url) => { throw new Error(`未预期的请求: ${url}`); };
install("fetch", async (input: unknown, init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : (input as Request).url;
  return activeFetchHandler(url, init);
});

const { createRoot } = await import("react-dom/client");
const { ObjectiveEditor } = await import("../src/apps/answer-card/client/pages/DesignEditors");
const { StudentAiPanel } = await import("../src/apps/answer-card/client/components/StudentAiPanel");
const { PermissionManager } = await import("../src/apps/answer-card/client/components/PermissionManager");

let passed = 0;
function ok(condition: unknown, label: string) {
  assert.ok(condition, label);
  passed += 1;
  console.log(`  ✓ ${label}`);
}

async function settle(ms = 20) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
}

const host = document.getElementById("root")!;
const root = createRoot(host);

try {
  // ── 1. DesignEditors: QuestionNumberInput Escape / Enter 行为 ──
  console.log("\n── DesignEditors 题号输入 Escape/Enter");
  {
    let currentBlock: ObjectiveBlock = {
      id: "obj-1",
      type: "objective",
      title: "选择题",
      questionStart: 1,
      questionCount: 2,
      mode: "single",
      optionCount: 4,
      optionLayout: "horizontal",
      scorePerQuestion: 5,
      answerKey: { 1: ["A"], 2: ["B"] },
    };
    const makeCard = (block: ObjectiveBlock): AnswerCard => ({
      id: "card-1",
      title: "测试卡",
      paper: { size: "A4", orientation: "portrait", columns: 1 },
      header: { title: "测试卡", subtitle: "", showStudentId: true, studentIdDigits: 8, fields: [] },
      bodyBlocks: [
        block,
        { id: "sub-1", type: "subjective", title: "解答题", questions: [{ id: "q15", number: 15, score: 10, kind: "answer", style: "blank", lines: 5 }] },
      ],
    } as unknown as AnswerCard);
    const commits: number[] = [];
    const renderEditor = async () => {
      await act(async () => {
        root.render(createElement(ObjectiveEditor, {
          block: currentBlock,
          card: makeCard(currentBlock),
          onChange: (mutator) => {
            const copy: ObjectiveBlock = JSON.parse(JSON.stringify(currentBlock));
            mutator(copy);
            commits.push(copy.questionStart);
            currentBlock = copy;
          },
        }));
      });
    };
    await renderEditor();
    const startInput = host.querySelector<HTMLInputElement>('input[type="number"][min="1"][max="200"]');
    assert.ok(startInput, "应渲染起始题号输入框");

    // 聚焦输入合法新值 11 后按 Escape：必须恢复为 1 且绝不提交 11
    await act(async () => {
      startInput.focus();
      setInputValue(startInput, "11");
    });
    await act(async () => {
      startInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await settle();
    ok(startInput.value === "1" && commits.length === 0, "按 Escape 取消合法新题号后恢复原值 1 且不触发 onChange");

    // 输入与主观题 15 冲突的 14（平移覆盖 14,15）按 Enter：必须报冲突错误且不提交
    await act(async () => {
      startInput.focus();
      setInputValue(startInput, "14");
    });
    await act(async () => {
      startInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await settle();
    ok(commits.length === 0 && (host.textContent ?? "").includes("冲突"), "按 Enter 提交冲突题号时阻止提交并展示冲突告警");

    // 输入合法 11 按 Enter：只触发一次提交且值为 11
    await act(async () => {
      startInput.focus();
      setInputValue(startInput, "11");
    });
    await act(async () => {
      startInput.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await renderEditor();
    ok(commits.length === 1 && commits[0] === 11 && startInput.value === "11", "按 Enter 提交合法题号 11 只触发一次并同步更新");
  }

  // ── 2. StudentAiPanel: 单场切场作废旧请求 + 整体分析不被清空 ──
  console.log("\n── StudentAiPanel 场次刷新保护");
  {
    const examA = { exam_id: 101, exam_name: "甲考试", subject: "物理", total_score: 90, objective_score: 40, subjective_score: 50, max_score: 100 };
    const examB = { exam_id: 102, exam_name: "乙考试", subject: "数学", total_score: 80, objective_score: 40, subjective_score: 40, max_score: 100 };
    const deferredSingle = Promise.withResolvers<Response>();
    let singleRequested = false;
    let overallRequested = false;
    const makeReport = (judgement: string) => ({
      model: "test-model",
      generatedAt: "2026-12-29T12:00:00.000Z",
      report: {
        overallJudgement: judgement,
        distributionInsight: `${judgement}详情`,
        weakPoints: [],
        teachingSuggestions: [],
        caveats: [],
      },
    });
    activeFetchHandler = async (url, init) => {
      if (url.includes("/api/analysis/ai/status")) {
        return jsonResponse({ available: true, defaultModel: "test-model", models: [{ id: "test-model", name: "测试模型", available: true }], providers: [] });
      }
      if (url.includes("/api/ai/providers")) {
        return jsonResponse([]);
      }
      if (url.includes("/api/scores/me/exams/101/ai-analysis") && init?.method === "POST") {
        singleRequested = true;
        return deferredSingle.promise;
      }
      if (url.includes("/api/scores/me/ai-analysis") && init?.method === "POST") {
        overallRequested = true;
        return jsonResponse(makeReport("整体跨考综合分析报告正文"));
      }
      throw new Error(`未预期请求: ${url}`);
    };
    const renderAiPanel = async (examList: Array<typeof examA>) => {
      await act(async () => {
        root.render(createElement(StudentAiPanel, {
          exams: examList as any,
          providerId: 0,
          model: "test-model",
          onSelectionChange: () => {},
        }));
      });
    };

    await renderAiPanel([examA, examB]);
    await settle(30);
    const generateBtn = [...host.querySelectorAll("button")].find((btn) => (btn.textContent ?? "").includes("生成单场分析"));
    assert.ok(generateBtn && !generateBtn.disabled, "应存在可用的生成单场分析按钮");
    await act(async () => { generateBtn.click(); });
    await settle(20);
    ok(singleRequested, "单场模式点击生成已发出甲考试分析请求");
    // 考试甲被撤回，列表刷新仅剩乙
    await renderAiPanel([examB]);
    await settle(20);
    // 放行甲的延迟响应
    deferredSingle.resolve(jsonResponse(makeReport("甲考试的物理分析内容")));
    await settle(30);
    const textAfterSwitch = host.textContent ?? "";
    ok(!textAfterSwitch.includes("甲考试的物理分析内容"), "单场考试被撤回自动切到乙后，甲的晚到分析绝不写入乙页面");

    // 切回包含两场考试并切到「整体分析」，生成后撤回甲：整体分析正文必须保留
    await renderAiPanel([examA, examB]);
    await settle(20);
    const overallTab = [...host.querySelectorAll('[role="radio"], button')].find((el) => (el.textContent ?? "").trim() === "整体分析");
    assert.ok(overallTab, "应存在整体分析模式切换项");
    await act(async () => { (overallTab as HTMLElement).click(); });
    await settle(20);
    const overallButtons = [...host.querySelectorAll("button")].filter((btn) => (btn.textContent ?? "").includes("整体分析"));
    const overallGenBtn = overallButtons.at(-1);
    assert.ok(overallGenBtn && !overallGenBtn.disabled, "应存在可用的整体分析生成按钮");
    await act(async () => { overallGenBtn.click(); });
    await settle(30);
    ok(overallRequested && (host.textContent ?? "").includes("整体跨考综合分析报告正文"), "整体分析报告正常展示");

    await renderAiPanel([examB]);
    await settle(20);
    ok((host.textContent ?? "").includes("整体跨考综合分析报告正文"), "整体分析模式下列表刷新撤回某场考试不会清空已生成的整体报告");
  }

  // ── 3. PermissionManager: 跨年级批量授权维度对齐与部分失败保留勾选 ──
  console.log("\n── PermissionManager 跨年级批量授权");
  {
    const sentPayloads: Array<Record<string, unknown>> = [];
    let failSecondTeacher = false;
    activeFetchHandler = async (url, init) => {
      const method = init?.method ?? "GET";
      if (url.includes("/api/admin/permissions/options")) {
        return jsonResponse({
          grades: [{ id: 1, name: "高一" }, { id: 2, name: "高二" }],
          subjects: ["数学"],
          classes: [
            { id: 10, name: "1班", grade_id: 1, grade_name: "高一" },
            { id: 20, name: "2班", grade_id: 2, grade_name: "高二" },
          ],
          blocks: [],
        });
      }
      if (url.includes("/api/admin/permissions") && method === "GET") return jsonResponse([]);
      if (url.includes("/api/teachers")) {
        return jsonResponse({
          teachers: [
            { id: 101, name: "张老师", role_name: "teacher", teacher_role: "教师" },
            { id: 102, name: "李老师", role_name: "teacher", teacher_role: "班主任" },
          ],
        });
      }
      if (url.includes("/api/classes/grades")) {
        return jsonResponse([{ id: 1, name: "高一" }, { id: 2, name: "高二" }]);
      }
      if (url.includes("/api/admin/permissions") && method === "PUT") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sentPayloads.push(body);
        if (failSecondTeacher && body.teacher_id === 102 && body.class_id === 20) {
          return jsonResponse({ message: "模拟写入冲突" }, 409);
        }
        return jsonResponse({ ok: true });
      }
      throw new Error(`未预期请求: ${method} ${url}`);
    };
    install("confirm", () => true);
    dom.window.confirm = () => true;

    await act(async () => {
      root.render(createElement(PermissionManager, { onBack: () => {} }));
    });
    await settle(40);

    const clickCheckboxByLabel = async (text: string) => {
      const label = [...host.querySelectorAll("label")].find((el) => (el.textContent ?? "").includes(text));
      assert.ok(label, `应找到勾选标签: ${text}`);
      const btn = label.querySelector<HTMLButtonElement>('button[role="checkbox"]');
      assert.ok(btn, `标签下应有复选框: ${text}`);
      await act(async () => { btn.click(); });
    };

    failSecondTeacher = true;
    await clickCheckboxByLabel("张老师");
    await clickCheckboxByLabel("李老师");
    await clickCheckboxByLabel("高一 · 1班");
    await clickCheckboxByLabel("高二 · 2班");
    const batchBtn = [...host.querySelectorAll("button")].find((btn) => (btn.textContent ?? "").trim() === "批量授权");
    assert.ok(batchBtn && !batchBtn.disabled, "勾选教师与班级后批量授权按钮可用");
    await act(async () => { batchBtn.click(); });
    await settle(60);

    ok(sentPayloads.length === 4, `2 名教师 × 2 个班级发出 4 条 upsert（实际 ${sentPayloads.length}）`);
    const class10Payloads = sentPayloads.filter((p) => p.class_id === 10);
    const class20Payloads = sentPayloads.filter((p) => p.class_id === 20);
    ok(class10Payloads.length === 2 && class10Payloads.every((p) => p.grade_id === 1), "高一·1班全部按所属年级 grade_id=1 提交");
    ok(class20Payloads.length === 2 && class20Payloads.every((p) => p.grade_id === 2), "高二·2班全部按所属年级 grade_id=2 提交");
    ok((host.textContent ?? "").includes("部分失败") && (host.textContent ?? "").includes("李老师"), "部分失败时汇报具体失败对象与数量");
    ok((host.textContent ?? "").includes("教师（多选，已选 1）") && (host.textContent ?? "").includes("班级（多选，已选 1）"),
      "部分失败时仅保留失败组合对象勾选，已全部成功的对象自动清零");
  }

  console.log(`\nPASS pr386 UI regressions (${passed} passed)`);
} finally {
  act(() => root.unmount());
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
}
