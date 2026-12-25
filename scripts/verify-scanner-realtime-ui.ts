/**
 * #390 + #392 前端真实组件行为验证（JSDOM + React）：
 * 1. CardSelectPage 默认进入「单场考试」视图：已绑卡考试点击透传 examId/examName/participantCount 与来源；
 *    未绑卡考试标注「未绑定答题卡」且按钮禁用；切换「大考」展开成员后点击同样透传 examId 与来源。
 * 2. ScannerPanel 接收显式 examId/examName/participantCount 与来源后：
 *    - 远端来源考试绝不向本机 /api/scanner/scan 传递 examId（改为后台上传携带 remoteExamId + remoteExamServerUrl）
 *    - 收到 page_done 后立刻渲染右侧实时缩略图（/api/scanner/scan-image/:id?thumb=1）
 *    - 收到 ocr_page_done 后左侧表格实时显示考号、客观题摘要、得分和状态徽章
 *    - 收到 done 后仍停留在当前监控视图，展示「进入后处理」与「继续扫描」
 */
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { createDefaultCard } from "../src/shared/defaultCard";
import type { SelectedScanTarget } from "../src/apps/answer-card/client/components/CardSelectPage";
import type { StartUploadInput } from "../src/apps/answer-card/client/lib/scannerUploadManager";

const dom = new JSDOM('<div id="root"></div>', { url: "https://scanner.test" });
const globals = new Map<string, PropertyDescriptor | undefined>();
function install(name: string, value: unknown) {
  globals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
  Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
}
for (const name of [
  "window", "document", "navigator", "localStorage", "HTMLElement", "HTMLFormElement",
  "HTMLInputElement", "HTMLSelectElement", "HTMLButtonElement", "DocumentFragment",
  "Element", "Node", "NodeFilter", "Event", "CustomEvent", "MutationObserver", "getComputedStyle",
]) {
  install(name, name === "window" ? dom.window : (dom.window as unknown as Record<string, unknown>)[name]);
}
install("IS_REACT_ACT_ENVIRONMENT", true);
install("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
dom.window.matchMedia = (() => ({
  matches: false,
  addEventListener() {},
  removeEventListener() {},
  addListener() {},
  removeListener() {},
})) as unknown as typeof dom.window.matchMedia;

localStorage.setItem("projectx_scanner_mode", "remote");
localStorage.setItem("projectx_server_url", "https://remote.test");

const streams: FakeEventSource[] = [];
class FakeEventSource {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(_url: string) { streams.push(this); }
  close() { this.closed = true; }
  open() { this.onopen?.(); }
  emit(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
}
install("EventSource", FakeEventSource);

const card = createDefaultCard("card-realtime-ui");
const scanBodies: Array<Record<string, unknown>> = [];
const uploads: StartUploadInput[] = [];
const requestLog: Array<{ method: string; url: string; headers?: Record<string, string>; body?: string }> = [];
let multiSheetSnapshotMode = false;
let failRemoteGroup = false;
let correctedSnapshot = false;

install("fetch", async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  const hdrs: Record<string, string> = {};
  if (init?.headers) {
    new Headers(init.headers).forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
  }
  requestLog.push({
    method: (init?.method ?? "GET").toUpperCase(),
    url,
    headers: hdrs,
    body: typeof init?.body === "string" ? init.body : undefined,
  });
  if (url.includes("/api/app/health")) {
    return Response.json({ ok: true, capabilities: { scannerClientApi: true } });
  }
  if (url.includes("/api/scanner/upload/sessions") && url.includes("server-a.test") && (init?.method ?? "GET").toUpperCase() === "POST") {
    return Response.json({ sessionId: "remote-a-sess-1", uploadTokens: ["tok-1"] }, { status: 201 });
  }
  if (url.includes("/api/scanner/sync/exams") || url.includes("/api/exams")) {
    return Response.json([
      {
        id: 42,
        name: "高一上期中数学",
        subject: "数学",
        card_id: card.id,
        card_title: "高一数学答题卡",
        grade_id: 1,
        grade_name: "高一",
        status: "grading",
        participant_count: 48,
        graded_count: 12,
        exam_date: "2026-11-10",
      },
      {
        id: 43,
        name: "高一物理待绑卡考试",
        subject: "物理",
        card_id: null,
        card_title: null,
        grade_id: 1,
        grade_name: "高一",
        status: "active",
        participant_count: 48,
        graded_count: 0,
      },
    ]);
  }
  if (failRemoteGroup && url.includes("/api/scanner/sync/exam-groups/9")) {
    return Response.json({ message: "offline" }, { status: 503 });
  }
  if (url.includes("/api/scanner/sync/exam-groups/9") || url.includes("/api/exam-groups/9")) {
    return Response.json({
      id: 9,
      name: "高一期中联考",
      members: [
        { examId: 42, examName: "高一上期中数学", subject: "数学", cardId: card.id, cardTitle: "高一数学答题卡", participantCount: 48, gradedCount: 12 },
      ],
    });
  }
  if (url.includes("/api/scanner/sync/exam-groups") || url.includes("/api/exam-groups")) {
    return Response.json([{ id: 9, name: "高一期中联考", tag: "期中", member_count: 1 }]);
  }
  if (url.includes("/classes/grades")) return Response.json([{ id: 1, name: "高一" }]);
  if (url.includes("/api/scanner/sync/cards") || url.includes("/api/cards?limit=")) {
    return Response.json([{ id: card.id, title: "高一数学答题卡", subjectLabel: "数学" }]);
  }
  if (url.includes(`/api/cards/${card.id}`)) return Response.json(card);
  if (url.endsWith("/api/scanner/sources")) return Response.json({ status: "ok", sources: [{ name: "Kodak i3000" }] });
  if (url.endsWith("/api/scanner/scan")) {
    scanBodies.push(JSON.parse(String(init?.body)));
    return Response.json({ sessionId: "sess-live-1" });
  }
  if (url.includes("/api/scanner/session/sess-live-1/results") || url.endsWith("/sess-live-1/validate")) {
    return Response.json({
      results: [
        {
          groupId: "0",
          studentId: "2026001",
          pageCount: 1,
          needsReviewCount: 0,
          totalScore: 10,
          maxScore: 10,
          objectiveScore: 10,
          objectiveMaxScore: 10,
          subjectiveScore: 0,
          subjectiveMaxScore: 0,
          saved: false,
          pages: [{ recordId: "rec-live-1", pageNum: 1, layoutPage: 1, side: "front", objectiveScore: 10, subjectiveScore: 0, totalScore: 10, totalMaxScore: 10 }],
        },
      ],
      failures: [],
      reviewCards: [],
    });
  }
  if (url.endsWith("/api/scanner/scan/sess-live-1")) {
    if (correctedSnapshot) return Response.json({
      session: { status: "completed" }, records: [{ id: "rec-live-1", pageNum: 1, side: "front",
        studentId: "2026001", ocrStatus: "review", objectiveAnswers: [{ q: 1, a: "B" }, { q: 2, a: "D" }] }],
    });
    if (multiSheetSnapshotMode) {
      return Response.json({
        session: { status: "scanning" },
        examId: null,
        totalLayoutPages: 4,
        sheetsPerStudent: 2,
        records: [
          { id: "ms-1f", pageNum: 1, side: "front", layoutPage: 1, groupIndex: 0, sheetsPerStudent: 2, studentId: "2026099", studentConf: 0.9, ocrStatus: "done", totalScore: 25, maxScore: 25, objectiveAnswers: [{ q: 1, a: "A" }] },
          { id: "ms-1b", pageNum: 1, side: "back", layoutPage: 2, groupIndex: 0, sheetsPerStudent: 2, studentId: "2026099", studentConf: 0.9, ocrStatus: "done", totalScore: 25, maxScore: 25, objectiveAnswers: [{ q: 2, a: "B" }] },
          { id: "ms-2f", pageNum: 2, side: "front", layoutPage: 3, groupIndex: 0, sheetsPerStudent: 2, studentId: "2026099", studentConf: 0.9, ocrStatus: "done", totalScore: 25, maxScore: 25, objectiveAnswers: [{ q: 3, a: "C" }] },
          { id: "ms-2b", pageNum: 2, side: "back", layoutPage: 4, groupIndex: 0, sheetsPerStudent: 2, studentId: "2026099", studentConf: 0.9, ocrStatus: "done", totalScore: 25, maxScore: 25, objectiveAnswers: [{ q: 4, a: "D" }] },
        ],
        workerActive: true,
      });
    }
    return Response.json({ session: { status: "completed" }, examId: 42, records: [], workerActive: false });
  }
  if (url.includes("/cancel")) return Response.json({ ok: true });
  return Response.json({});
});

const { createRoot } = await import("react-dom/client");
const { CardSelectPage } = await import("../src/apps/answer-card/client/components/CardSelectPage");
const { ScannerPanel } = await import("../src/apps/answer-card/client/components/ScannerPanel");
const { TooltipProvider } = await import("../src/apps/answer-card/client/components/ui/v2");
const { scannerUploadManager } = await import("../src/apps/answer-card/client/lib/scannerUploadManager");
const { serverStatus } = await import("../src/apps/answer-card/client/lib/remoteServerStatus");

const origStartUpload = scannerUploadManager.startUpload.bind(scannerUploadManager);
scannerUploadManager.startUpload = ((input: StartUploadInput) => {
  uploads.push(input);
  return `job-${uploads.length}`;
}) as typeof scannerUploadManager.startUpload;

const root = createRoot(document.getElementById("root")!);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });

try {
  // ── 1. CardSelectPage：默认考试入口 + 未绑卡阻断 + 大考透传 examId ──
  const selections: Array<{ cardId: string; target?: SelectedScanTarget }> = [];
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(CardSelectPage, {
      onSelectCard: (cardId, target) => selections.push({ cardId, target }),
    })));
  });
  await settle();

  assert.ok(document.body.textContent?.includes("高一上期中数学"), "默认应展示单场考试列表");
  assert.ok(document.body.textContent?.includes("高一物理待绑卡考试"), "应展示未绑卡考试");
  assert.ok(document.body.textContent?.includes("未绑定答题卡"), "未绑卡考试应标注未绑定答题卡");

  const unboundBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "未绑定");
  assert.ok(unboundBtn && unboundBtn.disabled, "未绑卡考试的进入按钮必须禁用");

  const enterBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "进入扫描");
  assert.ok(enterBtn && !enterBtn.disabled, "已绑卡考试提供进入扫描按钮");
  await act(async () => { enterBtn.click(); });
  assert.equal(selections.length, 1);
  assert.equal(selections[0].cardId, card.id);
  assert.equal(selections[0].target?.examId, 42);
  assert.equal(selections[0].target?.examSource, "remote");
  assert.equal(selections[0].target?.examServerUrl, "https://remote.test");
  assert.equal(selections[0].target?.examName, "高一上期中数学");
  assert.equal(selections[0].target?.participantCount, 48);

  // 切到大考 Tab 并展开成员
  const groupTab = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "大考");
  assert.ok(groupTab, "存在大考切换 Tab");
  await act(async () => { groupTab.click(); });
  await settle();
  const expandBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "展开");
  assert.ok(expandBtn, "大考组可展开");
  await act(async () => { expandBtn.click(); });
  await settle();
  const memberRow = [...document.querySelectorAll('[role="button"]')].find((el) => el.textContent?.includes("高一上期中数学"));
  assert.ok(memberRow, "展开后显示大考成员考试");
  await act(async () => { (memberRow as HTMLElement).click(); });
  assert.equal(selections.length, 2);
  assert.equal(selections[1].target?.examId, 42);
  assert.equal(selections[1].target?.examSource, "remote");
  assert.equal(selections[1].target?.examServerUrl, "https://remote.test");
  const collapse = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "收起")!;
  await act(async () => collapse.click());
  failRemoteGroup = true;
  await act(async () => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "展开")!.click());
  await settle();
  assert.ok(document.body.textContent?.includes("大考成员加载失败"));
  assert.ok(!document.body.textContent?.includes("高一上期中数学"), "远端详情失败不能混入同号本机组");
  failRemoteGroup = false;
  console.log("PASS [UI 1/6] CardSelectPage defaults to exams, blocks unbound exams, and threads examId + origin from single/group views");

  // ── 2. ScannerPanel：远端来源隔离（含切回本地存储不串本机考试）+ 实时缩略图 + 实时识别表格 + 完成后停留监控页 ──
  let completedCalls = 0;
  let openPostprocessCalls = 0;
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(ScannerPanel, {
      cardId: card.id,
      examId: 42,
      examSource: "remote",
      examServerUrl: "https://remote.test",
      examName: "高一上期中数学",
      participantCount: 48,
      postprocessBatchCount: 1,
      onScansComplete: () => { completedCalls += 1; },
      onOpenPostprocess: () => { openPostprocessCalls += 1; },
    })));
  });
  await settle();

  const startBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "开始扫描");
  assert.ok(startBtn, "存在开始扫描按钮");
  await act(async () => { startBtn.click(); });
  await settle();

  assert.equal(scanBodies.length, 1);
  // 审查 P1-1：远端来源考试绝不向本机 /api/scanner/scan 传递 examId（改由后台上传接口携带 remoteExamId=42 + remoteExamServerUrl）
  assert.equal(scanBodies[0].examId, undefined, "远端来源考试不得把远端 examId 传给本机 /api/scanner/scan");
  assert.equal(streams.length, 1);

  // 模拟流式 page_done：扫描过程中立刻出缩略图与识别中行
  await act(async () => {
    streams[0].emit({
      sessionId: "sess-live-1",
      type: "page_done",
      recordId: "rec-live-1",
      pageNum: 1,
      side: "front",
      width: 2480,
      height: 3508,
      dpiX: 300,
    });
  });
  const thumbImg = document.querySelector<HTMLImageElement>('img[src*="/api/scanner/scan-image/rec-live-1?thumb=1"]');
  assert.ok(thumbImg, "收到 page_done 后必须立即渲染右侧实时缩略图");
  assert.ok(document.body.textContent?.includes("应考 48"), "顶部实时统计栏应显示应考人数");
  assert.ok(document.body.textContent?.includes("识别中"), "未完成识别时左侧表格应显示识别中");

  // 模拟流式 ocr_page_done：扫描尚未结束就更新考号、客观题与得分
  await act(async () => {
    streams[0].emit({
      sessionId: "sess-live-1",
      type: "ocr_page_done",
      recordId: "rec-live-1",
      pageNum: 1,
      side: "front",
      studentId: "2026001",
      studentConf: 0.9,
      ocrStatus: "done",
      objectiveAnswers: [{ q: 1, a: "A" }, { q: 2, a: "C" }],
      totalScore: 10,
      maxScore: 10,
      needsReviewCount: 0,
    });
  });
  assert.ok(document.body.textContent?.includes("2026001"), "收到 ocr_page_done 后左侧表格实时显示考号");
  assert.ok(document.body.textContent?.includes("1:A 2:C"), "实时表格/预览区应展示客观题识别摘要");
  assert.ok(document.body.textContent?.includes("10 / 10 分"), "实时表格应展示当前得分");

  // 模拟 done：停留当前监控视图，展示「进入后处理」与「继续扫描」，且上传队列携带 remoteExamId=42 + remoteExamServerUrl
  await act(async () => {
    streams[0].emit({ sessionId: "sess-live-1", type: "done", message: "扫描完成" });
  });
  await settle();
  assert.equal(completedCalls, 1);
  assert.equal(uploads.length, 1, "远端模式下成功卷自动进入后台上传队列");
  assert.equal(uploads[0].remoteExamId, 42, "远端来源考试上传任务必须携带权威 remoteExamId=42");
  assert.equal(uploads[0].remoteExamServerUrl, "https://remote.test", "远端来源考试上传任务必须绑定服务器地址");
  const postprocessBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("进入后处理"));
  assert.ok(postprocessBtn, "扫描完成后提供显式进入后处理入口");
  await act(async () => { postprocessBtn.click(); });
  assert.equal(openPostprocessCalls, 1);
  assert.ok(
    document.querySelector('img[src*="/api/scanner/scan-image/rec-live-1?thumb=1"]'),
    "扫描完成后仍保留右侧实时图像预览"
  );
  correctedSnapshot = true;
  const refresh = [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "刷新汇总")!;
  await act(async () => refresh.click());
  await settle();
  assert.ok(document.body.textContent?.includes("1:B 2:D"), "刷新时更新已有实时页的答案");
  assert.ok(!document.body.textContent?.includes("1:A 2:C"));
  correctedSnapshot = false;
  console.log("PASS [UI 2/6] ScannerPanel remote-origin exam binding, live thumbnails, real-time OCR table, and done-state monitor");

  // ── 3. 审查 P1-1：本机回退来源的考试即使后续处于远端上传模式，也不得把本机 examId 当 remoteExamId 发给远端 ──
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(ScannerPanel, {
      key: "local-origin-panel",
      cardId: card.id,
      examId: 42,
      examSource: "local",
      examServerUrl: "",
      examName: "本机考试42",
    })));
  });
  await settle();
  const startLocalBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "开始扫描");
  assert.ok(startLocalBtn, "本机来源面板存在开始扫描按钮");
  await act(async () => { startLocalBtn.click(); });
  await settle();
  assert.equal(scanBodies.at(-1)?.examId, 42, "本机来源考试允许把 examId=42 传给本机 /api/scanner/scan");
  await act(async () => {
    streams.at(-1)!.emit({ sessionId: "sess-live-1", type: "done", message: "扫描完成" });
  });
  await settle();
  assert.equal(uploads.length, 1, "本机考试不能创建让远端按卡猜考试的上传任务");
  assert.ok(requestLog.some(r => r.url.endsWith("/sess-live-1/validate") && r.method === "POST"));

  const { fetchCardDetailSynced } = await import("../src/apps/answer-card/client/lib/scannerSync");
  const beforeLocalCard = requestLog.length;
  const localDetail = await fetchCardDetailSynced(card.id, true);
  assert.equal(localDetail.source, "local");
  assert.deepEqual(requestLog.slice(beforeLocalCard).map(r => r.url), [`/api/cards/${card.id}`]);

  // 审查 P1-1 + P2-9：同卡不同考试、同号不同来源/不同服务器的后处理恢复槽位互相隔离
  const { readPostprocessSessions, writePostprocessSessions } = await import("../src/apps/answer-card/client/lib/postprocessResume");
  writePostprocessSessions(card.id, [{ sessionId: "sess-remote-a", pageCount: 3 }], 7, 42, "remote", "https://a.test");
  writePostprocessSessions(card.id, [{ sessionId: "sess-remote-b", pageCount: 4 }], 7, 42, "remote", "https://b.test");
  writePostprocessSessions(card.id, [{ sessionId: "sess-local-42", pageCount: 5 }], 7, 42, "local");
  assert.deepEqual(readPostprocessSessions(card.id, 7, 42, "remote", "https://a.test"), [{ sessionId: "sess-remote-a", pageCount: 3 }]);
  assert.deepEqual(readPostprocessSessions(card.id, 7, 42, "remote", "https://b.test"), [{ sessionId: "sess-remote-b", pageCount: 4 }]);
  assert.deepEqual(readPostprocessSessions(card.id, 7, 42, "local"), [{ sessionId: "sess-local-42", pageCount: 5 }]);
  assert.deepEqual(readPostprocessSessions(card.id, 7, null), []);

  console.log("PASS [UI 3/6] Local vs remote exam origin isolation on scan/upload and postprocess resume slots");

  // ── 4. 密钥按服隔离（含旧版升级切服、同域不同路径）、非法参数拒绝、切服暂停与切回恢复 ──
  const { storeApiKey, getStoredApiKey, isResolvedUrlMatchingServerBase, remoteScannerFetch } = await import("../src/apps/answer-card/client/auth/api");

  // P1-1：原地址为空时遗留的无主旧密钥，首次配置新服务器绝不能被自动认领
  const { writeServerUrl } = await import("../src/apps/answer-card/client/lib/scannerMode");
  localStorage.removeItem("projectx_api_keys_by_server");
  localStorage.removeItem("projectx_api_key_server");
  localStorage.removeItem("projectx_server_url");
  localStorage.setItem("projectx_api_key", "orphan-old-key");
  writeServerUrl("https://orphan-b.test");
  assert.equal(getStoredApiKey("https://orphan-b.test"), null, "原地址为空时无主旧密钥绝不能被首次配置的新服务器认领");

  // P1-1 + P2-2：旧版单槽升级切服不泄露给 B，且保存 B 密钥后切回 A 仍保留原 A 密钥
  localStorage.removeItem("projectx_api_keys_by_server");
  localStorage.removeItem("projectx_api_key_server");
  localStorage.setItem("projectx_server_url", "https://legacy-a.test");
  localStorage.setItem("projectx_api_key", "legacy-A");
  assert.equal(getStoredApiKey("https://legacy-b.test"), null, "旧版无归属密钥绝不能被目标服务器 B 读出");
  assert.equal(getStoredApiKey("https://legacy-a.test"), "legacy-A", "旧版无归属密钥仅允许原配置服务器 A 读出");
  writeServerUrl("https://legacy-b.test");
  assert.equal(getStoredApiKey("https://legacy-b.test"), null, "经 writeServerUrl 切服到 B 后不得读到旧服 A 的密钥");
  storeApiKey("new-B", "https://legacy-b.test");
  assert.equal(getStoredApiKey("https://legacy-b.test"), "new-B", "B 服保存新密钥后应读回 new-B");
  assert.equal(getStoredApiKey("https://legacy-a.test"), "legacy-A", "保存 B 服密钥后原 A 服旧密钥不得丢失");
  // Helium P1-1：清空服务器地址后调用 getStoredApiKey() / getStoredApiKey("") 绝不能回退读出已归属其他服务器的密钥
  writeServerUrl("");
  assert.equal(getStoredApiKey(), null, "清空服务器地址后 getStoredApiKey() 不得泄露已归属其他服务器的密钥");
  assert.equal(getStoredApiKey(""), null, "显式传入空地址时 getStoredApiKey('') 不得泄露已归属其他服务器的密钥");

  // Helium P2-2：前缀本身含 `/api/` 时访问非 `/api/` 子路径应合法，而根路径基址访问 `/api/school-b/api/...` 必须拒绝
  assert.equal(
    isResolvedUrlMatchingServerBase("https://multi-path.test/api/school-b/health", "https://multi-path.test/api/school-b"),
    true,
    "前缀含 /api/ 的服务器访问自身非 /api/ 子路径必须放行"
  );
  assert.equal(
    isResolvedUrlMatchingServerBase("https://multi-path.test/api/school-b/api/scanner/sync/exams", "https://multi-path.test"),
    false,
    "根路径基址绝不能匹配到子路径部署 /api/school-b/api/..."
  );

  // P1-2：同一域名不同路径前缀（含前缀本身包含 `/api/`）密钥严格隔离，且 serverBase 与目标 URL 不一致直接拒绝
  storeApiKey("root-key", "https://multi-path.test");
  const reqIdxBeforePath = requestLog.length;
  await remoteScannerFetch("https://multi-path.test/school-b/api/scanner/sync/exams", undefined, {
    serverBase: "https://multi-path.test/school-b",
  });
  await remoteScannerFetch("https://multi-path.test/school-b/api/scanner/sync/exams");
  await remoteScannerFetch("https://multi-path.test/api/school-b/api/scanner/sync/exams");
  await remoteScannerFetch("https://multi-path.test/api/scanner/sync/exams");
  const pathReqs = requestLog.slice(reqIdxBeforePath);
  assert.equal(pathReqs[0]?.headers?.["x-api-key"], undefined, "带 serverBase 请求同域子路径 /school-b 时不得串发根路径密钥");
  assert.equal(pathReqs[1]?.headers?.["x-api-key"], undefined, "未传 serverBase 直接请求同域子路径 /school-b 时也不得串发根路径密钥");
  assert.equal(pathReqs[2]?.headers?.["x-api-key"], undefined, "前缀含 /api/ 的同域子路径 /api/school-b 不得串发根路径密钥");
  assert.equal(pathReqs[3]?.headers?.["x-api-key"], "root-key", "请求根路径自身应携带对应 root-key");
  await assert.rejects(
    () => remoteScannerFetch("https://other-host.test/api/scanner/sync/exams", undefined, { serverBase: "https://multi-path.test" }),
    /不一致/,
    "serverBase 与实际请求目标不一致时必须直接拒绝，绝不跨服发密钥"
  );
  await assert.rejects(
    () => remoteScannerFetch("https://multi-path.test/school-b/api/scanner/sync/exams", undefined, { serverBase: "https://multi-path.test" }),
    /不一致/,
    "serverBase 指向根路径但请求落在子路径 /school-b 时必须拒绝"
  );

  storeApiKey("key-for-A", "https://server-a.test");
  storeApiKey("key-for-B", "https://server-b.test");
  assert.equal(getStoredApiKey("https://server-a.test"), "key-for-A", "服务器 A 必须读回专属密钥 Key-A");
  assert.equal(getStoredApiKey("https://server-b.test"), "key-for-B", "服务器 B 必须读回专属密钥 Key-B");
  assert.equal(getStoredApiKey("https://server-c.test"), null, "未配置密钥的服务器 C 绝不能复用 A/B 的密钥");

  scannerUploadManager.startUpload = origStartUpload;
  // P2-1：非法的显式 remoteExamId 必须直接拒绝，绝不退化为无考试 ID 上传
  assert.throws(
    () => scannerUploadManager.startUpload({
      kind: "scan",
      cardId: card.id,
      cardVersion: "v1-test-fingerprint",
      name: "非法远端考试参数",
      remoteExamId: 1.5,
      remoteExamServerUrl: "https://server-a.test",
      pages: [{ pageNum: 1, side: "front", getBlob: async () => new Blob(["jpg"]) }],
    }),
    /非法的远端考试参数/,
    "非法显式 remoteExamId 必须被直接拒绝"
  );

  localStorage.setItem("projectx_server_url", "https://server-b.test");
  const reqCountBeforeCrossServer = requestLog.length;
  let crossServerJobId = "";
  await act(async () => {
    crossServerJobId = scannerUploadManager.startUpload({
      kind: "scan",
      cardId: card.id,
      cardVersion: "v1-test-fingerprint",
      name: "跨服拦截测试",
      remoteExamId: 42,
      remoteExamServerUrl: "https://server-a.test",
      pages: [{ pageNum: 1, side: "front", getBlob: async () => new Blob(["jpg"]) }],
    });
  });
  await settle();
  const crossServerJob = scannerUploadManager.getState().jobs.find((j) => j.id === crossServerJobId);
  assert.ok(crossServerJob, "跨服上传任务应被创建并进入队列");
  assert.equal(crossServerJob.status, "paused", `切换服务器后显式远端考试任务必须转入 paused（实际 ${crossServerJob.status}）`);
  assert.ok(crossServerJob.message.includes("https://server-a.test"), "暂停提示应指明原考试所属服务器");
  const sentToServerB = requestLog.slice(reqCountBeforeCrossServer).some((r) => r.url.includes("server-b.test"));
  assert.equal(sentToServerB, false, "切服后绝不允许向新服务器 B 发送上传会话请求");

  // 切回原服务器 A 并刷新探活、通知恢复：必须向 A 发出建会话请求，且携带 Key-A 与 examId=42
  localStorage.setItem("projectx_server_url", "https://server-a.test");
  await act(async () => {
    serverStatus.refresh();
  });
  await settle();
  await act(async () => {
    scannerUploadManager.notifyNetworkChanged();
  });
  await settle();
  const resumedReqToA = requestLog
    .slice(reqCountBeforeCrossServer)
    .find((r) => r.method === "POST" && r.url.includes("server-a.test/api/scanner/upload/sessions"));
  assert.ok(resumedReqToA, "切回原服务器 A 后暂停任务必须恢复并向 A 创建上传会话");
  assert.equal(resumedReqToA.headers?.["x-api-key"], "key-for-A", "恢复上传到 A 时必须携带 A 的专属密钥而非 B 的密钥");
  assert.equal(JSON.parse(resumedReqToA.body || "{}").examId, 42, "恢复上传到 A 时必须携带原显式 examId=42");
  await act(async () => {
    scannerUploadManager.cancelJob(crossServerJobId);
    scannerUploadManager.dismissJob(crossServerJobId);
  });
  localStorage.setItem("projectx_server_url", "https://remote.test");
  scannerUploadManager.startUpload = ((input: StartUploadInput) => {
    uploads.push(input);
    return `job-${uploads.length}`;
  }) as typeof scannerUploadManager.startUpload;
  console.log("PASS [UI 4/6] Legacy upgrade & path-prefix API key isolation, invalid remoteExamId rejection, cross-server pause, and resume to Server A");

  // ── 5. 远端考试切本地存储仅 previewOnly 且禁本机入库；首次 onopen 补齐 4 页按 1 份汇总 ──
  localStorage.setItem("projectx_scanner_mode", "local");
  multiSheetSnapshotMode = true;
  const reqIdxBeforeLocalRemote = requestLog.length;
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(ScannerPanel, {
      key: "remote-exam-local-mode-panel",
      cardId: card.id,
      examId: 42,
      examSource: "remote",
      examServerUrl: "https://remote.test",
      examName: "远端数学考试",
    })));
  });
  await settle();
  const startBtn5 = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "开始扫描");
  assert.ok(startBtn5);
  await act(async () => { startBtn5.click(); });
  await settle();
  // P2-6：模拟首次 SSE 连接建立（onopen），不发任何 page_done 事件，验证主动拉快照并按 1 份 4 页聚合（P2-5）
  await act(async () => { streams.at(-1)!.open(); });
  await settle();
  assert.ok(document.body.textContent?.includes("已扫 1 份"), "4 页 2 张纸的一名学生顶部统计必须显示已扫 1 份");
  assert.ok(document.body.textContent?.includes("1 份 · 4 页"), "左侧实时表头必须统一显示 1 份 · 4 页");
  assert.ok(document.body.textContent?.includes("第 1 份图像"), "右侧实时预览标题必须为第 1 份图像");
  assert.ok(document.body.textContent?.includes("100 / 100 分"), "4 页合并后的实时得分应汇总为 100 / 100 分");

  // P1-2：完成汇总时绝不调用本机 /validate，且不渲染本机「保存成功部分」按钮
  await act(async () => { streams.at(-1)!.emit({ sessionId: "sess-live-1", type: "done", message: "扫描完成" }); });
  await settle();
  const recentReqs = requestLog.slice(reqIdxBeforeLocalRemote);
  assert.equal(
    recentReqs.some((r) => r.url.includes("/validate")),
    false,
    "选中远端考试时即使存储模式为本地，也绝不能调用 /validate 推断或改写本机考试"
  );
  assert.ok(
    recentReqs.some((r) => r.url.includes("/results?previewOnly=1")),
    "选中远端考试在本地存储模式下必须走只读 previewOnly=1"
  );
  assert.equal(
    [...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "保存成功部分"),
    false,
    "选中远端考试且处于本地存储时不得显示写入本机考试的保存按钮"
  );
  console.log("PASS [UI 5/6] Remote exam in local mode enforces previewOnly without /validate, and initial onopen hydrates 4-page multi-sheet paper as 1 paper (100/100)");

  // ── 6. P2-5 + P2-8：重卡预览分支（远端考试本地暂存）不调 /discard，ScannerConflictCards previewOnly 隐藏本机保存/作废并传 previewOnly:true ──
  const { ScannerConflictCards } = await import("../src/apps/answer-card/client/components/ScannerConflictCards");
  const { PostprocessQueueView } = await import("../src/apps/answer-card/client/components/scanner-postprocess/PostprocessQueueView");
  const { localChannel } = await import("../src/apps/answer-card/client/components/scanner-postprocess/postprocessChannel");
  const conflictRequests: Array<{ url: string; body: string }> = [];
  const conflictCards = [
    {
      sessionId: "sess-dup-1",
      groupId: "0",
      studentId: "2026001",
      previouslySaved: false,
      totalScore: 90,
      pages: [{ recordId: "r-dup-1", pageNum: 1, side: "front" as const }],
    },
    {
      sessionId: "sess-dup-1",
      groupId: "1",
      studentId: "2026001",
      previouslySaved: false,
      totalScore: 90,
      pages: [{ recordId: "r-dup-2", pageNum: 2, side: "front" as const }],
    },
  ];
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(ScannerConflictCards, {
      cards: conflictCards,
      previewOnly: true,
      request: async (url, init) => {
        conflictRequests.push({ url, body: typeof init?.body === "string" ? init.body : "" });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } });
      },
      onChanged: async () => {},
    })));
  });
  await settle();
  assert.equal([...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "作废此卷"), false, "previewOnly 冲突卡不得渲染本机作废按钮");
  assert.equal([...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "保存此卷"), false, "previewOnly 冲突卡不得渲染本机保存按钮");
  const idInput = document.querySelector<HTMLInputElement>('input[aria-label="原卷 sess-dup-1/0 订正学号"]');
  assert.ok(idInput);
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    setter.call(idInput, "2026009");
    idInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    idInput.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  const fixBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "订正此卷");
  assert.ok(fixBtn);
  await act(async () => { fixBtn.click(); });
  await settle();
  const retryCall = conflictRequests.find((r) => r.url.includes("/retry"));
  assert.ok(retryCall, "点击订正此卷应发出 /retry 请求");
  assert.deepEqual(JSON.parse(retryCall.body), { groupId: "0", studentId: "2026009", previewOnly: true });

  // DuplicatePanel 在本地暂存 + forcePreviewOnly=true（远端考试本地暂存）时走 onPreviewDiscard，不调本机 /discard
  const previewDiscarded: Array<[string, string]> = [];
  const discardApiCalls: string[] = [];
  const baseChannel = localChannel();
  const testChannel = {
    ...baseChannel,
    request: async (url: string, init?: RequestInit) => {
      if (url.includes("/discard")) discardApiCalls.push(url);
      return baseChannel.request(url, init);
    },
  };
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(PostprocessQueueView, {
      queue: [{
        id: "dup:sess-dup-1:0",
        kind: "duplicate",
        sessionId: "sess-dup-1",
        groupId: "0",
        label: "2026001 重卡",
        conflicts: conflictCards,
      }],
      channel: testChannel,
      forcePreviewOnly: true,
      examIdForSession: () => null,
      scans: [],
      layoutPageCountFor: () => 1,
      focus: null,
      onCurrentChange: () => {},
      onResolved: async () => {},
      onPreviewDiscard: (sid, gid) => { previewDiscarded.push([sid, gid]); },
      onDelete: async () => {},
      onJumpToCorrection: () => {},
    })));
  });
  await settle();
  const keepBtn = [...document.querySelectorAll("button")].find((b) => b.textContent?.includes("保留这份"));
  assert.ok(keepBtn, "重卡面板应渲染保留这份按钮");
  await act(async () => { keepBtn.click(); });
  await settle();
  assert.equal(discardApiCalls.length, 0, "远端考试本地暂存重卡保留一份绝不能调用本机 /discard");
  assert.deepEqual(previewDiscarded, [["sess-dup-1", "1"]], "远端考试本地暂存重卡应通过 onPreviewDiscard 标记另一份不上传");
  // P2-1：远端模式下即使服务器地址被清空，retryPreviewBody 仍返回 previewOnly:true，不得回退本机 validate
  const { retryPreviewBody } = await import("../src/apps/answer-card/client/components/scanner-postprocess/PostprocessQueueView");
  localStorage.setItem("projectx_scanner_mode", "remote");
  localStorage.setItem("projectx_server_url", "");
  assert.deepEqual(retryPreviewBody(false), { previewOnly: true }, "远端模式地址为空时重识别仍必须保持 previewOnly");
  // legacy 历史卷在 previewOnly 模式下同样隐藏「订正此卷」，避免误触发 /legacy/:examId/:groupId/correct
  await act(async () => {
    root.render(createElement(TooltipProvider, null, createElement(ScannerConflictCards, {
      cards: [{
        sessionId: "legacy:10",
        groupId: "0",
        studentId: "2026001",
        previouslySaved: true,
        totalScore: 95,
        pages: [{ recordId: "r-leg-1", pageNum: 1, side: "front" as const }],
      }],
      previewOnly: true,
      request: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      onChanged: async () => {},
    })));
  });
  await settle();
  assert.equal([...document.querySelectorAll("button")].some((b) => b.textContent?.trim() === "订正此卷"), false, "previewOnly 模式下 legacy 冲突卡不得渲染订正此卷按钮");
  localStorage.setItem("projectx_server_url", "https://remote.test");
  console.log("PASS [UI 6/6] ScannerConflictCards previewOnly + DuplicatePanel forcePreviewOnly + remote-mode empty-URL protection");
} finally {
  scannerUploadManager.startUpload = origStartUpload;
  await act(async () => { root.unmount(); });
  serverStatus.stop();
  for (const [name, descriptor] of globals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else delete (globalThis as Record<string, unknown>)[name];
  }
  dom.window.close();
}
