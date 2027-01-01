import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import sharp from "sharp";
import { buildLayout } from "../src/shared/layout";
import { createDefaultCard } from "../src/shared/defaultCard";

const temp = await mkdtemp(path.join(tmpdir(), "projectx-essay-review-"));
const originalCwd = process.cwd();
process.chdir(temp);
process.env.PROJECTX_DB_PATH = path.join(temp, "review.db");
process.env.ANSWER_CARD_DATA_DIR = path.join(temp, "data");
process.env.PROJECTX_TOKEN_DIR = path.join(temp, "tokens");
process.env.PROJECTX_AUTH_ENFORCE = "1";
const mariadb = process.env.ESSAY_REVIEW_MARIADB === "1";
if (mariadb) {
  assert.equal(process.env.PROJECTX_MARIADB_HOST, "127.0.0.1");
  assert.match(process.env.PROJECTX_MARIADB_DATABASE ?? "", /^projectx_essay_review(?:_[a-z0-9]+)*$/);
} else {
  for (const key of Object.keys(process.env)) if (/^PROJECTX_(MARIADB|MYSQL)_/.test(key)) delete process.env[key];
}
const { getMysqlDb, hashPassword, closeDatabase } = await import("../src/server/db");
const db = getMysqlDb();
if (mariadb) assert.equal((await db.all("SHOW TABLES")).length, 0);
const { createApp } = await import("../src/apps/answer-card/server/index");
const { authService } = await import("../src/server/services/AuthService");
const { CardRepository } = await import("../src/server/repositories/CardRepository");
const { UserRepository } = await import("../src/server/repositories/UserRepository");
const { getPoolSummary, getPoolEntries, claimNextPaper, claimSpecificPaper, releasePaper } = await import("../src/server/services/ReviewPoolService");
const { listReviewBlocks, submitReviewCropScores } = await import("../src/server/services/ReviewService");
const { upsertBlockConfig } = await import("../src/server/services/BlockGradingConfigService");
const app = await createApp();
const server = app.listen(0, "127.0.0.1");
await once(server, "listening");
const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
try {
  const card = createDefaultCard("00190281", "yuwen", "A3");
  const essayId = "chinese-essay";
  const normalId = "chinese-short";
  const splitCases = [
    { id: "sparse", first: 4, maxima: [1.5, 1.5, 1.75], total: 4, expected: [1.5, 1.5, 1] },
    { id: "gap", first: 7, maxima: [1.4, 1.4, 1.4], total: 3, expected: [1, 1, 1] },
  ];
  card.bodyBlocks = [
    { id: essayId, type: "subjective", title: "作文", blockKind: "essay", questions: [{
      id: "long-q", number: 1, score: 60, style: "plain_subjective", kind: "plain_box", minHeightMm: 40,
      essayGrid: { columns: 0, rows: 0, cellWidthMm: 7, cellHeightMm: 7, targetChars: 2300,
        showTitle: true, lineColor: "#a00000", lineWidthMm: 0.15, showFrame: true, showWordScale: true },
    }] },
    { id: normalId, type: "subjective", title: "简答", blockKind: "answer", questions: [{
      id: "short-q", number: 2, score: 5.5, style: "plain_subjective", kind: "plain_box", minHeightMm: 30,
    }, {
      id: "short-q3", number: 3, score: 3, style: "plain_subjective", kind: "plain_box", minHeightMm: 30,
    }] },
  ];
  for (const test of splitCases) {
    card.bodyBlocks.push({ id: test.id, type: "subjective", title: test.id, blockKind: "answer",
      questions: test.maxima.map((score, i) => ({ id: test.id + i, number: test.first + i,
        score, style: "plain_subjective", kind: "plain_box", minHeightMm: 30 })) });
  }
  const blankId = "continued-blank";
  card.bodyBlocks.push({ id: blankId, type: "subjective", blockKind: "fill_blank", title: "填空题",
    questions: Array.from({ length: 240 }, (_, i) => ({
      id: "blank-" + i, number: 11 + i, score: i === 0 ? 15 : 0, kind: "blank", style: "plain_subjective", minHeightMm: 12,
    })),
  });
  const cards = new CardRepository(db);
  await cards.createCard(card);
  await cards.updateCard(card);
  const exam = (await db.run("INSERT INTO exams(name,card_id,exam_mode,status) VALUES (?,?,'quiz','grading')", "作文评阅", card.id)).lastInsertRowid;
  const pwd = randomUUID();
  const hash = await hashPassword(pwd);
  async function user(name: string, role: number, no: string | null = null) {
    return (await db.run("INSERT INTO users(username,name,password_hash,role_id,student_number) VALUES (?,?,?,?,?)", name, name, hash, role, no)).lastInsertRowid;
  }
  const a = await user("first", 2), b = await user("second", 2), arb = await user("arbitrator", 2);
  const student = await user("pupil", 3, "80001");
  const other = await user("another", 3, "80002");
  const tokens = new Map<string,string>();
  for (const username of ["first", "second", "arbitrator", "pupil", "another"]) {
    const login = await authService.login(username, pwd);
    assert.ok(login.token);
    tokens.set(username, login.token);
  }
  async function request(username: string, route: string, body?: object) {
    return fetch(base + route, { method: body ? "POST" : "GET", headers: {
      Authorization: "Bearer " + tokens.get(username), "Content-Type": "application/json",
    }, ...(body ? { body: JSON.stringify(body) } : {}) });
  }
  for (const [teacher, ids] of [[a, [student]], [b, [other]]] as const) {
    await db.run("INSERT INTO review_assignments (exam_id,block_id,teacher_id,assigned_student_ids,student_count) VALUES (?,?,?,?,1)",
      exam, essayId, teacher, JSON.stringify(ids));
  }
  // 提交/改票走 HTTP 路由时按题块校验授权（requireGradingScope）：普通作答块也要显式分配，
  // 不写 assigned_student_ids 表示整块可阅，不改变逐生切片用例。
  for (const teacher of [a, b]) {
    await db.run("INSERT INTO review_assignments (exam_id,block_id,teacher_id) VALUES (?,?,?)", exam, normalId, teacher);
    for (const test of splitCases) {
      await db.run("INSERT INTO review_assignments (exam_id,block_id,teacher_id) VALUES (?,?,?)", exam, test.id, teacher);
    }
  }
  await upsertBlockConfig(exam, "__default__", { reviewMode: 2, scoringMode: "per_question", hasHalfPoint: 1 }, db);
  await db.run("INSERT INTO student_scores(exam_id,student_id,objective_score,subjective_score,total_score) VALUES (?,?,0,0,0)", exam, student);
  const parts = buildLayout(card).pages.flatMap(page => page.blocks.flatMap((block, i) =>
    block.blockId === essayId ? [{ id: randomUUID(), page: page.pageNumber, segment: i + 1 }] : []));
  assert.ok(parts.length > 3 && new Set(parts.map(p => p.page)).size > 1, "作文同时跨栏和跨页");
  const source = (page: number) => "page-" + page;
  const file = (id: string) => path.join(temp, id + ".png");
  async function insert(id: string, page: number, segment: number, block = essayId,
    sourceType = "twain_scan_record", recordId = source(page), owner = student) {
    const definition = card.bodyBlocks.find(item => item.id === block);
    assert.ok(definition?.type === "subjective");
    await sharp({ create: { width: 9 + segment, height: 13 + page, channels: 3, background: "#459ABC" } }).png().toFile(file(id));
    await db.run(`INSERT INTO answer_block_crops(id,card_id,exam_id,student_id,student_number,source_type,source_record_id,
      block_id,block_title,block_type,page_number,segment_index,question_numbers,rect_json,image_path,width_px,height_px,dpi)
      VALUES (?,?,?,?,?,?,?,?,?,'subjective',?,?,?,'{}',?,?,?,150)`,
      id, card.id, exam, owner, owner === student ? "80001" : "80002", sourceType, recordId, block, block === essayId ? "作文" : "简答", page, segment,
      JSON.stringify(definition.questions.map(q => q.number)), file(id), 9 + segment, 13 + page);
  }
  const pages = [...new Set(parts.map(p => p.page))].map(page => ({ recordId: source(page), pageNum: page, layoutPage: page, side: "front" }));
  const receipt = (pages: object[]) => db.run("UPDATE scanner_submissions SET pages_json=? WHERE exam_id=? AND group_id='first'", JSON.stringify(pages), exam);
  await db.run("INSERT INTO scanner_submissions(exam_id,session_id,group_id,student_number,state,pages_json) VALUES (?,'scanner','first','80001','saved',?)",exam,JSON.stringify(pages));
  const originalDir = path.join(temp, "data", "scanner");
  await mkdir(originalDir, { recursive: true });
  await db.run(`INSERT INTO twain_scan_sessions(id,card_id,name,status,page_count) VALUES ('scanner',?,'作文原卷','completed',?)`, card.id, pages.length);
  const originalFiles = new Map<number, string>();
  for (const page of pages) {
    const originalPath = path.join(originalDir, `original-${page.pageNum}.png`);
    await sharp({ create: { width: 40 + page.layoutPage, height: 60, channels: 3, background: "#DDEeff" } }).png().toFile(originalPath);
    originalFiles.set(page.layoutPage, originalPath);
    await db.run(`INSERT INTO twain_scan_records(id,session_id,card_id,student_id,image_path,page_num,side,ocr_status)
      VALUES (?,?,?,?,?,?,?,'done')`, page.recordId, "scanner", card.id, "80001", originalPath, page.pageNum, page.side);
  }
  const [first, ...rest] = parts;
  for (const p of [...rest].reverse()) await insert(p.id, p.page, p.segment);
  const pool = () => getPoolSummary(exam, essayId, a, db);
  assert.equal((await pool()).inPoolCount, 0);
  await assert.rejects(claimNextPaper(exam, essayId, a, db), /作文切图/);
  await insert(first.id, first.page, first.segment);
  await receipt(pages.slice(0, -1));
  await assert.rejects(claimNextPaper(exam, essayId, a, db), /归属/);
  await receipt(pages);
  assert.equal((await pool()).totalCount, 1);
  await rename(file(first.id), file(first.id) + ".pending");
  assert.equal((await pool()).inPoolCount, 0);
  await assert.rejects(claimNextPaper(exam, essayId, a, db), /文件缺失/);
  await rename(file(first.id) + ".pending", file(first.id));
  assert.equal((await pool()).inPoolCount, 1);
  const users = new UserRepository();
  await users.updateUser(student, { student_number: "80901" });
  await users.updateUser(other, { student_number: "80001" });
  assert.equal((await pool()).inPoolCount, 1, "改学号和旧号复用后领到原学生的作文");
  const renamed = await claimNextPaper(exam, essayId, a, db);
  assert.equal(renamed.studentId, student);
  assert.deepEqual(renamed.reviewImages?.map(p => p.id), parts.map(p => p.id));
  assert.equal(renamed.hasHalfPoint, 1, "领取结果继承考试的半分选项");
  assert.equal((await listReviewBlocks(exam, db)).find(r => r.blockId === essayId)?.hasHalfPoint, 1);
  await releasePaper(exam, essayId, renamed.id, a, db);

  // A second student's saved receipt uses the old number and different physical pages.
  // A replay claiming one of the first answer's pages is ambiguous until withdrawn.
  const otherPages = pages.map(p => ({ ...p, recordId: "second-" + p.recordId }));
  await db.run(`INSERT INTO scanner_submissions(exam_id,session_id,group_id,student_number,state,pages_json)
    VALUES (?,'second-scanner','second','80001','saved',?)`, exam, JSON.stringify(otherPages));
  assert.equal((await pool()).inPoolCount, 1);
  const conflictPages = [...otherPages];
  conflictPages[0] = pages[0];
  await db.run("UPDATE scanner_submissions SET pages_json=? WHERE exam_id=? AND group_id='second'", JSON.stringify(conflictPages), exam);
  assert.equal((await pool()).inPoolCount, 0);
  await db.run("UPDATE scanner_submissions SET state='superseded' WHERE exam_id=? AND group_id='second'", exam);
  assert.equal((await pool()).inPoolCount, 1);
  const last = parts.at(-1)!;
  // Pre-upgrade queue already has a claim on a continuation. Keep this unit's identity and vote history.
  await db.run("UPDATE answer_block_crops SET claimed_by=? WHERE id=?", a, last.id);
  const [legacy] = await getPoolEntries(exam, essayId, { claimedBy: a }, db);
  assert.equal(legacy.id, last.id);
  assert.deepEqual(legacy.reviewImages?.map(p => p.id), parts.map(p => p.id));
  assert.equal((await listReviewBlocks(exam, db)).find(r => r.blockId === essayId)?.totalCount, 1);
  await assert.rejects(claimSpecificPaper(exam, essayId, first.id, a, db), /整篇作文/);
  const submit = (id: string, teacher: number, score: number, isAdmin = false) => submitReviewCropScores({
    examId: exam, cropId: id, userId: teacher, isAdmin, scores: [{ questionNumber: 1, scoreType: "subjective", score }],
  }, db);
  await assert.rejects(submit(first.id, a, 19, true), /整篇作文/);
  const images = legacy.reviewImages!;
  for (const image of images) {
    const response = await request("first", image.imageUrl);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(file(image.id)));
    assert.equal((await request("second", image.imageUrl)).status, 403, "首评按学生切片");
    assert.equal((await request("another", image.imageUrl)).status, 403, "切图只供所属学生访问");
  }
  await rename(file(first.id), file(first.id) + ".pending");
  await assert.rejects(submit(last.id, a, 20), /文件缺失/);
  await rename(file(first.id) + ".pending", file(first.id));
  const submitUrl = `/api/review/exams/${exam}/block-crops/${last.id}/submit`;
  async function rejectDraft(reviewer: string, score: number) {
    const before = await db.get("SELECT claimed_by,review_round,score_breakdown,status FROM answer_block_crops WHERE id=?", last.id);
    const response = await request(reviewer, submitUrl, { scores: [{ questionNumber: 1, scoreType: "subjective", score }] });
    assert.equal(response.status, 422, await response.clone().text());
    const after = await db.get("SELECT claimed_by,review_round,score_breakdown,status FROM answer_block_crops WHERE id=?", last.id);
    assert.deepEqual(after, before);
    assert.equal(await db.get("SELECT score FROM question_scores WHERE exam_id=? AND student_id=? AND question_number=1", exam, student), null);
    assert.equal((await db.get("SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student)).total_score, 0);
  }
  await rejectDraft("first", 20.25);
  assert.equal((await submit(last.id, a, 20.5)).status, "pending");
  const vote = await db.get("SELECT score_breakdown FROM answer_block_crops WHERE id=?", last.id);
  assert.equal(JSON.parse(vote.score_breakdown)[0].questionScores["1"], 20.5);
  await upsertBlockConfig(exam, essayId, { reviewMode: 2, scoringMode: "per_question", disputeThreshold: 1, arbitratorId: arb, hasHalfPoint: 0 }, db);
  const disputesRoute = `/api/review-arbitration/exams/${exam}/disputes`;
  const zeroDisputes = await (await request("arbitrator", disputesRoute)).json();
  assert.equal(zeroDisputes.canArbitrate, true, "零争议时仍返回指定仲裁能力");
  assert.deepEqual(zeroDisputes.data, []);
  const nonArbitratorList = await request("first", disputesRoute);
  assert.equal(nonArbitratorList.status, 200);
  const nonArbitratorBody = await nonArbitratorList.json();
  assert.equal(nonArbitratorBody.canArbitrate, false);
  assert.deepEqual(nonArbitratorBody.data, [], "普通阅卷人只读取自己被指定仲裁的争议");
  assert.equal((await request("pupil", disputesRoute)).status, 403, "学生即使考试可见也无 GRADE_READ 列表权限");
  assert.equal((await listReviewBlocks(exam, db)).find(r => r.blockId === essayId)?.hasHalfPoint, 0);
  for (const image of images) assert.equal((await request("second", image.imageUrl)).status, 200, "复核教师可阅读全文");
  const secondReview = await claimNextPaper(exam, essayId, b, db);
  assert.equal(secondReview.id, last.id);
  assert.equal(secondReview.hasHalfPoint, 0, "题块显式关闭半分覆盖考试默认设置");
  await rejectDraft("second", 42.5);
  assert.equal((await submit(last.id, b, 40)).status, "disputed");
  const disputes = (await (await request("arbitrator", disputesRoute)).json()).data;
  assert.deepEqual(disputes.map((d: { cropId: string }) => d.cropId), [last.id]);
  assert.equal(disputes[0].canArbitrate, undefined);
  assert.equal("studentId" in disputes[0], false, "争议响应不暴露无关学生 ID");
  assert.deepEqual(disputes[0].questions, [{ number: 1, maxScore: 60, step: 1 }], "每题返回权威满分与步长");
  assert.deepEqual(disputes[0].scores.map((s: { reviewerName: string }) => s.reviewerName), ["first", "second"]);
  assert.equal(disputes[0].scores.some((s: object) => "reviewerId" in s), false, "响应只返回评阅人姓名");
  assert.equal(disputes[0].cropImageUrl, `/api/answer-block-crops/${last.id}/image`);
  assert.deepEqual(disputes[0].reviewImages.map((p: { id: string }) => p.id), parts.map(p => p.id));
  const expectedOriginalPages = [...new Set(parts.map(p => p.page))].sort((a, b) => a - b);
  assert.deepEqual(disputes[0].originalPages.map((p: { pageNumber: number }) => p.pageNumber), expectedOriginalPages);
  for (const image of images) assert.equal((await request("arbitrator", image.imageUrl)).status, 200, "指定仲裁人可阅读全文");
  for (const page of disputes[0].originalPages) {
    const response = await request("arbitrator", page.imageUrl);
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(originalFiles.get(page.pageNumber)!));
    assert.equal((await request("first", page.imageUrl)).status, 403, "非指定仲裁人不能读取争议原卷页");
    assert.equal((await request("another", page.imageUrl)).status, 403, "其他学生不能读取争议原卷页");
  }
  const lastOriginal = disputes[0].originalPages.at(-1).imageUrl;
  assert.equal((await request("arbitrator", `/api/review-arbitration/crops/${last.id}/original-pages/999/image`)).status, 404, "不能按页码跨卷读取原卷");
  const resolve = (id: string) => request("arbitrator", `/api/review-arbitration/crops/${id}/resolve`, { questionScores: { 1: 32 } });
  // 旧单题接口（score）空值不能被当成显式 0 分写成绩；显式 0 才是合法分值。
  const legacyResolve = (id: string, score: unknown) => request("arbitrator", `/api/review-arbitration/crops/${id}/resolve`, { score });
  const nullScore = await legacyResolve(last.id, null);
  assert.equal(nullScore.status, 400, await nullScore.clone().text());
  assert.equal((await db.get("SELECT final_score,status FROM answer_block_crops WHERE id=?", last.id)).final_score, null, "空分值不写最终分");
  assert.equal((await db.get("SELECT COUNT(*) AS c FROM question_scores WHERE exam_id=? AND student_id=?", exam, student)).c, 0, "空分值不写逐题成绩");
  // 显式 0 分要通过分值校验（状态检查之外的独立证据）：同一校验器同时服务弹窗与旧接口。
  const { validateArbitrationScores } = await import("../src/shared/arbitration");
  const zeroRule = [{ number: 1, maxScore: 60, step: 1 }];
  assert.equal(validateArbitrationScores([1], zeroRule, { 1: 0 }).ok, true, "显式 0 分是合法仲裁分值");
  assert.equal(validateArbitrationScores([1], zeroRule, { 1: null }).ok, false, "题目空值不通过分值校验");
  assert.equal(validateArbitrationScores([1], zeroRule, null).ok, false, "整体缺省不通过分值校验");
  // 权威满分带小数、步长仍是 1 时，满分本身就是合法端点（2.5/1 除不尽不该拒绝）。
  const fractionalRule = [{ number: 1, maxScore: 2.5, step: 1 }];
  assert.equal(validateArbitrationScores([1], fractionalRule, { 1: 2.5 }).ok, true, "小数满分可以按满分提交");
  assert.equal(validateArbitrationScores([1], fractionalRule, { 1: 2.4 }).ok, false, "非满分仍须按步长填写");
  assert.equal((await resolve(first.id)).status, 409);
  const resolved = await resolve(last.id);
  assert.equal(resolved.status, 200, await resolved.clone().text());
  assert.equal((await request("arbitrator", lastOriginal)).status, 200, "提交仲裁后本人仍可继续查看原卷");
  assert.equal((await request("first", lastOriginal)).status, 409, "其他人不能再读取已处理争议的原卷页");
  assert.equal((await resolved.json()).finalScore, 32);
  assert.deepEqual(await db.all("SELECT question_number,score FROM question_scores WHERE exam_id=? AND student_id=?", exam, student), [{ question_number: 1, score: 32 }]);
  assert.equal((await db.get("SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student)).total_score, 32);
  assert.equal((await pool()).reviewedCount, 1);
  await assert.rejects(claimNextPaper(exam, essayId, a, db), /暂无/);
  await insert("short-first", 1, 8, normalId);
  await insert("short-second", 2, 8, normalId);
  assert.equal((await getPoolSummary(exam, normalId, a, db)).totalCount, 2);
  await upsertBlockConfig(exam, normalId, { reviewMode: 2, rounding: "ceil", scoringMode: "per_question", hasHalfPoint: 0 }, db);
  const short = await claimNextPaper(exam, normalId, a, db);
  const secondShort = await claimNextPaper(exam, normalId, b, db);
  assert.notEqual(short.id, secondShort.id);
  const shortScores = [
    { questionNumber: 2, scoreType: "subjective", score: 5.5 },
    { questionNumber: 3, scoreType: "subjective", score: 1 },
  ];
  const submitFull = (teacher: string) => request(teacher, `/api/review/exams/${exam}/block-crops/${short.id}/submit`, { scores: shortScores });
  const firstFull = await submitFull("first");
  assert.equal(firstFull.status, 200, await firstFull.clone().text());
  assert.equal((await firstFull.json()).status, "pending");
  await claimSpecificPaper(exam, normalId, short.id, b, db);
  const secondFull = await submitFull("second");
  assert.equal(secondFull.status, 200, await secondFull.clone().text());
  const readShortScores = () => db.all("SELECT question_number,score,max_score FROM question_scores WHERE exam_id=? AND student_id=? AND question_number IN (2,3) ORDER BY question_number", exam, student);
  async function verifyShortTotals(result: { finalScore: number; totalScore: number }, cropId: string, expected: number) {
    assert.equal(result.finalScore, expected);
    assert.equal(result.totalScore, 32 + expected);
    assert.equal((await db.get("SELECT final_score FROM answer_block_crops WHERE id=?", cropId)).final_score, expected);
    assert.equal((await db.get("SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student)).total_score, 32 + expected);
  }
  await verifyShortTotals(await secondFull.json(), short.id, 6.5);
  assert.deepEqual(await readShortScores(), [{ question_number: 2, score: 5.5, max_score: 5.5 }, { question_number: 3, score: 1, max_score: 3 }]);
  // 已入库改票（评审 P1）：过阈值的修订票整票拒绝，正式分/逐题分/总分不动；
  // 相同分数的修订票不触发自动撤回；分数真的变化才更新正式分并按策略撤回公布。
  {
    const readShortCrop = () => db.get("SELECT status,final_score,review_round,score_breakdown FROM answer_block_crops WHERE id=?", short.id);
    const lastVoteVersion = async () => {
      const votes = JSON.parse((await readShortCrop()).score_breakdown) as Array<{ round: number; reviewedAt: string }>;
      const last = votes.at(-1)!;
      return `${last.round}:${last.reviewedAt}`;
    };
    const amendShort = async (scores: Array<{ questionNumber: number; scoreType: string; score: number }>) =>
      request("second", `/api/review/exams/${exam}/block-crops/${short.id}/amend`, { scores, expectedVersion: await lastVoteVersion() });
    const readStudentMarks = () => db.all("SELECT question_number,score FROM question_scores WHERE exam_id=? AND student_id=? ORDER BY question_number", exam, student);
    const readStudentTotal = () => db.get("SELECT objective_score,subjective_score,total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student);
    await db.run("INSERT INTO system_settings (`key`, value) VALUES ('auto_unpublish_on_score_change', '1')");
    await db.run("UPDATE exams SET score_published = 1 WHERE id = ?", exam);
    const roundBeforeAmend = Number((await readShortCrop()).review_round);
    const marksBeforeAmend = await readStudentMarks();
    const totalBeforeAmend = await readStudentTotal();
    const identical = await amendShort([{ questionNumber: 2, scoreType: "subjective", score: 5.5 }, { questionNumber: 3, scoreType: "subjective", score: 1 }]);
    assert.equal(identical.status, 200, await identical.clone().text());
    assert.equal((await identical.json()).finalScore, 6.5);
    const roundAfterIdentical = Number((await readShortCrop()).review_round);
    assert.equal(roundAfterIdentical, roundBeforeAmend + 1, "相同分数的修订票按改票追加一轮");
    assert.equal((await db.get("SELECT score_published FROM exams WHERE id=?", exam)).score_published, 1, "总分未变化时不自动撤回公布");
    assert.equal((await db.get("SELECT COUNT(*) AS c FROM exam_publish_events WHERE exam_id=?", exam)).c, 0, "总分未变化时不写撤回审计");
    // 该块未显式设阈值，建行默认 2：3 分对 6.5 分差 3.5 过阈值。
    const disputedAmend = await amendShort([{ questionNumber: 2, scoreType: "subjective", score: 2 }, { questionNumber: 3, scoreType: "subjective", score: 1 }]);
    assert.equal(disputedAmend.status, 422, await disputedAmend.clone().text());
    assert.match((await disputedAmend.json()).message, /争议/);
    const afterReject = await readShortCrop();
    assert.equal(afterReject.status, "reviewed", "被拒的改票不把已批卷推入争议");
    assert.equal(afterReject.final_score, 6.5, "被拒的改票保留旧正式分");
    assert.equal(Number(afterReject.review_round), roundAfterIdentical, "被拒的改票不追加票");
    assert.deepEqual(await readStudentMarks(), marksBeforeAmend, "被拒的改票不写逐题成绩");
    assert.deepEqual(await readStudentTotal(), totalBeforeAmend, "被拒的改票不动学生总分");
    // 阈值内（6.5 对 8.5，分差 2 ≤ 2）：逐题取整后 5.5 + ceil(2) = 7.5。
    const changedAmend = await amendShort([{ questionNumber: 2, scoreType: "subjective", score: 5.5 }, { questionNumber: 3, scoreType: "subjective", score: 3 }]);
    assert.equal(changedAmend.status, 200, await changedAmend.clone().text());
    assert.equal((await changedAmend.json()).finalScore, 7.5);
    assert.equal((await db.get("SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student)).total_score, 39.5, "阈值内改票写回新的正式总分");
    assert.equal((await db.get("SELECT score_published FROM exams WHERE id=?", exam)).score_published, 0, "分数真的变化时按策略撤回公布");
    assert.deepEqual(await db.all("SELECT action,reason FROM exam_publish_events WHERE exam_id=?", exam), [{ action: "unpublish", reason: "网阅评分自动撤回" }]);
    // 评审 P1：总分相同、逐题正式分互换同样是成绩变更，也必须按策略撤回。
    // 用 half 取整 + 允许半分，才能构造「各题互换、总分不变」的合法修订票。
    await upsertBlockConfig(exam, normalId, { rounding: "half", reviewMode: 2, scoringMode: "per_question", hasHalfPoint: 1 }, db);
    await db.run("UPDATE exams SET score_published = 1 WHERE id = ?", exam);
    await db.run("DELETE FROM exam_publish_events WHERE exam_id = ?", exam);
    const swapSetup = await amendShort([{ questionNumber: 2, scoreType: "subjective", score: 4.5 }, { questionNumber: 3, scoreType: "subjective", score: 3 }]);
    assert.equal(swapSetup.status, 200, await swapSetup.clone().text());
    assert.equal((await swapSetup.json()).finalScore, 7);
    assert.equal((await db.get("SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student)).total_score, 39);
    await db.run("UPDATE exams SET score_published = 1 WHERE id = ?", exam);
    await db.run("DELETE FROM exam_publish_events WHERE exam_id = ?", exam);
    // 分析缓存没有 TTL：逐题正式分互换而总分不变时不会触发排名重算，改票落库后必须
    // 主动失效，否则逐题分析会一直拿着旧分数。
    const { analysisCache } = await import("../src/server/services/analysisCache");
    const analysisCacheKey = `verify:${exam}:all`;
    analysisCache.set(analysisCacheKey, { stale: true });
    assert.ok(analysisCache.get(analysisCacheKey), "分析缓存夹具已写入");
    const swapped = await amendShort([{ questionNumber: 2, scoreType: "subjective", score: 5.5 }, { questionNumber: 3, scoreType: "subjective", score: 2 }]);
    assert.equal(analysisCache.get(analysisCacheKey), undefined, "逐题分互换（总分不变）后分析缓存被失效");
    assert.equal(swapped.status, 200, await swapped.clone().text());
    assert.equal((await swapped.json()).finalScore, 7, "总分不变但逐题分互换");
    assert.equal((await db.get("SELECT total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student)).total_score, 39, "学生总分不变");
    assert.equal((await db.get("SELECT score_published FROM exams WHERE id=?", exam)).score_published, 0, "逐题正式分变化同样按策略撤回公布");
    assert.deepEqual(await db.all("SELECT action,reason FROM exam_publish_events WHERE exam_id=?", exam), [{ action: "unpublish", reason: "网阅评分自动撤回" }]);
    await upsertBlockConfig(exam, normalId, { rounding: "ceil", reviewMode: 2, scoringMode: "per_question", hasHalfPoint: 0 }, db);
    await db.run("DELETE FROM system_settings WHERE `key`='auto_unpublish_on_score_change'");
  }
  await upsertBlockConfig(exam, normalId, { reviewMode: 1, scoringMode: "block_total", scoreDistribution: "equal", hasHalfPoint: 0 }, db);
  const submitShortTotal = (total: number) => request("second", `/api/review/exams/${exam}/block-crops/${secondShort.id}/submit`, {
    scores: shortScores, blockTotalScore: total,
  });
  assert.equal((await submitShortTotal(7.5)).status, 422);
  const blockFull = await submitShortTotal(8.5);
  assert.equal(blockFull.status, 200, await blockFull.clone().text());
  await verifyShortTotals(await blockFull.json(), secondShort.id, 8.5);
  assert.deepEqual(await readShortScores(), [{ question_number: 2, score: 5.5, max_score: 5.5 }, { question_number: 3, score: 3, max_score: 3 }]);
  for (const test of splitCases) for (const mode of ["equal", "proportional"] as const) {
    const cropId = test.id + "-" + mode;
    await upsertBlockConfig(exam, test.id, { reviewMode: 2, rounding: "ceil", scoringMode: "block_total", scoreDistribution: mode, hasHalfPoint: 0 }, db);
    await insert(cropId, 1, mode === "equal" ? 10 : 11, test.id);
    await claimSpecificPaper(exam, test.id, cropId, a, db);
    const scores = test.maxima.map((_, i) => ({ questionNumber: test.first + i, scoreType: "subjective" }));
    const vote = (teacher: string, total: number) => request(teacher, `/api/review/exams/${exam}/block-crops/${cropId}/submit`, {
      scores: teacher === "first" ? scores : [...scores].reverse(), blockTotalScore: total,
    });
    const readVotes = () => db.get("SELECT status,claimed_by,review_round,score_breakdown,final_score FROM answer_block_crops WHERE id=?", cropId);
    const readMarks = () => db.all("SELECT question_number,score FROM question_scores WHERE exam_id=? AND student_id=? AND block_id=? ORDER BY question_number", exam, student, test.id);
    const readTotal = () => db.get("SELECT subjective_score,total_score FROM student_scores WHERE exam_id=? AND student_id=?", exam, student);
    const marksBefore = await readMarks();
    const totalBefore = await readTotal();
    async function rejectUnreachable(teacher: string) {
      const before = await readVotes();
      const rejected = await vote(teacher, 4);
      assert.equal(rejected.status, 422, await rejected.clone().text());
      assert.match((await rejected.json()).message, /无法.*拆分/);
      assert.deepEqual(await readVotes(), before);
      assert.deepEqual(await readMarks(), marksBefore);
      assert.deepEqual(await readTotal(), totalBefore);
    }
    if (test.id === "gap") await rejectUnreachable("first");
    const firstVote = await vote("first", test.total);
    assert.equal(firstVote.status, 200, await firstVote.clone().text());
    assert.equal((await firstVote.json()).status, "pending");
    await claimSpecificPaper(exam, test.id, cropId, b, db);
    if (test.id === "gap") await rejectUnreachable("second");
    const secondVote = await vote("second", test.total);
    assert.equal(secondVote.status, 200, await secondVote.clone().text());
    const result = await secondVote.json();
    const expectedExam = totalBefore.total_score - marksBefore.reduce((sum, row) => sum + row.score, 0) + test.total;
    assert.equal(result.finalScore, test.total);
    assert.equal(result.totalScore, expectedExam);
    assert.equal((await readTotal()).total_score, expectedExam);
    const final = await readVotes();
    assert.equal(final.final_score, test.total);
    for (const ballot of JSON.parse(final.score_breakdown)) {
      assert.deepEqual(scores.map(s => ballot.questionScores[s.questionNumber]), test.expected);
    }
    assert.deepEqual((await readMarks()).map(row => row.score), test.expected);
  }
  // An import regrade keeps its earlier database rows. A missing page in the new
  // batch must not be replaced with a matching page from the student's older copy.
  async function importedBatch() {
    const batch = (await db.run("INSERT INTO scan_batches(exam_id,status) VALUES (?,'done')", exam)).lastInsertRowid;
    const records = new Map<number, string>();
    for (const page of pages) {
      const row = await db.run("INSERT INTO scan_records(batch_id,student_id,student_number) VALUES (?,?,'80002')", batch, other);
      records.set(page.layoutPage, String(row.lastInsertRowid));
    }
    return records;
  }
  const oldBatch = await importedBatch();
  for (const p of parts) await insert("old-" + p.id, p.page, p.segment, essayId, "scan_record", oldBatch.get(p.page), other);
  const newBatch = await importedBatch();
  for (const p of rest) await insert("new-" + p.id, p.page, p.segment, essayId, "scan_record", newBatch.get(p.page), other);
  await assert.rejects(claimNextPaper(exam, essayId, b, db), /作文切图/);
  await insert("new-" + first.id, first.page, first.segment, essayId, "scan_record", newBatch.get(first.page), other);
  await assert.rejects(claimSpecificPaper(exam, essayId, "old-" + first.id, b, db), /整篇作文/);
  await upsertBlockConfig(exam, essayId, { scoringMode: "block_total", reviewMode: 1 }, db);
  const imported = await claimNextPaper(exam, essayId, b, db);
  assert.deepEqual(imported.reviewImages?.map(p => p.id), parts.map(p => "new-" + p.id));
  const finished = await submitReviewCropScores({ examId: exam, cropId: imported.id, userId: b, blockTotalScore: 45,
    scores: [{ questionNumber: 1, score: 0, scoreType: "subjective" }] }, db);
  assert.equal(finished.finalScore, 45);
  assert.equal((await pool()).reviewedCount, 2);
  // 排名/百分位批量写回（评审 P1 回归）：绑定参数按 SQL 分组顺序，两名学生逐行断言。
  // 交错绑定会让第二行名次保持旧值、百分位被写成名次。
  const { recomputeExamRankings } = await import("../src/server/services/rankingUpdate");
  const rankExam = Number((await db.run("INSERT INTO exams(name,card_id,exam_mode,status) VALUES (?,?,'quiz','grading')", "排名绑定", card.id)).lastInsertRowid);
  await db.run("INSERT INTO student_scores(exam_id,student_id,objective_score,subjective_score,total_score,`rank`,percentile) VALUES (?,?,0,0,?,99,99)", rankExam, student, 90);
  await db.run("INSERT INTO student_scores(exam_id,student_id,objective_score,subjective_score,total_score,`rank`,percentile) VALUES (?,?,0,0,?,99,99)", rankExam, other, 80);
  const rankRecalc = await recomputeExamRankings(db, rankExam);
  assert.equal(rankRecalc.rankingsRecalculated, true);
  const ranked = await db.all("SELECT student_id,total_score,`rank`,percentile FROM student_scores WHERE exam_id=? ORDER BY student_id", rankExam) as Array<{ student_id: number; total_score: number; rank: number; percentile: number }>;
  assert.deepEqual(
    ranked.map(row => [Number(row.student_id), row.total_score, row.rank, row.percentile]),
    [[student, 90, 1, 100], [other, 80, 2, 0]],
    "两名学生逐行：名次 1/2、百分位 100/0"
  );
  // 特权阅卷人的可领份数不能被持有量配额截断：领取接口对管理员/学年主任豁免配额，
  // 题块选择页若把 remainingForMe 截成 0，就会把可进入的题块显示成「已完成」。
  {
    const { getAvailableBlocksForTeacher } = await import("../src/server/services/ReviewAssignmentService");
    const { MAX_HELD_PAPERS_TOTAL } = await import("../src/shared/reviewPoolLimits");
    const quotaAdmin = await user("quota-admin", 1);
    for (let index = 0; index < MAX_HELD_PAPERS_TOTAL; index += 1) {
      await db.run(`INSERT INTO answer_block_crops(id,card_id,exam_id,student_id,source_type,source_record_id,
        block_id,block_type,page_number,segment_index,question_numbers,rect_json,image_path,width_px,height_px,dpi,status,claimed_by)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        `quota-held-${index}`, card.id, exam, student, "twain_scan_record", `quota-held-${index}`,
        "quota-held", "subjective", 1, index, "[]", "{}", "unused.png", 10, 10, 150, "ready", quotaAdmin);
    }
    for (let index = 0; index < 3; index += 1) {
      await db.run(`INSERT INTO answer_block_crops(id,card_id,exam_id,student_id,source_type,source_record_id,
        block_id,block_type,page_number,segment_index,question_numbers,rect_json,image_path,width_px,height_px,dpi,status)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        `quota-target-${index}`, card.id, exam, student, "twain_scan_record", `quota-target-${index}`,
        "quota-target", "subjective", 1, index, "[]", "{}", "unused.png", 10, 10, 150, "ready");
    }
    const privilegedBlocks = await getAvailableBlocksForTeacher(exam, quotaAdmin, db, { role_id: 1, role_name: "admin" });
    const target = privilegedBlocks.find((block) => block.blockId === "quota-target");
    assert.ok(target, "特权阅卷人可见自由领卷题块");
    assert.equal(target!.remainingForMe, 3, "全局配额已满时，特权阅卷人的可领份数仍按免费配额计算");
    assert.equal(target!.canEnter, true, "特权阅卷人仍被允许进入该题块");
  }
  // 逐生切片下两位老师各自批完首评后，题块仍要允许进入承接二评（剩余数不能为 0）。
  {
    const { getAvailableBlocksForTeacher } = await import("../src/server/services/ReviewAssignmentService");
    const sliceExam = (await db.run("INSERT INTO exams(name,card_id,exam_mode,status) VALUES (?,?,'quiz','grading')", "逐生切片复核", card.id)).lastInsertRowid;
    await db.run("INSERT INTO review_assignments (exam_id,block_id,teacher_id,assigned_student_ids,student_count) VALUES (?,?,?,?,1)", sliceExam, normalId, a, JSON.stringify([student]));
    await db.run("INSERT INTO review_assignments (exam_id,block_id,teacher_id,assigned_student_ids,student_count) VALUES (?,?,?,?,1)", sliceExam, normalId, b, JSON.stringify([other]));
    const insertSliceCrop = (id: string, owner: number, reviewer: number) =>
      db.run(`INSERT INTO answer_block_crops(id,card_id,exam_id,student_id,student_number,source_type,source_record_id,
        block_id,block_type,page_number,segment_index,question_numbers,rect_json,image_path,width_px,height_px,dpi,status,claimed_by,review_round,score_breakdown)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?)`,
        id, card.id, sliceExam, owner, owner === student ? "80001" : "80002", "twain_scan_record", id,
        normalId, "subjective", 1, 1, "[2,3]", "{}", "unused.png", 10, 10, 150, "pending", 1,
        JSON.stringify([{ round: 1, reviewerId: reviewer, score: 8, reviewedAt: "2026-01-01T00:00:00.000Z" }]));
    await insertSliceCrop("slice-a", student, a);
    await insertSliceCrop("slice-b", other, b);
    for (const [teacherId, name] of [[a, "first"], [b, "second"]] as const) {
      const blocks = await getAvailableBlocksForTeacher(sliceExam, teacherId, db);
      const block = blocks.find(item => item.blockId === normalId);
      assert.ok(block, `${name} 可见切片题块`);
      assert.equal(block!.assignMode, "assigned", `${name} 仍按逐生切片展示`);
      assert.equal(block!.remainingForMe, 1, `${name} 首评完成后仍能看到对方学生的二评待办`);
      assert.equal(block!.canEnter, true, `${name} 可以进入题块承接二评`);
    }
    await db.run("UPDATE answer_block_crops SET question_numbers='[2]' WHERE id='slice-a'");
    await db.run("UPDATE answer_block_crops SET status='reviewed' WHERE id='slice-b'");
    await insertSliceCrop("slice-a-next", student, b);
    await db.run("UPDATE answer_block_crops SET question_numbers='[3]', status='ready', review_round=0, score_breakdown='[]' WHERE id='slice-a-next'");
    const progress = async () => (await getAvailableBlocksForTeacher(sliceExam, a, db)).find(item => item.blockId === normalId)!;
    const split = await progress();
    assert.equal(split.assignedToMe, 2);
    assert.equal(split.remainingForMe, 1, "同一学生第 2 题已评，第 3 题还待评");
    assert.equal(split.claimableCount, 1);
    assert.equal(split.canEnter, true);
    await db.run("UPDATE answer_block_crops SET claimed_by=? WHERE id='slice-a-next'", a);
    assert.equal((await progress()).remainingForMe, 1, "持有的切图只算一次");
    await upsertBlockConfig(sliceExam, normalId, { reviewMode: 2, autoReassignNoArb: 1 }, db);
    await db.run("UPDATE answer_block_crops SET status='reviewed' WHERE id='slice-a'");
    await db.run("UPDATE answer_block_crops SET claimed_by=NULL, status='disputed', review_round=2, score_breakdown=? WHERE id='slice-a-next'",
      JSON.stringify([{ reviewerId: a }, { reviewerId: b }]));
    assert.equal((await progress()).remainingForMe, 1, "无人仲裁时首评教师可进入回派争议卷");
    const second = (await getAvailableBlocksForTeacher(sliceExam, b, db)).find(item => item.blockId === normalId)!;
    assert.equal(second.canEnter, false, "次评教师不能重复领卷");
    assert.equal((await claimNextPaper(sliceExam, normalId, a, db)).id, "slice-a-next");
    await releasePaper(sliceExam, normalId, "slice-a-next", a, db);
    await upsertBlockConfig(sliceExam, normalId, { autoReassignNoArb: 0 }, db);
    assert.equal((await progress()).remainingForMe, 0, "关闭自动改派后首评教师不再有待办");
  }
  // 提高评阅轮数后原老师在限时窗口改票，第二位老师仍能提交第二评，不被轮次计数卡死。
  {
    const roundExam = (await db.run("INSERT INTO exams(name,card_id,exam_mode,status) VALUES (?,?,'quiz','grading')", "提高轮数后改票", card.id)).lastInsertRowid;
    await db.run("INSERT INTO student_scores(exam_id,student_id,objective_score,subjective_score,total_score) VALUES (?,?,0,0,0)", roundExam, student);
    for (const teacher of [a, b]) {
      await db.run("INSERT INTO review_assignments (exam_id,block_id,teacher_id) VALUES (?,?,?)", roundExam, normalId, teacher);
    }
    await upsertBlockConfig(roundExam, normalId, { reviewMode: 1, scoringMode: "block_total", scoreDistribution: "equal", hasHalfPoint: 0, disputeThreshold: 2, rounding: "ceil" }, db);
    await db.run(`INSERT INTO answer_block_crops(id,card_id,exam_id,student_id,student_number,source_type,source_record_id,
      block_id,block_type,page_number,segment_index,question_numbers,rect_json,image_path,width_px,height_px,dpi,status)
      VALUES ('round-bump',?,?,?,'80001','twain_scan_record','round-bump',?,'subjective',1,1,'[2,3]','{}','unused.png',10,10,150,'ready')`,
      card.id, roundExam, student, normalId);
    await claimSpecificPaper(roundExam, normalId, "round-bump", a, db);
    const roundScores = [{ questionNumber: 2, scoreType: "subjective", score: 5.5 }, { questionNumber: 3, scoreType: "subjective", score: 3 }];
    const vote = (teacher: string, total: number) => request(teacher, `/api/review/exams/${roundExam}/block-crops/round-bump/submit`, {
      scores: roundScores, blockTotalScore: total,
    });
    const firstVote = await vote("first", 8.5);
    assert.equal(firstVote.status, 200, await firstVote.clone().text());
    const cropAfterFirst = await db.get("SELECT status,review_round,score_breakdown FROM answer_block_crops WHERE id='round-bump'") as any;
    assert.equal(cropAfterFirst.status, "reviewed");
    assert.equal(Number(cropAfterFirst.review_round), 1);
    await upsertBlockConfig(roundExam, normalId, { reviewMode: 2, scoringMode: "block_total", scoreDistribution: "equal", hasHalfPoint: 0, disputeThreshold: 2, rounding: "ceil" }, db);
    const lastBallot = JSON.parse(cropAfterFirst.score_breakdown).at(-1);
    const amended = await request("first", `/api/review/exams/${roundExam}/block-crops/round-bump/amend`, {
      scores: roundScores, blockTotalScore: 8.5, expectedVersion: `${lastBallot.round}:${lastBallot.reviewedAt}`,
    });
    assert.equal(amended.status, 200, await amended.clone().text());
    const cropAfterAmend = await db.get("SELECT status,review_round FROM answer_block_crops WHERE id='round-bump'") as any;
    assert.equal(cropAfterAmend.status, "pending", "提高轮数后改票回到待复核");
    assert.equal(Number(cropAfterAmend.review_round), 2);
    await claimSpecificPaper(roundExam, normalId, "round-bump", b, db);
    const secondVote = await vote("second", 7);
    assert.equal(secondVote.status, 200, await secondVote.clone().text());
    const finalCrop = await db.get("SELECT status,review_round,final_score FROM answer_block_crops WHERE id='round-bump'") as any;
    assert.equal(finalCrop.status, "reviewed", "第二位老师提交后完成第二评");
    assert.equal(Number(finalCrop.final_score), 8, "两票按 ceil 取整写入正式分");
  }
  // 填空题仅首空有分值，跨页的零分小空随主图展示，整份只领一次。
  const blankParts = buildLayout(card).pages.flatMap(page => page.blocks.flatMap((block, i) =>
    block.blockId === blankId && block.type === "subjective"
      ? [{ id: randomUUID(), page: page.pageNumber, segment: i + 1, numbers: block.questions.map(q => String(q.questionNumber)) }] : []));
  assert.ok(blankParts.length > 1);
  const blankSource = (page: number) => "blank-" + source(page);
  const blankPages = [...new Set(blankParts.map(p => p.page))].map(page => ({ recordId: blankSource(page), pageNum: page, layoutPage: page, side: "front" }));
  assert.ok(blankPages.length >= 2 && blankParts.length >= 3);
  await db.run(`INSERT INTO twain_scan_sessions(id,card_id,name,status,page_count) VALUES ('blank-session',?,'填空题原卷','completed',?)`, card.id, blankPages.length);
  const blankOriginal = (page: number) => path.join(originalDir, `blank-${page}.png`);
  for (const page of blankPages) {
    await sharp({ create: { width: 60 + page.pageNum, height: 40, channels: 3, background: "#ABCDEF" } }).png().toFile(blankOriginal(page.pageNum));
    await db.run(`INSERT INTO twain_scan_records(id,session_id,card_id,student_id,image_path,page_num,side,ocr_status)
      VALUES (?,'blank-session',?,'80002',?,?,?,'done')`, page.recordId, card.id, blankOriginal(page.pageNum), page.pageNum, page.side);
  }
  for (const teacher of [a, b]) {
    await db.run("INSERT INTO review_assignments (exam_id,block_id,teacher_id) VALUES (?,?,?)", exam, blankId, teacher);
  }
  await db.run("INSERT INTO scanner_submissions(exam_id,session_id,group_id,student_number,state,pages_json) VALUES (?,'blank-session','blank','80002','saved',?)",
    exam, JSON.stringify(blankPages));
  for (const piece of blankParts) {
    await insert(piece.id, piece.page, piece.segment, blankId, "twain_scan_record", blankSource(piece.page), other);
    await db.run("UPDATE answer_block_crops SET question_numbers=? WHERE id=?", JSON.stringify(piece.numbers), piece.id);
  }
  await upsertBlockConfig(exam, blankId, { reviewMode: 2, disputeThreshold: 1, arbitratorId: arb, scoringMode: "per_question", hasHalfPoint: 0 }, db);
  // 仲裁人在卷子尚未争议时同样不能经领卷池领初评卷（删除仲裁人特判会使这两条变红）。
  await assert.rejects(claimNextPaper(exam, blankId, arb, db), /暂无可用试卷/, "仲裁人待评卷时也不能领初评卷");
  await assert.rejects(claimSpecificPaper(exam, blankId, blankParts[0].id, arb, db), /不能重复领取/, "仲裁人不能指定领取初评卷");
  assert.equal((await getPoolSummary(exam, blankId, a, db)).totalCount, 1);
  await assert.rejects(claimSpecificPaper(exam, blankId, blankParts[1].id, a, db), /不能单独领取/);
  const blank = await claimNextPaper(exam, blankId, a, db);
  assert.deepEqual(blank.reviewImages?.map(image => image.id), blankParts.map(piece => piece.id));
  assert.deepEqual(blank.questionMaxScores, { 11: 15 });
  const blankVote = (userId: number, score: number) => submitReviewCropScores({
    examId: exam, cropId: blank.id, userId, status: "reviewed", scores: [{ questionNumber: 11, scoreType: "subjective", score }],
  });
  await blankVote(a, 12);
  assert.equal((await claimNextPaper(exam, blankId, b, db)).id, blank.id);
  assert.equal((await blankVote(b, 6)).disputed, true);
  // 已指定仲裁人的争议卷：仲裁人不能领初评卷、首评教师和未评过的第三人也不能再领卷追加定分。
  const thirdTeacher = await user("third", 2);
  await assert.rejects(claimSpecificPaper(exam, blankId, blank.id, arb, db), /不能重复领取/, "仲裁人不能经领卷池领取初评卷");
  await assert.rejects(claimSpecificPaper(exam, blankId, blank.id, a, db), /不能重复领取/, "已指定仲裁人的争议卷首评教师不能再领");
  await assert.rejects(claimSpecificPaper(exam, blankId, blank.id, thirdTeacher, db), /不能重复领取/, "已指定仲裁人的争议卷第三人不能领卷追加定分");
  // 提交事务复核同一口径：即使卷已挂在第三人名下，追加票也拒绝且不写正式分。
  await db.run("UPDATE answer_block_crops SET claimed_by=? WHERE id=?", thirdTeacher, blank.id);
  await assert.rejects(submitReviewCropScores({
    examId: exam, cropId: blank.id, userId: thirdTeacher, status: "reviewed", scores: [{ questionNumber: 11, scoreType: "subjective", score: 10 }],
  }, db), /仲裁人/, "已指定仲裁人的争议卷普通追加票在提交事务被拒");
  await db.run("UPDATE answer_block_crops SET claimed_by=NULL WHERE id=?", blank.id);
  assert.equal((await db.get("SELECT status FROM answer_block_crops WHERE id=?", blank.id) as any).status, "disputed", "拒绝追加票后争议卷状态不变");
  assert.equal((await db.get("SELECT final_score FROM answer_block_crops WHERE id=?", blank.id) as any).final_score, null, "拒绝追加票后不写 final_score");
  assert.ok(!(await db.get("SELECT score FROM question_scores WHERE exam_id=? AND student_id=? AND question_number='11'", exam, other)), "拒绝追加票后不写逐题正式分");
  const blankDisputes = await (await request("arbitrator", disputesRoute + "?blockId=" + blankId)).json();
  const [dispute] = blankDisputes.data;
  assert.deepEqual(dispute.questionNumbers, [11]);
  assert.deepEqual(dispute.questions, [{ number: 11, maxScore: 15, step: 1 }]);
  assert.deepEqual(dispute.reviewImages.map((image: { id: string }) => image.id), blankParts.map(p => p.id));
  assert.deepEqual(dispute.originalPages.map((p: {pageNumber: number}) => p.pageNumber), blankPages.map(p => p.pageNum));
  for (const page of dispute.originalPages) {
    const original = await request("arbitrator", page.imageUrl);
    assert.equal(original.status, 200);
    assert.deepEqual(Buffer.from(await original.arrayBuffer()), await readFile(blankOriginal(page.pageNumber)));
    assert.equal((await request("first", page.imageUrl)).status, 403);
  }
  const resolveBlank = (questionScores: Record<string, number>) =>
    request("arbitrator", `/api/review-arbitration/crops/${blank.id}/resolve`, { questionScores });
  assert.equal((await resolveBlank({ 11: 10, 12: 0 })).status, 400, "拒绝给零分小空写仲裁分");
  const resolvedBlank = await resolveBlank({ 11: 10 });
  assert.equal(resolvedBlank.status, 200, await resolvedBlank.clone().text());
  const marks = await db.all<{ question_number: number; score: number }>(
    "SELECT question_number,score FROM question_scores WHERE exam_id=? AND student_id=? AND question_number BETWEEN 11 AND 250", exam, other);
  assert.deepEqual(marks.map(q => [q.question_number, q.score]), [[11, 10]]);
  assert.equal((await getPoolSummary(exam, blankId, a, db)).inPoolCount, 0);
  await assert.rejects(claimNextPaper(exam, blankId, a, db), /暂无可用试卷/);
  // 首张已裁决，末张也设为计分题。只有末张争议时，仲裁人需要查看同卷首图和中间的零分续图。
  const tail = blankParts.at(-1)!;
  const tailNumber = Number(tail.numbers[0]);
  await db.run("UPDATE subjective_questions SET score=8 WHERE block_id=? AND number=?", blankId, tailNumber);
  for (const image of dispute.reviewImages) assert.equal((await request("arbitrator", image.imageUrl)).status, 403);
  for (const [teacher, score] of [[a, 8], [b, 3]] as const) {
    await claimSpecificPaper(exam, blankId, tail.id, teacher, db);
    await submitReviewCropScores({ examId: exam, cropId: tail.id, userId: teacher, status: "reviewed",
      scores: [{ questionNumber: tailNumber, scoreType: "subjective", score }] });
  }
  const [tailDispute] = (await (await request("arbitrator", disputesRoute + "?blockId=" + blankId)).json()).data;
  assert.equal(tailDispute.cropId, tail.id);
  assert.deepEqual(tailDispute.reviewImages.map((image: {id:string}) => image.id), blankParts.map(p => p.id));
  for (const image of tailDispute.reviewImages) {
    const response = await request("arbitrator", image.imageUrl);
    assert.equal(response.status, 200, "只有末张有争议时也要能读全组切图");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(file(image.id)));
    assert.equal((await request("pupil", image.imageUrl)).status, 403);
  }
  assert.equal((await request("arbitrator", `/api/review-arbitration/crops/${tail.id}/resolve`,
    { questionScores: { [tailNumber]: 6 } })).status, 200);
  for (const image of tailDispute.reviewImages) assert.equal((await request("arbitrator", image.imageUrl)).status, 403);
  // 另一份卷的首图还没人批，末图先进入二评。跨切片教师仅在持有末图期间能查看这份卷的配套图片。
  const secondParts = blankParts.map(part => ({ ...part, id: randomUUID() }));
  const secondPages = blankPages.map(page => ({ ...page, recordId: "second-" + page.recordId }));
  await db.run("INSERT INTO scanner_submissions(exam_id,session_id,group_id,student_number,state,pages_json) VALUES (?,'second-blank','blank','80001','saved',?)",
    exam, JSON.stringify(secondPages));
  for (const piece of secondParts) {
    await insert(piece.id, piece.page, piece.segment, blankId, "twain_scan_record", "second-" + blankSource(piece.page), student);
    await db.run("UPDATE answer_block_crops SET question_numbers=? WHERE id=?", JSON.stringify(piece.numbers), piece.id);
  }
  await db.run("UPDATE review_assignments SET assigned_student_ids=? WHERE exam_id=? AND block_id=? AND teacher_id=?",
    JSON.stringify([other]), exam, blankId, b);
  const finalPart = secondParts.at(-1)!;
  await claimSpecificPaper(exam, blankId, finalPart.id, a, db);
  await submitReviewCropScores({ examId: exam, cropId: finalPart.id, userId: a, status: "reviewed",
    scores: [{ questionNumber: tailNumber, scoreType: "subjective", score: 7 }] });
  const checkCompanions = async (expected: number) => {
    for (const piece of secondParts.slice(0, -1)) {
      assert.equal((await request("second", `/api/answer-block-crops/${piece.id}/image`)).status, expected);
    }
  };
  await checkCompanions(403);
  await claimSpecificPaper(exam, blankId, finalPart.id, b, db);
  await checkCompanions(200);
  await releasePaper(exam, blankId, finalPart.id, b, db);
  await checkCompanions(403);
  // 两个管理员同时向同一题块追加分配时，现有分配读取与写入必须处于同一互斥区。
  {
    const { createAssignments } = await import("../src/server/services/ReviewAssignmentService");
    const assignmentExam = Number((await db.run(
      "INSERT INTO exams(name,card_id,exam_mode,status) VALUES (?,?,'quiz','grading')",
      "并发追加分配", card.id,
    )).lastInsertRowid);
    await db.run(
      "INSERT INTO student_scores(exam_id,student_id,objective_score,subjective_score,total_score) VALUES (?,?,0,0,0),(?,?,0,0,0)",
      assignmentExam, student, assignmentExam, other,
    );
    const originalNow = Date.now;
    Date.now = () => 1_797_000_000_000;
    try {
      await Promise.all([
        createAssignments(assignmentExam, normalId, new Map([[a, 1]]), a, db, { mode: "append", split: "random" }),
        createAssignments(assignmentExam, normalId, new Map([[b, 1]]), b, db, { mode: "append", split: "random" }),
      ]);
    } finally {
      Date.now = originalNow;
    }
    const concurrentAssignments = await db.all<{ teacher_id: number; assigned_student_ids: string }>(
      "SELECT teacher_id,assigned_student_ids FROM review_assignments WHERE exam_id=? AND block_id=? ORDER BY teacher_id",
      assignmentExam, normalId,
    );
    const assigned = concurrentAssignments.flatMap(row => JSON.parse(row.assigned_student_ids) as number[]);
    assert.equal(concurrentAssignments.length, 2, "两次并发追加都应完成");
    assert.equal(assigned.length, 2, "两次并发追加不能重复占用学生");
    assert.equal(new Set(assigned).size, 2, "追加模式保持学生只归属一名教师");
  }
  console.log(`${db.dialect}: ${blankParts.length} fill-blank panels as one review`);
  console.log(`${db.dialect}: ${parts.length} ordered panels, incomplete receipt and files, late first page, legacy claim, student renumbering and reuse, ambiguous replay, inherited half-point vote 20.5, invalid draft rejected with claim and votes retained, ceil double review 5.5 + 1 = 6.5, block full mark 8.5, sparse double reviews 1.5 + 1.5 + 1 = 4, unreachable totals return 422 with claims and votes retained, arbitration 32, latest import 45, amendment identical keeps publish / disputed rejected / changed unpublishes, analysis cache invalidated on question swap, privileged quota exempt, ranking binding 1/2 pct 100/0`);
} finally {
  server.close();
  await once(server, "close");
  if (mariadb) await (await import("../src/server/db/mysql")).closeAdapter();
  else closeDatabase();
  process.chdir(originalCwd);
  await new Promise(resolve => setTimeout(resolve, 20));
  await rm(temp, { recursive: true, force: true });
}
