/** Mount the actual React panel; emit SSE events from its old render after card loading. */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { buildLayout } from "../src/shared/layout";
import { recognizedCells } from "../src/shared/scanCorrection";
import { createDefaultCard } from "../src/shared/defaultCard";
import { cardFingerprint } from "../src/shared/cardVersion";
import { isStandbyIdleMiss } from "../src/shared/scannerStandby";
import type { StartUploadInput } from "../src/apps/answer-card/client/lib/scannerUploadManager";

const dom = new JSDOM('<div id="root"></div>', { url: "https://scanner.test" });
const globals = new Map<string, PropertyDescriptor | undefined>();
function install(name: string, value: unknown) {
  globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
for (const name of ["window", "document", "navigator", "localStorage", "HTMLElement", "HTMLFormElement", "HTMLInputElement", "HTMLSelectElement", "HTMLButtonElement", "DocumentFragment", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "MutationObserver", "getComputedStyle"]) {
  install(name, name === "window" ? dom.window : (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
dom.window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof dom.window.matchMedia;
localStorage.setItem("projectx_scanner_mode", "remote");
localStorage.setItem("projectx_server_url", "https://remote.test");
const uploads: StartUploadInput[] = [];
const scans: Array<{ identityMode: string }> = [];
const streams: FakeEventSource[] = [];
class FakeEventSource {
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(_url: string) { streams.push(this); }
  closed = false;
  close() { this.closed = true; }
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
  done() { this.onmessage?.({ data: JSON.stringify({ type: "done" }) }); }
}
install("EventSource", FakeEventSource);
const realSetTimeout = globalThis.setTimeout;
install("setTimeout", ((callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]) =>
  realSetTimeout(callback, delay === 5000 || (typeof delay === "number" && delay >= 4000) ? 0 : delay, ...args)) as typeof setTimeout);
let releaseCard!: () => void;
const cardReady = new Promise<void>(resolve => { releaseCard = resolve; });
const card = createDefaultCard("panel-review");
const version = cardFingerprint(card);
let cardRequests = 0;
let includeFailure = false;
let failNextSummary = false;
let failNextSnapshot = false;
let retainedPageCount = 2;
/** 取消后 worker 还没收尾：服务端可能马上还会落页，交接时不能撤占位。 */
let snapshotWorkerActive = false;
/** 会话还没进入终态时，0 页只是「尚未开始落页」，同样不能撤占位。 */
let snapshotSessionStatus = "error";
let snapshotExamId: number | null = null;
let metaBehavior: "ok" | "fail" | "text" | "hold" = "ok";
let releaseMetaHold: (() => void) | null = null;
let includeRosterConflict = false;
const participantSearchUrls: string[] = [];
const snapshotRequests: string[] = [];
const cancelRequests: string[] = [];
/** 让下一次答题卡版本请求挂起，模拟「点开始扫描后立刻离开」的在途窗口。 */
let holdNextCard = false;
/** 让下一次 /scan 挂起，模拟「点开始扫描后立刻离开、会话 ID 晚到」。 */
let holdNextScan = false;
let releaseHeldScan: (() => void) | null = null;
let cancelHttpStatus = 200;
let releaseHeldCard: (() => void) | null = null;
const archivedBatches: string[] = [];
const startedSessions: string[] = [];
const abandonedSessions: string[] = [];
const summaryRequests: string[] = [];
const retryRequests: unknown[] = [];
const correctionSaves: Array<{ pages: unknown[] }> = [];
const summary = () => ({ failures: includeFailure ? [{ groupId: "1", studentId: null, stage: "recognition",
  message: "未识别学号", pages: [{ recordId: "page-2", pageNum: 2, layoutPage: 1, side: "front" }] }] : [],
  results: [
    { groupId: "0", studentId: "91001", pageCount: 1, needsReviewCount: 0,
      totalScore: 5, maxScore: 5, objectiveScore: 5, objectiveMaxScore: 5, subjectiveScore: 0, subjectiveMaxScore: 0,
      pages: [{ recordId: "page-1", pageNum: 1, layoutPage: 1, side: "front", objectiveScore: 5, subjectiveScore: 0, totalScore: 5, totalMaxScore: 5 }], saved: false },
    { groupId: "9", studentId: "91009", pageCount: 1, needsReviewCount: 1,
      totalScore: 0, maxScore: 5, objectiveScore: 0, objectiveMaxScore: 5, subjectiveScore: 0, subjectiveMaxScore: 0,
      pages: [{ recordId: "page-9", pageNum: 9, layoutPage: 1, side: "front", objectiveScore: 0, subjectiveScore: 0, totalScore: 0, totalMaxScore: 5 }], saved: false },
  ],
  reviewCards: includeRosterConflict ? [{
    sessionId: "scan-local", groupId: "dup", studentId: "91001", previouslySaved: false,
    pages: [{ recordId: "page-dup", pageNum: 1, layoutPage: 1, side: "front" }],
  }] : [],
  });
install("fetch", async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (url.includes("/api/cards/")) { cardRequests++; if (holdNextCard) { holdNextCard = false; await new Promise<void>(resolve => { releaseHeldCard = resolve; }); } await cardReady; return Response.json(card); }
  if (url.endsWith("/sources")) return Response.json({ sources: [], code: "NO_SOURCES" });
  if (/\/scan\/scan-\d+\/cancel$/.test(url)) {
    cancelRequests.push(url);
    return Response.json({ ok: cancelHttpStatus < 400 }, { status: cancelHttpStatus });
  }
  if (url.endsWith("/scan")) {
    scans.push(JSON.parse(String(init?.body)));
    const sessionId = `scan-${scans.length}`;
    if (holdNextScan) {
      holdNextScan = false;
      await new Promise<void>(resolve => { releaseHeldScan = resolve; });
    }
    return Response.json({ sessionId });
  }
  if (/\/scan\/scan-\d+$/.test(url)) {
    snapshotRequests.push(url);
    if (failNextSnapshot) { failNextSnapshot = false; return Response.json({ message: "临时读取页面失败" }, { status: 503 }); }
    if (metaBehavior !== "ok") {
      const behavior = metaBehavior;
      metaBehavior = "ok";
      if (behavior === "fail") return Response.json({ message: "考试信息暂时读不到" }, { status: 503 });
      if (behavior === "text") return new Response("not-json", { status: 200, headers: { "content-type": "text/plain" } });
      return await new Promise<Response>((resolve) => {
        releaseMetaHold = () => resolve(Response.json({
          examId: snapshotExamId,
          session: { status: "error", error_msg: "未扫描到页面" },
          workerActive: snapshotWorkerActive,
          records: [],
        }));
      });
    }
    return Response.json({
      examId: snapshotExamId,
      session: { status: snapshotSessionStatus, error_msg: "未扫描到页面" },
      workerActive: snapshotWorkerActive,
      records:
      Array.from({ length: retainedPageCount }, (_, index) => ({ id: `page-${index + 1}`, pageNum: index + 1,
        side: "front", studentId: index === 0 ? "91001" : null, studentConf: null, ocrStatus: "done" })) });
  }
  if (url.includes("/results") || url.endsWith("/validate")) {
    summaryRequests.push(`${init?.method ?? "GET"} ${url}`);
    if (failNextSummary) { failNextSummary = false; return Response.json({ message: "临时汇总失败" }, { status: 503 }); }
    const data = summary();
    if (init?.method === "POST" && url.endsWith("/results")) data.results.forEach(result => { result.saved = true; });
    return Response.json(data);
  }
  if (url.endsWith("/retry")) {
    retryRequests.push(JSON.parse(String(init?.body)));
    return Response.json({ ...summary(), warnings: ["重识别告警：历史灰度卷需改用彩色"] });
  }
  if (url.includes("/scan-image/")) return new Response("img", { headers: { "content-type": "image/png" } });
  if (url.endsWith("/health")) return Response.json({ ok: true, capabilities: { scannerClientApi: true } });
  if (url.includes("/participant-search")) {
    participantSearchUrls.push(url);
    return Response.json({ students: [] });
  }
  if (/\/api\/scanner\/session\/[^/]+\/groups\/[^/]+\/correction$/.test(url)) {
    if (init?.method === "PUT") {
      correctionSaves.push(JSON.parse(String(init.body)) as { pages: unknown[] });
      return Response.json({ ok: true, saved: false, message: "填涂订正已保存，等待上传到关联考试" });
    }
    const page = buildLayout(card).pages[0];
    const sheet = {
      status: "ok", pageNumber: 1,
      studentId: { status: "ok", value: "91001" },
      questions: [{ questionNumber: 1, selectedOptions: ["A"], confidence: 1 }],
      subjectiveQuestions: [],
      geometry: { imageWidth: 1000, imageHeight: 1414, layoutToImage: [1, 0, 0, 0, 1, 0, 0, 0, 1] },
    } as never;
    return Response.json({ card, version: cardFingerprint(card), pages: [{
      sourceType: "twain_scan_record", sourceId: "page-1", revision: 1, layout: page,
      recognition: sheet, ...recognizedCells(page, sheet), imageUrl: "/api/scanner/scan-image/page-1",
    }] });
  }
  throw new Error(`Uncovered panel request: ${url}`);
});
const { createRoot } = await import("react-dom/client");
const { ScannerPanel } = await import("../src/apps/answer-card/client/components/ScannerPanel");
const { TooltipProvider } = await import("../src/apps/answer-card/client/components/ui/v2");
const { scannerUploadManager } = await import("../src/apps/answer-card/client/lib/scannerUploadManager");
const { serverStatus } = await import("../src/apps/answer-card/client/lib/remoteServerStatus");
const startUpload = scannerUploadManager.startUpload;
scannerUploadManager.startUpload = input => { uploads.push(input); return `upload-${uploads.length}`; };
const examAssignments: Array<{ localSessionId: string; examId: number }> = [];
const assignExam = scannerUploadManager.assignLocalSessionExamId.bind(scannerUploadManager);
scannerUploadManager.assignLocalSessionExamId = (localSessionId, examId) => {
  examAssignments.push({ localSessionId, examId });
  for (const input of uploads) {
    if (input.localSessionId === localSessionId && input.examId == null) input.examId = examId;
  }
  assignExam(localSessionId, examId);
};
const root = createRoot(document.getElementById("root")!);
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); }); }
async function click(label: string) {
  const button = [...document.querySelectorAll("button")].find(node => node.textContent?.trim() === label);
  assert(button, `Missing panel action: ${label}`);
  await act(async () => { button.click(); });
}
function hasAction(label: string) {
  return [...document.querySelectorAll("button")].some(node => node.textContent?.trim() === label);
}
function rowText(studentId: string) {
  return [...document.querySelectorAll("tr")].find(node => node.textContent?.includes(studentId))?.textContent ?? "";
}
let panelMounted = true;
try {
  await act(async () => { root.render(createElement(TooltipProvider, null, createElement(ScannerPanel, { cardId: card.id,
    onBatchArchived: (originCardId: string, sid: string, pageCount: number) => { archivedBatches.push(`${originCardId}/${sid}/${pageCount}`); },
    onScanSessionStarted: (sid: string) => { startedSessions.push(sid); },
    onScanSessionAbandoned: (_cardId: string, sid: string) => { abandonedSessions.push(sid); },
  }))); });
  await settle();
  // Issue #321：版本更新检查卡要随扫描设置一起出现在扫描端（挂载被删掉时这条会红）。
  assert(document.body.textContent?.includes("版本更新检查"), "Update check card is mounted in the scanner settings column");
  const checkbox = document.querySelector<HTMLButtonElement>('[role="checkbox"]');
  assert(checkbox, "Actual legacy-mode control is mounted");
  await act(async () => { checkbox.click(); });
  await click("开始扫描");
  assert.equal(scans.length, 0, "Early start waits for the card version before opening the scanner");
  assert(cardRequests >= 2, "Scan start captures a fresh local card version");
  await click("停止扫描");
  releaseCard(); await settle();
  assert.equal(scans.length, 0, "Cancelling during version loading prevents a late scan from starting");
  await click("开始扫描"); await settle();
  assert.equal(scans[0].identityMode, "legacy");
  assert.deepEqual(startedSessions, ["scan-1"], "会话一创建就上报，不等扫描结束或卸载");
  assert.equal(streams.length, 1);
  // This handler was installed by the scan-start render, before the legacy
  // session state was committed. It must still upload with the session snapshot.
  await act(async () => { streams[0].done(); }); await settle();
  assert.equal(uploads.length, 1);
  assert.equal(uploads.some(item => item.name === "扫描_91009"), false, "存疑卷在复核前不得自动上传");
  assert.equal(uploads[0].identityMode, "legacy");
  assert.equal(uploads[0].cardVersion, version);
  await click("开始新扫描"); await settle();
  card.title += " new local version";
  const nextVersion = cardFingerprint(card);
  await click("开始扫描"); await settle();
  assert.equal(scans[1].identityMode, "strict", "Legacy mode applies to one session");
  await act(async () => { streams[1].done(); }); await settle();
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].identityMode, "strict");
  assert.equal(uploads[1].cardVersion, nextVersion);
  assert.equal(uploads[0].cardVersion, version, "Later card loads cannot replace the original session version");
  await click("开始新扫描"); await settle();
  includeFailure = true;
  failNextSummary = true;
  await click("开始扫描"); await settle();
  const partial = streams[2];
  await act(async () => {
    partial.emit({ type: "page_done", recordId: "partial-page", pageNum: 1, side: "front" });
    partial.emit({ type: "page_done", recordId: "page-2", pageNum: 2, side: "front" });
    partial.emit({ type: "error", message: "实际输出 DPI 与设置不一致" });
  }); await settle();
  assert.equal(partial.closed, true, "Terminal errors close the progress stream");
  assert(document.body.textContent?.includes("实际输出 DPI 与设置不一致"), "Partial summary preserves the scanner error");
  assert(document.body.textContent?.includes("临时汇总失败"));
  assert(document.body.textContent?.includes("扫描中断，已保留 2 页"));
  assert(hasAction("刷新汇总"), "A failed partial summary keeps its retry action visible");
  await click("刷新汇总"); await settle();
  assert(!document.body.textContent?.includes("临时汇总失败"), "A successful refresh clears the transient summary error");
  assert(document.body.textContent?.includes("91001"), "Retained student results are visible after a scan error");
  assert(hasAction("查看") && hasAction("查看失败卡"), "Both successful and failed cards can be viewed");
  assert(hasAction("整卡改分") && hasAction("重新识别此卡"), "Correction controls remain available");
  assert(hasAction("保存成功部分到服务器"), "Partial results retain the explicit save action");
  assert.equal(uploads.length, 2, "A failed batch does not automatically upload partial results");
  await click("查看"); await settle();
  assert(document.querySelector('[role="dialog"] img[src*="page-1"]'), "View opens the retained page image");
  await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="关闭"]')!.click(); }); await settle();
  failNextSnapshot = true;
  await click("重新识别此卡"); await settle();
  assert(document.body.textContent?.includes("页面详情刷新失败"), "详情临时不可用时单独提示，保留成功的重识别结果");
  assert.deepEqual(retryRequests, [{ groupId: "1", previewOnly: true }]);
  assert(document.body.textContent?.includes("重识别告警：历史灰度卷需改用彩色"),
    "重新识别返回的告警要显示在扫描告警区");
  await click("刷新汇总"); await settle();
  assert.equal(uploads.length, 2, "Refreshing or correcting a partial session cannot auto-upload its successful cards");
  assert(document.body.textContent?.includes("实际输出 DPI 与设置不一致"), "Refresh and retry preserve the device error");
  await click("保存成功部分到服务器"); await settle();
  assert.equal(uploads.length, 3, "An explicit save uploads retained successful cards; review papers stay local");
  assert.equal(uploads[2].cardVersion, nextVersion);
  assert(document.body.textContent?.includes("实际输出 DPI 与设置不一致"), "Explicit save also preserves the device error");
  await act(async () => { partial.onerror?.(); }); await settle();
  assert.equal(streams.length, 3, "Terminal errors do not reconnect the stream");
  await click("开始新扫描"); await settle();
  assert(!document.body.textContent?.includes("实际输出 DPI 与设置不一致"), "A new session clears the old device error");
  includeFailure = false;
  await click("开始扫描"); await settle();
  await act(async () => { streams[3].done(); }); await settle();
  assert.equal(uploads.length, 4, "A new complete session resumes normal automatic uploads");
  // 上传在途时禁用整卡改分：逐页现读本机订正，中途保存会让服务器收到半旧半新的快照。
  const realGroupBlock = scannerUploadManager.groupUploadBlock;
  scannerUploadManager.groupUploadBlock = () => "in-flight";
  await click("刷新汇总"); await settle();
  assert([...document.querySelectorAll("button")].filter(node => node.textContent?.trim() === "整卡改分")
    .every(node => node.disabled), "上传在途时工作台不允许改分");
  assert(!hasAction("放弃续传"), "正在传输时不提供放弃，只让教师等它结束或取消");
  scannerUploadManager.groupUploadBlock = realGroupBlock;
  await click("刷新汇总"); await settle();
  assert([...document.querySelectorAll("button")].some(node => node.textContent?.trim() === "整卡改分" && !node.disabled),
    "任务终态后工作台改分恢复可用");
  // 可续传的半成品：禁用改分之外必须给出「放弃续传」，并把它自己的入队标记一起清掉，
  // 否则 queueSuccessfulUploads 会永久跳过这一组，改完的整卷再也传不上去（评审 P2）。
  const realAbandon = scannerUploadManager.abandonGroupUpload;
  const abandonedGroups: string[] = [];
  const uploadsBeforeAbandon = uploads.length;
  let blockedGroups = new Set(["0"]);
  let blockKind: "partial-pages" | "completion-pending" | "recovery-damaged" = "partial-pages";
  dom.window.confirm = (() => true) as typeof dom.window.confirm;
  scannerUploadManager.groupUploadBlock = (_cardId, groupId) => (blockedGroups.has(groupId) ? blockKind : null);
  scannerUploadManager.abandonGroupUpload = (_cardId, groupId) => {
    abandonedGroups.push(groupId); blockedGroups.delete(groupId); return { ok: true as const };
  };
  await click("刷新汇总"); await settle();
  assert(hasAction("放弃续传"), "可续传的半成品必须给出明确的解锁动作");
  assert([...document.querySelectorAll("button")].some(node => node.textContent?.trim() === "整卡改分" && node.disabled),
    "半成品没处理完时那一组不能改分");
  assert(!rowText("91001").includes("待上传"), "入队标记还在时正常卷显示已加入队列");
  assert(rowText("91009").includes("待上传"), "存疑卷在复核前不自动入队");
  await click("放弃续传"); await settle();
  assert.deepEqual(abandonedGroups, ["0"], "放弃续传要点名到被点击的那一组");
  assert(!hasAction("放弃续传"), "放弃后这一组不再需要解锁动作");
  assert(rowText("91001").includes("待上传"), "放弃后要清掉行内入队标记，否则这一组永远不会重传");
  blockedGroups = new Set();
  scannerUploadManager.groupUploadBlock = realGroupBlock;
  scannerUploadManager.abandonGroupUpload = realAbandon;
  await click("刷新汇总"); await settle();
  assert.equal(uploads.length, uploadsBeforeAbandon + 1, "清掉标记后这一组重新排队整卷上传");
  assert.equal(uploads.at(-1)?.pages[0]?.groupId, "0", "重新排队的必须是刚放弃的那一组");
  // 页面都传完、只差提交被服务器拒（重复学号这类）：照样不能改分，但也不能放弃——
  // 放弃会清掉去重凭据，下一次 reload 把同一份原卷当成新会话再传一遍（评审 P2）。
  blockedGroups = new Set(["0", "9"]);
  blockKind = "completion-pending";
  scannerUploadManager.groupUploadBlock = (_cardId, groupId) => (blockedGroups.has(groupId) ? blockKind : null);
  await click("刷新汇总"); await settle();
  assert(!hasAction("放弃续传"), "只差提交时不提供放弃续传");
  assert([...document.querySelectorAll("button")].filter(node => node.textContent?.trim() === "整卡改分")
    .every(node => node.disabled), "只差提交时同样禁止改分");
  // 恢复记录损坏：照样锁着，但**不给**放弃——放弃会把同一份原卷当新会话再传一遍、撤掉已保存的成绩；
  // 唯一出口是教师核对服务器后显式清除（评审 P2）。
  blockKind = "recovery-damaged";
  const discardCalls: string[] = [];
  const realDiscard = scannerUploadManager.discardDamagedRecovery;
  const realDamagedSession = scannerUploadManager.damagedRecoverySessionId;
  scannerUploadManager.damagedRecoverySessionId = () => "remote-corrupt";
  scannerUploadManager.discardDamagedRecovery = ((cardId: string, groupId: string, localSessionId: string) => {
    discardCalls.push(`${cardId}/${groupId}/${localSessionId}`); blockedGroups.delete(groupId);
    return { ok: true as const, remoteSessionId: "remote-corrupt" };
  }) as typeof scannerUploadManager.discardDamagedRecovery;
  await click("刷新汇总"); await settle();
  assert(!hasAction("放弃续传"), "损坏记录不提供放弃");
  assert(hasAction("清除损坏记录"), "损坏记录要给出核对后的清除入口");
  assert([...document.querySelectorAll("button")].filter(node => node.textContent?.trim() === "整卡改分")
    .every(node => node.disabled), "损坏记录同样禁止改分");
  dom.window.confirm = (() => false) as typeof dom.window.confirm;
  await click("清除损坏记录"); await settle();
  assert.deepEqual(discardCalls, [], "没确认核对过就不清除记录");
  dom.window.confirm = (() => true) as typeof dom.window.confirm;
  await click("清除损坏记录"); await settle();
  assert.equal(discardCalls.length, 1, "确认核对后清除这一组的损坏记录");
  assert.equal(discardCalls[0].split("/")[1], "0", "清除要点名到被点击的那一组");
  assert(document.body.textContent?.includes("待上传"), "清除后这一组回到待上传");
  scannerUploadManager.discardDamagedRecovery = realDiscard;
  scannerUploadManager.damagedRecoverySessionId = realDamagedSession;
  blockedGroups = new Set();
  scannerUploadManager.groupUploadBlock = realGroupBlock;
  await click("刷新汇总"); await settle();
  const uploadBaseline = uploads.length;
  // 远端模式下这一卷已经随批次进入上传队列：从工作台改分必须当场说明改动不会回到服务器
  //（重复上传同一份卷子会被服务端当成第二份原卷，反而撤掉已保存的成绩）。
  await click("整卡改分"); await settle();
  const cell = document.querySelector("svg polygon[data-cell-id]") as SVGElement | null;
  assert(cell, "改分弹层渲染出可点选的填涂格");
  await act(async () => { cell.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })); });
  await settle();
  await click("保存修改"); await settle();
  assert.equal(correctionSaves.length, 1, "工作台改分写入本机订正端点");
  assert(document.body.textContent?.includes("已随本批上传"), "工作台也要给出与后处理页一致的指路提示");

  await act(async () => { document.querySelector<HTMLButtonElement>('[aria-label="关闭"]')?.click(); }); await settle();

  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  const summariesBeforeEmpty = summaryRequests.length;
  retainedPageCount = 0;
  await act(async () => { streams[4].emit({ type: "error", message: "未扫描到页面" }); }); await settle();
  assert(document.body.textContent?.includes("未扫描到页面"));
  assert(!hasAction("保存成功部分到服务器") && !hasAction("刷新汇总"), "A zero-page error keeps the scanner settings instead of an empty result panel");
  assert.equal(summaryRequests.length, summariesBeforeEmpty);
  assert(hasAction("开始扫描"));
  retainedPageCount = 1;
  await click("本地存储"); await settle();
  await click("开始扫描"); await settle();
  await act(async () => {
    streams[5].emit({ type: "page_done", recordId: "page-1", pageNum: 1, side: "front" });
    streams[5].emit({ type: "error", message: "走纸中断，本机已保留页面" });
  }); await settle();
  assert(hasAction("保存成功部分"));
  assert.match(summaryRequests.at(-1)!, /^POST .*\/validate$/);
  await click("保存成功部分"); await settle();
  assert.match(summaryRequests.at(-1)!, /^POST .*\/results$/);
  assert.equal(uploads.length, uploadBaseline, "Local partial results are saved locally");
  assert(document.body.textContent?.includes("走纸中断，本机已保留页面"));
  await click("开始新扫描"); await settle();
  await click("上传服务器"); await settle();
  await click("开始扫描"); await settle();
  retainedPageCount = 2;
  includeFailure = true;
  // A late initial connection receives only the terminal error, with no page events.
  await act(async () => { streams[6].emit({ type: "error", message: "迟到的终态错误" }); }); await settle();
  assert(document.body.textContent?.includes("扫描中断，已保留 2 页"));
  assert(document.body.textContent?.includes("91001") && hasAction("整卡改分") && hasAction("重新识别此卡"));
  assert.equal(uploads.length, uploadBaseline, "Terminal replay hydrates persisted pages without uploading");
  await click("保存成功部分到服务器"); await settle();
  assert.equal(uploads.length, uploadBaseline + 1);
  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  // Missing page events during a disconnect must also recover from persisted records.
  await act(async () => { streams[7].emit({ type: "page_done", recordId: "page-1", pageNum: 1, side: "front" }); });
  await act(async () => { streams[7].onerror?.(); }); await settle();
  assert.equal(streams.length, 9, "A disconnected progress stream is re-established");
  failNextSnapshot = true;
  await act(async () => { streams[8].emit({ type: "error", message: "重连后扫描中断" }); }); await settle();
  assert(document.body.textContent?.includes("临时读取页面失败") && hasAction("刷新汇总"));
  await click("刷新汇总"); await settle();
  assert(document.body.textContent?.includes("扫描中断，已保留 2 页"), "Persisted count replaces the incomplete SSE page list");
  assert(document.body.textContent?.includes("重连后扫描中断"));
  assert.equal(uploads.length, uploadBaseline + 1);
  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  await act(async () => { streams[9].done(); }); await settle();
  assert.equal(uploads.length, uploadBaseline + 2, "The next completed session still uploads normally after terminal recovery");
  assert(!document.body.textContent?.includes("重连后扫描中断"));
  assert(document.body.textContent?.includes("扫描完成"));
  assert(snapshotRequests.length >= 7, "Error classification reads persisted pages, including zero-page errors and refreshes");

  includeRosterConflict = true;
  const beforeMetaFail = uploads.length;
  metaBehavior = "fail";
  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  await act(async () => { streams.at(-1)!.done(); }); await settle();
  assert.equal(uploads.length, beforeMetaFail + 1, "考试信息接口失败时，成功卷仍然入队");
  assert.equal(uploads.at(-1)?.examId ?? null, null, "考试信息失败时不把上一场考试带进上传任务");
  assert(!document.body.textContent?.includes("汇总失败"), "可选的考试信息失败不能显示成汇总失败");
  assert(!document.querySelector('[aria-label="搜索学生"]'), "考试信息失败时重复卷退回手输考号");

  const beforeMetaText = uploads.length;
  metaBehavior = "text";
  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  await act(async () => { streams.at(-1)!.done(); }); await settle();
  assert.equal(uploads.length, beforeMetaText + 1, "考试信息不是 JSON 时，成功卷仍然入队");
  assert.equal(uploads.at(-1)?.examId ?? null, null);

  snapshotExamId = 11;
  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  await act(async () => { streams.at(-1)!.done(); }); await settle();
  assert.equal(uploads.at(-1)?.examId, 11, "本场考试 ID 随上传任务交给远端冲突卡");
  assert(document.querySelector('[aria-label="搜索学生"]'), "有考试 ID 时重复卷可以按姓名搜索");

  metaBehavior = "hold";
  snapshotExamId = 12;
  await click("刷新汇总");
  await settle();
  assert(!document.querySelector('[aria-label="搜索学生"]'), "新的考试信息还没回来时，不能继续用上一场的名册");
  releaseMetaHold?.();
  await settle();
  const search = document.querySelector<HTMLInputElement>('[aria-label="搜索学生"]');
  assert(search, "新考试信息到达后恢复姓名搜索");
  const valueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    valueSetter?.call(search, "张三");
    search.dispatchEvent(new Event("input", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  assert(participantSearchUrls.some((entry) => entry.includes("/api/exams/12/participant-search")), "刷新后按新的考试搜索");
  assert(!participantSearchUrls.some((entry) => entry.includes("/api/exams/11/")), "不能再查上一场的名册");

  metaBehavior = "hold";
  snapshotExamId = 13;
  includeRosterConflict = true;
  const beforeHeldMeta = uploads.length;
  const assignmentsBeforeHold = examAssignments.length;
  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  await act(async () => { streams.at(-1)!.done(); });
  await settle();
  assert.equal(uploads.length, beforeHeldMeta + 1, "考试信息一直不返回时，成功卷仍然先入队");
  assert.equal(uploads.at(-1)?.examId ?? null, null, "迟到的考试信息不能提前写进上传任务");
  assert(!document.body.textContent?.includes("汇总失败"), "考试信息未返回不能显示成汇总失败");
  assert(hasAction("开始新扫描"), "汇总不能一直停在等待考试信息");
  assert(!document.querySelector('[aria-label="搜索学生"]'), "考试信息未返回时不能沿用上一场名册");
  releaseMetaHold?.();
  await settle();
  assert.equal(examAssignments.length, assignmentsBeforeHold + 1, "考试信息到达后补到已入队的任务");
  assert.equal(examAssignments.at(-1)?.examId, 13);
  assert.equal(uploads.at(-1)?.examId, 13, "补上的考试 ID 就是本场，而不是上一场");
  assert(document.querySelector('[aria-label="搜索学生"]'), "考试信息到达后恢复姓名搜索");

  // issue #320：完成一批后「继续扫描」必须保留当前设置并立刻新建下一批，不用退回设置页。
  assert(hasAction("继续扫描") && hasAction("开始新扫描"), "完成后同时提供开始新扫描与继续扫描");
  const scansBeforeContinue = scans.length;
  const uploadsBeforeContinue = uploads.length;
  const previouslySelectedSource = scans.at(-1)?.sourceName;
  await click("继续扫描"); await settle();
  assert.equal(scans.length, scansBeforeContinue + 1, "继续扫描立即新建一个扫描会话");
  assert.equal(scans.at(-1)?.sourceName, previouslySelectedSource, "继续扫描沿用上一次的数据源与设置");
  assert(hasAction("停止扫描"), "继续扫描直接进入扫描中");
  await act(async () => { streams.at(-1)?.done(); }); await settle();
  assert.equal(uploads.length, uploadsBeforeContinue + 1, "继续扫出的批次完成后照常上传");

  // 扫描中离开面板（关闭 / 返回工作台）：停掉后台扫描，并把已扫页面交给后处理页，
  // 否则设备继续送纸、这一批却再也找不到入口。
  await click("开始新扫描"); await settle();
  await click("开始扫描"); await settle();
  const midScanSession = `scan-${scans.length}`;
  await act(async () => { streams.at(-1)?.emit({ type: "page_done", recordId: "mid-page", pageNum: 1, side: "front" }); }); await settle();
  assert(hasAction("停止扫描"), "离开前确实处于扫描中");
  const cancelsBeforeLeave = cancelRequests.length;
  const archivedBeforeLeave = archivedBatches.length;
  await act(async () => { root.unmount(); }); panelMounted = false;
  await settle();
  assert(cancelRequests.slice(cancelsBeforeLeave).some(url => url.includes(midScanSession)),
    "扫描中离开面板要终止后台扫描，不能让设备继续送纸");
  assert(archivedBatches.slice(archivedBeforeLeave).includes(`${card.id}/${midScanSession}/1`),
    "已扫出的页面要交给后处理页，离开面板不等于丢掉这一批");

  // 离开面板时取消接口返回 401/500：authFetch 不会抛，必须看 response.ok 才提示，并且已扫页面仍交接。
  const { notify } = await import("../src/apps/answer-card/client/components/ui/v2/toaster");
  const stopWarnings: string[] = [];
  const originalNotifyError = notify.error;
  notify.error = ((message: unknown) => {
    stopWarnings.push(String(message));
    return "toast";
  }) as typeof notify.error;
  try {
    for (const status of [401, 500]) {
      stopWarnings.length = 0;
      cancelHttpStatus = status;
      const stopHost = document.createElement("div");
      document.body.append(stopHost);
      const stopRoot = createRoot(stopHost);
      await act(async () => { stopRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, { cardId: card.id,
        onBatchArchived: (originCardId: string, sid: string, pageCount: number) => { archivedBatches.push(`${originCardId}/${sid}/${pageCount}`); },
      }))); });
      await settle();
      await act(async () => {
        stopHost.querySelectorAll("button").forEach((node) => {
          if (node.textContent?.trim() === "开始扫描") node.click();
        });
      });
      await settle();
      const stopSession = `scan-${scans.length}`;
      await act(async () => { streams.at(-1)?.emit({ type: "page_done", recordId: "stop-page", pageNum: 1, side: "front" }); });
      await settle();
      const archivedBeforeStop = archivedBatches.length;
      await act(async () => { stopRoot.unmount(); });
      await settle();
      assert.equal(stopWarnings.length, 1, `取消接口 HTTP ${status} 要提示未能确认扫描仪已停止`);
      assert.match(stopWarnings[0] ?? "", /未能确认扫描仪已停止/);
      assert(archivedBatches.slice(archivedBeforeStop).includes(`${card.id}/${stopSession}/1`),
        `HTTP ${status} 时已扫页面仍交给后处理，不因为停止失败就丢掉`);
    }
  } finally {
    notify.error = originalNotifyError;
    cancelHttpStatus = 200;
  }

  // 主动点「停止扫描」和离开面板一样要检查 response.ok：设备可能还在送纸。
  {
    cancelHttpStatus = 500;
    const clickHost = document.createElement("div");
    document.body.append(clickHost);
    const clickRoot = createRoot(clickHost);
    const clickWarnings: string[] = [];
    const originalClickNotify = notify.error;
    notify.error = ((message: unknown) => {
      clickWarnings.push(String(message));
      return "toast";
    }) as typeof notify.error;
    try {
      await act(async () => { clickRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, { cardId: card.id }))); });
      await settle();
      await act(async () => {
        [...clickHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
      });
      await settle();
      await act(async () => {
        [...clickHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "停止扫描")!.click();
      });
      await settle();
      assert.equal(clickWarnings.length, 1, "主动停止失败要提示未能确认停止，不能静默宣称已取消");
      assert.match(clickWarnings[0] ?? "", /未能确认扫描仪已停止/);
    } finally {
      notify.error = originalClickNotify;
      cancelHttpStatus = 200;
      await act(async () => { clickRoot.unmount(); });
      clickHost.remove();
    }
  }

  // SSE 晚连 / 重连不补发 page_done：本地页数为 0 时以服务端记录为准，
  // 不能把已落盘的页和入口一起撤掉；取消后 worker 还在落页时同样要留着；
  // 服务端确实没有页面且已收尾时才撤占位。
  // /scan 晚于卸载返回：必须先登记占位、取消并对账，不能把已落页会话丢在恢复列表外。
  {
    holdNextScan = true;
    retainedPageCount = 1;
    snapshotWorkerActive = false;
    snapshotSessionStatus = "cancelled";
    const lateHost = document.createElement("div");
    document.body.append(lateHost);
    const lateRoot = createRoot(lateHost);
    const lateStarted: string[] = [];
    const lateArchived: string[] = [];
    const cancelsBeforeLate = cancelRequests.length;
    await act(async () => { lateRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, { cardId: card.id,
      onScanSessionStarted: (sid: string) => { lateStarted.push(sid); },
      onBatchArchived: (originCardId: string, sid: string, pageCount: number) => { lateArchived.push(`${originCardId}/${sid}/${pageCount}`); },
    }))); });
    await settle();
    await act(async () => {
      [...lateHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
    });
    await settle();
    const lateSession = `scan-${scans.length}`;
    await act(async () => { lateRoot.unmount(); });
    releaseHeldScan?.();
    releaseHeldScan = null;
    await settle();
    assert.deepEqual(lateStarted, [lateSession], "晚到的 sessionId 也要登记到恢复列表");
    assert(cancelRequests.slice(cancelsBeforeLate).some(url => url.includes(lateSession)),
      "晚到的 sessionId 仍要取消后台扫描");
    assert(lateArchived.includes(`${card.id}/${lateSession}/1`),
      "取消前已落页的会话要对账后归档，不能只在内存里 fire-and-forget");
    lateHost.remove();
  }

  const handoffCases = [
    { status: "error", serverPages: 2, workerActive: false, expectation: "archive" },
    { status: "error", serverPages: 0, workerActive: true, expectation: "archive" },
    { status: "error", serverPages: 0, workerActive: false, expectation: "abandon" },
    // 会话还在等待 worker 注册 / 版式准备时，0 页不是「没有这一批」：保留恢复入口。
    { status: "pending", serverPages: 0, workerActive: false, expectation: "keep" },
  ] as const;
  for (const handoffCase of handoffCases) {
    retainedPageCount = handoffCase.serverPages;
    snapshotWorkerActive = handoffCase.workerActive;
    snapshotSessionStatus = handoffCase.status;
    const handoffHost = document.createElement("div");
    document.body.append(handoffHost);
    const handoffRoot = createRoot(handoffHost);
    const handoffArchived: string[] = [];
    const handoffAbandoned: string[] = [];
    await act(async () => { handoffRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, { cardId: card.id,
      onBatchArchived: (originCardId: string, sid: string, pageCount: number) => { handoffArchived.push(`${originCardId}/${sid}/${pageCount}`); },
      onScanSessionAbandoned: (originCardId: string, sid: string) => { handoffAbandoned.push(`${originCardId}/${sid}`); },
    }))); });
    await settle();
    await act(async () => {
      [...handoffHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
    });
    await settle();
    const handoffSession = `scan-${scans.length}`;
    const snapshotsBeforeHandoff = snapshotRequests.length;
    await act(async () => { handoffRoot.unmount(); });
    await settle();
    assert(snapshotRequests.slice(snapshotsBeforeHandoff).some(url => url.includes(handoffSession)),
      "本地没有页面时，交接前要问服务端记录数");
    if (handoffCase.expectation === "archive") {
      assert(handoffArchived.includes(`${card.id}/${handoffSession}/${handoffCase.serverPages}`),
        "服务端已有页面或 worker 仍在收尾时，要按服务端页数交给后处理");
      assert(!handoffAbandoned.includes(`${card.id}/${handoffSession}`), "服务端已有页面或 worker 仍在收尾时不能撤掉占位");
    } else if (handoffCase.expectation === "keep") {
      assert(!handoffArchived.includes(`${card.id}/${handoffSession}/0`),
        "会话尚未进入终态时，0 页不能当成已结束批次归档");
      assert(!handoffAbandoned.includes(`${card.id}/${handoffSession}`), "会话尚未进入终态时不能撤掉恢复入口");
    } else {
      assert(handoffAbandoned.includes(`${card.id}/${handoffSession}`), "服务端确实没有页面且已收尾时才撤掉占位");
    }
    handoffHost.remove();
  }
  snapshotWorkerActive = false;
  snapshotSessionStatus = "error";
  retainedPageCount = 2;

  // 启动请求还在路上就离开：晚到的响应不能再建会话、也不能再开进度流（否则设备继续送纸却没人看）。
  const lateHost = document.createElement("div");
  document.body.append(lateHost);
  const lateRoot = createRoot(lateHost);
  const scansBeforeLate = scans.length;
  const streamsBeforeLate = streams.length;
  await act(async () => { lateRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, { cardId: card.id }))); });
  await settle();
  // 面板挂载时自己会读一次卡设置；等它读完再挂起，挂到的才是「开始扫描」那次版本请求。
  holdNextCard = true;
  await act(async () => {
    [...lateHost.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
  });
  await settle();
  assert(releaseHeldCard, "答题卡版本请求应处于挂起状态");
  await act(async () => { lateRoot.unmount(); });
  await act(async () => { releaseHeldCard?.(); });
  await settle();
  assert.equal(scans.length, scansBeforeLate, "离开后晚到的启动请求不能再建扫描会话");
  assert.equal(streams.length, streamsBeforeLate, "离开后不能再给新会话开进度流");
  lateHost.remove();

  assert.equal(isStandbyIdleMiss("扫描未产生任何页面", 0), true, "空等超时可以再开一轮");
  assert.equal(isStandbyIdleMiss("No pages captured", 0), true, "桥接的空结果同样再等");
  assert.equal(isStandbyIdleMiss("无法打开扫描仪", 0), false, "设备打不开不能当成还在等纸");
  assert.equal(isStandbyIdleMiss("扫描未产生任何页面", 2), false, "已经有页面的失败不能丢掉");
  assert.equal(isStandbyIdleMiss("扫描中途失败，已扫描的页面已保留", 0), false, "中途失败不能自动重开");

  // 一直待命：扫完一班后不离开面板，自动再开一轮；点「结束」才停。
  {
    const host = document.createElement("div");
    document.body.append(host);
    const standbyRoot = createRoot(host);
    const completed: string[] = [];
    const ended: string[] = [];
    const archived: string[] = [];
    const abandoned: string[] = [];
    await act(async () => {
      standbyRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, {
        cardId: card.id,
        onScansComplete: (sid: string) => { completed.push(sid); },
        onStandbyEnded: () => { ended.push("ended"); },
        onBatchArchived: (originCardId: string, sid: string, pageCount: number) => { archived.push(`${originCardId}/${sid}/${pageCount}`); },
        onScanSessionAbandoned: (originCardId: string, sid: string) => { abandoned.push(`${originCardId}/${sid}`); },
      })));
    });
    await settle();
    const standbySwitch = host.querySelector<HTMLButtonElement>("#scanner-standby");
    assert(standbySwitch, "扫描设置里有一直待命");
    await act(async () => { standbySwitch.click(); });
    const scansBefore = scans.length;
    await act(async () => {
      [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
    });
    await settle();
    assert.equal(scans.length, scansBefore + 1, "打开一直待命后仍由开始扫描启动第一轮");
    assert(host.textContent?.includes("结束"), "待命中提供结束，而不是只剩停止扫描");
    assert(![...host.querySelectorAll("button")].some(node => node.textContent?.trim() === "停止扫描"), "待命中的停止按钮改成结束");
    const firstSession = `scan-${scans.length}`;
    await act(async () => {
      streams.at(-1)?.emit({ type: "page_done", recordId: "standby-page", pageNum: 1, side: "front" });
      streams.at(-1)?.done();
    });
    await settle();
    assert.equal(completed.length, 0, "一直待命扫完一班后不跳走");
    assert.equal(scans.length, scansBefore + 2, "扫完一班后自动再开一轮等待");
    assert(archived.includes(`${card.id}/${firstSession}/1`), "上一班页面交给后处理");
    assert(host.textContent?.includes("放入答题卡就会开始"), "下一轮继续等着放卡");
    const waitingSession = `scan-${scans.length}`;
    const cancelsBeforeEnd = cancelRequests.length;
    await act(async () => {
      [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "结束")!.click();
    });
    await settle();
    assert(cancelRequests.slice(cancelsBeforeEnd).some(url => url.includes(waitingSession)), "结束要停掉还在等纸的扫描仪");
    assert.equal(ended.length, 1, "已经有扫完的批次时，结束回到后处理");
    await act(async () => { streams.at(-1)?.done(); });
    await settle();
    assert.equal(scans.length, scansBefore + 2, "结束后不再自动开扫");
    await act(async () => { standbyRoot.unmount(); });
    host.remove();
  }

  // 进纸器空等超时再开一轮；设备故障则停住，不能对着空进纸器反复启动。
  {
    const savedSettings = JSON.parse(localStorage.getItem("projectx-scanner-settings-v1") || "{}") as { standby?: boolean };
    savedSettings.standby = false;
    localStorage.setItem("projectx-scanner-settings-v1", JSON.stringify(savedSettings));
    const host = document.createElement("div");
    document.body.append(host);
    const idleRoot = createRoot(host);
    const abandoned: string[] = [];
    await act(async () => {
      idleRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, {
        cardId: card.id,
        onScanSessionAbandoned: (originCardId: string, sid: string) => { abandoned.push(`${originCardId}/${sid}`); },
      })));
    });
    await settle();
    await act(async () => { host.querySelector<HTMLButtonElement>("#scanner-standby")!.click(); });
    await act(async () => {
      [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
    });
    await settle();
    const idleSession = `scan-${scans.length}`;
    const scansAfterIdleStart = scans.length;
    await act(async () => { streams.at(-1)?.emit({ type: "error", message: "扫描未产生任何页面" }); });
    await settle();
    await settle();
    assert(abandoned.includes(`${card.id}/${idleSession}`), "空等会话不留在后处理里");
    assert.equal(scans.length, scansAfterIdleStart + 1, "空等超时后自动再等一轮");
    assert(!host.textContent?.includes("扫描未产生任何页面"), "空等不显示成扫描失败");
    await act(async () => { streams.at(-1)?.emit({ type: "error", message: "无法打开扫描仪" }); });
    await settle();
    assert.equal(scans.length, scansAfterIdleStart + 1, "设备打不开时不再自动重开");
    assert(host.textContent?.includes("无法打开扫描仪"), "设备故障要留在界面上");
    await act(async () => { idleRoot.unmount(); });
    host.remove();
  }

  // 重连只补到「已完成」、本地还是 0 页时，按服务端记录归档，不能当成空等撤掉。
  {
    const savedSettings = JSON.parse(localStorage.getItem("projectx-scanner-settings-v1") || "{}") as { standby?: boolean };
    savedSettings.standby = false;
    localStorage.setItem("projectx-scanner-settings-v1", JSON.stringify(savedSettings));
    const host = document.createElement("div");
    document.body.append(host);
    const replayRoot = createRoot(host);
    const archived: string[] = [];
    const abandoned: string[] = [];
    const previousRetained = retainedPageCount;
    const previousStatus = snapshotSessionStatus;
    retainedPageCount = 2;
    snapshotSessionStatus = "completed";
    await act(async () => {
      replayRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, {
        cardId: card.id,
        onBatchArchived: (originCardId: string, sid: string, pageCount: number) => { archived.push(`${originCardId}/${sid}/${pageCount}`); },
        onScanSessionAbandoned: (originCardId: string, sid: string) => { abandoned.push(`${originCardId}/${sid}`); },
      })));
    });
    await settle();
    await act(async () => { host.querySelector<HTMLButtonElement>("#scanner-standby")!.click(); });
    await act(async () => {
      [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
    });
    await settle();
    const replaySession = `scan-${scans.length}`;
    const scansBeforeReplay = scans.length;
    await act(async () => { streams.at(-1)?.done(); });
    await settle();
    await settle();
    assert(archived.includes(`${card.id}/${replaySession}/2`), "本地 0 页时按服务端已落页归档");
    assert(!abandoned.includes(`${card.id}/${replaySession}`), "服务端已有页面时不能撤掉这一班");
    assert.equal(scans.length, scansBeforeReplay + 1, "核对到已有页面后继续待命");
    retainedPageCount = previousRetained;
    snapshotSessionStatus = previousStatus;
    await act(async () => { replayRoot.unmount(); });
    host.remove();
  }

  // 「结束」发生在会话号返回之前：必须作废这一轮，不能让晚到的启动请求打开进纸器。
  {
    const savedSettings = JSON.parse(localStorage.getItem("projectx-scanner-settings-v1") || "{}") as { standby?: boolean };
    savedSettings.standby = true;
    localStorage.setItem("projectx-scanner-settings-v1", JSON.stringify(savedSettings));
    const host = document.createElement("div");
    document.body.append(host);
    const earlyRoot = createRoot(host);
    await act(async () => {
      earlyRoot.render(createElement(TooltipProvider, null, createElement(ScannerPanel, { cardId: card.id })));
    });
    await settle();
    holdNextCard = true;
    const scansBeforeEarly = scans.length;
    await act(async () => {
      [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
    });
    await settle();
    assert(releaseHeldCard, "结束前的版本请求应还在路上");
    await act(async () => {
      [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "结束")!.click();
    });
    await act(async () => { releaseHeldCard?.(); releaseHeldCard = null; });
    await settle();
    assert.equal(scans.length, scansBeforeEarly, "结束之后晚到的启动不能再打开扫描仪");
    assert(![...host.querySelectorAll("button")].some(node => node.textContent?.trim() === "结束"), "结束后不再停在扫描中");

    holdNextScan = true;
    cancelHttpStatus = 500;
    const { notify } = await import("../src/apps/answer-card/client/components/ui/v2/toaster");
    const stopWarnings: string[] = [];
    const originalNotifyError = notify.error;
    notify.error = ((message: unknown) => {
      stopWarnings.push(String(message));
      return "toast";
    }) as typeof notify.error;
    try {
      await act(async () => {
        [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "开始扫描")!.click();
      });
      await settle();
      assert(releaseHeldScan, "结束前的扫描请求应还在路上");
      await act(async () => {
        [...host.querySelectorAll("button")].find(node => node.textContent?.trim() === "结束")!.click();
      });
      const lateSession = `scan-${scans.length}`;
      await act(async () => { releaseHeldScan?.(); releaseHeldScan = null; });
      await settle();
      assert(cancelRequests.some(url => url.includes(lateSession)), "会话号晚到后仍要取消已经启动的扫描");
      assert.equal(stopWarnings.length, 1, "取消接口失败时要提示扫描仪可能还在走纸");
      assert.match(stopWarnings[0] ?? "", /未能确认扫描仪已停止/);
    } finally {
      notify.error = originalNotifyError;
      cancelHttpStatus = 200;
    }
    await act(async () => { earlyRoot.unmount(); });
    host.remove();
  }

  console.log("PASS scanner panel React/SSE: session metadata; partial view/correction/save; terminal replay and reconnect hydrate persisted pages; hydration retry, zero-page and next-session recovery; continue-scan; leave-mid-scan; leave-before-start; standby");
} finally {
  releaseCard();
  if (panelMounted) await act(async () => { root.unmount(); });
  serverStatus.stop();
  scannerUploadManager.startUpload = startUpload;
  scannerUploadManager.assignLocalSessionExamId = assignExam;
  dom.window.close();
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
}
