/** 后处理页真实组件挂载回归：三视图渲染、画布↔表格双向即时同步、多选删除 409 二次确认、
 *  改考号只替换 digit 格不伤其他填涂、按组补传的卡版本指纹与队列清零。 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createDefaultCard } from "../src/shared/defaultCard";
import { buildLayout } from "../src/shared/layout";
import { cardFingerprint } from "../src/shared/cardVersion";
import { correctionCells, correctionState, recognizedCells, type CorrectionDocument, type CorrectionEdit } from "../src/shared/scanCorrection";
import type { StartUploadInput } from "../src/apps/answer-card/client/lib/scannerUploadManager";
import type { ScanBatchResponse } from "../src/shared/scanPages";

const dom = new JSDOM('<div id="root"></div>', { url: "https://scanner.test", pretendToBeVisual: true });
const globals = new Map<string, PropertyDescriptor | undefined>();
function install(name: string, value: unknown) {
  globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
for (const name of ["window", "document", "navigator", "localStorage", "sessionStorage", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement", "HTMLButtonElement", "DocumentFragment", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "MutationObserver", "getComputedStyle", "Blob"]) {
  install(name, name === "window" ? dom.window : (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("requestAnimationFrame", dom.window.requestAnimationFrame.bind(dom.window));
install("cancelAnimationFrame", dom.window.cancelAnimationFrame.bind(dom.window));
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
// jsdom 没有滚动布局，scrollIntoView 在真实浏览器/Electron 里恒存在，这里只补空实现
dom.window.Element.prototype.scrollIntoView = function scrollIntoView() {};
dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof dom.window.matchMedia;
install("URL", dom.window.URL);
(dom.window.URL as unknown as { createObjectURL: unknown }).createObjectURL = () => "blob:stub";
(dom.window.URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = () => {};
(globalThis.URL as unknown as { createObjectURL: unknown }).createObjectURL = () => "blob:stub";
(globalThis.URL as unknown as { revokeObjectURL: unknown }).revokeObjectURL = () => {};
localStorage.setItem("projectx_scanner_mode", "local");

// ── 夹具：单页卡，1 道单选（下拉）+ 1 道多选（chips，可点击）──
const card = createDefaultCard("postprocess");
card.title = "后处理页夹具";
card.bodyBlocks = [
  { id: "pp_single", type: "objective", title: "单选", questionStart: 1, questionCount: 1, optionCount: 4,
    mode: "single", scorePerQuestion: 5, answerKey: { "1": ["A"] }, density: "normal" },
  { id: "pp_multi", type: "objective", title: "多选", questionStart: 2, questionCount: 1, optionCount: 4,
    mode: "multiple", scorePerQuestion: 5, answerKey: { "2": ["B", "C"] }, density: "normal" },
];
assert.equal(buildLayout(card).pages.length, 1, "夹具为单页卡");
const version = cardFingerprint(card);
/** 扫描当时写入会话的指纹。必须和「现在重新拉到的卡」不是同一串，补传才证明没用最新卡面。 */
const scanVersion = "aaaaaaaaaaaaaaaaaaaaaaaa";
const decoyVersion = "bbbbbbbbbbbbbbbbbbbbbbbb";
assert.notEqual(scanVersion, version);
assert.equal(scanVersion.length, 24);
const layout = buildLayout(card).pages[0];
const recognition = {
  status: "ok", pageNumber: 1,
  studentId: { status: "ok", value: "10001" },
  questions: [
    { questionNumber: 1, selectedOptions: ["A"], confidence: 0.9 },
    { questionNumber: 2, selectedOptions: ["B", "C"], confidence: 0.05 },
  ],
  subjectiveQuestions: [],
  geometry: { imageWidth: 1000, imageHeight: 1414, layoutToImage: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
} as unknown as Parameters<typeof recognizedCells>[1];
const derived = recognizedCells(layout, recognition);
const correctionDocument: CorrectionDocument = {
  card, version,
  pages: [{
    sourceType: "twain_scan_record", sourceId: "rec-1", revision: 3, layout,
    recognition: recognition as never, selected: derived.selected, invalid: derived.invalid,
    imageUrl: "/api/scanner/scan-image/rec-1",
  }],
};

let secondGroupResolved = false;
let allClean = false;
let deleteBlockedOnce = false;
/** 剧本：下一轮「非 force → 409 → force」里让 force 请求返回 500，用来检查失败提示会不会被确认框挡住。 */
let failForceDeleteOnce = false;
let duplicateKept = false;
const feedbackFirst = "scan-feedback-first";
const feedbackSecond = "scan-feedback-second";
const feedbackBatches = new Map<string, ScanBatchResponse>();
let failSecondFeedbackDelete = true;
const groupTwoResult = {
  groupId: "1", studentId: "10002", totalScore: 10, maxScore: 10, objectiveScore: 10, objectiveMaxScore: 10,
  subjectiveScore: 0, subjectiveMaxScore: 0, needsReviewCount: 0, pageCount: 1, saved: false,
  pages: [{ recordId: "rec-2", pageNum: 2, side: "front" as const, layoutPage: 1, objectiveScore: 10, subjectiveScore: 0, totalScore: 10, totalMaxScore: 10 }],
};
const batch = (): ScanBatchResponse => ({
  results: [
    { groupId: "0", studentId: "10001", totalScore: 5, maxScore: 10, objectiveScore: 5, objectiveMaxScore: 10,
      subjectiveScore: 0, subjectiveMaxScore: 0, needsReviewCount: allClean ? 0 : 1, pageCount: 1, saved: false,
      pages: [{ recordId: "rec-1", pageNum: 1, side: "front", layoutPage: 1, objectiveScore: 5, subjectiveScore: 0, totalScore: 5, totalMaxScore: 10 }] },
    { groupId: "2", studentId: "10003", totalScore: 10, maxScore: 10, objectiveScore: 10, objectiveMaxScore: 10,
      subjectiveScore: 0, subjectiveMaxScore: 0, needsReviewCount: 0, pageCount: 1, saved: false,
      pages: [{ recordId: "rec-3", pageNum: 3, side: "front", layoutPage: 1, objectiveScore: 10, subjectiveScore: 0, totalScore: 10, totalMaxScore: 10 }] },
    ...(secondGroupResolved ? [groupTwoResult] : []),
  ],
  failures: secondGroupResolved ? [] : [{ groupId: "1", studentId: null, stage: "recognition" as const, message: "Student ID recognition failed.",
    pages: [{ recordId: "rec-2", pageNum: 2, side: "front" as const, layoutPage: 1 }] }],
  reviewCards: [],
});

const puts: Array<{ groupId: string; draft: boolean; pages: Array<{ sourceId: string; selected: string[]; touched?: string[] }> }> = [];
const correctionGets: string[] = [];
const deletes: Array<{ url: string; body: { groupIds: string[]; force?: boolean; previewOnly?: boolean } }> = [];
const saveBodies: unknown[] = [];
const regradeBodies: unknown[] = [];
const saveCalls: string[] = [];
const discards: Array<{ url: string; body: unknown }> = [];
const participantUrls: string[] = [];
const searchUrls: string[] = [];
/** 第二批会话：groupId 与第一批重号，用来钉住「删除必须按会话下发」 */
const batchFor = (sessionId: string): ScanBatchResponse => {
  const feedback = feedbackBatches.get(sessionId);
  if (feedback) return feedback;
  const first = batch();
  if (sessionId === "scan-cancelled") {
    return {
      results: [{
        groupId: "cancel-0", studentId: "30001", totalScore: 10, maxScore: 10,
        objectiveScore: 10, objectiveMaxScore: 10, subjectiveScore: 0, subjectiveMaxScore: 0,
        needsReviewCount: 0, pageCount: 1, saved: false,
        pages: [{
          recordId: "rec-cancel", pageNum: 1, side: "front", layoutPage: 1,
          objectiveScore: 10, subjectiveScore: 0, totalScore: 10, totalMaxScore: 10,
        }],
      }],
      failures: [],
      reviewCards: [],
    };
  }
  if (sessionId === "scan-3") {
    const kept = { ...first.results[1], groupId: "1", studentId: "20002",
      pages: first.results[1].pages.map(page => ({ ...page, recordId: "rec-6", pageNum: 6 })) };
    return duplicateKept
      ? { results: [kept], failures: [], reviewCards: [] }
      : {
        results: [{ ...first.results[1], groupId: "2", studentId: "20003", pages: first.results[1].pages.map(page => ({ ...page, recordId: "rec-7", pageNum: 7 })) }],
        failures: [{ groupId: "0", studentId: "20002", stage: "saving", message: "重复学号：新旧答题卡均需核对订正",
          pages: [{ recordId: "rec-4", pageNum: 4, side: "front", layoutPage: 1 }],
          conflicts: [
            { sessionId: "scan-3", groupId: "0", studentId: "20002", previouslySaved: false, totalScore: 10, maxScore: 10, needsReviewCount: 0, pages: [{ recordId: "rec-4", pageNum: 4, side: "front", layoutPage: 1 }] },
            { sessionId: "scan-3", groupId: "1", studentId: "20002", previouslySaved: false, totalScore: 10, maxScore: 10, needsReviewCount: 0, pages: [{ recordId: "rec-6", pageNum: 6, side: "front", layoutPage: 1 }] },
          ] }],
        reviewCards: [],
      };
  }
  if (sessionId === "scan-decoy") return { results: [], failures: [], reviewCards: [] };
  if (sessionId !== "scan-2") return first;
  return {
    results: [
      { ...first.results[1], groupId: "0", studentId: "20001", pages: first.results[1].pages.map(page => ({ ...page, recordId: "rec-4", pageNum: 4 })) },
      { ...first.results[1], groupId: "1", studentId: "20002", pages: first.results[1].pages.map(page => ({ ...page, recordId: "rec-5", pageNum: 5 })) },
    ],
    failures: [],
    reviewCards: [],
  };
};
let hideCard = false;
/** 崩溃恢复夹具：这一批的服务端会话还没收尾，validate 先回 409，取消后才读出已扫页面。 */
const busySessionId = "scan-busy";
let busyCancelled = false;
let busyCancels = 0;
let busyCancelStatus = 200;
let busyCancelLeavesDraining = false;
/** 等待轮询夹具：首次 409，第二次临时 503，之后收尾成功。 */
const flakySessionId = "scan-flaky";
let flakyCalls = 0;
install("fetch", async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  if (url.endsWith("/api/auth/me")) return Response.json({ id: 27, role_name: "teacher", name: "测试教师", permissions: [] });
  if (url.endsWith("/api/app/health")) return Response.json({ ok: true, capabilities: { scannerClientApi: true } });
  if (url.endsWith("/api/cards?limit=500")) return Response.json([card]);
  if (url.endsWith("/api/exam-groups")) return Response.json([]);
  if (hideCard && (url.includes("/sync/cards/") || url.includes("/api/cards/"))) {
    return Response.json({ message: "答题卡不存在" }, { status: 404 });
  }
  if (url.includes("/api/cards/")) return Response.json(card);
  if (url.endsWith(`/api/scanner/scan/${busySessionId}/cancel`)) {
    busyCancelled = true;
    busyCancels += 1;
    return Response.json({ status: "cancelled", message: "扫描已取消" }, { status: busyCancelStatus });
  }
  if (method === "POST" && url.endsWith("/session/scan-1/regrade")) {
    regradeBodies.push(JSON.parse(String(init?.body)));
    return Response.json({ results: [{ groupId: "2", ok: true }] });
  }
  const sessionMatch = url.match(/\/api\/scanner\/session\/([^/]+)\/(validate|results)/);
  if (sessionMatch) {
    if (sessionMatch[1] === flakySessionId) {
      flakyCalls += 1;
      if (flakyCalls === 1) return Response.json({ message: "请等待扫描和识别全部完成" }, { status: 409 });
      if (flakyCalls === 2) return Response.json({ message: "临时刷新失败" }, { status: 503 });
      return Response.json(batchFor(flakySessionId));
    }
    if (sessionMatch[1] === busySessionId && (!busyCancelled || busyCancelLeavesDraining)) {
      return Response.json({ message: "请等待扫描和识别全部完成" }, { status: 409 });
    }
    // 仅本地模式的「保存成绩入库」= POST results（save 模式），与 validate 演算不是一条路
    if (method === "POST" && url.endsWith("/results")) {
      saveCalls.push(`${method} ${url}`);
      saveBodies.push(JSON.parse(String(init?.body ?? "{}")) as unknown);
    }
    return Response.json(batchFor(sessionMatch[1]));
  }
  if (/\/api\/scanner\/scan\/[^/]+$/.test(url)) {
    const sessionId = url.match(/\/api\/scanner\/scan\/([^/]+)$/)?.[1] ?? "";
    const examId = sessionId === "scan-decoy" ? 99 : sessionId === "scan-2" ? 8 : 7;
    const card_version = sessionId === "scan-decoy" ? decoyVersion : scanVersion;
    const warnings_json = sessionId === "scan-1"
      ? JSON.stringify(["本批未识别到红笔分数，请检查彩色设置"])
      : null;
    const status = sessionId === busySessionId
      ? (busyCancelled ? "cancelled" : "scanning")
      : sessionId === "scan-cancelled" ? "cancelled" : "completed";
    return Response.json({ session: { identity_mode: "strict", dpi: 300, paper_size: "A4", card_version, warnings_json, status }, records: [], examId });
  }
  if (/\/api\/scanner\/card\/[^/]+\/scans$/.test(url)) {
    return Response.json([
      { recordId: "rec-1", createdAt: "2026-10-17 09:00:01", scanQuality: 88.5 },
      { recordId: "rec-2", createdAt: "2026-10-17 09:00:02", scanQuality: 71.25 },
      { recordId: "rec-3", createdAt: "2026-10-17 09:00:03", scanQuality: 90 },
    ]);
  }
  if (/\/api\/exams\/\d+\/participants$/.test(url)) {
    participantUrls.push(url);
    // 错场名单故意包含即将输入的 10002：用了第一场 examId 时徽章会消失，断言才能抓住。
    if (url.includes("/api/exams/99/")) return Response.json({ known: true, students: [{ studentId: 2, studentNumber: "10002", name: "错场" }] });
    return Response.json({ known: true, students: [{ studentId: 1, studentNumber: "10001", name: "李四" }] });
  }
  if (/\/participant-search\?/.test(url)) {
    searchUrls.push(url);
    return Response.json({ ok: true, students: [{ id: 11, name: "张三", student_number: "10002" }] });
  }
  if (/\/groups\/[^/]+\/correction$/.test(url)) {
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body)) as { pages: never[]; draft?: boolean };
      puts.push({ groupId: url.match(/\/groups\/([^/]+)\/correction$/)![1], draft: body.draft === true, pages: body.pages });
      // 服务端 saveSessionCorrection 对已关联考试的会话会顺带入库，返回 saved:true
      return Response.json({ ok: true, saved: true });
    }
    correctionGets.push(url);
    return Response.json(correctionDocument);
  }
  if (/\/scan-image\//.test(url)) return new Response("img", { headers: { "content-type": "image/png" } });
  if (url.endsWith("/groups") && method === "DELETE") {
    const body = JSON.parse(String(init?.body)) as { groupIds: string[]; force?: boolean };
    deletes.push({ url, body });
    const sessionId = url.match(/\/session\/([^/]+)\/groups$/)?.[1] ?? "";
    const feedback = feedbackBatches.get(sessionId);
    if (feedback) {
      if (sessionId === feedbackSecond && failSecondFeedbackDelete) {
        failSecondFeedbackDelete = false;
        return Response.json({ message: "请等待扫描结束" }, { status: 409 });
      }
      const remaining = { ...feedback, results: feedback.results.filter(result => !body.groupIds.includes(result.groupId)) };
      feedbackBatches.set(sessionId, remaining);
      return Response.json({ ...remaining, deletedGroups: feedback.results.length - remaining.results.length });
    }
    if (!body.force && !deleteBlockedOnce) {
      deleteBlockedOnce = true;
      return Response.json({ message: "所选卷包含已上传或待确认的回执", blocked: body.groupIds }, { status: 409 });
    }
    if (failForceDeleteOnce && !body.force) {
      return Response.json({ message: "所选卷包含已上传或待确认的回执", blocked: body.groupIds }, { status: 409 });
    }
    if (failForceDeleteOnce && body.force) {
      failForceDeleteOnce = false;
      return Response.json({ message: "服务端删除失败（HTTP 500）" }, { status: 500 });
    }
    return Response.json({ ...batch(), deletedGroups: body.groupIds.length, missingGroups: [] });
  }
  if (url.endsWith("/retry")) return Response.json(batch());
  if (url.endsWith("/discard")) {
    discards.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as unknown });
    // 作废的是「另一份」：组 0 被作废后，重拉批结果时只剩保留下来的组 1
    if (url.includes("/scan-3/")) duplicateKept = true;
    return Response.json(batchFor(url.match(/\/session\/([^/]+)\/groups\/[^/]+\/discard$/)?.[1] ?? ""));
  }
  throw new Error(`Uncovered postprocess request: ${method} ${url}`);
});

const { createRoot } = await import("react-dom/client");
const { ScannerPostprocessPage, runGroupBatches } = await import("../src/apps/answer-card/client/components/ScannerPostprocessPage");
const { TooltipProvider } = await import("../src/apps/answer-card/client/components/ui/v2");
const { scannerUploadManager } = await import("../src/apps/answer-card/client/lib/scannerUploadManager");
const uploads: StartUploadInput[] = [];
const { notify } = await import("../src/apps/answer-card/client/components/ui/v2");
const notices: string[] = [];
const realNotifyInfo = notify.info;
notify.info = ((message: string) => { notices.push(message); return realNotifyInfo(message); }) as typeof notify.info;
const realStartUpload = scannerUploadManager.startUpload;
scannerUploadManager.startUpload = (input => { uploads.push(input); return `upload-${uploads.length}`; }) as typeof scannerUploadManager.startUpload;

const root = createRoot(document.getElementById("root")!);
let root2: ReturnType<typeof createRoot> | null = null;
let root3: ReturnType<typeof createRoot> | null = null;
let root4: ReturnType<typeof createRoot> | null = null;
let root5: ReturnType<typeof createRoot> | null = null;
let root6: ReturnType<typeof createRoot> | null = null;
let root7: ReturnType<typeof createRoot> | null = null;
let appRoot: ReturnType<typeof createRoot> | null = null;
async function settle(ms = 12) { await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }); }
async function clickNode(node: Element) {
  await act(async () => {
    // SVG polygon 没有 HTMLElement.click()，统一派发冒泡的 click 事件
    if (typeof (node as HTMLElement).click === "function") (node as HTMLElement).click();
    else node.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}
async function clickText(label: string) {
  const node = [...document.querySelectorAll("button")].find(el => el.textContent?.trim() === label)
    ?? [...document.querySelectorAll("button")].find(el => el.textContent?.trim().startsWith(label));
  assert(node, `Missing button: ${label}`);
  await clickNode(node);
}
async function clickSelector(selector: string) {
  const node = document.querySelector(selector);
  assert(node, `Missing element: ${selector}`);
  await clickNode(node);
}
const text = () => document.body.textContent ?? "";
const totalShown = () => text().match(/总分 ([\d.]+)/)?.[1] ?? "";
const saveButton = () => [...document.querySelectorAll("button")].find(el => el.textContent?.trim() === "保存修改");

const digitCell = (index: number, digit: number) => layout.elements.find(
  element => element.type === "student_digit" && element.digitIndex === index && element.digit === digit)!.id;
const optionCell = (question: number, option: string) => layout.elements.find(
  element => element.type === "objective_option" && element.questionNumber === question && element.option === option)!.id;

for (const count of [100, 101, 200, 201]) {
  const calls: number[] = [];
  const groupIds = Array.from({ length: count }, (_, i) => String(i));
  const outcome = await runGroupBatches([{ sessionId: "batch", groupIds }], async (_, ids) => {
    calls.push(ids.length);
    if (count === 201 && calls.length === 2) throw new Error("中间批失败");
    return { results: ids.map(groupId => ({ groupId, ok: true })) };
  });
  assert.equal(calls.length, Math.ceil(count / 100));
  assert.ok(calls.every(n => n <= 100));
  assert.equal(outcome.ok, count === 201 ? 101 : count);
  assert.deepEqual(outcome.failedKeys, count === 201 ? groupIds.slice(100, 200).map(id => "batch/" + id) : []);
}

let failure: unknown = null;
try {
  await act(async () => {
    root.render(createElement(TooltipProvider, null,
      createElement(ScannerPostprocessPage, {
        cardId: card.id, cardTitle: card.title,
        sessions: [{ sessionId: "scan-decoy", pageCount: 0 }, { sessionId: "scan-1", pageCount: 3 }], onBack: () => {},
      })));
  });
  await settle();
  assert.match(text(), /本批未识别到红笔分数，请检查彩色设置/, "跳到后处理页后仍展示本批扫描告警");
  assert.match(text(), /答题卡已更换，缺页按本次实际扫到的页核对/, "会话指纹对不上当前卡时，缺页不按新卡页数报");

  // ── 视图 1：页头统计 + 方块网格（异常置顶）──
  assert.match(text(), /已扫 3 组/);
  assert.match(text(), /异常 2/);
  assert.match(text(), /已入库 0/);
  const tiles = document.querySelectorAll('[aria-label^="打开 "]');
  assert.equal(tiles.length, 3, "三组卷子各一个方块");
  assert.equal(tiles[2].getAttribute("aria-label"), "打开 10003", "无异常卷排到最后（异常置顶）");
  const resultImages = [...tiles].map(tile => tile.querySelector("img")).filter((image): image is HTMLImageElement => Boolean(image));
  assert(resultImages.length > 0 && resultImages.every(image =>
    image.getAttribute("loading") === "lazy"
    && image.getAttribute("decoding") === "async"
    && image.getAttribute("src")?.includes("?thumb=1")),
  "结果网格只加载缩略图并启用浏览器懒解码");
  await clickSelector('[aria-label="打开 组 1"]');
  await settle();
  assert(!document.querySelector("[data-postprocess-correction]"),
    "打开异常队列不能后台挂载改分页并额外解码 300 DPI 原图");
  await clickText("扫描结果");
  await settle();

  // ── 仅本地模式必须留有人库入口（自动跳页会卸载 ScannerPanel 的 done 视图）──
  assert(saveCalls.length === 0, "进页面本身只演算，不写成绩");
  await clickText("保存成绩入库");
  await settle();
  assert.equal(saveCalls.length, 1, "「保存成绩入库」走 POST results（save 模式）");
  assert.match(saveCalls[0], /POST .*\/session\/scan-1\/results$/, "入库打到本会话的 results 端点");
  assert.deepEqual(saveBodies[0], { groupIds: ["0", "2"] }, "存疑卷与正常卷一起入库；没有学号的失败组不跟着 POST");

  await clickText("选择");
  await clickText("全选（3）");
  assert.equal(document.querySelectorAll('[aria-label^="选择 "][aria-pressed="true"]').length, 3);
  await clickText("取消全选");
  assert.equal(document.querySelectorAll('[aria-label^="选择 "][aria-pressed="true"]').length, 0);
  await clickText("正常 1");
  await clickText("全选当前结果（1）");
  assert.equal(document.querySelector('[aria-label="选择 10003"]')?.getAttribute("aria-pressed"), "true");
  assert.match(text(), /删除选中（1）/);
  dom.window.confirm = () => true;
  await clickText("按最新答案重判正常卷（1）");
  await settle();
  assert.deepEqual(regradeBodies, [{ groupIds: ["2"] }]);
  assert.match(text(), /已重判 1 张/);
  await clickText("全选当前结果（1）");
  await clickText("全部 3");
  await clickText("列表");
  const selectHeader = () => document.querySelector('thead [role="checkbox"][aria-label="全选当前结果"]');
  assert.equal(selectHeader()?.getAttribute("aria-checked"), "mixed");
  await clickNode(selectHeader()!);
  assert.equal(selectHeader()?.getAttribute("aria-checked"), "true");
  assert.equal(document.querySelectorAll('tbody [role="checkbox"][aria-checked="true"]').length, 3);
  await clickNode(selectHeader()!);
  assert.equal(selectHeader()?.getAttribute("aria-checked"), "false");
  assert.equal(document.querySelectorAll('tbody [role="checkbox"][aria-checked="true"]').length, 0);
  await clickText("方块");
  await clickText("选择");

  // ── 多选删除：无 force → 服务端 409 → 代价文案 → 二次确认带 force ──
  await clickText("选择");
  await clickSelector('[aria-label="选择 组 1"]');
  await clickText("删除选中（1）");
  assert.match(text(), /删除 1 张扫描卡？/, "确认弹窗先说清动作");
  await clickText("删除");
  await settle();
  assert.deepEqual(deletes[0].body, { groupIds: ["1"], force: false }, "首次删除不得带 force");
  assert.match(text(), /知晓代价，仍删除/, "409 之后必须把代价讲明白");
  await clickText("知晓代价，仍删除");
  await settle();
  assert.deepEqual(deletes[1].body, { groupIds: ["1"], force: true }, "二次确认后带 force 重试");

  // ── 强制删除自身失败：确认框必须让位，失败原因要当场看得见（评审 P2）──
  failForceDeleteOnce = true;
  await clickText("选择");
  await clickSelector('[aria-label="选择 组 1"]');
  await clickText("删除选中（1）");
  await clickText("删除");
  await settle();
  assert.match(text(), /知晓代价，仍删除/, "第二轮仍然先给出代价确认");
  await clickText("知晓代价，仍删除");
  await settle();
  assert(!document.querySelector('[role="alertdialog"][data-state="open"]'), "强制删除失败后确认框必须关闭");
  assert.match(text(), /服务端删除失败（HTTP 500）/, "失败原因要显示在当前视图，不能躲在确认框背后");
  assert.equal(document.querySelector('[aria-label="选择 组 1"]')?.getAttribute("aria-pressed"), "true", "删除失败保留勾选");
  assert.equal(failForceDeleteOnce, false, "500 剧本只触发一次");
  await clickText("选择");

  // ── 视图 2：画布点选与表格汇总双向即时同步（D5 并存不切换）──
  await clickText("扫描结果");
  await clickSelector('[aria-label="打开 10003"]');
  await clickText("卡查看与改分");
  await settle();
  assert(document.querySelector('[data-question="2"]'), "表格列出多选题");
  await clickSelector('polygon[aria-label="第 1 题 A，已选"]');
  await settle();
  await clickSelector('polygon[aria-label="第 1 题 A"]');
  await settle();
  assert(saveButton()?.disabled, "高置信度题目点掉再点回不算确认，保存保持禁用");
  const totalBefore = totalShown();
  await clickSelector('polygon[aria-label="第 2 题 C，已选"]');
  await settle();
  assert.notEqual(totalShown(), totalBefore, "画布改动即时反映到汇总");
  await clickText("C");
  await settle();
  assert.equal(totalShown(), totalBefore, "表格改回原值同样即时重算");
  assert(saveButton() && !saveButton()!.disabled, "低置信度原答案点掉再点回是确认，保存必须可用");
  await clickText("D");
  await settle();
  assert(saveButton() && !saveButton()!.disabled, "有真实改动时保存按钮可用");
  await clickText("扫描结果");
  await settle();
  const { readPostprocessView } = await import("../src/apps/answer-card/client/lib/postprocessResume");
  assert.equal(readPostprocessView(card.id), null, "从改分回到扫描结果时清掉恢复位置，避免下次误报已恢复");
  await clickText("卡查看与改分");
  await settle();
  assert(saveButton() && !saveButton()!.disabled, "切到扫描结果再回来，未保存的修改还在");
  await clickText("保存修改");
  await settle();
  const savedPage = puts.find(entry => entry.groupId === "2")?.pages[0];
  const savedCells = savedPage?.selected ?? [];
  assert(savedPage?.touched?.includes(optionCell(2, "C")), "低置信度确认必须把点过的选项格记入 touched");
  assert(!savedPage?.touched?.includes(optionCell(1, "A")), "高置信度题目点回原样不得记入 touched");
  assert(savedCells.includes(optionCell(2, "D")), "表格改的选项写进格选集合");
  assert(savedCells.includes(optionCell(1, "A")), "同卡其他题不受影响");
  assert(savedCells.includes(digitCell(0, 1)), "学号格不能被按题改分抹掉");
  // 服务端入库成功后本组不能再从这条通道改，界面必须锁住并说明去处
  assert(saveButton()?.disabled, "已入库后保存按钮必须禁用");
  assert.match(text(), /已入库/, "锁住时要说清去哪儿改");
  await clickSelector('polygon[aria-label="第 1 题 A，已选"]');
  assert.equal(puts.filter(entry => entry.groupId === "2").length, 1, "锁定后画布点选不再生效");

  // ── 视图 3：考号面板独立入口（D10）+ 花名册联想 + 只替换 digit 格 ──
  await clickText("异常处理");
  await settle();
  assert.match(text(), /考号问题/, "考号未识别进队列");
  // 队列按批次 + 组号排序后，定位的考号组排在第 2 条（存疑组在前）。
  assert.match(text(), /第 2 \/ 2 条/);
  const studentInput = document.querySelector('input[aria-label="考号"]') as HTMLInputElement | null;
  const rosterSearch = document.querySelector('input[aria-label="搜索学生"]') as HTMLInputElement | null;
  assert(studentInput, "改考号必须有独立输入入口");
  assert(rosterSearch, "改考号必须有姓名/考号搜索入口");
  assert.equal(studentInput.value, "10001", "初值取自卡面 digit 格选");
  const valueSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    valueSetter.call(rosterSearch, "张三");
    rosterSearch.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await settle(700);
  assert.match(text(), /张三/, "花名册联想给出考号+姓名");
  const rosterPick = [...document.querySelectorAll("button")].find(el => el.textContent?.includes("张三") && el.textContent?.includes("10002"));
  assert(rosterPick, "可按姓名点选联想结果");
  await act(async () => { rosterPick!.click(); });
  await settle();
  assert.equal((document.querySelector('input[aria-label="考号"]') as HTMLInputElement).value, "10002", "选中后考号写入 digit 格");
  assert.match(text(), /该考号不在应考名单/, "应考名单来自 participants，联想命中也不能当成在名单里");
  assert.ok(participantUrls.some(entry => entry.includes("/api/exams/7/participants")), "应考名单必须打到当前会话的考试");
  assert.ok(!participantUrls.some(entry => entry.includes("/api/exams/99/")), "不能拿先加载的另一场会话的 examId 查名单");
  assert.ok(searchUrls.some(entry => entry.includes("/api/exams/7/participant-search")), "联想搜索也必须用当前会话的考试");
  // 画布点选必须压过输入框里的旧文本：把末位点回 1，输入框要跟着变
  await clickSelector('polygon[aria-label="学号第 5 位 1"]');
  await settle();
  assert.equal((document.querySelector('input[aria-label="考号"]') as HTMLInputElement).value, "10001",
    "点画布后输入框跟随格选，不能留着旧文本");
  const confirm = [...document.querySelectorAll("button")].find(el => el.textContent?.includes("确认考号"));
  assert(confirm, "确认考号入口存在");
  await act(async () => { confirm.click(); });
  await settle();
  const digitPut = puts.find(entry => entry.groupId === "1")?.pages[0]?.selected ?? [];
  for (const cell of [digitCell(0, 1), digitCell(1, 0), digitCell(2, 0), digitCell(3, 0), digitCell(4, 1)]) {
    assert(digitPut.includes(cell), `考号逐位写入 digit 格：${cell}`);
  }
  assert(!digitPut.includes(digitCell(4, 2)), "提交的是画布上的号，不能被输入框旧文本覆盖");
  assert(digitPut.includes(optionCell(1, "A")), "改考号不得抹掉客观题填涂");

  // ── 远端模式：处理完一条异常 → 按组补传一次，卡版本必须是全量指纹 ──
  localStorage.setItem("projectx_scanner_mode", "remote");
  localStorage.setItem("projectx_server_url", "https://remote.test");
  const { retryPreviewBody } = await import("../src/apps/answer-card/client/components/scanner-postprocess/PostprocessQueueView");
  assert.deepEqual(retryPreviewBody(), { previewOnly: true }, "远端重新识别必须告诉服务端只做 preview，避免给其余组写回执");
  localStorage.setItem("projectx_scanner_mode", "local");
  assert.deepEqual(retryPreviewBody(), {}, "本机模式重新识别后仍走原来的 validate");
  localStorage.setItem("projectx_scanner_mode", "remote");
  secondGroupResolved = true;
  await act(async () => { confirm.click(); });
  await settle();
  assert.equal(uploads.length, 2, "首传只带无存疑题的卷，处理完的失败卷补传一次");
  assert.deepEqual(uploads.map(item => item.name), ["扫描_10003", "扫描_10002"]);
  for (const upload of uploads) {
    assert.equal(upload.cardVersion, scanVersion, "补传必须上报扫描当时的卡版本");
    assert.notEqual(upload.cardVersion, version, "不能改用页面后来拉到的最新卡指纹");
    assert.notEqual(upload.cardVersion, decoyVersion, "不能改用另一场会话的卡版本");
    assert.equal(upload.localSessionId, "scan-1");
    assert.equal(upload.kind, "scan");
    assert.equal(upload.pages.length, 1);
  }
  assert.equal(uploads.some(item => item.name === "扫描_10001"), false, "存疑卷在老师确认前不得随首传自动上传（#381 P0-3）");

  // ── 队列进度：处理完一条后条数减少、已处理计数保留 ──
  await settle();
  assert.match(text(), /第 1 \/ 1 条/, "异常队列随批结果收缩");
  assert.match(text(), /已处理 1/, "已处理条目仍计入进度");
  assert.match(text(), /识别存疑/, "剩下的存疑卷切到对应面板");

  // ── 存疑题「去改这题」跳到视图 2 定位，改分保存后队列清零 ──
  await clickText("去改这题");
  await settle();
  assert(document.querySelector('[data-question="1"]'), "跳转后渲染改分表");
  allClean = true;
  await clickSelector('polygon[aria-label="第 1 题 B"]');
  await settle();
  assert(saveButton() && !saveButton()!.disabled, "点选后保存可用");
  await clickText("保存修改");
  await settle();
  await clickText("异常处理");
  await settle();
  assert.match(text(), /队列已清零/, "异常全部处理完 → 队列清零");
  assert(puts.some(entry => entry.groupId === "0" && entry.draft), "远端模式确认存疑题时只写草稿，不把本机入库当成已上传");
  assert(uploads.some(item => item.name === "扫描_10001" && item.localSessionId === "scan-1"), "存疑题全部确认后仍要补传到远端");
  assert(puts.some(entry => entry.groupId === "2" && !entry.draft), "仅本地模式的改分仍然正式入库");
  assert.equal(uploads.length, 3, "已经上传过的存疑卷不能再建第二份回执");
  assert(notices.some(message => message.includes("已加入上传队列")),
    "存疑卷确认后必须补传到远端，并明确提示已加入上传队列");

  // ── 续扫第二批：groupId 跨会话重号，删除与选择都必须按会话隔离 ──
  await act(async () => { root.unmount(); });
  localStorage.removeItem(`projectx-postprocess-view/v1/anon/${encodeURIComponent(card.id)}`);
  allClean = false;
  secondGroupResolved = false;
  const host2 = document.createElement("div");
  document.body.appendChild(host2);
  root2 = createRoot(host2);
  await act(async () => {
    root2.render(createElement(TooltipProvider, null,
      createElement(ScannerPostprocessPage, {
        cardId: card.id, cardTitle: card.title,
        sessions: [{ sessionId: "scan-1", pageCount: 3 }, { sessionId: "scan-2", pageCount: 2 }], onBack: () => {},
      })));
  });
  await settle();
  assert.equal(document.querySelectorAll('[aria-label^="打开 "]').length, 5, "两批共五组");
  await clickText("选择");
  await clickSelector('[aria-label="选择 组 1"]');
  assert(document.querySelector('[aria-label="选择 20002"]')?.getAttribute("aria-pressed") === "false",
    "选中第一批的组 1 不得连带选中第二批的同名组");
  await clickText("删除选中（1）");
  await clickText("删除");
  await settle();
  assert.match(deletes[deletes.length - 1].url, /\/session\/scan-1\/groups$/, "删除必须下发到组所属的会话");
  assert.deepEqual(deletes[deletes.length - 1].body.groupIds, ["1"]);
  assert.equal(deletes[deletes.length - 1].body.previewOnly, true, "远端模式删除后刷新必须走 preview，不能给留下的组写回执");

  // ── 正常组（本批已被 ScannerPanel 排队上传）改分保存后绝不再建第二个上传会话 ──
  const uploadsBefore = uploads.length;
  await clickText("扫描结果");
  await clickSelector('[aria-label="打开 20001"]');
  await settle();
  assert(document.querySelector('[data-question="1"]'), "正常卷直接进入改分视图");
  await clickSelector('polygon[aria-label="第 1 题 B"]');
  await settle();
  await clickText("保存修改");
  await settle();
  assert(puts.some(entry => entry.groupId === "0"), "第二批的改动已写回本机");
  assert.equal(uploads.length, uploadsBefore, "已上传过的组不得重复补传（第二份回执会撤回正式成绩）");

  // ── 重卡定性：队列项是被作废的那份时，补传必须跟着「保留下来的那份」走 ──
  await act(async () => { root2.unmount(); });
  localStorage.removeItem(`projectx-postprocess-view/v1/anon/${encodeURIComponent(card.id)}`);
  const host3 = document.createElement("div");
  document.body.appendChild(host3);
  root3 = createRoot(host3);
  await act(async () => {
    root3.render(createElement(TooltipProvider, null,
      createElement(ScannerPostprocessPage, {
        cardId: card.id, cardTitle: card.title, sessions: [{ sessionId: "scan-3", pageCount: 2 }], onBack: () => {},
      })));
  });
  await settle();
  await clickText("异常处理");
  await settle();
  assert.match(text(), /考号重复/, "重卡排在队首");
  const fixButtons = [...document.querySelectorAll("button")].filter(el => el.textContent?.includes("改考号"));
  assert(fixButtons.length >= 1, "重卡必须能进入改考号/按姓名匹配");
  await act(async () => { fixButtons[0].click(); });
  await settle();
  assert(document.querySelector('input[aria-label="搜索学生"]'), "重卡改考号页提供姓名搜索");
  assert(document.querySelector('input[aria-label="考号"]'), "重卡改考号页提供考号手输");
  await clickText("返回重卡对比");
  await settle();
  const keepButtons = [...document.querySelectorAll("button")].filter(el => el.textContent?.trim() === "保留这份");
  assert.equal(keepButtons.length, 2, "两份副本并排定性");
  const uploadsBeforeKeep = uploads.length;
  // 队列项是组 0，这里点的是组 1 卡片上的「保留这份」→ 作废的是组 0
  await act(async () => { keepButtons[1].click(); });
  await settle();
  assert.equal(discards.length, 0, "远端预览重卡不能打本地作废接口");
  assert.deepEqual(
    JSON.parse(localStorage.getItem(`projectx-postprocess-preview-discard/${card.id}`) ?? "[]"),
    [{ sessionId: "scan-3", groupId: "0" }],
    "不保留的那份记在本机，后续预览和首传都要滤掉",
  );
  assert.equal(uploads.length, uploadsBeforeKeep + 1, "保留下来的那份要补传（它只出现在 conflicts 里）");
  assert.equal(uploads[uploads.length - 1].name, "扫描_20002", "补传任务对应保留下来的那份卷");
  assert.equal(uploads.filter(item => item.localSessionId === "scan-3" && item.pages[0]?.groupId === "1").length, 1, "保留份只上传一次");

  // ── 崩溃恢复停在队列中间那一条：定位请求不能被队列的上报改写成队首 ──
  await act(async () => { root3.unmount(); });
  const resumeFlags = { allClean, secondGroupResolved };
  allClean = false; secondGroupResolved = false;
  const viewKey = `projectx-postprocess-view/v1/anon/${encodeURIComponent(card.id)}`;
  localStorage.removeItem(viewKey);
  // scan-1 的队列按批次+组号排序为 [存疑 组 0, 考号问题 组 1]；
  // 恢复标记故意指到组 1（队列第二条），才能证明不是「总回队首」。
  localStorage.setItem(viewKey, JSON.stringify({ view: "queue", sessionId: "scan-1", groupId: "1", at: Date.now() }));
  const resumeHost = document.createElement("div");
  document.body.appendChild(resumeHost);
  root3 = createRoot(resumeHost);
  await act(async () => {
    root3!.render(createElement(TooltipProvider, null,
      createElement(ScannerPostprocessPage, {
        cardId: card.id, cardTitle: card.title, sessions: [{ sessionId: "scan-1", pageCount: 1 }], onBack: () => {},
      })));
  });
  await settle();
  assert.match(resumeHost.textContent ?? "", /第 2 \/ 2 条/,
    `恢复要停在崩溃前那一条（实际 ${resumeHost.textContent?.match(/第 \d+ \/ \d+ 条/)?.[0] ?? "没有条数"}）`);
  assert.match(resumeHost.textContent ?? "", /已恢复上次停留的卷/, "恢复要当场告诉老师停在了哪一张");
  const resumedMarker = JSON.parse(localStorage.getItem(viewKey) ?? "null") as { view: string; sessionId: string; groupId: string } | null;
  assert.deepEqual(resumedMarker && { view: resumedMarker.view, sessionId: resumedMarker.sessionId, groupId: resumedMarker.groupId },
    { view: "queue", sessionId: "scan-1", groupId: "1" }, "恢复标记不能被队列首帧的上报改写回队首");
  // 队列里翻到另一条、离开再回来：要停在刚才那一条，而不是最初定位的那条。
  await act(async () => {
    [...resumeHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "下一条")!.click();
  });
  await settle();
  assert.match(resumeHost.textContent ?? "", /第 1 \/ 2 条/, "下一条要翻到队首");
  // 再前进到第二条（非队首），证明「去别的视图再回来」保留的是当前项而不是队首。
  await act(async () => {
    [...resumeHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "下一条")!.click();
  });
  await settle();
  assert.match(resumeHost.textContent ?? "", /第 2 \/ 2 条/, "再前进一条回到考号项");
  // 队列翻到第二条后直接点顶栏「卡查看与改分」：必须打开当前那条，不能停在队首或恢复时的旧 active。
  await clickText("卡查看与改分"); await settle();
  assert.match(correctionGets.at(-1) ?? "", /\/groups\/1\/correction$/, "顶栏切换要用队列当前项的组打开改分页");
  await clickText("异常处理"); await settle();
  await clickText("扫描结果"); await settle();
  assert.equal(readPostprocessView(card.id), null, "从异常处理回到扫描结果时清掉队列恢复位置");
  await clickText("异常处理"); await settle();
  assert.match(resumeHost.textContent ?? "", /第 2 \/ 2 条/,
    `从别的视图回来要停在刚才那一条，不能跳回队首（实际 ${resumeHost.textContent?.match(/第 \d+ \/ \d+ 条/)?.[0] ?? "没有条数"}）`);
  // root3 交给下一段卸载（那里本来就先 unmount 再清恢复标记）
  allClean = resumeFlags.allClean; secondGroupResolved = resumeFlags.secondGroupResolved;

  // ── 远端卡 404：本机卡也没有时，页面仍能返回，而不是停在没有按钮的失败态 ──
  await act(async () => { root3.unmount(); });
  localStorage.removeItem(`projectx-postprocess-view/v1/anon/${encodeURIComponent(card.id)}`);
  hideCard = true;
  const host4 = document.createElement("div");
  document.body.appendChild(host4);
  root4 = createRoot(host4);
  await act(async () => {
    root4.render(createElement(TooltipProvider, null,
      createElement(ScannerPostprocessPage, {
        cardId: card.id, cardTitle: card.title, sessions: [{ sessionId: "scan-1", pageCount: 1 }], onBack: () => {},
      })));
  });
  await settle();
  assert.match(text(), /答题卡不存在/);
  assert(document.querySelector('[aria-label="返回扫描"]'), "加载失败时仍能返回扫描");
  assert([...document.querySelectorAll("button")].some(el => el.textContent?.includes("重试")), "加载失败时可以重试");

  // A valid score-cell combination still needs explicit teacher confirmation when recognition says review.
  await act(async () => { root4!.unmount(); });
  localStorage.removeItem(`projectx-postprocess-view/v1/anon/${encodeURIComponent(card.id)}`);
  const reviewCard = createDefaultCard("subjective-review");
  reviewCard.bodyBlocks = [{id:"review-block",type:"subjective",title:"待确认",questions:[
    {id:"review-question",number:2,score:30,style:"manual_score_grid",kind:"plain_box",minHeightMm:30},
  ]}];
  const reviewLayout = buildLayout(reviewCard).pages[0];
  const ten = correctionCells(reviewLayout).find(c => c.type === "score_cell" && c.score === 10)!;
  const reviewRecognition = {...recognition,questions:[],subjectiveQuestions:[{
    blockId:"review-block",questionId:"review-question",questionNumber:2,maxScore:30,score:10,
    status:"review" as const,confidence:0.05,validCells:[{score:10,rect:ten.rect}],invalidCells:[],
  }]};
  const reviewDoc: CorrectionDocument = {card:reviewCard,version:cardFingerprint(reviewCard),pages:[{
    sourceType:"twain_scan_record",sourceId:"review-record",revision:0,layout:reviewLayout,
    recognition:reviewRecognition,...recognizedCells(reviewLayout,reviewRecognition),imageUrl:"/review-image",
  }]};
  const {localChannel} = await import("../src/apps/answer-card/client/components/scanner-postprocess/postprocessChannel");
  const {PostprocessQueueView} = await import("../src/apps/answer-card/client/components/scanner-postprocess/PostprocessQueueView");
  const {PostprocessCorrectionView} = await import("../src/apps/answer-card/client/components/scanner-postprocess/PostprocessCorrectionView");
  let reviewed = false, jumped = false;
  const reviewChannel = {...localChannel(),request:async (url:string,init?:RequestInit) => {
    if (url === "/review-image") return new Response("image");
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as {pages:CorrectionEdit[];draft:boolean};
      assert.equal(body.draft,true);assert(body.pages[0].touched?.includes(ten.id));
      reviewDoc.pages[0].recognition = correctionState(reviewCard,reviewDoc.pages[0],body.pages[0].selected,body.pages[0].touched).recognition;
      assert.equal(reviewDoc.pages[0].recognition.subjectiveQuestions[0].status,"ok");
      assert.equal(reviewDoc.pages[0].recognition.subjectiveQuestions[0].score,10);
      reviewed = true;return Response.json({saved:false,drafted:true});
    }
    return Response.json(reviewDoc);
  }};
  const reviewHost = document.createElement("div");document.body.append(reviewHost);root5 = createRoot(reviewHost);
  await act(async()=>root5!.render(createElement(TooltipProvider,null,createElement(PostprocessQueueView,{
    channel:reviewChannel,queue:[{id:"subjective",kind:"low_confidence",sessionId:"review",groupId:"0",studentId:"10001",
      label:"10001",conflicts:[],missingLayoutPages:[],needsReviewCount:1}],scans:[],examIdForSession:()=>null,
    layoutPageCountFor:()=>1,onResolved:()=>{},onPreviewDiscard:()=>{},onDelete:async()=>{},
    onJumpToCorrection:(_sid,_gid,question)=>{assert.equal(question,2);jumped=true;},
  }))));
  // 列表现直接复用共享判分的结果，所以状态取判分侧的归类（missing_score_grid），不再是识别原始字串。
  await settle();assert.match(text(),/第 2 题（主观 missing_score_grid）/);assert(!text().includes("没有低于阈值的题"));
  // ── 双面卡的低置信度面板：按整份卡判一次，别把另一页「没上报的题」列成存疑 ──
  const pageTwoRecognition = {...recognition, pageNumber: 2, questions: [], subjectiveQuestions: []};
  const twoPageDoc: CorrectionDocument = {card, version, pages: [
    {sourceType:"twain_scan_record", sourceId:"multi-1", revision:0, layout,
      recognition, ...recognizedCells(layout, recognition), imageUrl:"/multi-1"},
    {sourceType:"twain_scan_record", sourceId:"multi-2", revision:0, layout,
      recognition:pageTwoRecognition as typeof recognition, ...recognizedCells(layout, pageTwoRecognition), imageUrl:"/multi-2"},
  ]};
  const twoPageChannel = {...localChannel(), request:async () => Response.json(twoPageDoc)};
  const twoPageHost = document.createElement("div");document.body.append(twoPageHost);root6 = createRoot(twoPageHost);
  await act(async()=>root6!.render(createElement(TooltipProvider,null,createElement(PostprocessQueueView,{
    channel:twoPageChannel,queue:[{id:"subjective",kind:"low_confidence",sessionId:"multi",groupId:"0",studentId:"10001",
      label:"10001",conflicts:[],missingLayoutPages:[],needsReviewCount:1}],scans:[],examIdForSession:()=>null,
    layoutPageCountFor:()=>2,onResolved:()=>{},onPreviewDiscard:()=>{},onDelete:async()=>{},onJumpToCorrection:()=>{},
  }))));
  await settle();
  assert.match(text(),/第 2 题（客观）/, "真实存在的低置信度题要列出来");
  assert.equal((text().match(/题（客观）/g) ?? []).length, 1, "第二页没上报的题不能被重复列成存疑");
  assert(!text().includes("未答"), "合成条目不能伪装成本页的空白作答");

  // ── 两份考号异常卷来回切换：各自草稿必须隔离，不能把上一份写到下一份键下 ──
  {
    const docFor = (sid: string): CorrectionDocument => {
      const recognized = { ...recognition, studentId: { status: "ok", value: "10001" } } as typeof recognition;
      return { card, version, pages: [{
        sourceType: "twain_scan_record", sourceId: `${sid}-p1`, revision: 0, layout,
        recognition: recognized, ...recognizedCells(layout, recognized), imageUrl: `/${sid}`,
      }] };
    };
    const studentDocs = new Map([["a", docFor("a")], ["b", docFor("b")]]);
    const studentChannel = {
      ...localChannel(),
      request: async (url: string, init?: RequestInit) => {
        const sid = [...studentDocs.keys()].find(key => url.includes(`/session/${key}/`));
        if (!sid) return Response.json({ message: "unknown" }, { status: 404 });
        if (init?.method === "PUT") {
          // 保存会让服务端 revision +1：草稿迁移回归要靠它验证「迁过去的草稿对得上新文档」。
          const doc = studentDocs.get(sid)!;
          studentDocs.set(sid, { ...doc, pages: doc.pages.map(page => ({ ...page, revision: page.revision + 1 })) });
          return Response.json({ saved: true });
        }
        return Response.json(studentDocs.get(sid));
      },
    };
    const studentHost = document.createElement("div");
    document.body.append(studentHost);
    root7 = createRoot(studentHost);
    const queueItems = [
      { id: "sid-b", kind: "student_id" as const, sessionId: "b", groupId: "1", studentId: null, label: "考号问题",
        conflicts: [], missingLayoutPages: [], needsReviewCount: 0 },
      { id: "sid-a", kind: "student_id" as const, sessionId: "a", groupId: "2", studentId: null, label: "考号问题",
        conflicts: [], missingLayoutPages: [], needsReviewCount: 0 },
    ];
    const currentChanges: string[] = [];
    await act(async () => root7!.render(createElement(TooltipProvider, null, createElement(PostprocessQueueView, {
      channel: studentChannel, queue: queueItems, scans: [], examIdForSession: () => null,
      layoutPageCountFor: () => 1, onCurrentChange: (sessionId, groupId) => currentChanges.push(`${sessionId}/${groupId}`),
      onResolved: () => {}, onPreviewDiscard: () => {}, onDelete: async () => {}, onJumpToCorrection: () => {},
    }))));
    await settle();
    assert.deepEqual(currentChanges, ["b/1"], "当前队列项变化要上抛给页面持久化");
    const input = () => studentHost.querySelector('input[aria-label="考号"]') as HTMLInputElement;
    const next = () => {
      const button = [...studentHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "下一条");
      assert(button, "队列需要下一条入口");
      return button;
    };
    const setInput = async (value: string) => {
      await act(async () => {
        valueSetter.call(input(), value);
        input().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      await settle();
    };
    assert.equal(input().value, "10001", "B 的初始考号来自卡面格选");
    // 打字不能把视口拽回裁图区：滚动只该在换页/换图时发生。
    let scrollCalls = 0;
    const realScrollIntoView = dom.window.Element.prototype.scrollIntoView;
    dom.window.Element.prototype.scrollIntoView = function () { scrollCalls += 1; };
    await setInput("1000");
    dom.window.Element.prototype.scrollIntoView = realScrollIntoView;
    assert.equal(scrollCalls, 0, "同一页输入考号不该触发滚屏");
    assert.equal(input().value, "1000", "B 只输了一半，保持手输值");
    await act(async () => { next().click(); });
    await settle();
    assert.equal(input().value, "10001", "切到 A 时不能带着 B 的未保存手输值");
    assert.equal(currentChanges.at(-1), "a/2", "下一条后上抛的当前项要跟着变");
    await setInput("2000");
    await act(async () => { next().click(); });
    await settle();
    assert.equal(input().value, "1000", "切回 B 要恢复 B 自己的半截草稿，不能被 A 覆盖或清掉");
    await act(async () => { next().click(); });
    await settle();
    assert.equal(input().value, "2000", "切回 A 也要恢复 A 自己的草稿");
    // 本机存储写不进去时，界面不能继续宣称「已自动保存草稿」。
    const storageProto = dom.window.Storage.prototype as Storage;
    const realSetItem = storageProto.setItem;
    storageProto.setItem = () => { throw new Error("QuotaExceededError"); };
    await setInput("2001");
    assert(studentHost.textContent?.includes("本机草稿保存失败"), "草稿写入失败要当场提示");
    storageProto.setItem = realSetItem;
    await setInput("2000");
    assert(!studentHost.textContent?.includes("本机草稿保存失败"), "恢复写入后失败提示要消失");
    await act(async () => { root7!.unmount(); });

    // 考号面板与订正页共用同一个草稿键：只输了一半考号、没动格选时，
    // 打开订正页不能把这份草稿当成空草稿删掉，否则切回考号面板就丢了。
    const { readCorrectionDraft, writeCorrectionDraft, draftMatchesDocument } = await import("../src/apps/answer-card/client/lib/correctionDraft");
    const { PostprocessCorrectionView: CorrectionViewProbe } = await import("../src/apps/answer-card/client/components/scanner-postprocess/PostprocessCorrectionView");
    // 给这份草稿加一条未保存改动，挂载后就能直接点「保存修改」验证保存路径。
    const seededDraft = readCorrectionDraft(card.id, "a", "2")!;
    writeCorrectionDraft(card.id, "a", "2", studentDocs.get("a")!,
      seededDraft.edits.map(edit => ({ ...edit, touched: ["seed"] })), "2000");
    const typedDraftHost = document.createElement("div");
    document.body.append(typedDraftHost);
    const typedDraftRoot = createRoot(typedDraftHost);
    await act(async () => typedDraftRoot.render(createElement(TooltipProvider, null, createElement(CorrectionViewProbe, {
      channel: studentChannel, sessionId: "a", groupId: "2", draftOnly: false, onSaved: () => {},
    }))));
    await settle();
    assert.equal(readCorrectionDraft(card.id, "a", "2")?.typed, "2000", "打开订正页不能删掉考号面板的半截草稿");
    // 保存只提交格选：考号面板里还没落格的手输考号不能跟着草稿一起被清掉，
    // 而且要迁到保存后的新 revision 上，否则切回考号面板照样恢复不出来。
    const saveDraftButton = [...typedDraftHost.querySelectorAll("button")].find(node => node.textContent?.includes("保存修改"));
    assert(saveDraftButton && !saveDraftButton.disabled, "有未保存改动时可以保存");
    await act(async () => { saveDraftButton!.click(); });
    await settle(40);
    const afterSaveDraft = readCorrectionDraft(card.id, "a", "2");
    assert.equal(afterSaveDraft?.typed, "2000", "保存格选不能丢掉考号面板里还没提交的考号");
    assert(afterSaveDraft && draftMatchesDocument(afterSaveDraft, studentDocs.get("a")!), "迁过去的草稿要跟上保存后的 revision");
    await act(async () => { typedDraftRoot.unmount(); });
    typedDraftHost.remove();

    // 隐藏的订正页不能用旧 edits 覆盖考号面板刚点出的格选：重新显示时按共享草稿同步，
    // 否则写草稿和「保存修改」都会把考号改动丢回旧值（点数字格不产生 typed）。
    studentDocs.set("c", docFor("c"));
    const cellDoc = studentDocs.get("c")!;
    const cellPage = cellDoc.pages[0];
    const digitCells = correctionCells(cellPage.layout).filter(cell => cell.type === "student_digit");
    assert(digitCells.length > 0, "夹具需要有考号数字格");
    const droppedCell = digitCells.find(cell => cellPage.selected.includes(cell.id)) ?? digitCells[0];
    // 同列换一个数字格：既模拟考号面板点格，又保持考号完整（缺位数会让保存按钮因 errors 禁用）。
    const replacementCell = digitCells.find(cell => cell.id !== droppedCell.id
      && cell.digitIndex === droppedCell.digitIndex && !cellPage.selected.includes(cell.id))!;
    assert(replacementCell, "同一列需要有可替换的数字格");
    const cellHost = document.createElement("div");
    document.body.append(cellHost);
    const cellRoot = createRoot(cellHost);
    const putBodies: Array<{ pages: CorrectionEdit[] }> = [];
    const cellChannel = {
      ...studentChannel,
      request: async (url: string, init?: RequestInit) => {
        if (init?.method === "PUT" && typeof init.body === "string") putBodies.push(JSON.parse(init.body) as { pages: CorrectionEdit[] });
        return studentChannel.request(url, init);
      },
    };
    const renderCellView = async (visible: boolean) => {
      await act(async () => cellRoot.render(createElement(TooltipProvider, null, createElement(CorrectionViewProbe, {
        channel: cellChannel, sessionId: "c", groupId: "3", draftOnly: false, visible, onSaved: () => {},
      }))));
      await settle();
    };
    await renderCellView(false);
    writeCorrectionDraft(card.id, "c", "3", cellDoc, [{
      sourceId: cellPage.sourceId, revision: cellPage.revision,
      selected: [...cellPage.selected.filter(id => id !== droppedCell.id), replacementCell.id], touched: [],
    }], null);
    await renderCellView(true);
    const mergedSave = [...cellHost.querySelectorAll("button")].find(node => node.textContent?.includes("保存修改"));
    assert(mergedSave && !mergedSave.disabled, "重新显示订正页要合并考号面板的格选，保存按钮可用");
    await act(async () => { mergedSave!.click(); });
    await settle(40);
    assert.equal(putBodies.length, 1, "保存要提交合并后的格选");
    assert(!putBodies[0].pages[0].selected.includes(droppedCell.id), "保存不能把考号面板点掉的数字格又提上去");
    assert(putBodies[0].pages[0].selected.includes(replacementCell.id), "保存要带上考号面板换上的数字格");
    await act(async () => { cellRoot.unmount(); });
    cellHost.remove();

    // 崩溃恢复带着定位目标挂载：首帧就得停在那一条。先报队首的话，页面会把恢复标记改写成第 1 条，
    // 而 focus 又跟着回报值变，两边会一直对抖（第 2 条永远恢复不出来）。
    const focusHost = document.createElement("div");
    document.body.append(focusHost);
    root7 = createRoot(focusHost);
    const focusChanges: string[] = [];
    await act(async () => root7!.render(createElement(TooltipProvider, null, createElement(PostprocessQueueView, {
      channel: studentChannel, queue: queueItems, scans: [], examIdForSession: () => null,
      layoutPageCountFor: () => 1, focus: { sessionId: "a", groupId: "2" },
      onCurrentChange: (sessionId: string, groupId: string) => focusChanges.push(`${sessionId}/${groupId}`),
      onResolved: () => {}, onPreviewDiscard: () => {}, onDelete: async () => {}, onJumpToCorrection: () => {},
    }))));
    await settle();
    assert.deepEqual(focusChanges, ["a/2"], "带定位目标挂载时首帧上报的就是目标项，不是队首");
    assert(focusHost.textContent?.includes("第 2 / 2 条"), `队列直接停在恢复目标那一条（实际 ${focusHost.textContent?.match(/第 \d+ \/ \d+ 条/)?.[0]}）`);
    await act(async () => { root7!.unmount(); });
    root7 = null;

    // 同一组有多条异常项时，恢复要回到具体那一条（itemId），不能只按组选第一条。
    const sameGroupItems = [
      { id: "sg-student", kind: "student_id" as const, sessionId: "sg", groupId: "0", studentId: null, label: "考号问题",
        conflicts: [], missingLayoutPages: [], needsReviewCount: 0 },
      { id: "sg-low", kind: "low_confidence" as const, sessionId: "sg", groupId: "0", studentId: null, label: "存疑",
        conflicts: [], missingLayoutPages: [], needsReviewCount: 1 },
    ];
    const itemHost = document.createElement("div");
    document.body.append(itemHost);
    const itemRoot = createRoot(itemHost);
    const itemChanges: string[] = [];
    await act(async () => itemRoot.render(createElement(TooltipProvider, null, createElement(PostprocessQueueView, {
      channel: studentChannel, queue: sameGroupItems, scans: [], examIdForSession: () => null,
      layoutPageCountFor: () => 1, focus: { sessionId: "sg", groupId: "0", itemId: "sg-low" },
      onCurrentChange: (sessionId: string, groupId: string, itemId?: string) => itemChanges.push(`${sessionId}/${groupId}/${itemId}`),
      onResolved: () => {}, onPreviewDiscard: () => {}, onDelete: async () => {}, onJumpToCorrection: () => {},
    }))));
    await settle();
    assert.deepEqual(itemChanges, ["sg/0/sg-low"], "同组多条异常项要按 itemId 恢复到具体那一条");
    assert(itemHost.textContent?.includes("第 2 / 2 条"), "同组第二条异常项也能直接定位");
    await act(async () => { itemRoot.unmount(); });
    itemHost.remove();
    const { writePostprocessView: writeViewMarker, readPostprocessView: readViewMarker } = await import("../src/apps/answer-card/client/lib/postprocessResume");
    writeViewMarker(card.id, { view: "queue", sessionId: "sg", groupId: "0", itemId: "sg-low" }, 7);
    assert.equal(readViewMarker(card.id, 7)?.itemId, "sg-low", "恢复标记要保留队列项 id");

    studentHost.remove();
    focusHost.remove();
  }

  await clickText("去改这题");assert(jumped);
  const releasedGroups: string[] = [];
  await act(async()=>root5!.render(createElement(TooltipProvider,null,createElement(PostprocessCorrectionView,{
    channel:reviewChannel,sessionId:"review",groupId:"0",draftOnly:true,onSaved:()=>{},
    onUploadAbandoned:()=>{releasedGroups.push("review/0");},
  }))));
  await settle();assert(saveButton()?.disabled,"打开待确认卷不会自动确认");
  // 编辑主观题分数后按 Escape 只取消输入，不能被同步 blur 当作失焦提交。
  const reviewScoreInput = reviewHost.querySelector('input[aria-label="第 2 题得分"]') as HTMLInputElement | null;
  assert.equal(reviewScoreInput?.value, "10", "待确认主观题显示当前识别分");
  const reviewScoreValueSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    reviewScoreInput!.focus();
    reviewScoreValueSetter.call(reviewScoreInput, "15");
    reviewScoreInput!.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  await settle();
  assert.equal(reviewScoreInput?.value, "15", "主观题输入先保留完整草稿");
  await act(async () => {
    reviewScoreInput!.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  await settle();
  assert.equal(reviewScoreInput?.value, "10", "Escape 必须恢复原分数");
  assert(saveButton()?.disabled, "Escape 取消的草稿不能触发分数提交或变成待保存修改");
  const scoreCell = () => document.querySelector(`[data-cell-id="${ten.id}"]`)!;
  await clickNode(scoreCell());await clickNode(scoreCell());await settle();
  assert(saveButton() && !saveButton()!.disabled,"点回原分数同样可以明确确认");
  // 上传锁：逐页现读本机订正，在途、只差提交或留着可续传的半成品时保存都会让服务器收到半旧半新的快照。
  // 在途与只差提交都只让教师等或重试；可续传的半成品必须给出「放弃续传」，并回调调用方清掉入队标记，
  // 否则标记一直留着，syncAfterFix 会永远跳过这一组（评审 P1 + P2）。
  const realGroupBlock = scannerUploadManager.groupUploadBlock;
  const realAbandon = scannerUploadManager.abandonGroupUpload;
  const abandonArgs: string[] = [];
  let uploadBlock: "in-flight" | "partial-pages" | "completion-pending" | null = "in-flight";
  dom.window.confirm = (() => true) as typeof dom.window.confirm;
  scannerUploadManager.groupUploadBlock = () => uploadBlock;
  scannerUploadManager.abandonGroupUpload = ((cardId: string, groupId: string, sessionId: string) => {
    abandonArgs.push(`${cardId}/${groupId}/${sessionId}`); uploadBlock = null; return { ok: true as const };
  }) as typeof scannerUploadManager.abandonGroupUpload;
  // 订阅只在管理器状态变化时重渲染，桩换了还得让组件自己更新一次才会重读这把锁。
  const findButton = (label: string) => [...document.querySelectorAll("button")].find(node => node.textContent?.trim() === label);
  await clickText("放大"); await settle();
  assert(saveButton()?.disabled, "上传在途时后处理页不允许保存改分");
  assert(!findButton("放弃续传"), "正在传输时不提供放弃，只让教师等它传完或取消");
  uploadBlock = "completion-pending";
  await clickText("放大"); await settle();
  assert(saveButton()?.disabled, "页面传完只差提交时同样不允许保存改分");
  assert(!findButton("放弃续传"), "只差提交时不提供放弃，否则同一份原卷会被当成新会话再传一遍");
  uploadBlock = "partial-pages";
  await clickText("放大"); await settle();
  const abandonButton = findButton("放弃续传");
  assert(abandonButton, "可续传的半成品要给出明确的解锁动作");
  assert(saveButton()?.disabled, "半成品没放弃前不能保存改分");
  await clickNode(abandonButton!); await settle();
  assert.deepEqual(abandonArgs, [`${reviewCard.id}/0/review`], "放弃续传要按本卡本组本会话点名");
  assert.deepEqual(releasedGroups, ["review/0"], "放弃成功后必须回调调用方清掉入队标记");
  assert(!findButton("放弃续传"), "放弃后不再显示解锁按钮");
  assert(text().includes("已放弃这一卷的续传"), "界面要说明接下来可以改分并整卷重传");
  assert(saveButton() && !saveButton()!.disabled, "放弃续传后保存按钮回到正常脏数据规则");
  // 恢复记录损坏：不许保存、也不给放弃（放弃会把同一份原卷当新会话再传一遍、撤掉已有成绩），
  // 只给「清除损坏记录」，且必须教师在确认框里认过核对才真的清（评审 P2）。
  uploadBlock = "recovery-damaged";
  const discardCalls: string[] = [];
  const realDiscard = scannerUploadManager.discardDamagedRecovery;
  const realDamagedSession = scannerUploadManager.damagedRecoverySessionId;
  scannerUploadManager.damagedRecoverySessionId = () => "remote-corrupt";
  scannerUploadManager.discardDamagedRecovery = ((cardId: string, groupId: string, sessionId: string) => {
    discardCalls.push(`${cardId}/${groupId}/${sessionId}`); uploadBlock = null;
    return { ok: true as const, remoteSessionId: "remote-corrupt" };
  }) as typeof scannerUploadManager.discardDamagedRecovery;
  await clickText("放大"); await settle();
  assert(saveButton()?.disabled, "损坏记录时不允许保存改分");
  assert(!findButton("放弃续传"), "损坏记录不提供放弃");
  const discardButton = findButton("清除损坏记录");
  assert(discardButton, "损坏记录要给出核对后的清除入口");
  dom.window.confirm = (() => false) as typeof dom.window.confirm;
  await clickNode(discardButton!); await settle();
  assert.deepEqual(discardCalls, [], "没确认核对过就不清除记录");
  dom.window.confirm = (() => true) as typeof dom.window.confirm;
  await clickNode(findButton("清除损坏记录")!); await settle();
  assert.deepEqual(discardCalls, [`${reviewCard.id}/0/review`], "确认核对后按本卡本组本会话清除");
  assert.deepEqual(releasedGroups, ["review/0", "review/0"], "清除后也要回调调用方清掉入队标记");
  assert(text().includes("已清除损坏记录"), "界面要说明清除后的下一步");
  assert(saveButton() && !saveButton()!.disabled, "清除损坏记录后保存回到正常脏数据规则");
  scannerUploadManager.discardDamagedRecovery = realDiscard;
  scannerUploadManager.damagedRecoverySessionId = realDamagedSession;
  scannerUploadManager.groupUploadBlock = realGroupBlock;
  scannerUploadManager.abandonGroupUpload = realAbandon;
  await clickText("放大"); await settle();
  await clickText("保存修改");assert(reviewed);

  // issue #347：横放原卷旋转到正向再点选，热区必须仍落在同一格上
  const rotatedPoints = scoreCell()!.getAttribute("points");
  const pressedBefore = scoreCell()!.getAttribute("aria-pressed");
  const rotateButton = [...reviewHost.querySelectorAll("button")].find(el => el.getAttribute("aria-label") === "顺时针旋转 90 度");
  assert(rotateButton, "改分视图带旋转按钮");
  await clickNode(rotateButton!);await settle();
  const rotatedCanvas = reviewHost.querySelector('svg[aria-label^="第 1 页答题卡"]') as SVGSVGElement | null;
  assert(rotatedCanvas, "旋转后仍渲染点选画布");
  assert.equal(rotatedCanvas!.getAttribute("viewBox"), "0 0 1414 1000", "旋转 90° 后视口宽高互换");
  assert(rotatedCanvas!.getAttribute("aria-label")?.includes("已旋转 90°"), "画布告知当前方向");
  assert.equal(scoreCell()!.getAttribute("points"), rotatedPoints, "热区坐标不随显示旋转改写");
  assert(scoreCell()!.parentElement?.getAttribute("transform")?.includes("rotate(90)"), "热区随图片按顺时针方向旋转");
  assert(!scoreCell()!.parentElement?.getAttribute("transform")?.includes("rotate(-90)"), "顺时针按钮不再生成逆时针的 rotate(-90)");
  await clickNode(scoreCell());await settle();
  assert.notEqual(scoreCell()!.getAttribute("aria-pressed"), pressedBefore, "旋转后点选仍命中同一格");
  await clickNode(scoreCell());await settle();
  assert.equal(scoreCell()!.getAttribute("aria-pressed"), pressedBefore, "再点一次回到原状态");

  const { writePostprocessView } = await import("../src/apps/answer-card/client/lib/postprocessResume");
  hideCard = false;
  writePostprocessView(card.id, { view: "queue", sessionId: "scan-1", groupId: "0" }, 7);
  const continueHost = document.createElement("div");
  document.body.appendChild(continueHost);
  const continueRoot = createRoot(continueHost);
  let continued = false;
  await act(async () => {
    continueRoot.render(createElement(TooltipProvider, null, createElement(ScannerPostprocessPage, {
      cardId: card.id, cardTitle: card.title, userId: 7,
      sessions: [{ sessionId: "scan-1", pageCount: 1 }],
      onBack: () => {},
      onContinueScan: () => { continued = true; },
    })));
  });
  await settle();
  assert.equal(readPostprocessView(card.id, 7)?.groupId, "0", "挂载后仍保留继续扫描前写入的停留位置");
  const continueButton = [...continueHost.querySelectorAll("button")].find(el => el.textContent?.includes("继续扫描"));
  assert.ok(continueButton, "后处理页提供继续扫描");
  await act(async () => { continueButton!.click(); });
  await settle();
  assert.equal(continued, true, "继续扫描回调仍然发出");
  assert.equal(readPostprocessView(card.id, 7), null, "继续扫描清掉停留位置，新批次完成时不再跳回旧卷");
  await act(async () => { continueRoot.unmount(); });

  // 崩溃恢复（#320 Codex P1）：上一批还没收尾时，后处理页不能停在「加载失败」，
  // 要等它结束并给出停止入口；停扫后仍能读回已扫页面。
  const busyHost = document.createElement("div");
  document.body.appendChild(busyHost);
  const busyRoot = createRoot(busyHost);
  await act(async () => {
    busyRoot.render(createElement(TooltipProvider, null, createElement(ScannerPostprocessPage, {
      cardId: card.id, cardTitle: card.title, userId: 7,
      sessions: [{ sessionId: busySessionId, pageCount: 0 }],
      onBack: () => {},
    })));
  });
  await settle(30);
  assert(busyHost.textContent?.includes("上一批扫描还没有结束"), "未收尾的批次进入等待界面，而不是加载失败");
  assert(!busyHost.textContent?.includes("加载失败"), "409 不能被渲染成加载失败页");
  const stopWaitingButton = [...busyHost.querySelectorAll("button")].find(el => el.textContent?.includes("停止这一批"));
  assert.ok(stopWaitingButton, "等待界面提供停止入口");
  await act(async () => { stopWaitingButton!.click(); });
  await settle(40);
  assert.equal(busyCancels, 1, "停止这一批会调用取消接口");
  assert.equal(busyCancelled, true, "取消接口成功后会话收尾");
  assert(busyHost.textContent?.includes("扫描后处理"), "取消后按已收尾会话打开后处理");
  await act(async () => { busyRoot.unmount(); });

  // 在途批次还在送纸时点「返回扫描」：必须先停设备再离开。
  // 否则新工作台拿不到这个会话、设备照旧送纸，用户还能再开一批。
  busyCancelled = false;
  busyCancels = 0;
  const leaveHost = document.createElement("div");
  document.body.appendChild(leaveHost);
  const leaveRoot = createRoot(leaveHost);
  let leaveCalls = 0;
  await act(async () => {
    leaveRoot.render(createElement(TooltipProvider, null, createElement(ScannerPostprocessPage, {
      cardId: card.id, cardTitle: card.title, userId: 7,
      sessions: [{ sessionId: busySessionId, pageCount: 0 }],
      onBack: () => { leaveCalls += 1; },
    })));
  });
  await settle(30);
  assert(leaveHost.textContent?.includes("上一批扫描还没有结束"), "在途批次仍进入等待界面");
  busyCancelStatus = 500;
  const blockedBack = [...leaveHost.querySelectorAll("button")].find(el => el.textContent?.trim() === "返回扫描");
  assert(blockedBack, "等待界面提供返回扫描");
  await act(async () => { blockedBack!.click(); });
  await settle(40);
  assert.equal(busyCancels, 1, "返回扫描要先发停止请求");
  assert.equal(leaveCalls, 0, "停止失败时不能返回工作台");
  busyCancelStatus = 200;
  busyCancelLeavesDraining = true;
  const allowedBack = [...leaveHost.querySelectorAll("button")].find(el => el.textContent?.trim() === "返回扫描");
  await act(async () => { allowedBack!.click(); });
  await settle(40);
  assert.equal(busyCancels, 2, "确认停止成功后才尝试离开");
  assert.equal(leaveCalls, 0, "取消状态写入后 worker 仍在收尾时不能提前离开");
  busyCancelLeavesDraining = false;
  const finishedBack = [...leaveHost.querySelectorAll("button")].find(el => el.textContent?.trim() === "返回扫描");
  await act(async () => { finishedBack!.click(); });
  await settle(40);
  assert.equal(busyCancels, 3, "worker 收尾后再确认才离开");
  assert.equal(leaveCalls, 1, "停设备成功后仍要返回工作台");
  await act(async () => { leaveRoot.unmount(); });
  leaveHost.remove();

  // 等待轮询遇到一次临时 503 要继续重试，不能停在等待页，也不能把错误藏起来。
  flakyCalls = 0;
  const flakyHost = document.createElement("div");
  document.body.appendChild(flakyHost);
  const flakyRoot = createRoot(flakyHost);
  await act(async () => {
    flakyRoot.render(createElement(TooltipProvider, null, createElement(ScannerPostprocessPage, {
      cardId: card.id, cardTitle: card.title, userId: 7,
      sessions: [{ sessionId: flakySessionId, pageCount: 0 }],
      onBack: () => {},
    })));
  });
  await settle(30);
  assert(flakyHost.textContent?.includes("上一批扫描还没有结束"), "首轮 409 进入等待");
  await settle(3300);
  assert(flakyHost.textContent?.includes("上次自动刷新失败"), "临时失败要显示错误，不能只留在等待界面");
  assert(flakyHost.textContent?.includes("上一批扫描还没有结束"), "临时失败后继续等待，不误报结束");
  await settle(3300);
  assert.equal(flakyCalls, 3, "临时失败后要自动继续重拉");
  assert(!flakyHost.textContent?.includes("上一批扫描还没有结束"), "会话收尾后要打开后处理，不能停在等待页");
  await act(async () => { flakyRoot.unmount(); });
  flakyHost.remove();

  // 远端模式下老师主动取消的批次不会自动首传；保留的正常卷必须有显式上传入口。
  localStorage.setItem("projectx_scanner_mode", "remote");
  localStorage.setItem("projectx_server_url", "https://remote.test");
  const cancelledUploadsBefore = uploads.length;
  const cancelledHost = document.createElement("div");
  document.body.appendChild(cancelledHost);
  const cancelledRoot = createRoot(cancelledHost);
  await act(async () => {
    cancelledRoot.render(createElement(TooltipProvider, null, createElement(ScannerPostprocessPage, {
      cardId: card.id, cardTitle: card.title, userId: 7,
      sessions: [{ sessionId: "scan-cancelled", pageCount: 1 }],
      onBack: () => {},
    })));
  });
  await settle(30);
  assert.equal(uploads.length, cancelledUploadsBefore, "取消批次加载时不自动补传");
  assert(cancelledHost.textContent?.includes("上传正常卷（1）"), "取消批次的正常卷提供显式上传入口");
  await clickText("上传正常卷（1）");
  await settle();
  assert.equal(uploads.length, cancelledUploadsBefore + 1, "显式上传只补传取消批次中保留的正常卷");
  assert.equal(uploads.at(-1)?.localSessionId, "scan-cancelled");
  assert.equal(uploads.at(-1)?.name, "扫描_30001");
  assert(!cancelledHost.textContent?.includes("上传正常卷（1）"),
    "已入队的取消批次正常卷不再继续显示待上传入口");
  await act(async () => { cancelledRoot.unmount(); });
  cancelledHost.remove();

  // 其他上传任务的进度会让父组件反复渲染。搜索不能被新的 request 函数取消。
  const React = await import("react");
  const { ParticipantLookupField } = await import("../src/apps/answer-card/client/components/ParticipantLookupField");
  const lookupUrls: string[] = [];
  function ProgressParent() {
    const [tick, setTick] = React.useState(0);
    React.useEffect(() => {
      const timer = setInterval(() => setTick((value) => value + 1), 100);
      return () => clearInterval(timer);
    }, []);
    return createElement("div", null,
      createElement("span", { "data-progress-tick": String(tick) }),
      createElement(ParticipantLookupField, {
        scope: { type: "uploadSession", sessionId: "sess-progress" },
        request: async (url: string) => {
          lookupUrls.push(url);
          return Response.json({ ok: true, students: [{ id: 1, name: "张三", student_number: "10001" }] });
        },
        onPick: () => {},
      }),
    );
  }
  const lookupHost = document.createElement("div");
  document.body.append(lookupHost);
  const lookupRoot = createRoot(lookupHost);
  await act(async () => { lookupRoot.render(createElement(ProgressParent)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
  const lookupInput = lookupHost.querySelector("input");
  assert.ok(lookupInput, "姓名搜索框已挂上");
  const setInput = (value: string) => {
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    proto?.set?.call(lookupInput, value);
    lookupInput?.dispatchEvent(new window.Event("input", { bubbles: true }));
    lookupInput?.dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  await act(async () => { setInput("张三"); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 1200)); });
  assert.equal(lookupUrls.length, 1, "进度持续更新时姓名搜索仍只发出一次");
  assert.match(lookupUrls[0] ?? "", /sess-progress/);
  assert.match(lookupHost.textContent ?? "", /10001/, "搜索完成后候选保持可选，不被下一帧进度清掉");
  await act(async () => { setInput("李四"); });
  assert.doesNotMatch(lookupHost.textContent ?? "", /10001/, "查询词变化时立刻清掉上一轮候选");
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 400)); });
  assert.equal(lookupUrls.length, 2, "查询词变化后重新搜索");
  assert.match(lookupUrls[1] ?? "", new RegExp(encodeURIComponent("李四")));
  await act(async () => { lookupRoot.unmount(); });

  const { ScannerApp } = await import("../src/apps/answer-card/client/ScannerApp");
  const { AuthProvider } = await import("../src/apps/answer-card/client/auth/AuthContext");
  const { serverStatus } = await import("../src/apps/answer-card/client/lib/remoteServerStatus");
  const { readScanUploadRecovery, writeScanUploadRecovery } = await import("../src/apps/answer-card/client/lib/scannerUploadLedger");
  const { readActivePostprocess, readPostprocessSessions, writeActivePostprocess, writePostprocessSessions } = await import("../src/apps/answer-card/client/lib/postprocessResume");
  localStorage.setItem("projectx_scanner_mode", "remote");
  await act(async () => { serverStatus.refresh(); });
  feedbackBatches.set(feedbackFirst, { results: batch().results.slice(0, 2), failures: [] });
  feedbackBatches.set(feedbackSecond, { results: [{ ...groupTwoResult, studentId: "20002" }], failures: [] });
  writeActivePostprocess(card.id, card.title, 27);
  writePostprocessSessions(card.id, [{ sessionId: feedbackFirst, pageCount: 2 }, { sessionId: feedbackSecond, pageCount: 1 }], 27);
  let feedbackJobId = "";
  await act(async () => {
    feedbackJobId = realStartUpload({
      kind: "scan", cardId: card.id, cardVersion: "", name: "失败卷", localSessionId: feedbackFirst,
      pages: [{ pageNum: 1, side: "front", recordId: "rec-1", groupId: "0", layoutPage: 1, getBlob: async () => new Blob(["original"]) }],
    });
  });
  assert.equal(scannerUploadManager.getState().jobs.find(job => job.id === feedbackJobId)?.status, "error");
  writeScanUploadRecovery(card.id, feedbackFirst, "0", {
    remoteBase: "https://remote.test", remoteSessionId: "old-remote-feedback", cardVersion: scanVersion,
    completed: false, dpi: 300, paperSize: "A4", identityMode: "strict",
    pages: [{ pageNum: 1, side: "front", recordId: "rec-1", layoutPage: 1, token: "feedback-token", done: false }],
  });
  const appHost = document.createElement("div");
  document.body.appendChild(appHost);
  appRoot = createRoot(appHost);
  const appText = () => appHost.textContent ?? "";
  const appButton = (label: string) => [...appHost.querySelectorAll("button")].find(el => el.textContent?.trim() === label);
  const clickApp = async (label: string) => {
    const button = appButton(label);
    assert(button, `Missing scanner app button: ${label}`);
    await clickNode(button);
  };
  const clickDeleteDialog = async (label: string) => {
    const button = [...document.querySelectorAll('[role="alertdialog"] button')].find(el => el.textContent?.trim() === label);
    assert(button, `Missing delete dialog button: ${label}`);
    await clickNode(button);
  };
  await act(async () => {
    appRoot!.render(createElement(TooltipProvider, null, createElement(AuthProvider, null, createElement(ScannerApp))));
  });
  await settle();
  assert.match(appText(), /已扫 3 组/, "登录后能恢复两个待处理批次");
  const feedbackDeletesBefore = deletes.length;
  await clickApp("选择");
  await clickApp("全选（3）");
  await clickApp("删除选中（3）");
  await clickDeleteDialog("删除");
  assert.equal(deletes.length, feedbackDeletesBefore, "有未完成上传时要先确认，所有批次都应等待");
  assert.equal(appButton("选择")?.getAttribute("aria-pressed"), "true");
  assert.equal(appHost.querySelectorAll('[aria-label^="选择 "][aria-pressed="true"]').length, 3);
  assert.match(document.querySelector('[role="alertdialog"]')?.textContent ?? "", /1 张卷尚未上传完成或上传记录异常/);
  assert.ok(readScanUploadRecovery(card.id, feedbackFirst, "0"), "确认前保留续传记录");

  await clickDeleteDialog("知晓代价，仍删除");
  await settle();
  const attempted = deletes.slice(feedbackDeletesBefore);
  assert.equal(attempted.length, 2, "确认后按扫描批次发出本地删除请求");
  assert.match(attempted[0].url, new RegExp(`/session/${feedbackFirst}/groups$`));
  assert.deepEqual(attempted[0].body, { groupIds: ["0", "2"], force: true, previewOnly: true });
  assert.equal(attempted[1].body.force, true);
  assert(!scannerUploadManager.getState().jobs.some(job => job.id === feedbackJobId), "强制删除移除这张卷的真实上传任务");
  assert.equal(readScanUploadRecovery(card.id, feedbackFirst, "0"), null, "强制删除经过实际上传管理器清理恢复记录");
  assert.match(appText(), /请等待扫描结束/, "没有 blocked 列表的 409 同样显示真实错误");
  assert.equal(appButton("选择")?.getAttribute("aria-pressed"), "true");
  assert.ok(appButton("删除选中（1）"), "前一批删除成功后只保留失败批次中的勾选");
  assert.deepEqual(readPostprocessSessions(card.id, 27).map(session => session.sessionId), [feedbackSecond]);

  await clickApp("删除选中（1）");
  await clickDeleteDialog("删除");
  await settle();
  assert.match(appText(), /本机扫描记录已清空/);
  assert.ok(appButton("继续扫描"), "最后一批清空后提供继续扫描入口");
  assert.deepEqual(readPostprocessSessions(card.id, 27), []);
  assert.equal(readActivePostprocess(27), null);
  await clickApp("返回工作台");
  await settle();
  assert.ok(appButton("开始扫描"), "清空后可返回同一张卡的工作台");
  assert.doesNotMatch(appText(), /查看扫描后处理/, "工作台没有旧批次入口");
  await act(async () => { appRoot?.unmount(); });
  appRoot = null;
  appHost.remove();

  console.log("PASS scanner-postprocess-ui-smoke");
} catch (error) {
  failure = error;
} finally {
  await act(async () => { root.unmount(); root2?.unmount(); root3?.unmount(); root4?.unmount(); root5?.unmount(); root6?.unmount(); root7?.unmount(); appRoot?.unmount(); });
  notify.info = realNotifyInfo;
  scannerUploadManager.startUpload = realStartUpload;
  // 不关掉 jsdom 的 window，其定时器与观察者会让进程一直挂着
  dom.window.close();
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}

// jsdom 收尾后仍有句柄没释放，脚本必须自己决定退出码（断言失败一律 1，不能静默通过）
if (failure) {
  console.error(failure);
  process.exit(1);
}
process.exit(0);
