import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import sharp from "sharp";

const maria = process.argv.includes("--mariadb");
const previousCwd = process.cwd();
const directory = mkdtempSync(path.join(tmpdir(), "projectx-mistake-study-"));
process.chdir(directory);
if (maria) {
  assert.match(process.env.PROJECTX_MARIADB_DATABASE ?? "", /^projectx_student_mistakes_test_[a-z0-9_]+$/);
  assert.ok(process.env.PROJECTX_MARIADB_HOST);
} else {
  for (const name of Object.keys(process.env)) if (/^PROJECTX_(MARIADB|MYSQL)_/.test(name)) delete process.env[name];
}
Object.assign(process.env, {
  PROJECTX_DB_PATH: path.join(directory, "verify.db"), PROJECTX_TOKEN_DIR: path.join(directory, "tokens"),
  ANSWER_CARD_DATA_DIR: path.join(directory, "data"), PROJECTX_ENFORCE_AUTH: "1", PROJECTX_MISTAKES: "1",
  LLMCLIENT_AUTOSTART: "false", LLMCLIENT_INTERNAL_API_KEY: "isolated-study-sidecar",
});
delete process.env.PROJECTX_MISTAKE_AI;
delete process.env.PROJECTX_MISTAKE_SHARE_ANSWERS;
let modelMode: "valid" | "bad" = "valid";
let releaseModel: (() => void) | null = null;
let holdModel = false;
let modelAvailable = true;
const calls: Array<Record<string, any>> = [];
const sidecar = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  assert.equal(req.headers.authorization, "Bearer isolated-study-sidecar");
  if (req.url === "/health") {
    res.end(JSON.stringify({ dbExists: true, internalAuthConfigured: true, defaultModel: "study-fixture", models: [{ id: "study-fixture", provider: "gemini", label: "Fixture", available: modelAvailable }] }));
    return;
  }
  assert.equal(req.url, "/student/mistakes/explain");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  calls.push(body);
  if (holdModel) await new Promise<void>(resolve => { releaseModel = resolve; });
  res.end(JSON.stringify({ itemRef: body.itemRef, hint: "把常数移到等式右侧，保持两边相等。", steps: ["2x = 8", "x = 4，再代回检验。"], observations: [], evidenceRefs: modelMode === "bad" ? ["otherStudent"] : ["question", "grading"], limitations: ["选项记录无法证明具体思考步骤。"], retryPrompt: "不看答案重新求解并代回检验。" }));
});
const listen = (server: Server) => new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
await listen(sidecar);
process.env.LLMCLIENT_URL = `http://127.0.0.1:${(sidecar.address() as { port: number }).port}`;
let appServer: Server | undefined;
let checks = 0;
const check = (value: unknown, label: string) => { assert.ok(value, label); console.log(`PASS ${++checks} ${label}`); };
const { closeDatabase } = await import("../src/server/db/index");
const { getMysqlDb } = await import("../src/server/db");
const { closeAdapter } = await import("../src/server/db/mysql");
try {
  if (maria) {
    const db = getMysqlDb();
    const empty = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_schema = DATABASE()");
    assert.equal(Number(empty?.n), 0, "Disposable MariaDB database must start empty");
  }
  const { createApp } = await import("../src/apps/answer-card/server/index");
  appServer = createServer(await createApp());
  await listen(appServer);
  const db = getMysqlDb();
  assert.equal(db.dialect, maria ? "mariadb" : "sqlite");
  const base = `http://127.0.0.1:${(appServer.address() as { port: number }).port}`;
  const { UserRepository } = await import("../src/server/repositories/UserRepository");
  const { authService } = await import("../src/server/services/AuthService");
  const repo = new UserRepository();
  const users = await Promise.all([
    repo.createUser({ username: "study-admin", name: "Fixture Admin", password: "fixture-test", role_id: 1 }),
    repo.createUser({ username: "study-student", name: "Private Student Name", password: "fixture-test", role_id: 3, student_number: "99001" }),
    repo.createUser({ username: "study-other", name: "Private Other Name", password: "fixture-test", role_id: 3, student_number: "99002" }),
    repo.createUser({ username: "study-teacher", name: "Out of scope", password: "fixture-test", role_id: 2, teacher_role: "subject_teacher", subject: "Physics" }),
  ]);
  const tokens = await Promise.all(users.map(async user => (await authService.login(user.username, "fixture-test")).token!));
  const request = async (url: string, who = 1, method = "GET", body?: unknown) => {
    const r = await fetch(base + url, { method, headers: { Authorization: `Bearer ${tokens[who]}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: r.status, body: await r.json() as any };
  };
  await db.run("INSERT INTO answer_cards (id,title,subject,subject_label,created_by) VALUES ('STUDY_CARD','Study card','math','数学',?)", users[0].id);
  const { ensurePaperDir, paperDir } = await import("../src/apps/answer-card/server/storage");
  await ensurePaperDir("STUDY_CARD");
  const paper = path.join(paperDir("STUDY_CARD"), "original.png");
  await sharp({ create: { width: 600, height: 800, channels: 3, background: "white" } }).png().toFile(paper);
  await db.run("INSERT INTO original_paper_pages (card_id,page_index,filename,stored_path) VALUES ('STUDY_CARD',1,'fixture.png',?)", paper);
  const examIds: number[] = [];
  for (let i = 0; i < 3; i++) {
    const examId = Number((await db.run("INSERT INTO exams (name,card_id,subject,status,score_published,show_original_paper,answer_key_mode,created_by) VALUES (?,'STUDY_CARD','数学','closed',?,1,'text',?)", `Study ${i}`, i === 2 ? 0 : 1, users[0].id)).lastInsertRowid);
    examIds.push(examId);
    await db.run("INSERT INTO student_scores (exam_id,student_id,total_score) VALUES (?,?,1)", examId, users[1].id);
    await db.run("INSERT INTO question_scores (exam_id,student_id,question_number,score,max_score,score_type,selected_options) VALUES (?,?,1.5,1,4,'objective','[\"B\"]')", examId, users[1].id);
    const answerSaved = await request(`/api/exams/${examId}/answer-key`, 0, "PUT", { answers: [{ questionNumber: 1.5, answerText: i === 0 ? "C" : "A" }] });
    assert.equal(answerSaved.status, 200, "Teachers must be able to save a fractional question answer through the actual API");
  }
  const [exam, otherExam] = examIds;
  const mappingUrl = `/api/exams/${exam}/question-sources`;
  const list = async () => (await request("/api/scores/me/mistakes?status=all")).body;
  const getItem = async (examId = exam) => (await list()).items.find((item: any) => item.examId === examId);
  let item = await getItem();
  const studyUrl = () => `/api/scores/me/mistakes/${item.itemKey}`;
  check((await list()).items.length === 2, "Only two published exams produce student mistakes");
  check((await request(mappingUrl, 1)).status === 403 && (await request(mappingUrl, 3)).status === 403, "Students and teachers outside exam scope cannot inspect teacher source mappings");
  check((await request(`${studyUrl()}/study`)).body.question === null && calls.length === 0, "Missing source offers no question and triggers no model call");
  const preview = (await request(mappingUrl, 0)).body;
  const saveMapping = async (examId: number, text: string, expectedVersion: number | null = null, paperVersion = preview.paperVersion) => request(`/api/exams/${examId}/question-sources`, 0, "PUT", {
    questionNumber: 1.5, scoreType: "objective", questionId: "", cardRevision: preview.cardRevision, paperVersion, expectedVersion,
    segments: [{ kind: "text", pageIndex: 1, text }],
  });
  const saved = await saveMapping(exam, "若 2x + 3 = 11，x 为多少？A.2 B.3 C.4 D.5");
  check(saved.status === 200, "Teacher confirms an exam-scoped fractional question source");
  check((await saveMapping(exam, "Outdated source", null)).status === 409, "Concurrent stale source creation is rejected");
  item = await getItem();
  let study = await request(`${studyUrl()}/study`);
  check(study.body.question.stem.includes("2x") && study.body.publishedAnswer === "C" && study.body.aiEnabled === false, "Study uses confirmed question and this exam's published answer while AI is off");
  check((await request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version })).status === 404 && calls.length === 0, "AI requires an explicit rollout switch without disabling the notebook");
  process.env.PROJECTX_MISTAKE_AI = "1";
  holdModel = true;
  const jobs = await Promise.all(Array.from({ length: 6 }, () => request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version })));
  check(jobs.every(job => job.status === 202) && new Set(jobs.map(job => job.body.jobId)).size === 1, "Concurrent clicks share one asynchronous job");
  for (let i = 0; i < 80 && !releaseModel; i++) await pause(25);
  check(calls.length === 1, "Concurrent requests consume exactly one model call");
  const sharedId = jobs[0].body.jobId;
  const concurrentReads = await Promise.all(Array.from({ length: 6 }, (_, i) => i % 2
    ? request(`${studyUrl()}/explanation/${sharedId}`)
    : request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version })));
  check(concurrentReads.every(r => r.status === 202 && r.body.jobId === sharedId) && calls.length === 1,
    "Polling during concurrent admission keeps the same running job and one model call");
  holdModel = false;
  releaseModel?.(); releaseModel = null;
  const poll = async (jobId: string, key = item.itemKey) => {
    for (let i = 0; i < 100; i++) {
      const result = await request(`/api/scores/me/mistakes/${key}/explanation/${jobId}`);
      if (result.status !== 202) return result;
      await pause(25);
    }
    throw new Error("Fixture job did not finish");
  };
  const jobId = jobs[0].body.jobId;
  const done = await poll(jobId);
  check(done.status === 200 && done.body.status === "completed" && done.body.result.hint, "Student can read a completed structured explanation");
  check(calls[0].publishedAnswer === "C" && calls[0].itemRef !== item.itemKey && !JSON.stringify(calls[0]).includes("Private") && !JSON.stringify(calls[0]).includes("99001"), "Model receives one exam's authorized evidence with an ephemeral reference and no student identity");
  check((await request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version })).status === 200 && calls.length === 1, "Unchanged evidence reuses a valid cached explanation");
  modelAvailable = false;
  const noProviderStudy = await request(`${studyUrl()}/study`);
  check(noProviderStudy.status === 200 && noProviderStudy.body.question.stem.includes("2x")
    && noProviderStudy.body.publishedAnswer === "C" && noProviderStudy.body.aiEnabled === false
    && noProviderStudy.body.activeJob === null && calls.length === 1,
  "Unavailable models leave confirmed question and answer comparison usable");
  modelAvailable = true;
  check((await request(`${studyUrl()}/explanation/${jobId}`, 2)).status === 404, "Another student cannot read the job");
  check((await request(`${studyUrl()}/explanation/${jobId}/feedback`, 1, "POST", { reason: "unclear", comment: "Please explain the first step" })).status === 200, "Feedback is tied to an owned explanation");
  await request(`${studyUrl()}/progress`, 1, "PUT", { version: item.version, status: "mastered" });
  const oldVersion = item.version;
  const changed = await saveMapping(exam, "若 2x + 3 = 13，求 x。", saved.body.version);
  check(changed.status === 200, "Teacher can replace confirmed source with optimistic concurrency");
  const otherSaved = await saveMapping(otherExam, "Separate exam question: solve 3x = 12.");
  assert.equal(otherSaved.status, 200);
  const otherItem = await getItem(otherExam);
  const otherStudy = await request(`/api/scores/me/mistakes/${otherItem.itemKey}/study`);
  check(otherStudy.body.publishedAnswer === "A" && otherStudy.body.question.stem === "Separate exam question: solve 3x = 12.", "Reusing a card across exams preserves each exam's separate question and answer");
  item = await getItem();
  check(item.version !== oldVersion && item.progress === "review" && (await request(`${studyUrl()}/progress`, 1, "PUT", { version: oldVersion, status: "mastered" })).status === 409, "Changed source resets mastery and rejects stale self-assessment");
  check((await request(`${studyUrl()}/explanation/${jobId}`)).status === 409, "Source changes invalidate an old cached job");
  await db.run("UPDATE exams SET answer_key_mode = 'file' WHERE id = ?", exam);
  item = await getItem();
  study = await request(`${studyUrl()}/study`);
  check(study.body.publishedAnswer === null, "Answer-file mode never exposes hidden saved text answers");
  await db.run("UPDATE exams SET show_original_paper = 0 WHERE id = ?", exam);
  item = await getItem();
  check((await request(`${studyUrl()}/study`)).body.question === null && (await request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version })).status === 409, "Closed paper still permits the list while blocking question material and inference");
  await db.run("UPDATE exams SET show_original_paper = 1,answer_key_mode = 'text' WHERE id = ?", exam);
  await sharp({ create: { width: 600, height: 800, channels: 3, background: "black" } }).png().toBuffer().then(bytes => writeFile(paper, bytes));
  item = await getItem();
  check((await request(`${studyUrl()}/study`)).body.question === null && (await saveMapping(exam, "Old paper preview", changed.body.version)).status === 409, "Replacing the same paper filename invalidates both existing mapping and stale preview");
  const newPreview = (await request(mappingUrl, 0)).body;
  const renewed = await saveMapping(exam, "若 2x + 3 = 11，求 x。", changed.body.version, newPreview.paperVersion);
  assert.equal(renewed.status, 200);
  item = await getItem();
  holdModel = true;
  const pending = await request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version });
  for (let i = 0; i < 80 && !releaseModel; i++) await pause(25);
  await db.run("UPDATE question_scores SET score = 4 WHERE exam_id = ? AND student_id = ?", exam, users[1].id);
  holdModel = false; releaseModel?.(); releaseModel = null;
  const invalidated = await poll(pending.body.jobId);
  check(invalidated.status === 404 || invalidated.status === 409, "A full-credit correction during inference prevents reading the old result");
  check(!(await getItem()), "Corrected full-credit questions disappear from the current notebook");
  assert.equal((await saveMapping(otherExam, "Separate exam question: solve 3x = 12.", otherSaved.body.version, newPreview.paperVersion)).status, 200);
  item = await getItem(otherExam);
  modelMode = "bad";
  const bad = await request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version });
  const badResult = await poll(bad.body.jobId);
  check(badResult.body.status === "failed" && badResult.body.error.code === "OUTPUT_INVALID", "Unknown evidence references produce a failed job with no visible result");
  const occupied = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ai_analysis_runs WHERE user_id = ? AND success IS NULL", users[1].id);
  check(Number(occupied?.n) === 0, "Rejected output releases the in-flight quota reservation");
  modelMode = "valid";
  const retry = await request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version });
  check((await poll(retry.body.jobId)).body.status === "completed", "Failed output can be retried explicitly without a poisoned cache entry");
  const retryRow = await db.get<{ run_id: number }>("SELECT run_id FROM student_mistake_explanations WHERE job_id = ?", retry.body.jobId);
  await db.run("UPDATE ai_analysis_runs SET success = NULL WHERE id = ?", retryRow!.run_id);
  await db.run("UPDATE student_mistake_explanations SET status = 'running', deadline_at_ms = ? WHERE job_id = ?", Date.now() - 1000, retry.body.jobId);
  const interrupted = await Promise.all(Array.from({ length: 4 }, () => request(`${studyUrl()}/explanation/${retry.body.jobId}`)));
  const interruptedRun = await db.get<{ success: number }>("SELECT success FROM ai_analysis_runs WHERE id = ?", retryRow!.run_id);
  check(interrupted.every(r => r.status === 200 && r.body.status === "failed" && r.body.error.code === "INTERRUPTED") && Number(interruptedRun?.success) === 0,
    "Persisted expired tasks recover after interruption and release their quota");
  const recovered = await request(`${studyUrl()}/explanation`, 1, "POST", { version: item.version });
  check((await poll(recovered.body.jobId)).body.status === "completed", "An interrupted task can be explicitly restarted");
  const currentSources = (await request(`/api/exams/${otherExam}/question-sources`, 0)).body;
  const mapping = currentSources.questions.find((question: any) => question.questionNumber === 1.5);
  const identity = { questionNumber: 1.5, scoreType: "objective", questionId: "", expectedVersion: mapping.mapping.version };
  check((await request(`/api/exams/${otherExam}/question-sources`, 0, "DELETE", identity)).status === 200
    && (await request(`${studyUrl()}/study`)).body.question === null, "Revoking a source immediately removes its student study materials");
  const regionSaved = await request(`/api/exams/${otherExam}/question-sources`, 0, "PUT", {
    ...identity, expectedVersion: null, cardRevision: currentSources.cardRevision, paperVersion: currentSources.paperVersion,
    segments: [{ kind: "region", pageIndex: 1, rect: { x: 0.25, y: 0.25, width: 0.25, height: 0.25 } }],
  });
  check(regionSaved.status === 200 && regionSaved.body.version !== identity.expectedVersion, "Reconfirming a revoked source gives it a fresh version");
  item = await getItem(otherExam);
  const regionStudy = await request(`${studyUrl()}/study`);
  const imageResponse = await fetch(base + regionStudy.body.question.imageUrl, { headers: { Authorization: `Bearer ${tokens[1]}` } });
  const image = await sharp(Buffer.from(await imageResponse.arrayBuffer())).metadata();
  check(imageResponse.status === 200 && image.width === 150 && image.height === 200,
    "The student question image contains only the teacher-confirmed region");
  check((await fetch(base + regionStudy.body.question.imageUrl, { headers: { Authorization: `Bearer ${tokens[2]}` } })).status === 404,
    "Another student cannot read the confirmed question image");
  await db.run("UPDATE exams SET score_published = 0 WHERE id = ?", otherExam);
  check((await list()).items.length === 0, "Publication withdrawal removes the remaining mistake");
  console.log(`Student study ${db.dialect}: ${checks} real HTTP checks passed`);
} finally {
  holdModel = false; releaseModel?.();
  await new Promise<void>(resolve => { if (appServer) { appServer.closeAllConnections(); appServer.close(() => resolve()); } else resolve(); });
  sidecar.closeAllConnections(); await new Promise<void>(resolve => sidecar.close(() => resolve()));
  closeDatabase(); await closeAdapter(); process.chdir(previousCwd);
  try {
    await rm(directory, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY")) throw error;
    console.warn(`Windows still holds the synthetic fixture directory at ${directory}`);
  }
}
