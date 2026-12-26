import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";

const maria = process.argv.includes("--mariadb");
const originalCwd = process.cwd();
const directory = mkdtempSync(path.join(tmpdir(), "projectx-student-mistakes-"));
process.chdir(directory);
if (maria) {
  assert.match(process.env.PROJECTX_MARIADB_DATABASE ?? "", /^projectx_student_mistakes_test_[a-z0-9_]+$/);
  assert.ok(process.env.PROJECTX_MARIADB_HOST, "A disposable MariaDB host is required");
} else {
  for (const name of Object.keys(process.env)) {
    if (/^PROJECTX_(?:MARIADB|MYSQL)_/.test(name)) delete process.env[name];
  }
  process.env.PROJECTX_DB_PATH = path.join(directory, "verify.db");
}
process.env.PROJECTX_TOKEN_DIR = path.join(directory, "tokens");
process.env.ANSWER_CARD_DATA_DIR = path.join(directory, "answer-card");
process.env.PROJECTX_ENFORCE_AUTH = "1";
process.env.PROJECTX_MISTAKES = "1";

let appServer: Server | undefined;
let checks = 0;
function check(condition: unknown, message: string): void {
  assert.ok(condition, message);
  checks++;
  console.log(`PASS ${message}`);
}

const { initializeDatabase, ensureDefaultAdmin, closeDatabase } = await import("../src/server/db/index");
const { getMysqlDb, initMariadbSchema, resetAdapter } = await import("../src/server/db");
const { UserRepository } = await import("../src/server/repositories/UserRepository");
const { authService } = await import("../src/server/services/AuthService");

try {
  if (maria) {
    const existing = await getMysqlDb().get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()",
    );
    assert.equal(Number(existing?.n ?? 0), 0, "MariaDB fixture must use an empty disposable database");
    await initMariadbSchema();
  } else {
    initializeDatabase();
  }
  await ensureDefaultAdmin();
  const db = getMysqlDb();
  const users = new UserRepository();
  const student = await users.createUser({
    username: "mistake_student",
    password: "mistake-test",
    name: "错题学生",
    role_id: 3,
    student_number: "99001",
  });
  const otherStudent = await users.createUser({
    username: "mistake_other",
    password: "mistake-test",
    name: "另一位学生",
    role_id: 3,
    student_number: "99002",
  });
  const teacher = await users.createUser({
    username: "mistake_teacher",
    password: "mistake-test",
    name: "阅卷教师",
    role_id: 2,
  });
  const studentToken = (await authService.login(student.username, "mistake-test")).token;
  const otherStudentToken = (await authService.login(otherStudent.username, "mistake-test")).token;
  const teacherToken = (await authService.login(teacher.username, "mistake-test")).token;
  assert.ok(studentToken && otherStudentToken && teacherToken, "Fixture users must log in");

  await db.run(
    `INSERT INTO answer_cards (id, title, subject, subject_label, created_by)
     VALUES (?, ?, ?, ?, ?)`,
    "MISTAKE_CARD",
    "错题回归卡",
    "math",
    "数学",
    teacher.id,
  );
  const exam = (await db.run(
    `INSERT INTO exams (name, card_id, subject, status, score_published, review_enabled, show_original_paper, created_by)
     VALUES (?, ?, ?, 'closed', 1, 1, 1, ?)`,
    "已公布考试",
    "MISTAKE_CARD",
    "数学",
    teacher.id,
  )).lastInsertRowid;
  const unpublishedExam = (await db.run(
    `INSERT INTO exams (name, card_id, subject, status, score_published, created_by)
     VALUES (?, ?, ?, 'closed', 0, ?)`,
    "未公布考试",
    "MISTAKE_CARD",
    "数学",
    teacher.id,
  )).lastInsertRowid;
  const deletedExam = (await db.run(
    `INSERT INTO exams (name, card_id, subject, status, score_published, created_by)
     VALUES (?, ?, ?, 'closed', 1, ?)`,
    "已清理考试",
    "MISTAKE_CARD",
    "数学",
    teacher.id,
  )).lastInsertRowid;
  const noQuestionDetailsExam = (await db.run(
    `INSERT INTO exams (name, card_id, subject, status, score_published, created_by)
     VALUES (?, ?, ?, 'closed', 1, ?)`,
    "暂无逐题明细考试",
    "MISTAKE_CARD",
    "数学",
    teacher.id,
  )).lastInsertRowid;

  for (const examId of [exam, unpublishedExam, deletedExam, noQuestionDetailsExam]) {
    await db.run(
      "INSERT INTO student_scores (exam_id, student_id, total_score) VALUES (?, ?, ?)",
      examId,
      student.id,
      30,
    );
  }
  await db.run(
    "INSERT INTO student_scores (exam_id, student_id, total_score) VALUES (?, ?, ?)",
    exam,
    otherStudent.id,
    20,
  );

  const addQuestion = async (
    examId: number,
    studentId: number,
    questionNumber: number,
    score: number,
    maxScore: number,
    scoreType = "objective",
    blockId: string | null = "block-main",
    selectedOptions: string | null = null,
  ) => db.run(
    `INSERT INTO question_scores
       (exam_id, student_id, question_number, question_id, block_id, score, max_score, score_type, selected_options)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    examId,
    studentId,
    questionNumber,
    `question-${questionNumber}`,
    blockId,
    score,
    maxScore,
    scoreType,
    selectedOptions,
  );
  await addQuestion(exam, student.id, 1, 0, 2, "objective", "block-main", '["B"]');
  await addQuestion(exam, student.id, 2, 1, 2);
  await addQuestion(exam, student.id, 3, 2, 2);
  await addQuestion(exam, student.id, 4, 0, 0);
  await addQuestion(exam, student.id, 6, 0, 5, "subjective", "block-pending");
  await addQuestion(exam, student.id, 7, 0, 2);
  await addQuestion(exam, student.id, 8.5, 2, 3);
  await db.run("INSERT INTO question_scores (exam_id,student_id,question_number,score,max_score,score_type) VALUES (?,?,NULL,0,4,'objective')", exam, student.id);
  await db.run("INSERT INTO question_scores (exam_id,student_id,question_number,score,max_score,score_type) VALUES (?,?,12,NULL,4,'objective')", exam, student.id);
  await db.run("INSERT INTO question_scores (exam_id,student_id,question_number,score,max_score,score_type) VALUES (?,?,0,0,4,'objective')", exam, student.id);
  await addQuestion(unpublishedExam, student.id, 9, 0, 2);
  await addQuestion(deletedExam, student.id, 10, 0, 2);
  await db.run("INSERT INTO exam_archives (exam_id, is_deleted) VALUES (?, 1)", deletedExam);
  await addQuestion(exam, otherStudent.id, 1, 0, 2, "objective", "block-main", '["A"]');
  await db.run(
    `INSERT INTO answer_block_crops
       (id, card_id, exam_id, student_id, source_type, source_record_id, block_id, block_title, block_type,
        page_number, segment_index, question_numbers, rect_json, image_path, width_px, height_px, dpi, status, review_round)
     VALUES (?, ?, ?, ?, 'scan_record', ?, ?, ?, 'subjective', 1, 0, ?, '{}', ?, 100, 100, 150, 'pending', 1)`,
    "pending-crop",
    "MISTAKE_CARD",
    exam,
    student.id,
    "pending-source",
    "block-pending",
    "待复核题",
    "[6]",
    "pending.png",
  );
  await db.run(
    "INSERT INTO exam_answer_keys (exam_id, question_number, answer_text, updated_by) VALUES (?, ?, ?, ?)",
    exam,
    1,
    "C",
    teacher.id,
  );
  for (const [questionNumber, text] of [
    [1, "解方程"], [2, "解方程"], [8.5, "函数"],
    [8, "整数题号标注"], [9, "未公布题标注"],
  ] as const) {
    await db.run(
      "INSERT INTO knowledge_points (card_id, question_number, point_text, sort_order) VALUES (?, ?, ?, 0)",
      "MISTAKE_CARD", questionNumber, text,
    );
  }

  const { createApp } = await import("../src/apps/answer-card/server/index");
  appServer = createServer(await createApp());
  await new Promise<void>((resolve, reject) => {
    appServer!.once("error", reject);
    appServer!.listen(0, "127.0.0.1", resolve);
  });
  const base = `http://127.0.0.1:${(appServer.address() as { port: number }).port}`;
  const request = async (url: string, token: string | undefined, method = "GET", body?: unknown) => {
    const response = await fetch(base + url, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };

  const all = await request("/api/scores/me/mistakes?status=all", studentToken);
  check(all.status === 200 && all.body.summary.confirmedCount === 4 && all.body.summary.pendingCount === 1,
    "Only valid published question scores are classified and an active review stays pending");
  check(all.body.examsWithoutQuestionDetails.length === 1
    && all.body.examsWithoutQuestionDetails[0].examId === noQuestionDetailsExam
    && all.body.examsWithoutQuestionDetails[0].examName === "暂无逐题明细考试",
  "Published exams without per-question rows are reported separately from confirmed mistakes");
  check(all.body.summary.lostPoints === 6 && !all.body.items.some((item: any) => item.questionNumber === 3
    || item.questionNumber === 4 || item.questionNumber === 9 || item.questionNumber === 10),
  "Full marks, invalid maxima, unpublished exams and soft-deleted exams never become mistakes");
  check(all.body.items.some((item: any) => item.questionNumber === 8.5),
    "Decimal question numbers remain intact in the notebook");
  check(all.body.items.every((item: {questionNumber:number}) => item.questionNumber > 0 && item.questionNumber !== 12),
    "Missing scores, missing question numbers and zero question numbers never become confirmed mistakes");
  const first = all.body.items.find((item: any) => item.questionNumber === 1);
  assert.ok(first?.itemKey && first?.version);
  const detail = await request(`/api/scores/me/mistakes/${first.itemKey}`, studentToken);
  check(detail.status === 200 && detail.body.score === 0 && detail.body.maxScore === 2
    && detail.body.selectedOptions === '["B"]' && detail.body.paperVisible,
  "Detail returns the current score evidence and respects the published paper gate");
  check((await request(`/api/scores/me/mistakes/${first.itemKey}`, otherStudentToken)).status === 404,
    "A different student cannot read another student's item key");
  check((await request("/api/scores/me/mistakes?status=all", teacherToken)).status === 403,
    "Notebook endpoints are restricted to student accounts");
  const page = await request("/api/scores/me/mistakes?status=all&page=1&pageSize=1", studentToken);
  check(page.status === 200 && page.body.items.length === 1 && page.body.total === 5 && page.body.pageCount === 5,
    "The list supports bounded pagination");
  check(JSON.stringify([...all.body.availableKnowledgePoints].sort()) === JSON.stringify(["函数", "解方程"].sort())
    && all.body.items.find((item: any) => item.questionNumber === 8.5).knowledgePoints[0] === "函数",
  "Knowledge choices only describe visible mistake rows and preserve decimal question numbers");
  const objective = await request("/api/scores/me/mistakes?status=all&scoreType=objective", studentToken);
  const subjective = await request("/api/scores/me/mistakes?status=all&scoreType=subjective", studentToken);
  check(objective.body.total === 4 && objective.body.items.every((item: any) => item.scoreType === "objective")
    && subjective.body.total === 1 && subjective.body.summary.pendingCount === 1
    && subjective.body.summary.confirmedCount === 0,
  "Question type filters distinguish confirmed objective losses from pending subjective review");
  const knowledge = await request(`/api/scores/me/mistakes?${new URLSearchParams({
    status: "all", knowledgePoint: "解方程", page: "1", pageSize: "1",
  })}`, studentToken);
  check(knowledge.body.total === 2 && knowledge.body.items.length === 1 && knowledge.body.pageCount === 2
    && knowledge.body.summary.lostPoints === 3,
  "Knowledge filtering happens before pagination and summary calculation");
  const combined = await request(`/api/scores/me/mistakes?${new URLSearchParams({
    status: "review", examId: String(exam), subject: "数学", scoreType: "objective", knowledgePoint: "函数",
  })}`, studentToken);
  check(combined.body.total === 1 && combined.body.items[0].questionNumber === 8.5
    && combined.body.summary.lostPoints === 1,
  "Exam, subject, progress, type and knowledge filters combine without truncating decimal identities");
  const mismatch = await request(`/api/scores/me/mistakes?${new URLSearchParams({
    status: "all", scoreType: "subjective", knowledgePoint: "函数",
  })}`, studentToken);
  check(mismatch.body.total === 0 && mismatch.body.summary.lostPoints === 0,
    "An incompatible type and knowledge combination returns no matches");
  await db.run("UPDATE exams SET show_original_paper = 0 WHERE id = ?", exam);
  const hiddenKnowledge = await request(`/api/scores/me/mistakes?${new URLSearchParams({
    status: "all", knowledgePoint: "函数",
  })}`, studentToken);
  const hiddenAll = await request("/api/scores/me/mistakes?status=all", studentToken);
  check(hiddenKnowledge.body.total === 0 && hiddenAll.body.total === 5
    && hiddenAll.body.availableKnowledgePoints.length === 0
    && hiddenAll.body.items.every((item: any) => item.knowledgePoints.length === 0),
  "Closing the paper gate hides annotations and knowledge choices while preserving score facts");
  await db.run("UPDATE exams SET show_original_paper = 1 WHERE id = ?", exam);
  check((await request("/api/scores/me/mistakes?scoreType=invalid", studentToken)).status === 400
    && (await request("/api/scores/me/mistakes?scoreType=objective&scoreType=subjective", studentToken)).status === 400
    && (await request(`/api/scores/me/mistakes?${new URLSearchParams({ knowledgePoint: "x".repeat(51) })}`, studentToken)).status === 400
    && (await request("/api/scores/me/mistakes?knowledgePoint=", studentToken)).status === 400,
  "Malformed, repeated or oversized new filter values are rejected");

  const saved = await request(`/api/scores/me/mistakes/${first.itemKey}/progress`, studentToken, "PUT", {
    version: first.version,
    status: "mastered",
  });
  check(saved.status === 200 && saved.body.status === "mastered",
    "A student can save a self-assessed progress state");
  const mastered = await request("/api/scores/me/mistakes?status=mastered", studentToken);
  check(mastered.body.items.some((item: any) => item.itemKey === first.itemKey),
    "Progress survives a new list request");
  await db.run("UPDATE question_scores SET score = 1 WHERE exam_id = ? AND student_id = ? AND question_number = 1",
    exam, student.id);
  const stale = await request(`/api/scores/me/mistakes/${first.itemKey}/progress`, studentToken, "PUT", {
    version: first.version,
    status: "mastered",
  });
  const updatedDetail = await request(`/api/scores/me/mistakes/${first.itemKey}`, studentToken);
  check(stale.status === 409 && updatedDetail.status === 200 && updatedDetail.body.version !== first.version
    && updatedDetail.body.progress === "review",
  "A score edit invalidates stale progress and rejects a stale write");
  await db.run("UPDATE question_scores SET score = 2 WHERE exam_id = ? AND student_id = ? AND question_number = 1",
    exam, student.id);
  check((await request(`/api/scores/me/mistakes/${first.itemKey}`, studentToken)).status === 404,
    "A corrected full-mark question leaves the current mistake list");

  const oldBatch = (await db.run("INSERT INTO scan_batches (exam_id,status) VALUES (?,'done')", exam)).lastInsertRowid;
  const currentBatch = (await db.run("INSERT INTO scan_batches (exam_id,status) VALUES (?,'done')", exam)).lastInsertRowid;
  const oldRecord = (await db.run("INSERT INTO scan_records (batch_id,student_id,status) VALUES (?,?,'graded')", oldBatch, student.id)).lastInsertRowid;
  const currentRecord = (await db.run("INSERT INTO scan_records (batch_id,student_id,status) VALUES (?,?,'graded')", currentBatch, student.id)).lastInsertRowid;
  await db.run("UPDATE answer_block_crops SET source_record_id = ? WHERE id = 'pending-crop'", String(oldRecord));
  await db.run(`INSERT INTO answer_block_crops
    (id,card_id,exam_id,student_id,source_type,source_record_id,block_id,block_title,block_type,
     page_number,segment_index,question_numbers,rect_json,image_path,width_px,height_px,dpi,status,review_round)
    VALUES ('current-reviewed','MISTAKE_CARD',?,?,'scan_record',?,'block-pending','Current source','subjective',
      1,0,'[6]','{}','current.png',100,100,150,'reviewed',1)`, exam, student.id, String(currentRecord));
  const reviewedCurrent = (await request("/api/scores/me/mistakes?status=all", studentToken)).body.items.find((row: any) => row.questionNumber === 6);
  check(reviewedCurrent?.status === "confirmed" && reviewedCurrent.lostPoints === 5 && reviewedCurrent.itemKey,
    "A historical pending crop cannot override a reviewed current import");
  await db.run("UPDATE answer_block_crops SET status = 'reviewed' WHERE id = 'pending-crop'");
  await db.run("UPDATE answer_block_crops SET status = 'pending' WHERE id = 'current-reviewed'");
  const pendingCurrent = (await request("/api/scores/me/mistakes?status=all", studentToken)).body.items.find((row: any) => row.questionNumber === 6);
  check(pendingCurrent?.status === "pending" && pendingCurrent.lostPoints === 0 && pendingCurrent.itemKey === null,
    "A reviewed historical crop cannot finalize a pending current import");

  process.env.PROJECTX_MISTAKES = "0";
  const disabled = await request("/api/scores/me/mistakes", studentToken);
  const scores = await request("/api/scores/me", studentToken);
  check(disabled.status === 404 && scores.body.features.mistakesEnabled === false,
    "The environment gate disables routes and hides the student entry point");
  console.log(`PASS ${checks} student mistake checks (${db.dialect})`);
} finally {
  if (appServer) {
    appServer.closeAllConnections();
    await new Promise<void>((resolve) => appServer!.close(() => resolve()));
  }
  try { await (await import("../src/server/db/mysql")).closeAdapter(); } catch { /* no adapter was opened */ }
  try { closeDatabase(); } catch { /* MariaDB mode has no SQLite handle */ }
  try { await resetAdapter(); } catch { /* the test may have failed before adapter construction */ }
  process.chdir(originalCwd);
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY")) throw error;
    console.warn(`Temporary fixture remains at ${directory}`);
  }
}
