import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import mysql from "mysql2/promise";
import { runMigrations } from "../src/server/db/migrations";
import { getMysqlDb, initMariadbSchema, resetAdapter } from "../src/server/db/mysql";
import { databaseTimestamp } from "../src/server/db/timestamp";

assert.equal(process.env.PROJECTX_MARIADB_HOST, "127.0.0.1");
assert.equal(process.env.PROJECTX_MARIADB_DATABASE, "projectx_migration_test");
const conn = await mysql.createConnection({
  host: process.env.PROJECTX_MARIADB_HOST,
  port: Number(process.env.PROJECTX_MARIADB_PORT || 3306),
  user: process.env.PROJECTX_MARIADB_USER,
  password: process.env.PROJECTX_MARIADB_PASSWORD,
  database: process.env.PROJECTX_MARIADB_DATABASE,
  dateStrings: true,
});
const dir = mkdtempSync(path.join(tmpdir(), "mariadb-migration-"));
const sourcePath = path.join(dir, "source.db");
const digest = () => createHash("sha256").update(readFileSync(sourcePath)).digest("hex");
function migrate(args: string[]): string {
  const before = digest();
  // Migration-version mapping has separate semantics from business-table copying.
  // Keep it out of the fixture's data/row comparison in this regression.
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/migrate-to-mariadb.ts",
    "--skip-tables=schema_migrations", ...args], {
    cwd: process.cwd(), encoding: "utf8", timeout: 120000,
    env: { ...process.env, PROJECTX_DB_PATH: sourcePath },
  });
  assert.equal(digest(), before, "The source must stay byte-for-byte unchanged in every mode");
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}
try {
  const [tables] = await conn.query<any[]>("SELECT TABLE_NAME FROM information_schema.tables WHERE table_schema = DATABASE()");
  assert.equal(tables.length, 0, "Use an empty disposable database");
  getMysqlDb();
  await initMariadbSchema();
  const source = new Database(sourcePath);
  try {
    source.exec(readFileSync("src/server/db/schema.sql", "utf8"));
    runMigrations(source);
    // 反馈时间用 SQLite 路由真实写入的 ISO（带 Z），覆盖跨时区/跨日归一化。
    const feedbackCreated = databaseTimestamp(new Date("2026-10-27T23:30:00Z"), "sqlite");
    const feedbackUpdated = databaseTimestamp(new Date("2026-10-28T02:00:00Z"), "sqlite");
    const feedbackResolved = databaseTimestamp(new Date("2026-10-28T02:00:00Z"), "sqlite");
    const feedbackAttachmentCreated = databaseTimestamp(new Date("2026-10-27T23:45:00Z"), "sqlite");
    source.exec(`
      INSERT INTO grades(id,name) VALUES (1,'迁移年级');
      INSERT INTO classes(id,grade_id,name) VALUES (1,1,'迁移班级');
      INSERT INTO users(id,username,password_hash,name,role_id,student_number)
        VALUES (1,'migration-student','disabled','迁移学生',3,'M001');
      INSERT INTO users(id,username,password_hash,name,role_id)
        VALUES (2,'migration-resolver','disabled','迁移处理人',2);
      INSERT INTO class_students(class_id,student_id) VALUES (1,1);
      INSERT INTO exams(id,name,status,grade_id) VALUES (1,'历史考试','grading',1);
      INSERT INTO student_scores(id,exam_id,student_id,total_score) VALUES (1,1,1,80);
      INSERT INTO student_mistake_progress(student_id,item_key,version,status)
        VALUES (1,'${"a".repeat(64)}','${"b".repeat(64)}','mastered');
      INSERT INTO exam_question_sources
        (exam_id,question_number,score_type,question_id,card_id,card_revision,paper_version,segments_json,source_version,confirmed_by)
        VALUES (1,12.5,'subjective','migration-question','migration-card',3,'${"c".repeat(64)}',
          '[{"kind":"text","pageIndex":null,"text":"Solve x + 2 = 5."}]',35184372088832,2);
      INSERT INTO student_mistake_explanations
        (job_id,student_id,exam_id,item_key,item_version,evidence_version,cache_key,model,prompt_version,status,
         result_json,created_at_ms,deadline_at_ms,expires_at_ms,completed_at_ms,feedback_reason,feedback_comment,feedback_at_ms)
        VALUES ('migration-job',1,1,'${"a".repeat(64)}','${"b".repeat(64)}','${"c".repeat(64)}','${"d".repeat(64)}',
          'fixture-model','mistake-v1','completed','{"hint":"Subtract 2."}',1798000000000,1798000180000,1798604800000,
          1798000001000,'unclear','Explain the first step.',1798000002000);
      INSERT INTO exam_answer_keys(exam_id,question_number,answer_text,updated_by) VALUES (1,12.5,'3',2);
      INSERT INTO feedback_reports
        (id,user_id,username,display_name,role_name,category,title,content,contact,context_json,status,created_at,updated_at,resolved_at,resolved_by)
        VALUES (1,1,'migration-student','迁移学生','student','problem','迁移反馈','反馈正文','contact@example.com',
          '{"client":{"page":"/global-settings"},"server":{"platform":"test"}}','resolved',
          '${feedbackCreated}','${feedbackUpdated}','${feedbackResolved}',2);
      INSERT INTO feedback_attachments
        (id,feedback_id,filename,stored_path,mime,size_bytes,created_at)
        VALUES (1,1,'说明.txt','feedback/test/0.txt','text/plain',5,'${feedbackAttachmentCreated}');
      DROP TABLE scan_correction_pages;
      DELETE FROM schema_migrations WHERE version IN (62,64);
      DROP TABLE exam_class_memberships;
      DELETE FROM schema_migrations WHERE version = 59;
    `);
  } finally { source.close(); }

  const dry = migrate(["--dry-run"]);
  assert.match(dry, /exam_class_memberships.*SQLite/);
  const [dryUsers] = await conn.query<any[]>("SELECT COUNT(*) AS n FROM users");
  assert.equal(Number(dryUsers[0].n), 0, "Dry-run must not copy business data");
  console.log("PASS: pre-v59 dry-run skips the absent table without changing either database");

  migrate(["--skip-backup", "--sample=2"]);
  const [scores] = await conn.query<any[]>("SELECT total_score FROM student_scores WHERE exam_id = 1 AND student_id = 1");
  assert.equal(Number(scores[0].total_score), 80);
  const [progress] = await conn.query<any[]>("SELECT version,status FROM student_mistake_progress WHERE student_id=1 AND item_key=?", ["a".repeat(64)]);
  assert.equal(progress[0].version, "b".repeat(64));
  assert.equal(progress[0].status, "mastered");
  const [sources] = await conn.query<any[]>("SELECT question_number,source_version,segments_json FROM exam_question_sources WHERE exam_id=1");
  assert.equal(Number(sources[0].question_number), 12.5);
  assert.equal(Number(sources[0].source_version), 35184372088832);
  assert.deepEqual(typeof sources[0].segments_json === "string" ? JSON.parse(sources[0].segments_json) : sources[0].segments_json,
    [{ kind: "text", pageIndex: null, text: "Solve x + 2 = 5." }]);
  const [jobs] = await conn.query<any[]>("SELECT status,model,completed_at_ms,feedback_comment FROM student_mistake_explanations WHERE job_id='migration-job'");
  assert.equal(jobs[0].status, "completed");
  assert.equal(jobs[0].model, "fixture-model");
  assert.equal(Number(jobs[0].completed_at_ms), 1798000001000);
  assert.equal(jobs[0].feedback_comment, "Explain the first step.");
  const [answers] = await conn.query<any[]>("SELECT question_number,answer_text FROM exam_answer_keys WHERE exam_id=1");
  assert.equal(Number(answers[0].question_number), 12.5);
  assert.equal(answers[0].answer_text, "3");
  console.log("PASS: mistake progress, decimal sources, large source versions, explanation feedback and answers survive migration");
  const [feedback] = await conn.query<any[]>(
    "SELECT user_id, resolved_by, title, content, contact, context_json, status, created_at, updated_at, resolved_at FROM feedback_reports WHERE id = 1"
  );
  assert.equal(Number(feedback[0].user_id), 1);
  assert.equal(Number(feedback[0].resolved_by), 2);
  assert.equal(feedback[0].title, "迁移反馈");
  assert.equal(feedback[0].content, "反馈正文");
  assert.equal(feedback[0].contact, "contact@example.com");
  assert.equal(feedback[0].context_json, '{"client":{"page":"/global-settings"},"server":{"platform":"test"}}');
  assert.equal(feedback[0].status, "resolved");
  const created = databaseTimestamp(new Date("2026-10-27T23:30:00Z"), "mariadb").replace(/\.\d+$/, "");
  const updated = databaseTimestamp(new Date("2026-10-28T02:00:00Z"), "mariadb").replace(/\.\d+$/, "");
  assert.equal(feedback[0].created_at, created);
  assert.equal(feedback[0].updated_at, updated);
  assert.equal(feedback[0].resolved_at, updated);
  console.log("PASS: feedback rows keep submitter, resolver, context JSON and normalized timestamps");
  const [attachments] = await conn.query<any[]>(
    "SELECT filename, stored_path, mime, size_bytes, created_at FROM feedback_attachments WHERE id = 1"
  );
  assert.equal(attachments[0].filename, "说明.txt");
  assert.equal(attachments[0].stored_path, "feedback/test/0.txt");
  assert.equal(attachments[0].mime, "text/plain");
  assert.equal(Number(attachments[0].size_bytes), 5);
  assert.equal(
    attachments[0].created_at,
    databaseTimestamp(new Date("2026-10-27T23:45:00Z"), "mariadb").replace(/\.\d+$/, "")
  );
  console.log("PASS: feedback attachments migrate with metadata and normalized timestamp");
  const [oldSnapshots] = await conn.query<any[]>("SELECT COUNT(*) AS n FROM exam_class_memberships");
  assert.equal(Number(oldSnapshots[0].n), 0, "Migration must not invent historical classes");
  migrate(["--verify-only", "--sample=2"]);
  console.log("PASS: pre-v59 full migration and verification retain existing scores and no invented snapshots");

  const upgraded = new Database(sourcePath);
  try {
    runMigrations(upgraded);
    upgraded.prepare("INSERT INTO scan_correction_pages(source_type,source_id,card_version,layout_json,recognition_json,revision) VALUES (?,?,?,?,?,?)")
      .run("twain_scan_record","migration-page","v1",'{"pageNumber":1}','{"geometry":{"imageWidth":2100}}',1720000000000);
    upgraded.prepare("UPDATE scan_correction_pages SET recovery_fingerprint=? WHERE source_id='migration-page'").run("a".repeat(64));
    upgraded.prepare("INSERT INTO exam_class_memberships(exam_id,student_id,class_id,joined_at) VALUES (1,1,1,'2026-10-04 08:00:00'),(1,1,0,NULL)").run();
  } finally { upgraded.close(); }
  migrate(["--dry-run"]);
  migrate(["--skip-backup", "--sample=2"]);
  migrate(["--verify-only", "--sample=2"]);
  const [snapshots] = await conn.query<any[]>("SELECT class_id, joined_at FROM exam_class_memberships WHERE exam_id = 1 AND student_id = 1 ORDER BY class_id");
  assert.deepEqual(snapshots.map(r => Number(r.class_id)), [0, 1], "Present tables must migrate all composite-key rows, including the unknown-class sentinel");
  assert.equal(snapshots[1].joined_at, "2026-10-04 08:00:00", "Snapshot timestamps must remain unchanged");
  const [corrections] = await conn.query<any[]>("SELECT recognition_json, revision, recovery_fingerprint FROM scan_correction_pages WHERE source_id='migration-page'");
  assert.equal(corrections[0].recognition_json,'{"geometry":{"imageWidth":2100}}');
  assert.equal(Number(corrections[0].revision),1720000000000);
  assert.equal(corrections[0].recovery_fingerprint,"a".repeat(64));
  console.log("PASS: v59 snapshots migrate and verify by their composite key; source remains read-only");
  await conn.query("DELETE FROM exam_answer_keys WHERE exam_id=1");
  await conn.query("INSERT INTO exam_answer_keys(exam_id,question_number,answer_text) VALUES (1,12,'legacy')");
  await conn.query("ALTER TABLE exam_answer_keys MODIFY question_number INT NOT NULL");
  await conn.query("DELETE FROM schema_migrations WHERE version=77");
  await initMariadbSchema();
  await conn.query("INSERT INTO exam_answer_keys(exam_id,question_number,answer_text) VALUES (1,12.5,'decimal')");
  const [upgradedAnswers] = await conn.query<any[]>("SELECT question_number,answer_text FROM exam_answer_keys WHERE exam_id=1 ORDER BY question_number");
  assert.deepEqual(upgradedAnswers.map(row => [Number(row.question_number), row.answer_text]), [[12, "legacy"], [12.5, "decimal"]]);
  console.log("PASS: v77 upgrades an existing integer answer table, preserves old answers and accepts fractional question numbers");
} finally {
  await conn.end();
  await resetAdapter();
  assert.equal(path.dirname(path.resolve(dir)), path.resolve(tmpdir()));
  rmSync(dir, {recursive: true, force: true});
}
