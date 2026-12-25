/**
 * #390 + #392 真行为端到端验证（同时支持 SQLite 与 Docker MariaDB 10.11）：
 * 1. 流式逐页出图 + 边扫边识真实时序（page_done 与 ocr_page_done 在扫描桥进程退出前到达、无重复落库、摘要字段齐全）
 * 2. 旧版非流式 scanner-bridge 向后兼容（不输出 [PAGE_SAVED] 时退回终态 pages 补入）
 * 3. 中途取消安全（杀子进程、状态保持 cancelled、worker 退出、liveBridgeCount 归零）
 * 4. 显式 exam_id 绑定与多考试复用同卡消歧（含 400 校验、409 卡考不匹配、JWT 教师范围 403 越权拦截）
 * 5. /api/scanner/sync/exams、/api/scanner/sync/exam-groups/:id 与 /api/exam-groups/:id 扩展字段
 */
import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { writeFile, rm } from "node:fs/promises";
import path from "node:path";
import { startScannerFlowFixture } from "./scanner-upload-flow-fixture";
import type { ScanProgressEvent } from "../src/apps/answer-card/server/scanner/scanner-types";

const cwd = process.cwd();
const originalBridge = process.env.SCANNER_BRIDGE_EXE;
const originalRecognizer = process.env.ANSWER_CARD_RECOGNIZER_EXE;
const fixture = await startScannerFlowFixture();
const root = process.cwd();
let closeHttp: (() => Promise<void>) | undefined;
const activeBridgeSids = new Set<string>();
let cancelScanCleanup: ((sid: string) => boolean) | undefined;
let liveBridgeCountCleanup: (() => number) | undefined;

try {
  const info = await (await fetch(`${fixture.baseUrl}/test/fixture`)).json() as {
    cardId: string;
    version: string;
    key: string;
    images: Record<string, string>;
    dialect: "sqlite" | "mariadb";
  };

  const { getMysqlDb } = await import("../src/server/db");
  const { CardRepository } = await import("../src/server/repositories/CardRepository");
  const { createDefaultCard } = await import("../src/shared/defaultCard");
  const { createScanSession, runOcrOnSession, runScanSession } = await import("../src/apps/answer-card/server/scanner/scanner-service");
  const { createScanRecordAtomic, getSession, listScanRecords } = await import("../src/apps/answer-card/server/database/scan-store");
  const { cancelScan, liveBridgeCount } = await import("../src/apps/answer-card/server/scanner/twain-bridge");
  cancelScanCleanup = cancelScan;
  liveBridgeCountCleanup = liveBridgeCount;
  const { isScanWorkerActive } = await import("../src/apps/answer-card/server/scanner/scanWorkers");
  const { resolveScannerExam } = await import("../src/server/services/scannerExam");
  const { hashPassword } = await import("../src/server/db");
  const { authService } = await import("../src/server/services/AuthService");
  const { default: express } = await import("express");
  const { createScannerRouter } = await import("../src/apps/answer-card/server/scanner");
  const { default: scannerSyncRouter } = await import("../src/server/routes/scanner-sync");
  const { default: examGroupsRouter } = await import("../src/server/routes/exam-groups");
  const { makeScannerAuth } = await import("../src/server/middleware/scanner-auth");
  const { authMiddleware } = await import("../src/server/middleware/auth");

  const db = getMysqlDb();

  // 挂一个包含完整扫描、同步和大考路由的本地 HTTP 实例
  const app = express();
  app.use(express.json());
  app.use("/api/scanner/sync", scannerSyncRouter);
  app.use("/api/scanner", makeScannerAuth(true), createScannerRouter(true));
  app.use("/api/exam-groups", authMiddleware, examGroupsRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  closeHttp = () => new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  const baseApi = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  // 准备真实测试图片（两页）
  const img1 = path.join(root, "stream_p1.png");
  const img2 = path.join(root, "stream_p2.png");
  await writeFile(img1, Buffer.from(info.images.original, "base64"));
  await writeFile(img2, Buffer.from(info.images.normal, "base64"));

  // 准备假识别器：返回合法 CombinedRecognitionResult，包含学号、客观题和质量分
  const recognizerPath = path.join(root, "fake-recognizer.cjs");
  await writeFile(
    recognizerPath,
    `#!${process.execPath}
const args = process.argv.slice(2);
const imgIdx = args.indexOf("--image");
const imgPath = imgIdx >= 0 ? args[imgIdx + 1] : "";
const isSecond = imgPath.includes("stream_p2");
const sid = isSecond ? "91002" : "91001";
const out = {
  status: "ok",
  pageNumber: 1,
  identity: { status: "verified", code: "QR_VERIFIED", cardId: ${JSON.stringify(info.cardId)}, pageNumber: 1 },
  geometry: { imageWidth: 2480, imageHeight: 3508, imageToLayout: [0.1,0,0,0,0.1,0,0,0,1], layoutToImage: [10,0,0,0,10,0,0,0,1] },
  studentId: { status: "ok", value: sid },
  questions: [{ questionNumber: 1, selectedOptions: [isSecond ? "B" : "A"], confidence: 0.99 }],
  subjectiveQuestions: [],
  quality: { overallScore: 95, matchCount: 4, missingRoles: [] }
};
process.stdout.write(JSON.stringify(out));
`,
    { mode: 0o755 }
  );
  process.env.ANSWER_CARD_RECOGNIZER_EXE = recognizerPath;

  // ── 1. 真流式逐页出图 + 边扫边识确定性并发时序断言（审查 Nit-14：用文件信号同步而非固定毫秒差） ──
  const p1OcrSignalFile = path.join(root, "p1-ocr-done.signal");
  const streamingBridgePath = path.join(root, "fake-bridge-stream.cjs");
  await writeFile(
    streamingBridgePath,
    `#!${process.execPath}
const fs = require("node:fs");
const p1 = { path: ${JSON.stringify(img1)}, page: 1, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
const p2 = { path: ${JSON.stringify(img2)}, page: 2, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(p1) + "\\n");
const deadline = Date.now() + 8000;
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(p1OcrSignalFile)}) || Date.now() > deadline) {
    clearInterval(timer);
    process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(p2) + "\\n");
    process.stdout.write(JSON.stringify({ status: "ok", page_count: 2, pages: [p1, p2] }));
  }
}, 20);
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = streamingBridgePath;

  const firstExam = (await db.get<{ id: number }>("SELECT id FROM exams WHERE card_id = ? ORDER BY id LIMIT 1", info.cardId))!;
  const streamConfig = {
    cardId: info.cardId,
    examId: Number(firstExam.id),
    sessionName: "streaming-realtime-test",
    sourceName: "FakeKodak",
    dpi: 300,
    duplex: false,
    colorMode: "color" as const,
    paperSize: "A4" as const,
    maxPages: 10,
    pageTimeoutMs: 5000,
  };
  const streamSessionId = await createScanSession(streamConfig);
  const timeline: Array<{ at: number; event: ScanProgressEvent }> = [];
  const startedAt = Date.now();
  let p1OcrSignaledBeforeP2 = false;
  await runScanSession(streamSessionId, streamConfig, (event) => {
    timeline.push({ at: Date.now() - startedAt, event });
    if (event.type === "ocr_page_done" && event.pageNum === 1) {
      // 此时第 2 页尚未由桥接进程发出：写入信号文件放行第 2 页，从因果上证明第 1 页 OCR 早于桥接结束。
      p1OcrSignaledBeforeP2 = !timeline.some((t) => t.event.type === "page_done" && t.event.pageNum === 2);
      writeFileSync(p1OcrSignalFile, "ok");
    }
  });

  const p1PageDone = timeline.find((t) => t.event.type === "page_done" && t.event.pageNum === 1);
  const p2PageDone = timeline.find((t) => t.event.type === "page_done" && t.event.pageNum === 2);
  const p1OcrDone = timeline.find((t) => t.event.type === "ocr_page_done" && t.event.pageNum === 1);
  const p2OcrDone = timeline.find((t) => t.event.type === "ocr_page_done" && t.event.pageNum === 2);
  const doneEvt = timeline.find((t) => t.event.type === "done");

  assert.ok(p1PageDone && p2PageDone, "两页都必须触发 page_done");
  assert.ok(p1OcrDone && p2OcrDone, "两页都必须触发 ocr_page_done");
  assert.ok(doneEvt, "最终必须触发 done");
  assert.equal(p1OcrSignaledBeforeP2, true, "第 1 页必须在第 2 页尚未扫描落盘、桥接尚未退出前完成 OCR（确定性因果证明）");
  assert.equal(p1OcrDone.event.studentId, "91001");
  assert.deepEqual(p1OcrDone.event.objectiveAnswers, [{ q: 1, a: "A" }]);
  assert.equal(p1OcrDone.event.totalScore, 5);
  assert.equal(p1OcrDone.event.maxScore, 5);
  assert.equal(p2OcrDone.event.studentId, "91002");
  assert.deepEqual(p2OcrDone.event.objectiveAnswers, [{ q: 1, a: "B" }]);
  assert.equal(p2OcrDone.event.totalScore, 0);

  const dbRecords = await listScanRecords(streamSessionId);
  assert.equal(dbRecords.length, 2, "流式事件与终态 JSON 共现不得重复建记录");
  assert.equal((await getSession(streamSessionId))?.exam_id, Number(firstExam.id), "会话行必须持久化显式 exam_id");

  // 验证 GET /api/scanner/scan/:sessionId 返回实时摘要与 stats
  const statusRes = await fetch(`${baseApi}/api/scanner/scan/${streamSessionId}`, {
    headers: { "X-Api-Key": info.key },
  });
  const statusRaw = await statusRes.text();
  assert.equal(statusRes.status, 200, statusRaw);
  const statusBody = JSON.parse(statusRaw) as {
    examId: number | null;
    stats: { totalPages: number; recognizedCount: number; failedCount: number; pendingCount: number };
    records: Array<{ pageNum: number; studentId: string; totalScore: number | null; objectiveAnswers?: Array<{ q: number; a: string }> }>;
  };
  assert.equal(statusBody.examId, Number(firstExam.id));
  assert.equal(statusBody.stats.totalPages, 2);
  assert.equal(statusBody.stats.recognizedCount, 2);
  assert.equal(statusBody.stats.failedCount, 0);
  assert.equal(statusBody.stats.pendingCount, 0);
  assert.deepEqual(statusBody.records[0].objectiveAnswers, [{ q: 1, a: "A" }]);
  assert.equal(statusBody.records[0].totalScore, 5);
  console.log(`PASS [1/14] true streaming scan + concurrent OCR (${info.dialect}): p1Page=${p1PageDone.at}ms, p1Ocr=${p1OcrDone.at}ms, p2Page=${p2PageDone.at}ms, done=${doneEvt.at}ms`);

  // ── 2. 旧版非流式 bridge 向后兼容 ───────────────────────────────
  const legacyBridgePath = path.join(root, "fake-bridge-legacy.cjs");
  await writeFile(
    legacyBridgePath,
    `#!${process.execPath}
const p1 = { path: ${JSON.stringify(img1)}, page: 1, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
process.stdout.write(JSON.stringify({ status: "ok", page_count: 1, pages: [p1] }));
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = legacyBridgePath;
  const legacySid = await createScanSession(streamConfig);
  const legacyEvents: ScanProgressEvent[] = [];
  await runScanSession(legacySid, streamConfig, (e) => legacyEvents.push(e));
  assert.equal((await listScanRecords(legacySid)).length, 1);
  assert.equal((await getSession(legacySid))?.status, "completed");
  assert.ok(legacyEvents.some((e) => e.type === "ocr_page_done" && e.studentId === "91001"));
  console.log(`PASS [2/14] legacy non-streaming bridge fallback (${info.dialect})`);

  // ── 3. 中途取消安全：杀进程 + 保持 cancelled + worker 干净收尾 ────
  const slowBridgePath = path.join(root, "fake-bridge-hang.cjs");
  await writeFile(
    slowBridgePath,
    `#!${process.execPath}
const p1 = { path: ${JSON.stringify(img1)}, page: 1, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(p1) + "\\n");
setInterval(() => {}, 1000);
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = slowBridgePath;
  const cancelStartRes = await fetch(`${baseApi}/api/scanner/scan`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      cardId: info.cardId,
      examId: Number(firstExam.id),
      sourceName: "FakeKodak",
      dpi: 300,
      duplex: false,
      colorMode: "color",
      paperSize: "A4",
      maxPages: 10,
      pageTimeoutMs: 5000,
    }),
  });
  const cancelStartRaw = await cancelStartRes.text();
  assert.equal(cancelStartRes.status, 202, cancelStartRaw);
  const { sessionId: cancelSid } = JSON.parse(cancelStartRaw) as { sessionId: string };
  activeBridgeSids.add(cancelSid);
  // 等待第 1 页落库后立刻发起取消
  const deadline = Date.now() + 5000;
  while ((await listScanRecords(cancelSid)).length < 1 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal((await listScanRecords(cancelSid)).length, 1, "取消前应已实时落库第 1 页");
  const cancelRes = await fetch(`${baseApi}/api/scanner/scan/${cancelSid}/cancel`, {
    method: "POST",
    headers: { "X-Api-Key": info.key },
  });
  assert.equal(cancelRes.status, 200);
  const drainDeadline = Date.now() + 5000;
  while ((isScanWorkerActive(cancelSid) || liveBridgeCount() > 0) && Date.now() < drainDeadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(isScanWorkerActive(cancelSid), false, "取消后后台扫描与识别 worker 必须干净退出");
  assert.equal(liveBridgeCount(), 0, "取消后不得残留存活桥接进程");
  assert.equal((await getSession(cancelSid))?.status, "cancelled", "取消终态不得被后台改写");
  activeBridgeSids.delete(cancelSid);
  console.log(`PASS [3/14] mid-stream cancellation cleanly stops bridge and preserves cancelled state (${info.dialect})`);

  // ── 4. 多场活跃考试共用同一张答题卡时，显式 examId 消歧与安全门控 ──
  const secondExamRes = await db.run(
    "INSERT INTO exams (name, subject, card_id, status, exam_mode) VALUES (?, '数学', ?, 'grading', 'formal')",
    "复用同卡的第二场考试",
    info.cardId
  );
  const secondExamId = Number(secondExamRes.lastInsertRowid);

  // 未绑定答题卡的考试（供同步接口展示“未绑定答题卡”状态）
  await db.run(
    "INSERT INTO exams (name, subject, card_id, status) VALUES (?, '物理', NULL, 'active')",
    "未绑卡待准备考试"
  );

  // 另一张卡及其考试，用于断言 EXAM_CARD_MISMATCH (409)
  const otherCard = createDefaultCard("91514999");
  await new CardRepository().createCard(otherCard);
  const otherExamRes = await db.run(
    "INSERT INTO exams (name, subject, card_id, status) VALUES (?, '英语', ?, 'grading')",
    "另一张卡的考试",
    otherCard.id
  );
  const otherExamId = Number(otherExamRes.lastInsertRowid);

  // 4a) 不带 examId 创建上传会话：resolveScannerExam 无法区分两场活跃考试
  const ambigRes = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: info.cardId, cardVersion: info.version, name: "无examId", pageCount: 1 }),
  });
  const ambigRaw = await ambigRes.text();
  assert.equal(ambigRes.status, 201, ambigRaw);
  const { sessionId: ambigSessionId } = JSON.parse(ambigRaw) as { sessionId: string };
  const ambigResolved = await resolveScannerExam(info.cardId, ambigSessionId);
  assert.equal(ambigResolved.exam, undefined, "两场活跃考试共用同卡且未指定 examId 时应保持歧义");

  // 4b) 显式指定 secondExamId：resolveScannerExam 精确落到 secondExamId
  const pinnedRes = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      cardId: info.cardId,
      examId: secondExamId,
      cardVersion: info.version,
      name: "显式指定第二场考试",
      pageCount: 1,
    }),
  });
  const pinnedRaw = await pinnedRes.text();
  assert.equal(pinnedRes.status, 201, pinnedRaw);
  const { sessionId: pinnedSessionId } = JSON.parse(pinnedRaw) as { sessionId: string };
  const pinnedResolved = await resolveScannerExam(info.cardId, pinnedSessionId);
  assert.equal(pinnedResolved.exam?.id, secondExamId, "显式 examId 必须精确消歧到目标考试");

  // 4c) 传入不匹配答题卡的 examId → 409 EXAM_CARD_MISMATCH
  const mismatchRes = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      cardId: info.cardId,
      examId: otherExamId,
      cardVersion: info.version,
      name: "错配考试",
      pageCount: 1,
    }),
  });
  assert.equal(mismatchRes.status, 409, "考试与答题卡不匹配必须返回 409");
  const mismatchBody = await mismatchRes.json() as { code?: string };
  assert.equal(mismatchBody.code, "EXAM_CARD_MISMATCH");

  // 4d) 传入非法 examId → 400
  const invalidRes = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      cardId: info.cardId,
      examId: -3,
      cardVersion: info.version,
      name: "非法examId",
      pageCount: 1,
    }),
  });
  assert.equal(invalidRes.status, 400, "非法 examId 必须返回 400");

  // 4e) JWT 范围越权：无权访问数学正式考试(secondExamId)的语文学科教师必须被 403 拦下
  const teacherPwHash = await hashPassword("Teacher#392Pass");
  await db.run(
    "INSERT INTO users (username, password_hash, name, role_id, teacher_role, subject) VALUES (?, ?, ?, 2, 'subject_teacher', '语文')",
    "scoped_teacher_392",
    teacherPwHash,
    "受限语文教师"
  );
  const teacherLogin = await authService.login("scoped_teacher_392", "Teacher#392Pass");
  assert.ok(teacherLogin.success && teacherLogin.token, "受限教师登录应成功拿到真实令牌");
  const teacherToken = teacherLogin.token;
  const unauthRes = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${teacherToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      cardId: info.cardId,
      examId: secondExamId,
      cardVersion: info.version,
      name: "越权考试",
      pageCount: 1,
    }),
  });
  assert.equal(unauthRes.status, 403, "JWT 教师无权访问目标 examId 时必须被 403 拒绝");
  console.log(`PASS [4/14] explicit examId disambiguation + 409 mismatch + 400 validation + 403 JWT scope guard (${info.dialect})`);

  // ── 5. 同步接口与大考组成员返回完整考试元数据 ──────────────────
  await db.run("UPDATE answer_cards SET title = ? WHERE id = ?", "期中测试答题卡", info.cardId);
  const syncExamsRes = await fetch(`${baseApi}/api/scanner/sync/exams`, {
    headers: { "X-Api-Key": info.key },
  });
  const syncExamsRaw = await syncExamsRes.text();
  assert.equal(syncExamsRes.status, 200, syncExamsRaw);
  const syncExams = JSON.parse(syncExamsRaw) as Array<{
    id: number;
    name: string;
    card_id: string | null;
    card_title: string | null;
    participant_count: number;
    graded_count: number;
  }>;
  const firstSynced = syncExams.find((e) => Number(e.id) === Number(firstExam.id));
  const unboundSynced = syncExams.find((e) => e.name === "未绑卡待准备考试");
  assert.ok(firstSynced, "同步考试列表必须包含已绑定答题卡的考试");
  assert.equal(firstSynced.card_id, info.cardId);
  assert.equal(firstSynced.card_title, "期中测试答题卡", "同步考试必须携带答题卡标题 card_title");
  assert.equal(Number(firstSynced.participant_count), 10, "应考人数必须准确聚合");
  assert.ok(unboundSynced && unboundSynced.card_id === null, "未绑定答题卡的考试也应返回以便扫描端明确标注");

  // 大考组成员同步接口
  const groupRes = await db.run("INSERT INTO exam_groups (name, tag) VALUES (?, ?)", "期中联考", "高一");
  const groupId = Number(groupRes.lastInsertRowid);
  await db.run(
    "INSERT INTO exam_group_members (group_id, exam_id) VALUES (?, ?)",
    groupId,
    firstExam.id
  );
  const syncGroupRes = await fetch(`${baseApi}/api/scanner/sync/exam-groups/${groupId}`, {
    headers: { "X-Api-Key": info.key },
  });
  const syncGroupRaw = await syncGroupRes.text();
  assert.equal(syncGroupRes.status, 200, syncGroupRaw);
  const syncGroup = JSON.parse(syncGroupRaw) as {
    members: Array<{ examId: number; cardId: string | null; cardTitle: string | null; participantCount: number }>;
  };
  assert.equal(syncGroup.members.length, 1);
  assert.equal(syncGroup.members[0].cardId, info.cardId);
  assert.ok(syncGroup.members[0].cardTitle, "大考组成员必须携带 cardTitle");
  assert.equal(Number(syncGroup.members[0].participantCount), 10);

  // 本地大考组详情路由（管理员 JWT，兼验 MariaDB ONLY_FULL_GROUP_BY）
  const adminPwHash = await hashPassword("Admin#392Pass");
  await db.run(
    "INSERT INTO users (username, password_hash, name, role_id) VALUES (?, ?, ?, 1)",
    "admin_392",
    adminPwHash,
    "管理员"
  );
  const adminLogin = await authService.login("admin_392", "Admin#392Pass");
  assert.ok(adminLogin.success && adminLogin.token, "管理员登录应成功拿到真实令牌");
  const adminToken = adminLogin.token;
  const localGroupRes = await fetch(`${baseApi}/api/exam-groups/${groupId}`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  const localGroupRaw = await localGroupRes.text();
  assert.equal(localGroupRes.status, 200, localGroupRaw);
  const localGroup = JSON.parse(localGroupRaw) as {
    members: Array<{ examId: number; cardId: string | null; cardTitle: string | null; participantCount: number }>;
  };
  assert.equal(localGroup.members[0].cardId, info.cardId);
  assert.equal(Number(localGroup.members[0].participantCount), 10);
  console.log(`PASS [5/14] /api/scanner/sync/exams + exam-groups enriched metadata (${info.dialect})`);

  // ── 6. 审查 P1-3 + Nit-2：扫描中修改答题卡版本后，未完成记录必须显式落为 failed，结果预览精确返回 200 及保留卷 ──
  const cardRepo = new CardRepository();
  const editCard = createDefaultCard("91514666");
  await cardRepo.createCard(editCard);
  await cardRepo.updateCard(editCard);
  const editExamRes = await db.run(
    "INSERT INTO exams (name, subject, card_id, status, exam_mode) VALUES (?, '数学', ?, 'grading', 'formal')",
    "改卡异常收尾专用考试",
    editCard.id
  );
  const editExamId = Number(editExamRes.lastInsertRowid);
  const editTriggerSignal = path.join(root, "edit-card-done.signal");
  const editBridgePath = path.join(root, "fake-bridge-edit.cjs");
  await writeFile(
    editBridgePath,
    `#!${process.execPath}
const p1 = { path: ${JSON.stringify(img1)}, page: 1, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
const p2 = { path: ${JSON.stringify(img2)}, page: 2, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(p1) + "\\n");
process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(p2) + "\\n");
process.stdout.write(JSON.stringify({ status: "ok", page_count: 2, pages: [p1, p2] }));
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = editBridgePath;
  const editConfig = { ...streamConfig, cardId: editCard.id, examId: editExamId };
  const editSid = await createScanSession(editConfig);
  let editedMidOcr = false;
  await assert.rejects(
    runScanSession(editSid, editConfig, () => {}, async () => {
      if (!editedMidOcr) {
        editedMidOcr = true;
        const freshCard = (await cardRepo.findById(editCard.id))!;
        freshCard.title = "扫描途中改版后的答题卡";
        await cardRepo.updateCard(freshCard);
        writeFileSync(editTriggerSignal, "edited");
      }
      return {
        status: "ok",
        pageNumber: 1,
        identity: { status: "verified", code: "QR_VERIFIED", cardId: editCard.id, pageNumber: 1 },
        geometry: { imageWidth: 2480, imageHeight: 3508, imageToLayout: [0.1,0,0,0,0.1,0,0,0,1], layoutToImage: [10,0,0,0,10,0,0,0,1] },
        studentId: { status: "ok", value: "91001" },
        questions: [{ questionNumber: 1, selectedOptions: ["A"], confidence: 0.99 }],
        subjectiveQuestions: [],
      };
    }),
    /答题卡版本已变化/
  );
  const editRecords = await listScanRecords(editSid);
  assert.equal(editRecords.length, 2, "两页原卷均应保留");
  assert.ok(
    editRecords.every((r) => r.ocr_status === "failed"),
    `改卡致命错误收尾后不得残留 pending/processing（实际：${editRecords.map((r) => r.ocr_status).join(",")}）`
  );
  // 校验结果预览接口精确返回 200，且 2 页保留卷都作为失败组可见（而非 409/500）
  const editPreviewRes = await fetch(`${baseApi}/api/scanner/session/${editSid}/results?previewOnly=1`, {
    headers: { "X-Api-Key": info.key },
  });
  const editPreviewText = await editPreviewRes.text();
  assert.equal(editPreviewRes.status, 200, `改卡后错误会话预览应返回 200：${editPreviewText}`);
  const editPreviewBody = JSON.parse(editPreviewText) as { failures: Array<{ pages: unknown[] }> };
  const preservedFailPages = editPreviewBody.failures.reduce((sum, f) => sum + f.pages.length, 0);
  assert.equal(preservedFailPages, 2, "预览接口必须完整返回改卡中断后保留的 2 页失败卷");
  console.log(`PASS [6/14] mid-scan card edit fails unfinished records cleanly and preview returns 200 with 2 preserved pages (${info.dialect})`);

  // ── 7. 审查 P2-4/P2-7：双面多题卡正反面分题识别，单页满分各 50、快照一致且整卷去重满分 100 ──
  const { buildLayout } = await import("../src/shared/layout");
  const duplexCard = createDefaultCard("91514777");
  duplexCard.sided = "double";
  duplexCard.bodyBlocks = [
    { id: "dup_p1", type: "objective", title: "第一部分", questionStart: 1, questionCount: 5, optionCount: 4, mode: "single", scorePerQuestion: 10, answerKey: { "1": ["A"], "2": ["A"], "3": ["A"], "4": ["A"], "5": ["A"] }, density: "normal" },
    {
      id: "dup_spacer",
      type: "subjective",
      title: "答题区",
      questions: [{ id: "dup_q11", number: 11, score: 0, style: "blank", kind: "answer", minHeightMm: 185 }],
    },
    { id: "dup_p2", type: "objective", title: "第二部分", questionStart: 6, questionCount: 5, optionCount: 4, mode: "single", scorePerQuestion: 10, answerKey: { "6": ["B"], "7": ["B"], "8": ["B"], "9": ["B"], "10": ["B"] }, density: "normal" },
  ];
  assert.equal(buildLayout(duplexCard).pages.length, 2, "双面测试卡必须真实排成 2 个排版页");
  await cardRepo.createCard(duplexCard);
  await cardRepo.updateCard(duplexCard);
  const duplexBridgePath = path.join(root, "fake-bridge-duplex.cjs");
  await writeFile(
    duplexBridgePath,
    `#!${process.execPath}
const f = { path: ${JSON.stringify(img1)}, page: 1, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
const b = { path: ${JSON.stringify(img2)}, page: 1, side: "back", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(f) + "\\n");
process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(b) + "\\n");
process.stdout.write(JSON.stringify({ status: "ok", page_count: 2, pages: [f, b] }));
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = duplexBridgePath;
  const duplexSid = await createScanSession({ ...streamConfig, cardId: duplexCard.id, examId: null, duplex: true });
  const duplexEvents: ScanProgressEvent[] = [];
  await runScanSession(duplexSid, { ...streamConfig, cardId: duplexCard.id, examId: null, duplex: true }, (e) => duplexEvents.push(e), async (req) => {
    const isBack = req.imagePath.includes("stream_p2");
    return {
      status: "ok",
      pageNumber: isBack ? 2 : 1,
      identity: { status: "verified", code: "QR_VERIFIED", cardId: duplexCard.id, pageNumber: isBack ? 2 : 1 },
      geometry: { imageWidth: 2480, imageHeight: 3508, imageToLayout: [0.1,0,0,0,0.1,0,0,0,1], layoutToImage: [10,0,0,0,10,0,0,0,1] },
      studentId: { status: "ok", value: "91001" },
      questions: isBack
        ? [6, 7, 8, 9, 10].map((q) => ({ questionNumber: q, selectedOptions: ["B"], confidence: 0.99 }))
        : [1, 2, 3, 4, 5].map((q) => ({ questionNumber: q, selectedOptions: ["A"], confidence: 0.99 })),
      subjectiveQuestions: [],
    };
  });
  const frontOcr = duplexEvents.find((e) => e.type === "ocr_page_done" && e.side === "front");
  const backOcr = duplexEvents.find((e) => e.type === "ocr_page_done" && e.side === "back");
  assert.ok(frontOcr && backOcr, "双面正反两面均应有 ocr_page_done");
  assert.equal(frontOcr.totalScore, 50, "正面 5 题每题 10 分应得 50 分");
  assert.equal(frontOcr.maxScore, 50, "正面只上报 5 题时单页满分必须为 50");
  assert.equal(backOcr.totalScore, 50, "反面 5 题每题 10 分应得 50 分");
  assert.equal(backOcr.maxScore, 50, "反面只上报 5 题时单页满分必须为 50");
  const duplexStatusRes = await fetch(`${baseApi}/api/scanner/scan/${duplexSid}`, {
    headers: { "X-Api-Key": info.key },
  });
  assert.equal(duplexStatusRes.status, 200);
  const duplexStatusBody = (await duplexStatusRes.json()) as {
    records: Array<{ side: string; groupIndex: number; totalScore: number | null; maxScore: number | null }>;
  };
  assert.equal(duplexStatusBody.records.length, 2);
  assert.ok(duplexStatusBody.records.every((r) => r.groupIndex === 0 && r.totalScore === 50 && r.maxScore === 50), "重连快照正反面单页分数和分组必须与实时一致");
  const duplexPreviewRes = await fetch(`${baseApi}/api/scanner/session/${duplexSid}/results?previewOnly=1`, {
    headers: { "X-Api-Key": info.key },
  });
  assert.equal(duplexPreviewRes.status, 200);
  const duplexPreview = (await duplexPreviewRes.json()) as { results: Array<{ totalScore: number; maxScore: number }> };
  assert.equal(duplexPreview.results[0]?.totalScore, 100);
  assert.equal(duplexPreview.results[0]?.maxScore, 100);
  const regradedDuplex = await fetch(`${baseApi}/api/scanner/session/${duplexSid}/regrade`, {
    method: "POST", headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ groupIds: ["0"], cacheOnly: true }),
  });
  assert.equal(regradedDuplex.status, 200, await regradedDuplex.clone().text());
  assert.equal((await regradedDuplex.json()).results[0]?.totalScore, 100);
  const afterRegrade = await (await fetch(`${baseApi}/api/scanner/scan/${duplexSid}`, {
    headers: { "X-Api-Key": info.key },
  })).json();
  assert.deepEqual(afterRegrade.records.map((r: any) => [r.totalScore, r.maxScore]), [[50, 50], [50, 50]],
    "重判后重连仍应按每面实际题目显示满分");
  console.log(`PASS [7/14] duplex front/back per-page maxScore (50+50), reconnect snapshot parity, and whole-card total (100/100) (${info.dialect})`);

  // ── 8. 审查 P1-1 + P2-6：直扫 POST /scan 显式 examId 错配拒绝 409，且题块受限教师 SSE 不泄露越权答案/分数 ──
  const badLocalScan = await fetch(`${baseApi}/api/scanner/scan`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: info.cardId, examId: otherExamId, dpi: 300, duplex: false, colorMode: "color", paperSize: "A4", maxPages: 2 }),
  });
  assert.equal(badLocalScan.status, 409, "POST /api/scanner/scan 显式 examId 与 cardId 不匹配必须返回 409");

  // 构造两块分布在不同权限范围的正式考试 + 题块受限教师，验证 GET /api/scanner/progress/:sid 过滤越权题块与整卷分数
  const scopedCard = createDefaultCard("91514888");
  scopedCard.bodyBlocks = [
    { id: "blk_allowed", type: "objective", title: "允许块", questionStart: 1, questionCount: 1, optionCount: 4, mode: "single", scorePerQuestion: 5, answerKey: { "1": ["A"] }, density: "normal" },
    { id: "blk_secret", type: "objective", title: "受限块", questionStart: 2, questionCount: 1, optionCount: 4, mode: "single", scorePerQuestion: 5, answerKey: { "2": ["D"] }, density: "normal" },
  ];
  await cardRepo.createCard(scopedCard);
  await cardRepo.updateCard(scopedCard);
  const gradeRes = await db.run("INSERT INTO grades (name) VALUES (?)", "高一392");
  const gradeId = Number(gradeRes.lastInsertRowid);
  const classRes = await db.run("INSERT INTO classes (name, grade_id) VALUES (?, ?)", "高一(1)班", gradeId);
  const classId = Number(classRes.lastInsertRowid);
  const scopedExamRes = await db.run(
    "INSERT INTO exams (name, subject, grade_id, class_id, card_id, status, exam_mode) VALUES (?, '数学', ?, ?, ?, 'grading', 'formal')",
    "题块权限SSE测试考试",
    gradeId,
    classId,
    scopedCard.id
  );
  const scopedExamId = Number(scopedExamRes.lastInsertRowid);
  const blockTeacherHash = await hashPassword("Block#392Pass");
  const blockTeacherInsert = await db.run(
    "INSERT INTO users (username, password_hash, name, role_id, teacher_role, subject) VALUES (?, ?, ?, 2, 'subject_teacher', '数学')",
    "block_teacher_392",
    blockTeacherHash,
    "题块受限教师"
  );
  const blockTeacherId = Number(blockTeacherInsert.lastInsertRowid);
  await db.run(
    "INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, '数学')",
    blockTeacherId,
    classId
  );
  await db.run(
    "INSERT INTO review_assignments (exam_id, block_id, teacher_id) VALUES (?, ?, ?)",
    scopedExamId,
    "blk_allowed",
    blockTeacherId
  );
  const blockLogin = await authService.login("block_teacher_392", "Block#392Pass");
  assert.ok(blockLogin.success && blockLogin.token);

  const sseBridgePath = path.join(root, "fake-bridge-sse.cjs");
  await writeFile(
    sseBridgePath,
    `#!${process.execPath}
const p1 = { path: ${JSON.stringify(img1)}, page: 1, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
setTimeout(() => {
  process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(p1) + "\\n");
  process.stdout.write(JSON.stringify({ status: "ok", page_count: 1, pages: [p1] }));
}, 180);
`,
    { mode: 0o755 }
  );
  const sseRecognizerPath = path.join(root, "fake-recognizer-sse.cjs");
  await writeFile(
    sseRecognizerPath,
    `#!${process.execPath}
process.stdout.write(JSON.stringify({
  status: "ok",
  pageNumber: 1,
  identity: { status: "verified", code: "QR_VERIFIED", cardId: ${JSON.stringify(scopedCard.id)}, pageNumber: 1 },
  geometry: { imageWidth: 2480, imageHeight: 3508, imageToLayout: [0.1,0,0,0,0.1,0,0,0,1], layoutToImage: [10,0,0,0,10,0,0,0,1] },
  studentId: { status: "ok", value: "91001" },
  questions: [
    { questionNumber: 1, selectedOptions: ["A"], confidence: 0.99 },
    { questionNumber: 2, selectedOptions: ["D"], confidence: 0.99 }
  ],
  subjectiveQuestions: []
}));
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = sseBridgePath;
  process.env.ANSWER_CARD_RECOGNIZER_EXE = sseRecognizerPath;

  const sseStartRes = await fetch(`${baseApi}/api/scanner/scan`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: scopedCard.id, examId: scopedExamId, dpi: 300, duplex: false, colorMode: "color", paperSize: "A4", maxPages: 2, pageTimeoutMs: 5000 }),
  });
  const sseStartBody = JSON.parse(await sseStartRes.text()) as { sessionId: string };
  assert.equal(sseStartRes.status, 202);

  const sseRes = await fetch(`${baseApi}/api/scanner/progress/${sseStartBody.sessionId}`, {
    headers: { Authorization: `Bearer ${blockLogin.token}` },
  });
  assert.equal(sseRes.status, 200);
  const sseText = await sseRes.text();
  const sseEvents = sseText
    .split("\n")
    .filter((line) => line.startsWith("data: "))
    .map((line) => JSON.parse(line.slice(6)) as ScanProgressEvent);
  const scopedOcrEvt = sseEvents.find((e) => e.type === "ocr_page_done");
  assert.ok(scopedOcrEvt, "题块受限教师应能收到包含本人题块的页面事件");
  assert.deepEqual(scopedOcrEvt.objectiveAnswers, [{ q: 1, a: "A" }], "SSE 不得泄露未授权题块(第2题)的作答");
  assert.equal(scopedOcrEvt.totalScore, null, "题块受限教师的 SSE 不得泄露整卷总分");
  assert.equal(scopedOcrEvt.maxScore, null, "题块受限教师的 SSE 不得泄露整卷满分");
  console.log(`PASS [8/14] POST /scan examId mismatch guard + SSE block-scope filtering (${info.dialect})`);

  // ── 9. 审查 P1-3（第二轮）：取消发生在原子改名成功与 PAGE_SAVED 输出之间时，磁盘补录不丢原卷 ──
  const silentDiskSignal = path.join(root, "silent-disk-written.signal");
  const silentDiskBridgePath = path.join(root, "fake-bridge-silent-disk.cjs");
  await writeFile(
    silentDiskBridgePath,
    `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const outDir = args[args.indexOf("--output") + 1];
const prefix = args[args.indexOf("--prefix") + 1];
const targetFile = path.join(outDir, prefix + "_0001_front.jpg");
fs.copyFileSync(${JSON.stringify(img1)}, targetFile);
fs.writeFileSync(${JSON.stringify(silentDiskSignal)}, targetFile);
// 模拟在原子改名成功之后、输出 PAGE_SAVED 之前被取消终止
setInterval(() => {}, 1000);
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = silentDiskBridgePath;
  process.env.ANSWER_CARD_RECOGNIZER_EXE = recognizerPath;

  const silentStartRes = await fetch(`${baseApi}/api/scanner/scan`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({
      cardId: info.cardId,
      examId: Number(firstExam.id),
      sourceName: "FakeKodak",
      dpi: 300,
      duplex: false,
      colorMode: "color",
      paperSize: "A4",
      maxPages: 10,
      pageTimeoutMs: 5000,
    }),
  });
  assert.equal(silentStartRes.status, 202);
  const { sessionId: silentSid } = (await silentStartRes.json()) as { sessionId: string };
  activeBridgeSids.add(silentSid);
  const signalDeadline = Date.now() + 5000;
  while (!existsSync(silentDiskSignal) && Date.now() < signalDeadline) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(existsSync(silentDiskSignal), true, "模拟桥接应已把正式扫描图写入磁盘");
  assert.equal((await listScanRecords(silentSid)).length, 0, "取消前尚未发出 PAGE_SAVED，库里应为 0 条记录");

  const silentCancelRes = await fetch(`${baseApi}/api/scanner/scan/${silentSid}/cancel`, {
    method: "POST",
    headers: { "X-Api-Key": info.key },
  });
  assert.equal(silentCancelRes.status, 200);
  const silentDrainDeadline = Date.now() + 5000;
  while ((isScanWorkerActive(silentSid) || liveBridgeCount() > 0) && Date.now() < silentDrainDeadline) {
    await new Promise((r) => setTimeout(r, 30));
  }
  const recoveredRecords = await listScanRecords(silentSid);
  assert.equal(recoveredRecords.length, 1, "取消发生在改名与 PAGE_SAVED 之间时，磁盘补录必须找回已落盘原卷");
  assert.equal(recoveredRecords[0].page_num, 1);
  assert.equal(recoveredRecords[0].side, "front");
  assert.equal((await getSession(silentSid))?.status, "cancelled");
  activeBridgeSids.delete(silentSid);
  console.log(`PASS [9/14] disk reconciliation recovers renamed page when cancelled before PAGE_SAVED (${info.dialect})`);

  // ── 10. 审查 P2-1 + P2-2：直扫与上传入口共用同一套严格 examId 输入矩阵，且直扫省略 examId 时同样拦截越权教师 ──
  const badExamMatrix: unknown[] = [true, [1], Number.MAX_SAFE_INTEGER + 1, "abc", "0x10", "16.0", "+16", "1.6e1", 0, -5];
  for (const badExamId of badExamMatrix) {
    const scanRes = await fetch(`${baseApi}/api/scanner/scan`, {
      method: "POST",
      headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: info.cardId, examId: badExamId, dpi: 300, duplex: false, colorMode: "color", paperSize: "A4", maxPages: 2 }),
    });
    assert.equal(scanRes.status, 400, `POST /api/scanner/scan 必须以 400 拒绝非法 examId=${JSON.stringify(badExamId)}（实际 ${scanRes.status}）`);
    const uploadRes = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions`, {
      method: "POST",
      headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
      body: JSON.stringify({ cardId: info.cardId, examId: badExamId, cardVersion: info.version, name: "矩阵校验", pageCount: 1 }),
    });
    assert.equal(uploadRes.status, 400, `POST /api/scanner/upload/sessions 必须以 400 拒绝非法 examId=${JSON.stringify(badExamId)}（实际 ${uploadRes.status}）`);
  }
  const omittedExamUnauthScan = await fetch(`${baseApi}/api/scanner/scan`, {
    method: "POST",
    headers: { Authorization: `Bearer ${teacherToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: info.cardId, dpi: 300, duplex: false, colorMode: "color", paperSize: "A4", maxPages: 2 }),
  });
  assert.equal(omittedExamUnauthScan.status, 403, "无权访问该卡所属考试的教师即使省略 examId 也必须被 POST /scan 403 拒绝");
  console.log(`PASS [10/14] unified strict examId matrix on /scan + /upload/sessions and omitted-examId JWT scope guard (${info.dialect})`);

  // ── 11. 审查 P1-5 + P2-4：createScanRecordAtomic 并发单事务幂等建档与 page_count 一致性 ──
  const { enqueueScannerSubmission } = await import("../src/server/services/scannerSubmissions");
  const idempSid = await createScanSession({ ...streamConfig, examId: Number(firstExam.id) });
  const atomicCall = () =>
    createScanRecordAtomic({ sessionId: idempSid, cardId: info.cardId, imagePath: img1, pageNum: 1, side: "front" });
  const concurrentInserts = info.dialect === "mariadb"
    // MariaDB 连接池直接多连接真并发，验证 FOR UPDATE 行锁与当前读查重
    ? await Promise.all([atomicCall(), atomicCall(), atomicCall()])
    // SQLite 单连接按生产路径走 enqueueScannerSubmission 串行化并发请求
    : await Promise.all([
        enqueueScannerSubmission(atomicCall),
        enqueueScannerSubmission(atomicCall),
        enqueueScannerSubmission(atomicCall),
      ]);
  assert.equal(concurrentInserts.filter((r) => r.inserted).length, 1, "并发同会话同页同面落页必须只插入 1 条");
  assert.equal(new Set(concurrentInserts.map((r) => r.record.id)).size, 1, "并发重放必须返回同一条记录 ID");
  assert.equal((await listScanRecords(idempSid)).length, 1);
  assert.equal((await getSession(idempSid))?.page_count, 1);
  console.log(`PASS [11/14] concurrent createScanRecordAtomic prevents duplicate records and keeps page_count exact (${info.dialect})`);

  // ── 12. 审查 P1-1 / P1-2 / P1-3（第四轮）：远端暂存会话（exam_origin='remote'）服务端业务层彻底隔离本机考试 ──
  const isoCard = createDefaultCard("91514555");
  isoCard.bodyBlocks = [
    { id: "iso_obj", type: "objective", title: "选择题", questionStart: 1, questionCount: 1, optionCount: 4, mode: "single", scorePerQuestion: 5, answerKey: { "1": ["A"] }, density: "normal" },
  ];
  await cardRepo.createCard(isoCard);
  await cardRepo.updateCard(isoCard);
  const localOnlyExamRes = await db.run(
    "INSERT INTO exams (name, subject, card_id, status, exam_mode) VALUES (?, '数学', ?, 'grading', 'formal')",
    "本机已有成绩考试L",
    isoCard.id
  );
  const localOnlyExamId = Number(localOnlyExamRes.lastInsertRowid);
  const localStudent = (await db.get<{ id: number }>("SELECT id FROM users WHERE student_number = '91001' AND role_id = 3"))!;
  await db.run(
    "INSERT INTO student_scores (exam_id, student_id, total_score, objective_score, subjective_score) VALUES (?, ?, 5, 5, 0)",
    localOnlyExamId,
    localStudent.id
  );
  await db.run(
    "INSERT INTO scanner_submissions (exam_id, session_id, group_id, student_number, state, previously_saved, pages_json) VALUES (?, 'old-local-sess', '0', '91001', 'saved', 1, '[]')",
    localOnlyExamId
  );

  // 用与本机考试 L 相同的答题卡和学生 91001 创建 exam_origin='remote' 暂存会话
  const remoteStageBridgePath = path.join(root, "fake-bridge-remote-stage.cjs");
  await writeFile(
    remoteStageBridgePath,
    `#!${process.execPath}
const p1 = { path: ${JSON.stringify(img2)}, page: 1, side: "front", width: 2480, height: 3508, dpi_x: 300, dpi_y: 300 };
process.stderr.write("[ScannerBridge][PAGE_SAVED] " + JSON.stringify(p1) + "\\n");
process.stdout.write(JSON.stringify({ status: "ok", page_count: 1, pages: [p1] }));
`,
    { mode: 0o755 }
  );
  process.env.SCANNER_BRIDGE_EXE = remoteStageBridgePath;

  // examOrigin='remote' 不能同时带 examId
  const badOriginCombo = await fetch(`${baseApi}/api/scanner/scan`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ cardId: isoCard.id, examId: localOnlyExamId, examOrigin: "remote", dpi: 300, duplex: false, colorMode: "color", paperSize: "A4", maxPages: 2 }),
  });
  assert.equal(badOriginCombo.status, 400, "examOrigin=remote 同时携带 examId 必须返回 400");

  const remoteStageSid = await createScanSession({ ...streamConfig, cardId: isoCard.id, examId: null, examOrigin: "remote" });
  await runScanSession(remoteStageSid, { ...streamConfig, cardId: isoCard.id, examId: null, examOrigin: "remote" }, () => {}, async () => ({
    status: "ok",
    pageNumber: 1,
    identity: { status: "verified", code: "QR_VERIFIED", cardId: isoCard.id, pageNumber: 1 },
    geometry: { imageWidth: 2480, imageHeight: 3508, imageToLayout: [0.1,0,0,0,0.1,0,0,0,1], layoutToImage: [10,0,0,0,10,0,0,0,1] },
    studentId: { status: "ok", value: "91001" },
    questions: [{ questionNumber: 1, selectedOptions: ["B"], confidence: 0.99 }],
    subjectiveQuestions: [],
  }));

  // 12a) GET /scan/:sid 不返回本机 examId
  const rsStatusRes = await fetch(`${baseApi}/api/scanner/scan/${remoteStageSid}`, { headers: { "X-Api-Key": info.key } });
  assert.equal(rsStatusRes.status, 200);
  const rsStatusBody = (await rsStatusRes.json()) as { examId: number | null };
  assert.equal(rsStatusBody.examId, null, "远端暂存会话不得反查并返回本机考试 ID");

  const remoteRoster = await fetch(`${fixture.baseUrl}/api/scanner/upload/sessions/${remoteStageSid}/participant-search?q=91001`, {
    headers: { "X-Api-Key": info.key },
  });
  assert.equal(remoteRoster.status, 409, "远端暂存会话不能借同卡考试查询本机名单");

  // 12b) previewOnly=1 不被本机考试 L 已有 91001 成绩误判成重复卷冲突，也不带入本机 reviewCards
  const rsPreviewRes = await fetch(`${baseApi}/api/scanner/session/${remoteStageSid}/results?previewOnly=1`, { headers: { "X-Api-Key": info.key } });
  assert.equal(rsPreviewRes.status, 200);
  const rsPreview = (await rsPreviewRes.json()) as { results: Array<{ studentId: string }>; failures: unknown[]; reviewCards?: unknown[] };
  assert.equal(rsPreview.results.length, 1, "远端暂存卷 91001 必须保留在 results 中，不得被本机考试 L 已有回执拦下");
  assert.equal(rsPreview.failures.length, 0);
  assert.equal((rsPreview.reviewCards ?? []).length, 0);

  // 12c) 即使调用方漏传 previewOnly 而走了 POST /validate，也不得为本机考试 L 写入回执或撤出 L 的 5 分成绩
  const rsValidateRes = await fetch(`${baseApi}/api/scanner/session/${remoteStageSid}/validate`, {
    method: "POST",
    headers: { "X-Api-Key": info.key },
  });
  assert.equal(rsValidateRes.status, 200);
  const localScoreAfterValidate = await db.get<{ total_score: number }>(
    "SELECT total_score FROM student_scores WHERE exam_id = ? AND student_id = ?",
    localOnlyExamId,
    localStudent.id
  );
  assert.equal(Number(localScoreAfterValidate?.total_score), 5, "远端暂存会话走 /validate 不得撤出或改写本机考试 L 的已有成绩");
  const leakedReceipts = await db.all(
    "SELECT * FROM scanner_submissions WHERE session_id = ?",
    remoteStageSid
  );
  assert.equal(leakedReceipts.length, 0, "远端暂存会话绝不能写入本机 scanner_submissions 回执");

  // 12d) 尝试正式保存成绩 POST /results 必须被服务端拒绝
  const rsSaveRes = await fetch(`${baseApi}/api/scanner/session/${remoteStageSid}/results`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.ok(rsSaveRes.status >= 400, `远端暂存会话禁止写入本机正式成绩（实际 HTTP ${rsSaveRes.status}）`);

  // 12e) 不带 draft:true 的整卡订正 PUT /groups/0/correction 同样只能保存为草稿，不得动本机考试 L 的成绩或回执，
  // 且把第 1 题从 B(0分) 改涂成 A(5分) 后，GET /scan/:sid 返回的快照分数必须同步更新为 5/5（审查 P2-7）。
  const corrGetRes = await fetch(`${baseApi}/api/scanner/session/${remoteStageSid}/groups/0/correction`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(corrGetRes.status, 200);
  const corrDoc = (await corrGetRes.json()) as {
    pages: Array<{ sourceId: string; revision: number; selected: string[]; layout: unknown }>;
  };
  const { correctionCells } = await import("../src/shared/scanCorrection");
  const updatedPages = corrDoc.pages.map((p) => {
    const cells = correctionCells(p.layout as Parameters<typeof correctionCells>[0]);
    const optA = cells.find((c) => c.type === "objective_option" && c.questionNumber === 1 && c.option === "A");
    const optB = cells.find((c) => c.type === "objective_option" && c.questionNumber === 1 && c.option === "B");
    assert.ok(optA && optB, "应能定位第 1 题选项 A/B 热区");
    const nextSelected = p.selected.filter((id) => id !== optB.id);
    if (!nextSelected.includes(optA.id)) nextSelected.push(optA.id);
    return { sourceId: p.sourceId, revision: p.revision, selected: nextSelected };
  });
  const corrPutRes = await fetch(`${baseApi}/api/scanner/session/${remoteStageSid}/groups/0/correction`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ pages: updatedPages }),
  });
  assert.equal(corrPutRes.status, 200);
  const corrPutBody = (await corrPutRes.json()) as { saved: boolean; drafted?: boolean };
  assert.equal(corrPutBody.saved, false, "远端暂存会话订正不得落入本机正式成绩");
  assert.equal(corrPutBody.drafted, true, "远端暂存会话订正即使未传 draft:true 也必须按草稿保存");
  const localScoreAfterCorr = await db.get<{ total_score: number }>(
    "SELECT total_score FROM student_scores WHERE exam_id = ? AND student_id = ?",
    localOnlyExamId,
    localStudent.id
  );
  assert.equal(Number(localScoreAfterCorr?.total_score), 5, "订正后本机考试 L 已有成绩保持完好");
  assert.equal((await db.all("SELECT * FROM scanner_submissions WHERE session_id = ?", remoteStageSid)).length, 0);

  const rsStatusAfterCorrRes = await fetch(`${baseApi}/api/scanner/scan/${remoteStageSid}`, { headers: { "X-Api-Key": info.key } });
  assert.equal(rsStatusAfterCorrRes.status, 200);
  const rsStatusAfterCorr = (await rsStatusAfterCorrRes.json()) as {
    records: Array<{ objectiveAnswers?: Array<{ q: number; a: string }>; totalScore: number | null; maxScore: number | null }>;
  };
  assert.deepEqual(rsStatusAfterCorr.records[0]?.objectiveAnswers, [{ q: 1, a: "A" }], "订正后快照客观题答案应同步变为 A");
  assert.equal(rsStatusAfterCorr.records[0]?.totalScore, 5, "订正后 GET /scan/:sid 快照得分必须重算为 5，不得残留旧分 0");
  assert.equal(rsStatusAfterCorr.records[0]?.maxScore, 5, "订正后 GET /scan/:sid 快照满分必须为 5");
  console.log(`PASS [12/14] remote-origin staging session isolates local exams and refreshes snapshot score after correction (${info.dialect})`);

  // ── 13. 审查 P2-3 + P2-4：真实 runOcrOnSession 入口事务全量回滚（含 identity_json 与订正快照）及无质量分时清空旧 scan_quality ──
  const rollbackSid = await createScanSession({ ...streamConfig, cardId: isoCard.id, examId: null, examOrigin: "remote" });
  const rollbackInserted = await createScanRecordAtomic({
    sessionId: rollbackSid,
    cardId: isoCard.id,
    imagePath: img1,
    pageNum: 1,
    side: "front",
  });
  const rollbackRecId = rollbackInserted.record.id;
  await db.run("DROP TRIGGER IF EXISTS trg_test_fail_rec_result");
  if (info.dialect === "mariadb") {
    await db.run(
      `CREATE TRIGGER trg_test_fail_rec_result BEFORE INSERT ON twain_recognition_results
       FOR EACH ROW
       BEGIN
         IF NEW.scan_record_id = '${rollbackRecId.replace(/'/g, "''")}' THEN
           SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected_recognition_write_failure';
         END IF;
       END`
    );
  } else {
    await db.run(
      `CREATE TRIGGER trg_test_fail_rec_result BEFORE INSERT ON twain_recognition_results
       WHEN NEW.scan_record_id = '${rollbackRecId.replace(/'/g, "''")}'
       BEGIN
         SELECT RAISE(ABORT, 'injected_recognition_write_failure');
       END`
    );
  }
  const fakeOkRec = {
    status: "ok" as const,
    pageNumber: 1,
    identity: { status: "verified" as const, code: "QR_VERIFIED", cardId: isoCard.id, pageNumber: 1 },
    geometry: { imageWidth: 2480, imageHeight: 3508, imageToLayout: [0.1,0,0,0,0.1,0,0,0,1], layoutToImage: [10,0,0,0,10,0,0,0,1] },
    studentId: { status: "ok" as const, value: "91001" },
    questions: [{ questionNumber: 1, selectedOptions: ["A"], confidence: 0.99 }],
    subjectiveQuestions: [],
    quality: { overallScore: 95 },
  };
  try {
    await runOcrOnSession(rollbackSid, isoCard.id, () => {}, { recordIds: new Set([rollbackRecId]), previewOnly: true }, async () => fakeOkRec);
    const rolledBackRow = await db.get<{
      ocr_status: string;
      student_id: string | null;
      scan_quality: number | null;
      identity_json: string | null;
    }>(
      "SELECT ocr_status, student_id, scan_quality, identity_json FROM twain_scan_records WHERE id = ?",
      rollbackRecId
    );
    assert.equal(rolledBackRow?.ocr_status, "failed", "真实 runOcrOnSession 写入识别结果失败后状态应标记 failed 而非 done");
    assert.equal(rolledBackRow?.student_id, null, "回滚后 student_id 不得残留");
    assert.equal(rolledBackRow?.scan_quality, null, "回滚后 scan_quality 不得残留");
    assert.equal(rolledBackRow?.identity_json, null, "回滚后 identity_json 不得残留");
    const corrPageRow = await db.get(
      "SELECT source_id FROM scan_correction_pages WHERE source_type = 'twain_scan_record' AND source_id = ?",
      rollbackRecId
    );
    assert.equal(corrPageRow ?? null, null, "回滚后 scan_correction_pages 不得残留订正快照");
    const recRow = await db.get("SELECT id FROM twain_recognition_results WHERE scan_record_id = ?", rollbackRecId);
    assert.equal(recRow ?? null, null, "回滚后 twain_recognition_results 不得有残留行");
  } finally {
    await db.run("DROP TRIGGER IF EXISTS trg_test_fail_rec_result");
  }
  // P2-4：先成功识别得到质量分 95，再重识别无质量分 -> scan_quality 必须清空为 null
  await runOcrOnSession(rollbackSid, isoCard.id, () => {}, { recordIds: new Set([rollbackRecId]), previewOnly: true }, async () => fakeOkRec);
  const withQuality = await db.get<{ scan_quality: number | null }>("SELECT scan_quality FROM twain_scan_records WHERE id = ?", rollbackRecId);
  assert.equal(Number(withQuality?.scan_quality), 95);
  await runOcrOnSession(rollbackSid, isoCard.id, () => {}, { recordIds: new Set([rollbackRecId]), previewOnly: true }, async () => ({
    status: "failed",
    pageNumber: 1,
    identity: { status: "rejected", code: "MARKER_MISSING", cardId: isoCard.id, pageNumber: 1 },
    studentId: { status: "missing", value: null },
    questions: [],
    subjectiveQuestions: [],
    message: "定位点缺失",
  }));
  const clearedQuality = await db.get<{ scan_quality: number | null }>("SELECT scan_quality FROM twain_scan_records WHERE id = ?", rollbackRecId);
  assert.equal(clearedQuality?.scan_quality ?? null, null, "重识别未返回质量分时必须清空上一次的 scan_quality");
  console.log(`PASS [13/14] runOcrOnSession rolls back identity/correction/result/quality atomically and clears stale scan_quality on retry (${info.dialect})`);

  // ── 14. 审查 P1-3 + P1-4：本机来源会话走远端上传 previewOnly/draft 时隔离本机历史回执，已入库/有快照原卷拒绝远端预览重识别与草稿改写 ──
  const localUploadSid = await createScanSession({ ...streamConfig, cardId: isoCard.id, examId: localOnlyExamId, examOrigin: "local" });
  await runScanSession(localUploadSid, { ...streamConfig, cardId: isoCard.id, examId: localOnlyExamId, examOrigin: "local" }, () => {}, async () => ({
    ...fakeOkRec,
    questions: [{ questionNumber: 1, selectedOptions: ["A"], confidence: 0.99 }],
  }));
  // 14a) batch_preview 不混入本机考试 L 已有 91001 回执与 reviewCards，不把本批正常卷从 results 中踢掉
  const batchPreviewRes = await fetch(`${baseApi}/api/scanner/session/${localUploadSid}/results?previewOnly=1`, {
    headers: { "X-Api-Key": info.key },
  });
  assert.equal(batchPreviewRes.status, 200);
  const batchPreview = (await batchPreviewRes.json()) as { results: Array<{ studentId: string }>; failures: unknown[]; reviewCards?: unknown[] };
  assert.equal(batchPreview.results.length, 1, "本机来源会话在 previewOnly=1 下只演算当前批次，不得被本机历史成绩踢出 results");
  assert.equal(batchPreview.failures.length, 0);
  assert.equal((batchPreview.reviewCards ?? []).length, 0);

  // 重试资格检查必须只读，哪怕本批与已入库卷撞学号。
  const invalidRetry = await fetch(`${baseApi}/api/scanner/session/${localUploadSid}/retry`, {
    method: "POST", headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ groupId: "missing" }),
  });
  assert.equal(invalidRetry.status, 409);
  assert.equal(await db.get("SELECT group_id FROM scanner_submissions WHERE session_id=?", localUploadSid), null);
  assert.equal(Number((await db.get<{total_score: number}>(
    "SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", localOnlyExamId, localStudent.id
  ))?.total_score), 5);

  // 14b) 对已关联本机已保存/有快照回执的会话：previewOnly=true 的 /retry 返回 409 且绝不撤分；draft=true 订正被拒且不改 score_snapshot
  const localUploadRecords = await listScanRecords(localUploadSid);
  const savedSnapshotJson = JSON.stringify({
    score: { objective_score: 5, subjective_score: 0, total_score: 5 },
    questions: [{ question_number: "1", score_type: "objective", score: 5, selected_options: '["A"]' }],
  });
  await db.run(
    `INSERT INTO scanner_submissions (exam_id, session_id, group_id, student_number, state, previously_saved, pages_json, score_snapshot)
     VALUES (?, ?, '0', '91001', 'conflict', 1, ?, ?)`,
    localOnlyExamId,
    localUploadSid,
    JSON.stringify([{ recordId: localUploadRecords[0].id, pageNum: 1, side: "front" }]),
    savedSnapshotJson
  );
  // 制造该组识别失败使其可进入 /retry，验证 previewOnly=true 在 invalidate 前被 409 拦截
  await db.run("UPDATE twain_scan_records SET student_id = NULL, ocr_status = 'failed' WHERE id = ?", localUploadRecords[0].id);
  const retryBlockedRes = await fetch(`${baseApi}/api/scanner/session/${localUploadSid}/retry`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ groupId: "0", previewOnly: true }),
  });
  assert.equal(retryBlockedRes.status, 409, "已关联本机回执的原卷在 previewOnly=true 下必须拒绝重识别并返回 409");
  const intactReceipt = await db.get<{ state: string; score_snapshot: string | null }>(
    "SELECT state, score_snapshot FROM scanner_submissions WHERE session_id = ? AND group_id = '0'",
    localUploadSid
  );
  assert.equal(intactReceipt?.state, "conflict", "被拦截的 previewOnly /retry 不得改写已有本机回执状态");
  assert.equal(intactReceipt?.score_snapshot, savedSnapshotJson, "被拦截的 previewOnly /retry 不得清空 score_snapshot");

  // 恢复 student_id 后尝试 draft=true 订正：必须拒绝，不得改写 score_snapshot
  await db.run("UPDATE twain_scan_records SET student_id = '91001', ocr_status = 'done' WHERE id = ?", localUploadRecords[0].id);
  const localCorrGet = await fetch(`${baseApi}/api/scanner/session/${localUploadSid}/groups/0/correction`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  assert.equal(localCorrGet.status, 200);
  const localCorrDoc = (await localCorrGet.json()) as { pages: Array<{ sourceId: string; revision: number; selected: string[] }> };
  const draftBlockedRes = await fetch(`${baseApi}/api/scanner/session/${localUploadSid}/groups/0/correction`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      draft: true,
      pages: localCorrDoc.pages.map((p) => ({ sourceId: p.sourceId, revision: p.revision, selected: p.selected })),
    }),
  });
  assert.ok(draftBlockedRes.status >= 400, `已关联本机回执的原卷应拒绝 draft=true 改写（实际 HTTP ${draftBlockedRes.status}）`);
  const intactReceiptAfterDraft = await db.get<{ score_snapshot: string | null }>(
    "SELECT score_snapshot FROM scanner_submissions WHERE session_id = ? AND group_id = '0'",
    localUploadSid
  );
  assert.equal(intactReceiptAfterDraft?.score_snapshot, savedSnapshotJson, "draft=true 被拒后 score_snapshot 必须完好无损");

  // Helium P2-1：state = 'pending' 且 previously_saved = 0、score_snapshot IS NULL 的本机回执同样必须被 previewOnly /retry 与 draft=true 订正拦截
  await db.run(
    "UPDATE scanner_submissions SET state = 'pending', previously_saved = 0, score_snapshot = NULL WHERE session_id = ? AND group_id = '0'",
    localUploadSid
  );
  await db.run("UPDATE twain_scan_records SET student_id = NULL, ocr_status = 'failed' WHERE id = ?", localUploadRecords[0].id);
  const pendingRetryBlocked = await fetch(`${baseApi}/api/scanner/session/${localUploadSid}/retry`, {
    method: "POST",
    headers: { "X-Api-Key": info.key, "Content-Type": "application/json" },
    body: JSON.stringify({ groupId: "0", previewOnly: true }),
  });
  assert.equal(pendingRetryBlocked.status, 409, "pending 本机回执在 previewOnly=true 下也必须返回 409 拒绝重识别");
  await db.run("UPDATE twain_scan_records SET student_id = '91001', ocr_status = 'done' WHERE id = ?", localUploadRecords[0].id);
  const pendingDraftBlocked = await fetch(`${baseApi}/api/scanner/session/${localUploadSid}/groups/0/correction`, {
    method: "PUT",
    headers: { Authorization: `Bearer ${adminToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      draft: true,
      pages: localCorrDoc.pages.map((p) => ({ sourceId: p.sourceId, revision: p.revision, selected: p.selected })),
    }),
  });
  assert.ok(pendingDraftBlocked.status >= 400, `pending 本机回执同样必须拒绝 draft=true 订正（实际 HTTP ${pendingDraftBlocked.status}）`);
  console.log(`PASS [14/14] batch_preview isolates local historical receipts and previewOnly /retry + draft correction protect existing local receipts (${info.dialect})`);
  // 在本脚本独占的临时库还原 v72 会话结构，用正式启动入口升级并再次启动。
  const { initializeDatabase, initMariadbSchema } = await import("../src/server/db");
  for (const earlyBranch of [false, true]) {
    await db.run(info.dialect === "sqlite" ? "DROP INDEX idx_twain_sessions_exam"
      : "DROP INDEX idx_twain_sessions_exam ON twain_scan_sessions");
    await db.run("ALTER TABLE twain_scan_sessions DROP COLUMN exam_id");
    await db.run("ALTER TABLE twain_scan_sessions DROP COLUMN exam_origin");
    if (earlyBranch) {
      // 旧重判分支已登记 72/73，主线同号的两项结构都缺失。
      await db.run("ALTER TABLE subjective_question_images DROP COLUMN placement_json");
      await db.run("DELETE FROM schema_migrations WHERE version IN (74,75)");
    } else {
      await db.run("DELETE FROM schema_migrations WHERE version=73");
    }
    for (let boot = 0; boot < 2; boot++) {
      initializeDatabase();
      await initMariadbSchema();
      await db.all("SELECT placement_json FROM subjective_question_images LIMIT 1");
      const previous = await db.get("SELECT exam_id, exam_origin FROM twain_scan_sessions WHERE id=?", localUploadSid);
      assert.deepEqual(previous, { exam_id: null, exam_origin: null });
      const index = await db.get(info.dialect === "sqlite"
        ? "SELECT name FROM pragma_index_info('idx_twain_sessions_exam') WHERE name='exam_id'"
        : "SELECT COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='twain_scan_sessions' AND INDEX_NAME='idx_twain_sessions_exam' AND COLUMN_NAME='exam_id'");
      assert.ok(index, "升级后应能按 exam_id 索引扫描会话");
    }
    console.log(`PASS ${earlyBranch ? "early regrade" : "v72"} scanner session upgrade and restart (${info.dialect})`);
  }
} finally {
  for (const sid of activeBridgeSids) {
    try { cancelScanCleanup?.(sid); } catch { /* ignore */ }
  }
  if ((liveBridgeCountCleanup?.() ?? 0) > 0) {
    const cleanupDeadline = Date.now() + 3000;
    while ((liveBridgeCountCleanup?.() ?? 0) > 0 && Date.now() < cleanupDeadline) {
      await new Promise((r) => setTimeout(r, 30));
    }
  }
  if (originalBridge === undefined) delete process.env.SCANNER_BRIDGE_EXE;
  else process.env.SCANNER_BRIDGE_EXE = originalBridge;
  if (originalRecognizer === undefined) delete process.env.ANSWER_CARD_RECOGNIZER_EXE;
  else process.env.ANSWER_CARD_RECOGNIZER_EXE = originalRecognizer;
  await closeHttp?.();
  await fixture.close();
  process.chdir(cwd);
  await rm(root, { recursive: true, force: true });
}
