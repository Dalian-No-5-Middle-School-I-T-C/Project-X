import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parseAnswerKeyText } from "../src/apps/answer-card/server/answer-key-ocr";
import { gradeSessionStudentResults } from "../src/shared/grading";
import type { CombinedRecognitionResult } from "../src/shared/types";
import { card, dpi, exams, layout, manifest, paperPdf, renderScan, students } from "./fixtures/mistake-exams";

const keep = process.argv.includes("--keep");
const originalDir = process.cwd();
const work = await mkdtemp(path.join(tmpdir(), "projectx-fixture-db-"));
const output = await mkdtemp(path.join(tmpdir(), "projectx-mistake-fixtures-"));
const file = (name: string) => path.join(output, name);

try {
  process.env.PROJECTX_DB_PATH = path.join(work, "test.db");
  process.env.PROJECTX_TOKEN_DIR = path.join(work, "tokens");
  process.env.ANSWER_CARD_DATA_DIR = path.join(work, "data");
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("PROJECTX_MARIADB_") || key.startsWith("PROJECTX_MYSQL_")) delete process.env[key];
  }
  // The recognizer resolves the bundled binary from the repository. Load it before isolating config.yml.
  const { recognizeAnswerCard, recognizeCorrectionCard } = await import("../src/apps/answer-card/server/recognition");
  const recognize = process.platform === "linux" ? recognizeCorrectionCard : recognizeAnswerCard;
  process.chdir(work);
  const { detectDialect } = await import("../src/server/db/mysql");
  assert.equal(detectDialect(), "sqlite");
  const { initializeDatabase, getMysqlDb, closeDatabase } = await import("../src/server/db");
  const { CardRepository } = await import("../src/server/repositories/CardRepository");
  const { ScoreRepository } = await import("../src/server/repositories/ScoreRepository");
  const { assertScoresPublishable } = await import("../src/server/services/examPublication");
  const { persistScannerResultToMainDb } = await import("../src/server/services/scannerResultPersistence");
  const { extractPdfText } = await import("../src/apps/answer-card/server/paper-ocr");

  initializeDatabase();
  try {
    const db = getMysqlDb();
    const cards = new CardRepository();
    const scores = new ScoreRepository();
    await cards.createCard(card);
    await cards.updateCard(card);
    const grade = (await db.run("INSERT INTO grades (name) VALUES ('Synthetic')")).lastInsertRowid;
    const cls = (await db.run("INSERT INTO classes (grade_id, name) VALUES (?, 'Maths')", grade)).lastInsertRowid;
    const ids = new Map<string, number>();
    for (const student of students) {
      const id = Number((await db.run(`INSERT INTO users (username, password_hash, name, role_id, student_number)
        VALUES (?, 'disabled', ?, 3, ?)`, student, student, student)).lastInsertRowid);
      ids.set(student, id);
      await db.run("INSERT INTO class_students (class_id, student_id) VALUES (?, ?)", cls, id);
    }
    assert.equal(layout.pages.length, 1);
    assert(layout.pages[0].elements.some(e => e.type === "subjective_box" && e.questionId === "q17"));
    await writeFile(file(manifest.card), JSON.stringify(card, null, 2));
    await writeFile(file(manifest.layout), JSON.stringify(layout));
    await writeFile(file("manifest.json"), JSON.stringify(manifest, null, 2));
    const examIds = new Map<string, number>();
    for (const exam of exams) {
      const examId = Number((await db.run(`INSERT INTO exams (name, card_id, grade_id, class_id, status, score_published)
        VALUES (?, ?, ?, ?, 'grading', 0)`, exam.id, card.id, grade, cls)).lastInsertRowid);
      examIds.set(exam.id, examId);
      for (const id of ids.values()) {
        await db.run("INSERT INTO exam_participants (exam_id, student_id, source) VALUES (?, ?, 'roster')", examId, id);
      }
      await writeFile(file(exam.paper), await paperPdf(exam));
      const paper = await extractPdfText(file(exam.paper));
      for (const q of exam.questions) assert(paper?.includes(q.stem), `${exam.paper}: ${q.stem}`);
      await writeFile(file(exam.answerFile), exam.questions.map(q => `${q.number}. ${q.answer}`).join("\n"));
      const answers = parseAnswerKeyText(await readFile(file(exam.answerFile), "utf8"));
      assert.deepEqual(answers.map(a => [a.questionNumber, a.answerText]), exam.questions.map(q => [q.number, q.answer]));
      for (const a of answers) {
        await db.run("INSERT INTO exam_answer_keys (exam_id, question_number, answer_text) VALUES (?, ?, ?)",
          examId, a.questionNumber, a.answerText);
      }

      // Simulate the confirmed grading key for this session; never overwrite the shared template.
      const session = structuredClone(card);
      for (const block of session.bodyBlocks) {
        if (block.type !== "objective") continue;
        const key = answers.find(a => a.questionNumber === block.questionStart)!;
        block.answerKey = { [key.questionNumber]: [...key.answerText] };
      }
      for (const submission of exam.submissions) {
        const imagePath = file(submission.scan);
        await renderScan(submission, imagePath);
        const recognition = await recognize({ imagePath, layoutPath: file(manifest.layout), pageNumber: 1, dpi }) as CombinedRecognitionResult;
        assert.notEqual(recognition.status, "failed", recognition.message);
        const result = gradeSessionStudentResults(session, [{
          recordId: submission.scan, pageNum: 1, side: "front", imagePath, recognition, ocrStatus: recognition.status,
        }]);
        assert.equal(result.studentId, submission.student);
        assert.equal(result.totalScore, submission.total, submission.scan);
        assert.equal(result.needsReviewCount, 0);
        assert.deepEqual(Object.fromEntries(result.objectiveQuestions.map(q => [q.questionNumber, q.selectedOptions.join("")])),
          submission.selections);
        await db.transaction(async tx => {
          assert.equal(await persistScannerResultToMainDb(card.id, result, true, { db: tx, examId }), 1);
        });
        const id = ids.get(submission.student)!;
        assert(!(await scores.getStudentScores(id)).some(row => row.exam_id === examId));
      }
      await assertScoresPublishable(db, { id: examId });
      await db.run("UPDATE exams SET status = ?, score_published = ? WHERE id = ?", exam.status, Number(exam.published), examId);
    }
    // Re-read both exams after the second import, so cross-exam overwrites cannot pass.
    for (const exam of exams) {
      const examId = examIds.get(exam.id)!;
      const savedKeys = await db.all<{ question_number: number; answer_text: string }>(
        "SELECT question_number, answer_text FROM exam_answer_keys WHERE exam_id = ?", examId);
      assert.deepEqual(Object.fromEntries(savedKeys.map(q => [q.question_number, q.answer_text])),
        Object.fromEntries(exam.questions.map(q => [q.number, q.answer])));
      for (const student of students) {
        const id = ids.get(student)!;
        const visible = (await scores.getStudentScores(id)).find(row => row.exam_id === examId);
        const rows = await scores.getStudentQuestionScores(id, examId);
        if (exam.pending.includes(student)) {
          assert.equal(visible, undefined);
          assert.equal(await scores.hasScore(id, examId), false);
          assert.deepEqual(rows, []);
          continue;
        }
        const expected = exam.submissions.find(s => s.student === student)!;
        assert.equal(visible?.total_score, expected.total);
        assert.deepEqual(Object.fromEntries(rows.map(q => [q.question_number, q.score])), expected.scores);
        assert.deepEqual(Object.fromEntries(rows.map(q => [q.question_number, q.max_score])),
          Object.fromEntries(exam.questions.map(q => [q.number, q.maxScore])));
        const options = await db.all<{ question_number: number; selected_options: string }>(
          `SELECT question_number, selected_options FROM question_scores
           WHERE exam_id = ? AND student_id = ? AND score_type = 'objective'`, examId, id);
        assert.deepEqual(Object.fromEntries(options.map(q => [q.question_number, JSON.parse(q.selected_options).join("")])),
          expected.selections);
      }
    }
    console.log("PASS synthetic papers, native scans, per-exam keys, question scores and partial publication");
    if (keep) console.log(`Synthetic fixture files: ${output}`);
  } finally {
    closeDatabase();
  }
} finally {
  process.chdir(originalDir);
  await rm(work, { recursive: true, force: true });
  if (!keep) await rm(output, { recursive: true, force: true });
}
