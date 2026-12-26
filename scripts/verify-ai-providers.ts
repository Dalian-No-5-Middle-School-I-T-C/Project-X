/**
 * Real HTTP regression for shared AI providers, model routing and exam access.
 * Default uses isolated SQLite. --mariadb requires a dedicated empty projectx_ai_test_* database.
 * All model calls go to a local HTTP fixture and consume no external API credits.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { mock } from "node:test";

const originalCwd = process.cwd();
const directory = mkdtempSync(path.join(tmpdir(), "projectx-ai-providers-"));
process.chdir(directory);
const useMaria = process.argv.includes("--mariadb");
if (useMaria) {
  assert.match(process.env.PROJECTX_MARIADB_DATABASE ?? "", /^projectx_ai_test_[a-z0-9_]+$/);
  assert.ok(process.env.PROJECTX_MARIADB_HOST, "Explicit isolated MariaDB host required");
  const mysql = await import("mysql2/promise");
  const connection = await mysql.createConnection({
    host: process.env.PROJECTX_MARIADB_HOST,
    port: Number(process.env.PROJECTX_MARIADB_PORT || 3306),
    user: process.env.PROJECTX_MARIADB_USER,
    password: process.env.PROJECTX_MARIADB_PASSWORD,
    database: process.env.PROJECTX_MARIADB_DATABASE,
  });
  try {
    const [tables] = await connection.query("SHOW TABLES");
    assert.equal((tables as unknown[]).length, 0, "MariaDB fixture must start empty");
  } finally { await connection.end(); }
} else {
  for (const name of Object.keys(process.env)) {
    if (/^PROJECTX_(?:MARIADB|MYSQL)_/.test(name)) delete process.env[name];
  }
}
delete process.env.PROJECTX_ADMIN_PASSWORD;
process.env.PROJECTX_DB_PATH = path.join(directory, "verify.db");
process.env.PROJECTX_TOKEN_DIR = path.join(directory, "tokens");
process.env.ANSWER_CARD_DATA_DIR = path.join(directory, "data");
process.env.PROJECTX_ENFORCE_AUTH = "1";
process.env.LLMCLIENT_AUTOSTART = "false";
process.env.LLMCLIENT_INTERNAL_API_KEY = "isolated-sidecar-key";
process.env.PROJECTX_AI_MAX_TOKENS_PER_DAY = "710";
process.env.PROJECTX_AI_ACTIVE_RUN_STALE_MS = "300000";
process.env.PROJECTX_AI_MAX_ACTIVE_JOBS_PER_USER = "1";

type Call = { model?: string; examId?: number; groupId?: number; callerRole?: string; studentId?: number;
  providerOverride?: { provider_type: string; api_key: string } };
const calls: Call[] = [];
const batches: number[][] = [];
let failSecondBatch = false;
let inspectReservation: (() => Promise<void>) | undefined;
let firstBatchReceived: (() => void) | undefined;
const report = { overallJudgement: "fixture", distributionInsight: "", weakPoints: [], reviewRisks: [],
  teachingSuggestions: [], nextActions: [], questionActions: [], caveats: [] };
const sidecar = createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  assert.equal(req.headers.authorization, "Bearer isolated-sidecar-key");
  if (req.url === "/health") {
    res.end(JSON.stringify({ dbExists: true, internalAuthConfigured: true, defaultModel: "builtin-gemini",
      models: [{ id: "builtin-gemini", provider: "gemini", label: "Built-in", available: true }] }));
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Call & { questionRange: string };
  if (req.url === "/analysis/knowledge-points") {
    const numbers = body.questionRange.split(",").map(Number);
    batches.push(numbers);
    const second = numbers[0] === 41;
    if (second) await inspectReservation?.();
    else firstBatchReceived?.();
    if (second && failSecondBatch) {
      res.writeHead(503).end("{}");
      return;
    }
    res.end(JSON.stringify({
      knowledgePoints: numbers.map(questionNumber => ({ questionNumber, points: ["fixture"] })),
      usage: second ? { tokensIn: 200, tokensOut: 30 } : { tokensIn: 100, tokensOut: 20 },
    }));
    return;
  }
  assert.equal(req.url, "/analysis/run");
  calls.push(body);
  res.end(JSON.stringify({ model: body.model ?? "builtin-gemini", generatedAt: new Date().toISOString(),
    report, toolCalls: [] }));
});
const listen = (server: Server) => new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
await listen(sidecar);
process.env.LLMCLIENT_URL = `http://127.0.0.1:${(sidecar.address() as { port: number }).port}`;
let appServer: Server | undefined;
let checks = 0;
function check(value: unknown, label: string) {
  assert.ok(value, label);
  checks++;
  console.log(`PASS ${label}`);
}
try {
  const { createApp } = await import("../src/apps/answer-card/server/index");
  const app = await createApp();
  const { getMysqlDb } = await import("../src/server/db/mysql");
  const db = getMysqlDb();
  assert.equal(db.dialect, useMaria ? "mariadb" : "sqlite", "AI regression must use the requested database engine");
  if (useMaria) {
    const active = await db.get<{ dbName: string; version: string }>("SELECT DATABASE() AS dbName, VERSION() AS version");
    assert.equal(active?.dbName, process.env.PROJECTX_MARIADB_DATABASE, "Application must use the isolated test database");
    console.log(`AI provider regression: ${active?.dbName} on ${active?.version}`);
  }
  const { UserRepository } = await import("../src/server/repositories/UserRepository");
  const { authService } = await import("../src/server/services/AuthService");
  const users = new UserRepository();
  const teacher = await users.createUser({ username: "ai-teacher", name: "AI Teacher", password: "Test-12345",
    role_id: 2, teacher_role: "subject_teacher", subject: "Math" });
  const student = await users.createUser({ username: "ai-student", name: "AI Student", password: "Test-12345",
    role_id: 3, student_number: "91001" });
  const admin = await users.createUser({ username: "ai-admin", name: "AI Admin", password: "Test-12345", role_id: 1 });
  const teacherToken = (await authService.login(teacher.username, "Test-12345")).token!;
  const studentToken = (await authService.login(student.username, "Test-12345")).token!;
  const adminToken = (await authService.login(admin.username, "Test-12345")).token!;
  const grade = (await db.run("INSERT INTO grades (name) VALUES (?)", "AI Grade")).lastInsertRowid;
  const classId = (await db.run("INSERT INTO classes (grade_id, name) VALUES (?, ?)", grade, "AI Class")).lastInsertRowid;
  await db.run("INSERT INTO class_students (class_id, student_id) VALUES (?, ?)", classId, student.id);
  await db.run("INSERT INTO teacher_classes (teacher_id, class_id, subject) VALUES (?, ?, ?)", teacher.id, classId, "Math");
  const exam = (await db.run(
    "INSERT INTO exams (name, grade_id, class_id, subject, status, score_published, created_by) VALUES (?, ?, ?, ?, 'closed', 1, ?)",
    "AI Exam", grade, classId, "Math", admin.id)).lastInsertRowid;
  const outside = (await db.run(
    "INSERT INTO exams (name, grade_id, class_id, subject, status, score_published, created_by) VALUES (?, ?, ?, ?, 'closed', 1, ?)",
    "Outside Exam", grade, classId, "Chinese", admin.id)).lastInsertRowid;
  await db.run("INSERT INTO student_scores (exam_id, student_id, total_score) VALUES (?, ?, 60)", exam, student.id);
  await db.run(
    "INSERT INTO teacher_permissions (teacher_id, grade_id, class_id, subject, can_view_scores, can_view_charts, can_view_students) VALUES (?, ?, ?, ?, 1, 0, 1)",
    teacher.id, grade, classId, "Math");
  const group = (await db.run("INSERT INTO exam_groups (name, created_by) VALUES (?, ?)", "AI Group", admin.id)).lastInsertRowid;
  await db.run("INSERT INTO exam_group_members (group_id, exam_id) VALUES (?, ?)", group, exam);
  appServer = createServer(app);
  await listen(appServer);
  const base = `http://127.0.0.1:${(appServer.address() as { port: number }).port}`;
  const request = async (url: string, token: string | undefined, method = "GET", body?: unknown) => {
    const response = await fetch(base + url, { method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const system = await request("/api/ai/providers/system", adminToken, "POST", {
    name: "Shared", providerType: "deepseek", baseUrl: "https://fixture.invalid", apiKey: "shared-fixture-key",
    models: ["campus-model"] });
  assert.equal(system.status, 201);
  const providerId = system.body.id;
  const personal = (await db.run(
    "INSERT INTO ai_providers (user_id, name, provider_type, api_key, models, is_system) VALUES (?, ?, ?, ?, ?, 0)",
    student.id, "Legacy Personal", "gemini", "personal-fixture-key", JSON.stringify(["personal-model"]))).lastInsertRowid;
  check((await request("/api/ai/providers/status", undefined)).status === 401, "AI status requires authentication");
  for (const token of [teacherToken, studentToken]) {
    const status = await request("/api/ai/providers/status", token);
    check(status.status === 200 && status.body.available && status.body.providers.length === 1 &&
      status.body.providers[0].id === providerId && !JSON.stringify(status.body).includes("shared-fixture-key") &&
      !JSON.stringify(status.body).includes("personal-fixture-key"), "Teachers and students receive shared status with masked credentials");
  }
  check((await request("/api/analysis/ai/status", studentToken)).status === 403, "Student status does not open teacher grade routes");
  for (const method of ["POST", "PUT", "DELETE"]) {
    check((await request(`/api/ai/providers${method === "POST" ? "" : `/${providerId}`}`, studentToken, method, {})).status === 403,
      `Personal provider ${method} stays disabled`);
  }
  check((await request("/api/ai/providers/system", teacherToken, "POST", {})).status === 403, "Only administrators manage shared providers");

  const examUrl = `/api/analysis/exams/${exam}/ai-analysis`;
  const groupUrl = `/api/exam-groups/${group}/ai-analysis`;
  const waitJob = async (id: number) => {
    for (let i = 0; i < 100; i++) {
      const result = await request(`/api/analysis/ai-analysis/jobs/${id}`, teacherToken);
      if (result.body.status === "done") return result;
      assert.notEqual(result.body.status, "error", result.body.error);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error("Fixture job timed out");
  };
  check((await request(`/api/analysis/exams/${exam}/overview`, teacherToken)).status === 403,
    "Chart permission remains enforced on chart endpoints");
  let savedJob = 0;
  for (const url of [examUrl, groupUrl]) {
    for (const [selection, expectedModel, expectedKey] of [
      [{ providerId: 0, model: "builtin-gemini" }, "builtin-gemini", undefined],
      [{ providerId }, "campus-model", "shared-fixture-key"],
      [{}, "campus-model", "shared-fixture-key"],
    ] as const) {
      const created = await request(url, teacherToken, "POST", selection);
      assert.equal(created.status, 202, JSON.stringify(created.body));
      savedJob = created.body.jobId;
      await waitJob(savedJob);
      check(calls.at(-1)?.model === expectedModel && calls.at(-1)?.providerOverride?.api_key === expectedKey,
        `${url} routes built-in, explicit and default providers with matching models`);
      const restored = await request(url, teacherToken);
      check(restored.status === 200 && restored.body.job?.id === savedJob, "Reports restore without chart permission");
    }
  }
  const studentUrl = `/api/scores/me/exams/${exam}/ai-analysis`;
  const studentRun = await request(studentUrl, studentToken, "POST", {});
  check(studentRun.status === 200 && calls.at(-1)?.model === "campus-model" &&
    calls.at(-1)?.providerOverride?.api_key === "shared-fixture-key" &&
    calls.at(-1)?.studentId === student.id && calls.at(-1)?.callerRole === "student",
  "Empty student request resolves the administrator model and caller context");
  const run = await db.get<{ model: string; success: number }>(
    "SELECT model, success FROM ai_analysis_runs WHERE user_id = ? ORDER BY id DESC LIMIT 1", student.id);
  check(run?.model === "campus-model" && run.success === 1, "Billing records the resolved student model and releases its reservation");
  const jobsBefore = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ai_analysis_jobs");
  const runsBefore = await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ai_analysis_runs");
  const callsBefore = calls.length;
  for (const url of [examUrl, groupUrl, studentUrl]) {
    const token = url === studentUrl ? studentToken : teacherToken;
    for (const id of [personal, 999999, null, "", true, -1, 1.5, "bad"]) {
      check((await request(url, token, "POST", { providerId: id })).status === 409, "Invalid and personal provider selections are rejected");
    }
  }
  await request(`/api/ai/providers/system/${providerId}`, adminToken, "PUT", { isActive: false });
  for (const url of [examUrl, groupUrl, studentUrl]) {
    check((await request(url, url === studentUrl ? studentToken : teacherToken, "POST", { providerId })).status === 409,
      "Disabled shared provider cannot execute");
  }
  await request(`/api/ai/providers/system/${providerId}`, adminToken, "PUT", { isActive: true, models: [] });
  for (const url of [examUrl, groupUrl, studentUrl]) {
    check((await request(url, url === studentUrl ? studentToken : teacherToken, "POST", {})).status === 409,
      "Missing model is rejected before billing and forwarding");
  }
  check((await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ai_analysis_jobs"))?.n === jobsBefore?.n &&
    (await db.get<{ n: number }>("SELECT COUNT(*) AS n FROM ai_analysis_runs"))?.n === runsBefore?.n && calls.length === callsBefore,
  "Rejected selections create no jobs, reservations or model calls");
  check((await request(`/api/analysis/exams/${outside}/ai-analysis`, teacherToken, "POST", {})).status === 403,
    "Teachers cannot analyze outside their exam scope");
  check((await request(`/api/scores/me/exams/${outside}/ai-analysis`, studentToken, "POST", {})).status === 403,
    "Students cannot analyze exams they did not take");
  await db.run("UPDATE exams SET score_published = 0 WHERE id = ?", exam);
  check((await request(studentUrl, studentToken, "POST", {})).status === 403, "Unpublished student grades remain inaccessible");
  await db.run("UPDATE exams SET score_published = 1 WHERE id = ?", exam);
  await db.run("INSERT INTO exam_archives (exam_id, is_deleted) VALUES (?, 1)", exam);
  check((await request(studentUrl, studentToken, "POST", {})).status === 404, "Soft-deleted student exams remain inaccessible");
  await db.run("DELETE FROM exam_archives WHERE exam_id = ?", exam);
  await db.run("DELETE FROM teacher_classes WHERE teacher_id = ?", teacher.id);
  check((await request(`/api/analysis/ai-analysis/jobs/${savedJob}`, teacherToken)).status === 403 &&
    (await request(groupUrl, teacherToken)).status === 403 &&
    (await request(examUrl, teacherToken)).status === 403, "Revoked exam scope blocks the creator from polling and restoring old reports");
  check(calls.length === callsBefore, "All access denials stay local and disclose no data to the model");

  const { parseQuestionRange } = await import("../src/apps/answer-card/server/knowledge-point-scope");
  const empty = { objectiveQuestions: [], subjectiveQuestions: [] };
  assert.deepEqual(parseQuestionRange("1-3、2、13.1、100000", empty), [1, 2, 3, 13.1, 100000]);
  const numbered = (numbers: number[]) => ({
    objectiveQuestions: numbers.map(questionNumber => ({ questionNumber, mode: "single", optionCount: 4 })),
    subjectiveQuestions: [],
  });
  assert.deepEqual(parseQuestionRange("1-13.1", numbered([1, 5, 13.1, 13.2])), [1, 5, 13.1]);
  assert.throws(() => parseQuestionRange("全部", numbered([100001])), { status: 422 });
  assert.throws(() => parseQuestionRange("all", numbered(Array.from({ length: 1001 }, (_, i) => i + 1))), { status: 422 });
  await db.run("INSERT INTO answer_cards (id,title,subject,created_by) VALUES ('BATCH_CARD','Batch fixture','math',?)", admin.id);
  const pointsUrl = "/api/cards/BATCH_CARD/knowledge-points";
  const analyze = (body: unknown) => request(`${pointsUrl}/analyze`, adminToken, "POST", body);
  for (const questionRange of ["9007199254740992-9007199254740992", "100001", "99999-100001", "1-600,601-1001"]) {
    check((await analyze({ questionRange })).status === 422, `Empty card rejects invalid or excessive range ${questionRange}`);
  }
  const { version } = (await request(pointsUrl, adminToken)).body;
  const tooManyBatches = await analyze({ version, questionRange: "1-51",
    confirmedQuestionText: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [i + 1, "x".repeat(10_000)])) });
  check(tooManyBatches.status === 422 && tooManyBatches.body.error === "QUESTION_RANGE_TOO_LARGE" && batches.length === 0,
    "Long question text exceeding the batch cap is rejected before any model request");
  const analyzeBatches = () => analyze({ version, questionRange: "1-41",
    confirmedQuestionText: Object.fromEntries(Array.from({ length: 41 }, (_, i) => [i + 1, `Question ${i + 1}`])) });
  const { readAiQuotaSnapshot } = await import("../src/server/services/aiQuota");
  const ledger = () => db.all<{ tokens_in: number; tokens_out: number; success: number | null }>(
    "SELECT tokens_in, tokens_out, success FROM ai_analysis_runs WHERE user_id = ? AND feature = 'knowledge_points' ORDER BY id", admin.id);
  inspectReservation = async () => {
    const active = (await ledger()).filter(row => row.success === null);
    assert.equal(active.length, 1);
    assert.equal(active[0].tokens_in, 100);
    assert.equal(active[0].tokens_out, 20);
  };
  const success = await analyzeBatches();
  assert.equal(success.status, 200, JSON.stringify(success.body));
  const first = await ledger();
  check(first.length === 1 && first[0].success === 1 && first[0].tokens_in === 300 && first[0].tokens_out === 50 &&
    batches.length === 2 && batches[0].length === 40 && batches[1][0] === 41 && success.body.knowledgePoints.length === 41 &&
    (await readAiQuotaSnapshot(db, admin.id)).tokensLastDay === 350, "Two batches bill 350 tokens against one reservation");
  failSecondBatch = true;
  const failed = await analyzeBatches();
  const second = await ledger();
  check(failed.status === 502 && batches.length === 4 && second.length === 2 && second[1].success === 0 &&
    second[1].tokens_in === 100 && second[1].tokens_out === 20, "A failed second batch keeps first-batch usage");
  failSecondBatch = false;
  // Advance only the application clock after the model accepts the first batch.
  const now = Date.now;
  let elapsed = 0;
  const clock = mock.method(Date, "now", () => now() + elapsed);
  try {
    firstBatchReceived = () => { elapsed = 292_000; };
    const timedOut = await analyzeBatches();
    const afterTimeout = await ledger();
    check(timedOut.status === 504 && batches.length === 5 && afterTimeout.length === 3 &&
      afterTimeout[2].success === 0 && afterTimeout[2].tokens_in === 100 && afterTimeout[2].tokens_out === 20,
    "Insufficient time for a complete second call stops before dispatch and preserves settled usage");
  } finally {
    firstBatchReceived = undefined;
    clock.mock.restore();
  }
  const limited = await analyzeBatches();
  const final = await ledger();
  const quota = await readAiQuotaSnapshot(db, admin.id);
  check(limited.status === 429 && limited.body.error === "AI_QUOTA_EXCEEDED" && batches.length === 6 &&
    final.length === 4 && final[3].success === 0 && quota.tokensLastDay === 710 && quota.activeJobsForUser === 0,
  "Reaching the daily limit stops before the next batch and releases the reservation");
  check((await analyzeBatches()).status === 429 && batches.length === 6 && (await ledger()).length === 4,
    "The next request sees all settled usage without creating another run");
  console.log(`PASS ${checks} AI provider checks (${db.dialect})`);
} finally {
  for (const server of [appServer, sidecar]) {
    if (!server) continue;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  const { closeAdapter } = await import("../src/server/db/mysql");
  const { closeDatabase } = await import("../src/server/db/index");
  await closeAdapter();
  closeDatabase();
  process.chdir(originalCwd);
  try {
    rmSync(directory, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY")) throw error;
    console.warn(`Temporary fixture is still locked by Windows and remains at ${directory}`);
  }
}
