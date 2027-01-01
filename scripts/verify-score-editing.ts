/**
 * 成绩修改真实行为回归：真实 SQLite + HTTP 路由 + 真实事务/排名/公布策略。
 * 不使用 mock，不检查源码文本；临时库位于 node_modules/.cache，避免系统临时目录。
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import type { Server } from "node:http";
import express from "express";
import { isLegalObjectiveScore, objectiveScoreCandidates } from "../src/shared/grading";

const cacheRoot = path.join(process.cwd(), "node_modules", ".cache");
mkdirSync(cacheRoot, { recursive: true });
const tempDir = mkdtempSync(path.join(cacheRoot, "verify-score-editing-"));
process.env.PROJECTX_DB_PATH = path.join(tempDir, "projectx.db");
process.env.ANSWER_CARD_DATA_DIR = path.join(tempDir, "data");
process.env.PROJECTX_TOKEN_DIR = path.join(tempDir, "tokens");
process.env.PROJECTX_AUTH_ENFORCE = "1";
process.env.PROJECTX_ENABLE_SCANNER = "false";
process.env.PROJECTX_ENABLE_SCANNER_CLIENT_API = "true";
for (const key of [
  "PROJECTX_MARIADB_HOST", "PROJECTX_MARIADB_PORT", "PROJECTX_MARIADB_USER",
  "PROJECTX_MARIADB_PASSWORD", "PROJECTX_MARIADB_DATABASE", "PROJECTX_MYSQL_HOST"
]) delete process.env[key];

let passed = 0;
const failures: string[] = [];
function check(condition: unknown, label: string): void {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${label}`);
  } else {
    failures.push(label);
    console.error(`  ✗ ${label}`);
  }
}

function section(label: string): void {
  console.log(`\n== ${label} ==`);
}

async function main(): Promise<void> {
  let server: Server | undefined;
  const {
    initializeDatabase, ensureDefaultAdmin, getDatabase, closeDatabase, hashPassword
  } = await import("../src/server/db/index");
  const scoreEditingRouter = (await import("../src/server/routes/score-editing")).default;
  const { authService } = await import("../src/server/services/AuthService");
  const { UserRepository } = await import("../src/server/repositories/UserRepository");
  const { dualAuth } = await import("../src/server/middleware/scanner-auth");

  try {
    initializeDatabase();
    await ensureDefaultAdmin();
    const db = getDatabase();
    const adminPassword = "ScoreEditing-Regression-2026!";
    db.prepare("UPDATE users SET password_hash = ?, password_change_required = 0 WHERE username = 'admin'")
      .run(await hashPassword(adminPassword));
    const admin = db.prepare("SELECT id FROM users WHERE username = 'admin'").get() as { id: number };
    const adminToken = (await authService.login("admin", adminPassword)).token!;
    const users = new UserRepository();
    const studentA = await users.createUser({
      username: "score-edit-a", password: "student-pass", name: "学生甲", role_id: 3, student_number: "SE-A"
    });
    const studentB = await users.createUser({
      username: "score-edit-b", password: "student-pass", name: "学生乙", role_id: 3, student_number: "SE-B"
    });
    const blockTeacher = await users.createUser({
      username: "score-block-teacher", password: "teacher-pass", name: "题块教师", role_id: 2,
      teacher_role: "subject_teacher", subject: "数学"
    });
    const studentAToken = (await authService.login(studentA.username, "student-pass")).token!;
    const blockTeacherToken = (await authService.login(blockTeacher.username, "teacher-pass")).token!;

    const gradeId = Number(db.prepare("INSERT INTO grades (name) VALUES (?)").run("成绩改分验证年级").lastInsertRowid);
    const classId = Number(db.prepare("INSERT INTO classes (grade_id, name) VALUES (?, ?)")
      .run(gradeId, "成绩改分验证班").lastInsertRowid);
    db.prepare("INSERT INTO class_students (class_id, student_id) VALUES (?, ?)").run(classId, studentA.id);
    db.prepare("INSERT INTO class_students (class_id, student_id) VALUES (?, ?)").run(classId, studentB.id);
    db.prepare(
      `INSERT INTO teacher_permissions
       (teacher_id, grade_id, subject, class_id, block_id, can_view_scores, can_view_charts, can_view_students, can_grade, can_assign)
       VALUES (?, ?, ?, ?, ?, 1, 1, 1, 1, 1)`
    ).run(blockTeacher.id, gradeId, "数学", classId, "obj-score-answer-card");

    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use("/api/exams", dualAuth, scoreEditingRouter);
    app.use("/api/scores", (await import("../src/server/routes/scores")).default);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server!.once("listening", resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

    async function api(
      token: string,
      route: string,
      method: "GET" | "POST" | "PUT" = "GET",
      body?: unknown
    ): Promise<{ status: number; body: any }> {
      const response = await fetch(`${base}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" })
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      const text = await response.text();
      let parsed: any = null;
      try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
      return { status: response.status, body: parsed };
    }

    function createCard(cardId: string): void {
      const objectiveBlockId = `obj-${cardId}`;
      const subjectiveBlockId = `subj-${cardId}`;
      db.prepare("INSERT INTO answer_cards (id, title, subject, subject_label) VALUES (?, ?, ?, ?)")
        .run(cardId, "成绩修改行为验证卡", "shuxue", "数学");
      db.prepare(
        `INSERT INTO objective_blocks
         (id, card_id, sort_order, title, question_start, question_count, option_count, mode, score_per_question)
         VALUES (?, ?, 0, '客观题', 1, 2, 4, 'multiple', 5)`
      ).run(objectiveBlockId, cardId);
      db.prepare(
        `INSERT INTO objective_questions (block_id, question_number, sort_order, mode, option_count, score, scoring_rule_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(objectiveBlockId, 1, 0, "single", 4, 5, null);
      db.prepare(
        `INSERT INTO objective_questions (block_id, question_number, sort_order, mode, option_count, score, scoring_rule_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(objectiveBlockId, 2, 1, "multiple", 4, 5, JSON.stringify({ type: "fixed_partial", partialScore: 3 }));
      db.prepare("INSERT INTO objective_answer_keys (block_id, question_number, correct_options) VALUES (?, ?, ?)")
        .run(objectiveBlockId, 1, JSON.stringify(["A"]));
      db.prepare("INSERT INTO objective_answer_keys (block_id, question_number, correct_options) VALUES (?, ?, ?)")
        .run(objectiveBlockId, 2, JSON.stringify(["A", "B"]));
      db.prepare(
        `INSERT INTO subjective_blocks (id, card_id, sort_order, block_kind, title) VALUES (?, ?, 1, 'answer', '主观题')`
      ).run(subjectiveBlockId, cardId);
      db.prepare(
        `INSERT INTO subjective_questions (id, block_id, number, score, style, kind, sort_order)
         VALUES (?, ?, 3, 10, 'manual_score_grid', 'plain_box', 0)`
      ).run(`subj-q3-${cardId}`, subjectiveBlockId);
    }

    function createExam(cardId: string, name: string, published = 0): number {
      return Number(db.prepare(
        `INSERT INTO exams (name, card_id, grade_id, class_id, subject, status, score_published, created_by)
         VALUES (?, ?, ?, ?, ?, 'closed', ?, ?)`
      ).run(name, cardId, gradeId, classId, "数学", published, admin.id).lastInsertRowid);
    }

    function seedStudentScore(examId: number, studentId: number, objective: number, subjective: number): void {
      db.prepare(
        `INSERT INTO student_scores (exam_id, student_id, objective_score, subjective_score, total_score)
         VALUES (?, ?, ?, ?, ?)`
      ).run(examId, studentId, objective, subjective, objective + subjective);
    }

    function seedQuestionScore(options: {
      examId: number; studentId: number; questionNumber: number; scoreType: "objective" | "subjective";
      score: number; maxScore: number; selectedOptions?: string[]; manual?: boolean; modifiedBy?: number;
      modifiedAt?: string; blockId?: string;
    }): void {
      const exam = db.prepare("SELECT card_id FROM exams WHERE id = ?").get(options.examId) as { card_id: string };
      const defaultBlockId = options.scoreType === "objective" ? `obj-${exam.card_id}` : `subj-${exam.card_id}`;
      db.prepare(
        `INSERT INTO question_scores
         (exam_id, student_id, question_number, block_id, score, max_score, score_type, selected_options,
          manually_modified, modified_by, modified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        options.examId, options.studentId, options.questionNumber,
        options.blockId ?? defaultBlockId,
        options.score, options.maxScore, options.scoreType,
        options.selectedOptions ? JSON.stringify(options.selectedOptions) : null,
        options.manual ? 1 : 0, options.modifiedBy ?? null, options.modifiedAt ?? null
      );
    }

    function setPublication(examId: number, published: number, autoUnpublish: boolean): void {
      db.prepare("INSERT OR REPLACE INTO system_settings (`key`, value) VALUES ('auto_unpublish_on_score_change', ?)")
        .run(autoUnpublish ? "1" : "0");
      db.prepare("UPDATE exams SET score_published = ? WHERE id = ?").run(published, examId);
      db.prepare("DELETE FROM exam_publish_events WHERE exam_id = ?").run(examId);
    }

    function snapshotExam(examId: number) {
      return {
        questions: db.prepare("SELECT * FROM question_scores WHERE exam_id = ? ORDER BY id").all(examId),
        students: db.prepare("SELECT * FROM student_scores WHERE exam_id = ? ORDER BY student_id").all(examId),
        audits: db.prepare("SELECT * FROM answer_overrides WHERE exam_id = ? ORDER BY id").all(examId),
        publishEvents: db.prepare("SELECT * FROM exam_publish_events WHERE exam_id = ? ORDER BY id").all(examId)
      };
    }

    createCard("shared386");
    const shared = ["甲", "乙"].map(name => createExam("shared386", name, 1));
    for (const id of shared) {
      setPublication(id, 1, true);
      for (const [studentId, selected, score] of [[studentA.id, "A", 5], [studentB.id, "B", 0]] as const) {
        seedStudentScore(id, studentId, score, 0);
        seedQuestionScore({ examId: id, studentId, questionNumber: 1, scoreType: "objective", score, maxScore: 5, selectedOptions: [selected] });
      }
    }
    const sharedUrl = `/api/exams/${shared[0]}/answers`;
    const answers = { 1: ["B"] };
    const before = JSON.stringify(shared.map(snapshotExam));
    const refused = await api(adminToken, sharedUrl, "PUT", { answers });
    const readVersion = async () => {
      const { cardId, revision } = (await api(adminToken, sharedUrl)).body;
      return { cardId, revision };
    };
    const opened = await readVersion();
    const preview = await api(adminToken, sharedUrl, "PUT", { answers, ...opened, previewOnly: true });
    check(refused.status === 409 && preview.body.affected.length === 2 && JSON.stringify(shared.map(snapshotExam)) === before,
      "共享卡未确认、预览都不改分");
    const confirm = { answers, ...opened, confirmedExamIds: shared };
    const missingRevision = await api(adminToken, sharedUrl, "PUT", { ...confirm, revision: undefined });
    const differentCard = await api(adminToken, sharedUrl, "PUT", { ...confirm, cardId: "different" });
    check(missingRevision.status === 409 && differentCard.status === 409, "共用卡提交必须匹配打开时的卡和版本");

    db.prepare("INSERT INTO exam_archives (exam_id,is_deleted) VALUES (?,1)").run(shared[1]);
    const hiddenPreview = await api(adminToken, sharedUrl, "PUT", { answers, ...opened, previewOnly: true });
    const hiddenSave = await api(adminToken, sharedUrl, "PUT", { answers, ...opened, confirmedExamIds: [shared[0]] });
    const { restoreSoftDeletedExam } = await import("../src/server/db/cleanup");
    const recovered = await restoreSoftDeletedExam(shared[1], admin.id);
    const recoveredAnswers = (await api(adminToken, `/api/exams/${shared[1]}/answers`)).body;
    check(hiddenPreview.status === 409 && hiddenSave.status === 409 && recovered &&
      recoveredAnswers.revision === opened.revision && recoveredAnswers.questions[0].answerKey.join() === "A" &&
      JSON.stringify(shared.map(snapshotExam)) === before, "软删除期间拒绝改共享卡，恢复后答案、成绩、排名和审计不变");

    const applied = await api(adminToken, sharedUrl, "PUT", confirm);
    check(applied.status === 200 && applied.body.updatedCount === 4 && shared.every(id => {
      const rows = db.prepare("SELECT student_id,total_score,`rank` FROM student_scores WHERE exam_id=? ORDER BY `rank`").all(id) as any[];
      return rows[0].student_id === studentB.id && rows[0].total_score === 5 && rows[0].rank === 1 &&
        rows[1].total_score === 0 && rows[1].rank === 2 &&
        db.prepare("SELECT score_published FROM exams WHERE id=?").get(id)?.score_published === 0;
    }), "确认后两场同时重算总分、排名，并按策略撤回公布");

    for (const id of shared) {
      check((await api(studentAToken, `/api/scores/me/exams/${id}`)).status === 404, "共享改分撤回后学生不可见");
      setPublication(id, 1, false);
    }
    const latest = await readVersion();
    const afterFirstEdit = JSON.stringify(shared.map(snapshotExam));
    const stale = { ...confirm, answers: { 1: ["C"] } };
    const stalePreview = await api(adminToken, sharedUrl, "PUT", { ...stale, previewOnly: true });
    const staleSave = await api(adminToken, sharedUrl, "PUT", stale);
    check(stalePreview.status === 409 && staleSave.status === 409 && latest.revision > opened.revision &&
      (await readVersion()).revision === latest.revision && JSON.stringify(shared.map(snapshotExam)) === afterFirstEdit,
      "另一位教师从旧页面预览或保存都被拒绝，不覆盖已重算的两场成绩");
    const restored = await api(adminToken, sharedUrl, "PUT", { answers: { 1: ["A"] }, ...latest, confirmedExamIds: shared });
    check(restored.status === 200, "默认策略下再次重算两场");
    for (const id of shared) {
      const details = await api(studentAToken, `/api/scores/me/exams/${id}`);
      check(details.status === 200 && details.body.questions[0].score === 5, "保持公布时学生读到本场最新逐题分");
    }

    const { CardRepository } = await import("../src/server/repositories/CardRepository");
    const { applyObjectiveAnswerPreview } = await import("../src/shared/objectiveAnswerInput");
    const { canonicalRecognitionLayout } = await import("../src/shared/cardVersion");
    const repository = new CardRepository();
    const cleared = (await repository.findById("shared386"))!;
    const objective = cleared.bodyBlocks.find(b => b.type === "objective")!;
    check(applyObjectiveAnswerPreview(objective, { errors: [], rows: [1, 2].map(questionNumber => ({ questionNumber, options: [] })) }),
      "制卡允许清空全部答案");
    await repository.updateCard(cleared);
    const afterClear = (await repository.findById("shared386"))!.bodyBlocks.find(b => b.type === "objective")!;
    check(!Object.keys(afterClear.answerKey ?? {}).length && afterClear.questions?.every(q => !q.answerKey?.length),
      "清空后保存重读不会恢复旧答案");
    const page = (score: number, x: number) => canonicalRecognitionLayout({ blocks: [{ type: "subjective", questions: [{ score, x }] }] });
    check(JSON.stringify(page(3, 4)) === JSON.stringify(page(5, 4)) && JSON.stringify(page(3, 4)) !== JSON.stringify(page(3, 6)),
      "单页版式忽略主观题满分变化，保留坐标变化");

    section("小数题号标准答案编辑");
    const decimalCardId = "decimal-answer-card";
    db.prepare("INSERT INTO answer_cards (id, title, subject, subject_label) VALUES (?, ?, ?, ?)")
      .run(decimalCardId, "小数题号答案卡", "shuxue", "数学");
    db.prepare(
      `INSERT INTO objective_blocks
       (id, card_id, sort_order, title, question_start, question_count, option_count, mode, score_per_question)
       VALUES (?, ?, 0, '选择题', 13, 1, 4, 'multiple', 5)`
    ).run("obj-decimal-answer", decimalCardId);
    db.prepare(
      `INSERT INTO objective_questions
       (block_id, question_number, sort_order, mode, option_count, score, scoring_rule_json)
       VALUES (?, 13.1, 0, 'single', 4, 5, NULL)`
    ).run("obj-decimal-answer");
    db.prepare("INSERT INTO objective_answer_keys (block_id, question_number, correct_options) VALUES (?, 13.1, ?)")
      .run("obj-decimal-answer", JSON.stringify(["A"]));
    const decimalExam = createExam(decimalCardId, "小数题号答案修改");
    seedStudentScore(decimalExam, studentA.id, 0, 0);
    seedQuestionScore({ examId: decimalExam, studentId: studentA.id, questionNumber: 13.1, scoreType: "objective",
      score: 0, maxScore: 5, selectedOptions: ["B"] });
    const decimalUpdate = await api(adminToken, `/api/exams/${decimalExam}/answers`, "PUT", { answers: { "13.1": ["B"] } });
    const decimalAnswers = await api(adminToken, `/api/exams/${decimalExam}/answers`, "GET");
    const decimalQuestion = decimalAnswers.body.questions.find((question: any) => question.questionNumber === 13.1);
    const decimalScore = db.prepare(
      "SELECT score FROM question_scores WHERE exam_id=? AND student_id=? AND question_number='13.1' AND score_type='objective'"
    ).get(decimalExam, studentA.id) as { score: number } | undefined;
    check(decimalUpdate.status === 200 && decimalQuestion?.answerKey?.join() === "B" && Number(decimalScore?.score) === 5,
      "13.1 等小数题号可通过答案管理接口修改并触发成绩重算");

    section("历史识别按缺项回退，保留学生明确空选");
    createCard("mixed386");
    const mixed = createExam("mixed386", "混合识别");
    const batch = db.prepare("INSERT INTO scan_batches(exam_id) VALUES (?)").run(mixed).lastInsertRowid;
    for (const studentId of [studentA.id, studentB.id]) {
      seedStudentScore(mixed, studentId, 5, 0);
      seedQuestionScore({ examId: mixed, studentId, questionNumber: 1, scoreType: "objective", score: 5, maxScore: 5, selectedOptions: ["A"] });
      seedQuestionScore({ examId: mixed, studentId, questionNumber: 2, scoreType: "objective", score: 0, maxScore: 5,
        selectedOptions: studentId === studentA.id ? undefined : [] });
      const record = db.prepare("INSERT INTO scan_records(batch_id,student_id) VALUES (?,?)").run(batch, studentId).lastInsertRowid;
      db.prepare("INSERT INTO objective_recognitions(record_id,block_id,question_number,selected_options,confidence) VALUES (?,?,2,?,1)")
        .run(record, "obj-mixed386", JSON.stringify(["B"]));
      db.prepare("INSERT INTO objective_recognitions(record_id,block_id,question_number,selected_options,confidence) VALUES (?,?,2,NULL,1)")
        .run(record, "obj-mixed386");
      const detail = await api(adminToken, `/api/exams/${mixed}/student/${studentId}/scores`);
      check(detail.body.recognition[2].selectedOptions.join() === (studentId === studentA.id ? "B" : ""),
        "第 2 题的历史选项只在主表缺值时展示");
    }
    const mixedResult = await api(adminToken, `/api/exams/${mixed}/answers`, "PUT", { answers: { 2: ["B"] } });
    const mixedScores = db.prepare("SELECT student_id,total_score FROM student_scores WHERE exam_id=? ORDER BY total_score DESC").all(mixed) as any[];
    check(mixedResult.status === 200 && mixedScores[0].student_id === studentA.id && mixedScores[0].total_score === 10 &&
      mixedScores[1].student_id === studentB.id && mixedScores[1].total_score === 5, "重算按题取历史 B，明确空选保持 0 分");

    db.prepare("DELETE FROM objective_recognitions WHERE record_id IN (SELECT id FROM scan_records WHERE batch_id=?)").run(batch);
    for (const studentId of [studentA.id, studentB.id]) {
      const detail = await api(adminToken, `/api/exams/${mixed}/student/${studentId}/scores`);
      check(detail.body.recognition[2]?.selectedOptions.join() === (studentId === studentA.id ? "B" : ""),
        "清理历史识别后，重算用过的选项和明确空选都保留");
    }

    section("共享合法分值与后端逐题校验");
    check(JSON.stringify(objectiveScoreCandidates(5, 3, "multiple")) === JSON.stringify([0, 3, 5]),
      "多选 max=5/step=3 候选为 0、3、5，包含满分且不越界");
    check(isLegalObjectiveScore(3, 5, 3, "multiple") && isLegalObjectiveScore(5, 5, 3, "multiple") &&
      !isLegalObjectiveScore(4, 5, 3, "multiple"), "共享合法分值函数接受 3/5 并拒绝 4");

    section("答案重算只改动真实变化题");
    createCard("score-answer-card");
    const answerExam = createExam("score-answer-card", "答案重算验证", 1);
    setPublication(answerExam, 1, false);
    seedStudentScore(answerExam, studentA.id, 0, 0);
    seedQuestionScore({
      examId: answerExam, studentId: studentA.id, questionNumber: 1, scoreType: "objective",
      score: 5, maxScore: 5, selectedOptions: ["B"], manual: true, modifiedBy: admin.id,
      modifiedAt: "2026-01-01 01:02:03"
    });
    seedQuestionScore({
      examId: answerExam, studentId: studentA.id, questionNumber: 2, scoreType: "objective",
      score: 3, maxScore: 5, selectedOptions: ["A"], manual: true, modifiedBy: blockTeacher.id,
      modifiedAt: "2026-01-02 03:04:05"
    });
    seedQuestionScore({
      examId: answerExam, studentId: studentA.id, questionNumber: 3, scoreType: "subjective",
      score: 4, maxScore: 10, manual: true, modifiedBy: blockTeacher.id,
      modifiedAt: "2026-01-03 04:05:06"
    });
    db.prepare("UPDATE student_scores SET objective_score = 8, subjective_score = 4, total_score = 12 WHERE exam_id = ? AND student_id = ?")
      .run(answerExam, studentA.id);
    const preservedQ2 = db.prepare("SELECT * FROM question_scores WHERE exam_id = ? AND question_number = 2").get(answerExam);
    const preservedQ3 = db.prepare("SELECT * FROM question_scores WHERE exam_id = ? AND question_number = 3").get(answerExam);

    const original = JSON.stringify(snapshotExam(answerExam));
    const revision = db.prepare("SELECT revision FROM answer_cards WHERE id=?").get("score-answer-card")?.revision;
    for (const answers of [{ 2: [] }, { 1: ["Z"] }, { 1: ["A", "B"] }, { 1: ["B"], 2: ["A", "Z"] }]) {
      const denied = await api(adminToken, `/api/exams/${answerExam}/answers`, "PUT", { answers });
      check(denied.status === 400 && JSON.stringify(snapshotExam(answerExam)) === original &&
        db.prepare("SELECT revision FROM answer_cards WHERE id=?").get("score-answer-card")?.revision === revision,
        `无效答案整批拒绝，保留人工分与卡版本 ${JSON.stringify(answers)}`);
    }

    const answerResult = await api(adminToken, `/api/exams/${answerExam}/answers`, "PUT", { answers: { "1": ["b"] } });
    check(answerResult.status === 200 && answerResult.body.updatedCount === 1 && answerResult.body.modifiedAnswers === 1,
      "答案真实变化时仅重算该题并返回一名学生");
    const recalculatedQ1 = db.prepare(
      "SELECT * FROM question_scores WHERE exam_id = ? AND question_number = 1 AND score_type = 'objective'"
    ).get(answerExam) as any;
    check(recalculatedQ1.score === 5 && recalculatedQ1.manually_modified === 0 &&
      recalculatedQ1.selected_options === JSON.stringify(["B"]) && recalculatedQ1.modified_by === admin.id &&
      recalculatedQ1.modified_at !== "2026-01-01 01:02:03",
      "被重算题清除人工标记、记录修改人/时间并保留学生选项");
    check(JSON.stringify(db.prepare("SELECT * FROM question_scores WHERE exam_id = ? AND question_number = 2").get(answerExam)) ===
      JSON.stringify(preservedQ2), "另一道客观题的人工分数、标记、修改人与时间完全不变");
    check(JSON.stringify(db.prepare("SELECT * FROM question_scores WHERE exam_id = ? AND question_number = 3").get(answerExam)) ===
      JSON.stringify(preservedQ3), "主观题整行保持不变");
    const answerAudit = db.prepare(
      "SELECT override_type FROM answer_overrides WHERE exam_id = ? AND question_number = 1 ORDER BY id"
    ).all(answerExam) as Array<{ override_type: string }>;
    check(answerAudit.some((row) => row.override_type === "answer") && answerAudit.some((row) => row.override_type === "score"),
      "答案变化与被重算题均写审计");
    const answerTotal = db.prepare("SELECT * FROM student_scores WHERE exam_id = ? AND student_id = ?")
      .get(answerExam, studentA.id) as any;
    check(answerTotal.objective_score === 8 && answerTotal.subjective_score === 4 && answerTotal.total_score === 12,
      "总分按 question_scores 汇总客观、主观与总分");
    check(db.prepare("SELECT score_published FROM exams WHERE id = ?").get(answerExam)?.score_published === 1 &&
      db.prepare("SELECT COUNT(*) AS c FROM exam_publish_events WHERE exam_id = ?").get(answerExam)?.c === 0,
      "默认保持公布策略下答案重算不撤回、不写撤回审计");

    const detail = await api(adminToken, `/api/exams/${answerExam}/student/${studentA.id}/scores`);
    const detailQ2 = detail.body.questionScores.find((row: any) => row.question_number === 2);
    check(detail.status === 200 && detailQ2.step === 3, "学生详情返回共享规则导出的步进值 3");
    const beforeIllegal = db.prepare("SELECT * FROM question_scores WHERE exam_id = ? AND question_number = 2").get(answerExam);
    const illegalScore = await api(adminToken, `/api/exams/${answerExam}/student/${studentA.id}/scores`, "PUT", {
      scores: [{ questionNumber: 2, scoreType: "objective", score: 4 }]
    });
    check(illegalScore.status === 400 &&
      JSON.stringify(db.prepare("SELECT * FROM question_scores WHERE exam_id = ? AND question_number = 2").get(answerExam)) ===
      JSON.stringify(beforeIllegal), "后端拒绝合法候选之外的分值且不写入");
    const legalScore = await api(adminToken, `/api/exams/${answerExam}/student/${studentA.id}/scores`, "PUT", {
      scores: [{ questionNumber: 2, scoreType: "objective", score: 5 }]
    });
    check(legalScore.status === 200 && legalScore.body.updatedCount === 1 &&
      db.prepare("SELECT score FROM question_scores WHERE exam_id = ? AND question_number = 2").get(answerExam)?.score === 5,
      "后端接受包含满分的合法分值");

    section("重复提交不变更不写成绩、不清标记、不撤回");
    setPublication(answerExam, 1, true);
    const cardRevisionBefore = db.prepare("SELECT revision FROM answer_cards WHERE id = ?").get("score-answer-card")?.revision;
    const beforeNoopScore = snapshotExam(answerExam);
    const noopScore = await api(adminToken, `/api/exams/${answerExam}/student/${studentA.id}/scores`, "PUT", {
      scores: [{ questionNumber: 2, scoreType: "objective", score: 5 }]
    });
    check(noopScore.status === 200 && noopScore.body.updatedCount === 0 &&
      JSON.stringify(snapshotExam(answerExam)) === JSON.stringify(beforeNoopScore),
      "逐题同分重复提交不写逐题、总分、审计或公布事件");
    const beforeNoopAnswer = snapshotExam(answerExam);
    const noopAnswer = await api(adminToken, `/api/exams/${answerExam}/answers`, "PUT", { answers: { "1": ["B"] } });
    check(noopAnswer.status === 200 && noopAnswer.body.updatedCount === 0 && noopAnswer.body.modifiedAnswers === 0 &&
      JSON.stringify(snapshotExam(answerExam)) === JSON.stringify(beforeNoopAnswer) &&
      db.prepare("SELECT revision FROM answer_cards WHERE id = ?").get("score-answer-card")?.revision === cardRevisionBefore &&
      db.prepare("SELECT score_published FROM exams WHERE id = ?").get(answerExam)?.score_published === 1,
      "答案相同重复提交不改卡版本、成绩、人工标记或已公布状态");

    section("批量送分/加分：权限、夹值、审计、排名与两种公布策略");
    createCard("score-batch-keep-card");
    const batchKeepExam = createExam("score-batch-keep-card", "批量改分保持公布", 1);
    setPublication(batchKeepExam, 1, false);
    seedStudentScore(batchKeepExam, studentA.id, 9, 0);
    seedStudentScore(batchKeepExam, studentB.id, 1, 0);
    for (const [studentId, q1, q3] of [[studentA.id, 0, 9], [studentB.id, 0, 1]] as const) {
      seedQuestionScore({ examId: batchKeepExam, studentId, questionNumber: 1, scoreType: "objective", score: q1, maxScore: 5, selectedOptions: ["A"] });
      seedQuestionScore({ examId: batchKeepExam, studentId, questionNumber: 3, scoreType: "subjective", score: q3, maxScore: 10 });
    }
    db.prepare("INSERT INTO review_assignments (exam_id, block_id, teacher_id) VALUES (?, ?, ?)")
      .run(batchKeepExam, "obj-score-batch-keep-card", blockTeacher.id);
    const batchBody = {
      studentIds: [studentA.id, studentB.id],
      scores: [
        { questionNumber: 1, scoreType: "objective", operation: "full" },
        { questionNumber: 3, scoreType: "subjective", operation: "add", amount: 5 }
      ]
    };
    const beforePermission = snapshotExam(batchKeepExam);
    const blockDenied = await api(blockTeacherToken, `/api/exams/${batchKeepExam}/scores/batch`, "POST", batchBody);
    const studentDenied = await api(studentAToken, `/api/exams/${batchKeepExam}/scores/batch`, "POST", batchBody);
    check(blockDenied.status === 403 && studentDenied.status === 403 &&
      JSON.stringify(snapshotExam(batchKeepExam)) === JSON.stringify(beforePermission),
      "题块级教师与学生批量改分均 403，且没有任何写入");

    const batchKeep = await api(adminToken, `/api/exams/${batchKeepExam}/scores/batch`, "POST", batchBody);
    check(batchKeep.status === 200 && batchKeep.body.updatedCount === 4 && batchKeep.body.updatedStudents === 2,
      "两名学生各两道题批量提交成功");
    const batchRowsA = db.prepare(
      "SELECT question_number, score, manually_modified FROM question_scores WHERE exam_id = ? AND student_id = ? ORDER BY question_number"
    ).all(batchKeepExam, studentA.id) as any[];
    const batchRowsB = db.prepare(
      "SELECT question_number, score, manually_modified FROM question_scores WHERE exam_id = ? AND student_id = ? ORDER BY question_number"
    ).all(batchKeepExam, studentB.id) as any[];
    check(batchRowsA[0].score === 5 && batchRowsA[1].score === 10 && batchRowsB[0].score === 5 && batchRowsB[1].score === 6 &&
      batchRowsA.every((row) => row.manually_modified === 1) && batchRowsB.every((row) => row.manually_modified === 1),
      "送分设满分，加分基于当前分并夹到满分，逐题标记人工修改");
    const batchTotals = db.prepare(
      "SELECT student_id, objective_score, subjective_score, total_score, `rank`, manually_modified FROM student_scores WHERE exam_id = ? ORDER BY student_id"
    ).all(batchKeepExam) as any[];
    check(batchTotals[0].total_score === 15 && batchTotals[1].total_score === 11 &&
      batchTotals[0].rank === 1 && batchTotals[1].rank === 2 && batchTotals.every((row) => row.manually_modified === 1),
      `批量后按逐题汇总总分并一次得到正确排名 (${JSON.stringify(batchTotals)})`);
    check(db.prepare("SELECT COUNT(*) AS c FROM answer_overrides WHERE exam_id = ?").get(batchKeepExam)?.c === 4,
      "每道实际变化的逐题成绩写一条审计");
    check(db.prepare("SELECT score_published FROM exams WHERE id = ?").get(batchKeepExam)?.score_published === 1 &&
      db.prepare("SELECT COUNT(*) AS c FROM exam_publish_events WHERE exam_id = ?").get(batchKeepExam)?.c === 0,
      "默认策略批量改分保持公布且不写撤回事件");

    createCard("score-batch-unpublish-card");
    const batchUnpublishExam = createExam("score-batch-unpublish-card", "批量改分自动撤回", 1);
    setPublication(batchUnpublishExam, 1, true);
    seedStudentScore(batchUnpublishExam, studentA.id, 0, 0);
    seedStudentScore(batchUnpublishExam, studentB.id, 0, 0);
    for (const studentId of [studentA.id, studentB.id]) {
      seedQuestionScore({ examId: batchUnpublishExam, studentId, questionNumber: 1, scoreType: "objective", score: 0, maxScore: 5, selectedOptions: ["A"] });
      seedQuestionScore({ examId: batchUnpublishExam, studentId, questionNumber: 3, scoreType: "subjective", score: 1, maxScore: 10 });
    }
    const batchUnpublish = await api(adminToken, `/api/exams/${batchUnpublishExam}/scores/batch`, "POST", {
      studentIds: [studentA.id, studentB.id],
      scores: [{ questionNumber: 1, scoreType: "objective", operation: "full" }]
    });
    const unpublishEvents = db.prepare(
      "SELECT action, reason FROM exam_publish_events WHERE exam_id = ?"
    ).all(batchUnpublishExam) as Array<{ action: string; reason: string }>;
    check(batchUnpublish.status === 200 && batchUnpublish.body.updatedStudents === 2 &&
      db.prepare("SELECT score_published FROM exams WHERE id = ?").get(batchUnpublishExam)?.score_published === 0 &&
      unpublishEvents.length === 1 && unpublishEvents[0].action === "unpublish",
      "自动撤回策略下多人多题批量改分只撤回一次并写一次事件");

    section("批量改分锁内重载答题卡判分规则");
    createCard("score-batch-rule-card");
    db.prepare(
      "UPDATE objective_questions SET score = 4, scoring_rule_json = ? WHERE block_id = ? AND question_number = 2"
    ).run(JSON.stringify({ type: "fixed_partial", partialScore: 1 }), "obj-score-batch-rule-card");
    const ruleExam = createExam("score-batch-rule-card", "批量改分锁内重载规则", 0);
    seedStudentScore(ruleExam, studentA.id, 2, 0);
    seedQuestionScore({
      examId: ruleExam, studentId: studentA.id, questionNumber: 2, scoreType: "objective",
      score: 2, maxScore: 4, selectedOptions: ["A", "B"],
    });
    const originalFindById = CardRepository.prototype.findById;
    let injectedRuleChange = false;
    CardRepository.prototype.findById = async function findStaleThenCommitRuleChange(id: string) {
      const beforeChange = await originalFindById.call(this, id);
      if (!injectedRuleChange && id === "score-batch-rule-card") {
        injectedRuleChange = true;
        // 模拟锁外读卡后、考试行锁排队期间另一位老师把部分分从 1 改为 2。
        db.prepare(
          "UPDATE objective_questions SET scoring_rule_json = ? WHERE block_id = ? AND question_number = 2"
        ).run(JSON.stringify({ type: "fixed_partial", partialScore: 2 }), "obj-score-batch-rule-card");
      }
      return beforeChange;
    };
    try {
      const beforeRuleChange = JSON.stringify(snapshotExam(ruleExam));
      const ruleChanged = await api(adminToken, `/api/exams/${ruleExam}/scores/batch`, "POST", {
        studentIds: [studentA.id],
        scores: [{ questionNumber: 2, scoreType: "objective", operation: "add", amount: 1 }],
      });
      check(
        ruleChanged.status === 409
          && /判分规则已变化/.test(ruleChanged.body?.message ?? "")
          && JSON.stringify(snapshotExam(ruleExam)) === beforeRuleChange,
        "锁外答题卡规则变化时锁内重载拒绝按旧步长写入 3 分且成绩保持不变",
      );
    } finally {
      CardRepository.prototype.findById = originalFindById;
    }

    section("负向错选扣分的存量负分参与批量加分/满分");
    createCard("score-negative-outcome-card");
    db.prepare(
      "UPDATE objective_questions SET scoring_rule_json = ? WHERE block_id = ? AND question_number = 2"
    ).run(
      JSON.stringify({ type: "fixed_partial", partialScore: 3, wrongOrExtraScore: -1 }),
      "obj-score-negative-outcome-card"
    );
    const negativeExam = createExam("score-negative-outcome-card", "负分客观题批量改分", 0);
    seedStudentScore(negativeExam, studentA.id, -1, 0);
    seedStudentScore(negativeExam, studentB.id, -6, 0);
    for (const studentId of [studentA.id, studentB.id]) {
      seedQuestionScore({ examId: negativeExam, studentId, questionNumber: 1, scoreType: "objective", score: 5, maxScore: 5, selectedOptions: ["A"] });
      seedQuestionScore({
        examId: negativeExam, studentId, questionNumber: 2, scoreType: "objective",
        score: studentId === studentA.id ? -1 : -6, maxScore: 5, selectedOptions: ["A", "B"]
      });
    }
    // 机改在 wrongOrExtraScore=-1 时会落 -1 分：这是合法存量，不是脏数据。
    // 旧实现按 oldScore < 0 判异常，会让整批满分/加分 409。
    const negativeAdd = await api(adminToken, `/api/exams/${negativeExam}/scores/batch`, "POST", {
      studentIds: [studentA.id],
      scores: [{ questionNumber: 2, scoreType: "objective", operation: "add", amount: 2 }]
    });
    const negativeAddScore = db.prepare(
      "SELECT score FROM question_scores WHERE exam_id = ? AND student_id = ? AND question_number = 2 AND score_type = 'objective'"
    ).get(negativeExam, studentA.id) as { score: number };
    check(negativeAdd.status === 200 && negativeAddScore.score === 1,
      `负分存量加 2 分得到合法 1 分（实际 ${negativeAdd.status}/${negativeAddScore.score}）`);
    const negativeFull = await api(adminToken, `/api/exams/${negativeExam}/scores/batch`, "POST", {
      studentIds: [studentA.id],
      scores: [{ questionNumber: 2, scoreType: "objective", operation: "full" }]
    });
    const negativeFullScore = db.prepare(
      "SELECT score FROM question_scores WHERE exam_id = ? AND student_id = ? AND question_number = 2 AND score_type = 'objective'"
    ).get(negativeExam, studentA.id) as { score: number };
    check(negativeFull.status === 200 && negativeFullScore.score === 5,
      `负分存量可批量替换为满分（实际 ${negativeFull.status}/${negativeFullScore.score}）`);
    // 超出判分规则支持范围（低于 -maxScore）的存量仍按脏数据拒绝，不能一律放行。
    const beforeOutOfRange = snapshotExam(negativeExam);
    const outOfRangeFull = await api(adminToken, `/api/exams/${negativeExam}/scores/batch`, "POST", {
      studentIds: [studentB.id],
      scores: [{ questionNumber: 2, scoreType: "objective", operation: "full" }]
    });
    check(outOfRangeFull.status === 409 && JSON.stringify(snapshotExam(negativeExam)) === JSON.stringify(beforeOutOfRange),
      "低于 -maxScore 的存量仍判为异常且整批不写入");

    // 前端预览需要的存量下限由接口统一给出，与后端批量校验同口径。
    const scoreDetail = await api(adminToken, `/api/exams/${negativeExam}/student/${studentA.id}/scores`, "GET");
    const scoreDetailQuestions = (scoreDetail.body?.questionScores ?? []) as Array<{ question_number: number; minimumScore?: number }>;
    check(scoreDetail.status === 200 &&
      scoreDetailQuestions.find((q) => q.question_number === 2)?.minimumScore === -5 &&
      scoreDetailQuestions.find((q) => q.question_number === 1)?.minimumScore === 0,
      "学生成绩接口返回每题允许的存量原分下限");

    // 导出「需要复核」列来自扫描回执保存的识别结论，而不是永远为空。
    db.prepare("INSERT INTO scanner_submissions (exam_id,session_id,group_id,student_number,student_id,state,pages_json,result_json) VALUES (?,?,?,?,?,?,?,?)")
      .run(negativeExam, "review-export", "0", "SE-A", null, "saved", "[]", JSON.stringify({ needsReviewCount: 2 }));
    // 学号被乙复用时，绑定到乙学生 ID 的回执按 ID 匹配，不能把甲的旧回执标记算到乙头上。
    db.prepare("INSERT INTO scanner_submissions (exam_id,session_id,group_id,student_number,student_id,state,pages_json,result_json) VALUES (?,?,?,?,?,?,?,?)")
      .run(negativeExam, "review-export-reused", "0", "SE-A", studentB.id, "saved", "[]", JSON.stringify({ needsReviewCount: 0 }));
    const { AnalysisRepository } = await import("../src/server/repositories/AnalysisRepository");
    const scoreTable = await new AnalysisRepository().getScoreTableData(negativeExam);
    const reviewFlagged = scoreTable.rows.find((row: any) => row.studentNumber === "SE-A");
    const reviewClean = scoreTable.rows.find((row: any) => row.studentNumber === "SE-B");
    check(reviewFlagged?.needsReview === true && reviewClean?.needsReview === false,
      "成绩表数据源为每名学生返回需要复核标记");

    section("批量校验失败整批回滚");
    createCard("score-batch-rollback-card");
    const rollbackExam = createExam("score-batch-rollback-card", "批量改分回滚验证", 1);
    setPublication(rollbackExam, 1, true);
    seedStudentScore(rollbackExam, studentA.id, 9, 0);
    seedStudentScore(rollbackExam, studentB.id, 0, 0);
    seedQuestionScore({ examId: rollbackExam, studentId: studentA.id, questionNumber: 1, scoreType: "objective", score: 0, maxScore: 5, selectedOptions: ["A"] });
    seedQuestionScore({ examId: rollbackExam, studentId: studentB.id, questionNumber: 1, scoreType: "objective", score: 0, maxScore: 5, selectedOptions: ["A"] });
    seedQuestionScore({ examId: rollbackExam, studentId: studentA.id, questionNumber: 2, scoreType: "objective", score: 0, maxScore: 5, selectedOptions: ["A"] });
    seedQuestionScore({ examId: rollbackExam, studentId: studentA.id, questionNumber: 3, scoreType: "subjective", score: 9, maxScore: 10 });
    const beforeInvalidBatch = snapshotExam(rollbackExam);
    const invalidObjectiveBatch = await api(adminToken, `/api/exams/${rollbackExam}/scores/batch`, "POST", {
      studentIds: [studentA.id],
      scores: [{ questionNumber: 2, scoreType: "objective", operation: "add", amount: 1 }]
    });
    check(invalidObjectiveBatch.status === 400 && JSON.stringify(snapshotExam(rollbackExam)) === JSON.stringify(beforeInvalidBatch),
      "批量加分得到非法客观目标分时整批拒绝且不写入");
    const rollback = await api(adminToken, `/api/exams/${rollbackExam}/scores/batch`, "POST", {
      studentIds: [studentA.id, studentB.id],
      scores: [
        { questionNumber: 1, scoreType: "objective", operation: "full" },
        { questionNumber: 3, scoreType: "subjective", operation: "add", amount: 2 }
      ]
    });
    check(rollback.status === 404 && JSON.stringify(snapshotExam(rollbackExam)) === JSON.stringify(beforeInvalidBatch) &&
      db.prepare("SELECT score_published FROM exams WHERE id = ?").get(rollbackExam)?.score_published === 1,
      "任一学生缺逐题成绩时整批回滚，已校验学生的送分也不落库、不撤回");

    section("制卡器保存后的客观题重算闭环（POST /regrade-objective）");
    createCard("score-regrade-obj-card");
    const regradeExam = createExam("score-regrade-obj-card", "制卡器改分值重算", 0);
    seedStudentScore(regradeExam, studentA.id, 10, 0);
    seedStudentScore(regradeExam, studentB.id, 5, 0);
    // Q1 选 A（原答案 A，5分）；Q2 人工改分 5 分（后续只重算 Q1，Q2 人工分必须完整保留）
    seedQuestionScore({ examId: regradeExam, studentId: studentA.id, questionNumber: 1, scoreType: "objective", score: 5, maxScore: 5, selectedOptions: ["A"] });
    seedQuestionScore({ examId: regradeExam, studentId: studentA.id, questionNumber: 2, scoreType: "objective", score: 5, maxScore: 5, selectedOptions: ["A"] });
    seedQuestionScore({ examId: regradeExam, studentId: studentB.id, questionNumber: 1, scoreType: "objective", score: 0, maxScore: 5, selectedOptions: ["B"] });
    seedQuestionScore({ examId: regradeExam, studentId: studentB.id, questionNumber: 2, scoreType: "objective", score: 5, maxScore: 5, selectedOptions: ["A"] });
    db.prepare("UPDATE question_scores SET manually_modified = 1 WHERE exam_id = ? AND question_number = 2").run(regradeExam);
    db.prepare("INSERT INTO review_assignments (exam_id, block_id, teacher_id) VALUES (?, ?, ?)")
      .run(regradeExam, "obj-score-regrade-obj-card", blockTeacher.id);
    // 走真实 CardRepository.updateCard（即制卡器 PUT /api/cards/:id 持久化路径）把 Q1 答案改为 B、分值改为 8
    const cardRepo = new CardRepository();
    const loadedCard = (await cardRepo.findById("score-regrade-obj-card"))!;
    check(Boolean(loadedCard), "读取待修改答题卡成功");
    const updatedCardPayload = JSON.parse(JSON.stringify(loadedCard));
    for (const block of updatedCardPayload.bodyBlocks) {
      if (block.type !== "objective") continue;
      block.answerKey = { ...(block.answerKey ?? {}), "1": ["B"] };
      if (Array.isArray(block.questions)) {
        for (const q of block.questions) {
          if (q.questionNumber === 1) { q.answerKey = ["B"]; q.score = 8; }
        }
      }
    }
    await cardRepo.updateCard(updatedCardPayload);
    const reloadedCard = (await cardRepo.findById("score-regrade-obj-card"))!;
    check(typeof reloadedCard.revision === "number" && reloadedCard.revision > (loadedCard.revision ?? 0), "制卡器持久化新答案与分值并递增 revision");
    const regradeRev = reloadedCard.revision as number;

    const beforeRegradeSnap = snapshotExam(regradeExam);
    const regradeDenied = await api(blockTeacherToken, `/api/exams/${regradeExam}/regrade-objective`, "POST", {
      cardId: "score-regrade-obj-card", revision: regradeRev, questionNumbers: [1], confirmedExamIds: [regradeExam],
    });
    check(regradeDenied.status === 403 && JSON.stringify(snapshotExam(regradeExam)) === JSON.stringify(beforeRegradeSnap),
      "题块级教师调用 regrade-objective 返回 403 且不改成绩");

    const regradeStale = await api(adminToken, `/api/exams/${regradeExam}/regrade-objective`, "POST", {
      cardId: "score-regrade-obj-card", revision: regradeRev - 1, questionNumbers: [1], confirmedExamIds: [regradeExam],
    });
    check(regradeStale.status === 409 && JSON.stringify(snapshotExam(regradeExam)) === JSON.stringify(beforeRegradeSnap),
      "答题卡 revision 过期时 regrade-objective 返回 409 拒绝");

    const regradeOk = await api(adminToken, `/api/exams/${regradeExam}/regrade-objective`, "POST", {
      cardId: "score-regrade-obj-card", revision: regradeRev, questionNumbers: [1], confirmedExamIds: [regradeExam],
    });
    const regradeA = db.prepare("SELECT question_number, score, max_score, manually_modified FROM question_scores WHERE exam_id = ? AND student_id = ? ORDER BY question_number")
      .all(regradeExam, studentA.id) as any[];
    const regradeB = db.prepare("SELECT question_number, score, max_score, manually_modified FROM question_scores WHERE exam_id = ? AND student_id = ? ORDER BY question_number")
      .all(regradeExam, studentB.id) as any[];
    const regradeTotals = db.prepare("SELECT student_id, total_score, `rank` FROM student_scores WHERE exam_id = ? ORDER BY student_id")
      .all(regradeExam) as any[];
    check(regradeOk.status === 200 && regradeOk.body.updatedCount === 2 && regradeOk.body.regradedQuestions === 1
      && regradeA[0].score === 0 && regradeA[0].max_score === 8
      && regradeA[1].score === 5 && regradeA[1].manually_modified === 1
      && regradeB[0].score === 8 && regradeB[0].max_score === 8
      && regradeB[1].score === 5 && regradeB[1].manually_modified === 1
      && regradeTotals[0].total_score === 5 && regradeTotals[0].rank === 2
      && regradeTotals[1].total_score === 13 && regradeTotals[1].rank === 1,
      `制卡器保存后一键重算仅重算 Q1（B 得 8 分），Q2 人工改分完整保留且排名翻转 (${JSON.stringify({ regradeA, regradeB, regradeTotals })})`);

    // 多考试共享同一张答题卡时，regrade-objective 必须显式传 confirmedExamIds，省略则 409 拒绝
    const sharedRegradeExam2 = createExam("score-regrade-obj-card", "制卡器改分值共享考2", 0);
    seedStudentScore(sharedRegradeExam2, studentA.id, 5, 0);
    seedQuestionScore({ examId: sharedRegradeExam2, studentId: studentA.id, questionNumber: 1, scoreType: "objective", score: 5, maxScore: 5, selectedOptions: ["A"] });
    const beforeSharedRegrade = snapshotExam(sharedRegradeExam2);
    const missingConfirmed = await api(adminToken, `/api/exams/${regradeExam}/regrade-objective`, "POST", {
      cardId: "score-regrade-obj-card", revision: regradeRev, questionNumbers: [1],
    });
    check(missingConfirmed.status === 409 && JSON.stringify(snapshotExam(sharedRegradeExam2)) === JSON.stringify(beforeSharedRegrade),
      "多考试共享卡调用 regrade-objective 省略 confirmedExamIds 返回 409 且不写分");

    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length > 0) {
      for (const failure of failures) console.error(`FAILED: ${failure}`);
      process.exitCode = 1;
    }
  } finally {
    if (server) {
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    closeDatabase();
    try { rmSync(tempDir, { recursive: true, force: true }); }
    catch { /* Windows 可能仍有文件句柄，验证结果不受影响 */ }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
