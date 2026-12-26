import { randomUUID } from "node:crypto";
import { z } from "zod";
import { getMysqlDb, type DbAdapter } from "../db";
import { checkAiQuotaInAdmission, runInAiAdmission } from "./aiQuota";
import { finalizeAiRun, insertAiRunRow } from "./aiTelemetry";
import { fetchLlmClient } from "../../apps/answer-card/server/llm-client";
import { AiProviderSelectionError } from "./systemAiProviders";
import { getKnowledgePointProvider } from "../../apps/answer-card/server/paper-ai-provider";
import { hashMistakeEvidence, loadMistakeEvidence, mistakeAiEnabled, MistakeEvidenceError, type MistakeEvidence } from "./studentMistakeEvidence";

export const MISTAKE_PROMPT_VERSION = "mistake-v1";
const JOB_TIMEOUT_MS = 180_000;
const CACHE_TTL_MS = 7 * 24 * 3600_000;
async function resolveMistakeProvider(evidence: MistakeEvidence, db: DbAdapter) {
  const provider = await getKnowledgePointProvider(db, undefined, { visionOnly: Boolean(evidence.questionImage || evidence.answerImage) });
  if (!provider) throw new AiProviderSelectionError("本题暂时没有可用的共享模型，请联系管理员检查配置");
  return provider;
}
function cacheIdentity(studentId: number, itemKey: string, version: string, provider: Awaited<ReturnType<typeof resolveMistakeProvider>>) {
  const providerVersion = hashMistakeEvidence(provider.providerOverride ?? ["builtin", process.env.LLMCLIENT_URL ?? "default"]);
  return hashMistakeEvidence([studentId, itemKey, version, providerVersion, provider.model ?? "default", MISTAKE_PROMPT_VERSION]);
}
const reference = z.enum(["question", "grading", "studentResponse", "publishedAnswer"]);
const explanation = z.object({
  itemRef: z.string().min(1).max(80), hint: z.string().min(1).max(2000),
  steps: z.array(z.string().min(1).max(4000)).min(1).max(12),
  observations: z.array(z.object({ text: z.string().min(1).max(2000), evidenceRefs: z.array(reference).min(1).max(4) }).strict()).max(8),
  evidenceRefs: z.array(reference).min(1).max(4), limitations: z.array(z.string().max(2000)).max(8),
  retryPrompt: z.string().min(1).max(500),
}).strict();
const providerResponse = explanation.extend({ usage: z.object({ tokensIn: z.number().int().nonnegative(), tokensOut: z.number().int().nonnegative() }).nullable().optional() }).strict();
export type MistakeExplanation = z.infer<typeof explanation>;
export interface MistakeJobRow {
  job_id: string; student_id: number; exam_id: number; item_key: string; item_version: string; evidence_version: string;
  cache_key: string | null; model: string; prompt_version: string; status: "running" | "completed" | "failed";
  result_json: string | MistakeExplanation | null; error_code: string | null; run_id: number | null;
  created_at_ms: number | string; deadline_at_ms: number | string; expires_at_ms: number | string; completed_at_ms: number | string | null;
}
export function serializeMistakeJob(row: MistakeJobRow) {
  let result: MistakeExplanation | undefined;
  if (row.status === "completed" && row.result_json) {
    try { result = explanation.parse(typeof row.result_json === "string" ? JSON.parse(row.result_json) : row.result_json); }
    catch { throw new MistakeEvidenceError(409, "EXPLANATION_INVALID", "讲解记录无效，请重新请求"); }
  }
  return {
    jobId: row.job_id, itemKey: row.item_key, version: row.item_version, evidenceVersion: row.evidence_version, status: row.status,
    model: row.model, promptVersion: row.prompt_version,
    ...(row.completed_at_ms ? { generatedAt: new Date(Number(row.completed_at_ms)).toISOString() } : {}),
    ...(row.status === "running" ? { pollAfterMs: 1500 } : {}),
    ...(result ? { result } : {}),
    ...(row.status === "failed" ? { error: { code: row.error_code ?? "EXPLANATION_FAILED", message: errorMessage(row.error_code) } } : {}),
  };
}
function errorMessage(code: string | null) {
  if (code === "EXPLANATION_STALE") return "成绩、原题或开放权限已变化，请刷新本题后重试";
  if (code === "INTERRUPTED" || code === "TIMEOUT") return "讲解任务已中断或超时，可重新请求";
  if (code === "OUTPUT_INVALID") return "讲解未通过内容结构校验，可稍后重试或反馈给教师";
  if (code === "AI_DISABLED") return "单题讲解已暂停，可继续使用错题清单和原卷";
  return "讲解暂时不可用，可继续复习并稍后重试";
}

/** Cleanup writes must share the admission lock with inserts, including on MariaDB polling paths. */
async function cleanMistakeJobsInAdmission(db: DbAdapter): Promise<void> {
  const now = Date.now();
  await db.run(`UPDATE ai_analysis_runs SET success = 0, error_code = 'INTERRUPTED'
    WHERE success IS NULL AND id IN (SELECT run_id FROM student_mistake_explanations WHERE status = 'running' AND deadline_at_ms < ?)`, now);
  await db.run(`UPDATE student_mistake_explanations SET status = 'failed', cache_key = NULL,
    error_code = 'INTERRUPTED', result_json = NULL, completed_at_ms = ? WHERE status = 'running' AND deadline_at_ms < ?`, now, now);
  await db.run("DELETE FROM student_mistake_explanations WHERE expires_at_ms < ? AND status <> 'running'", now);
}

export async function cleanMistakeJobs(db: DbAdapter = getMysqlDb()): Promise<void> {
  const now = Date.now();
  const expired = await db.get(`SELECT 1 FROM student_mistake_explanations
    WHERE (status = 'running' AND deadline_at_ms < ?) OR (status <> 'running' AND expires_at_ms < ?) LIMIT 1`, now, now);
  if (expired) await runInAiAdmission(db, cleanMistakeJobsInAdmission);
}

async function failJob(jobId: string, runId: number | null, code: string, db = getMysqlDb()) {
  await finalizeAiRun(runId, { success: false, errorCode: code });
  await db.run(`UPDATE student_mistake_explanations SET status = 'failed', cache_key = NULL,
    error_code = ?, result_json = NULL, completed_at_ms = ? WHERE job_id = ? AND status = 'running'`, code, Date.now(), jobId);
}

export async function readMistakeJob(studentId: number, itemKey: string, jobId: string, evidence?: MistakeEvidence, db = getMysqlDb()): Promise<MistakeJobRow> {
  if (!/^[a-f0-9-]{36}$/.test(jobId)) throw new MistakeEvidenceError(404, "JOB_NOT_FOUND", "未找到本人的讲解任务");
  await cleanMistakeJobs(db);
  const current = evidence ?? await loadMistakeEvidence(studentId, itemKey, db);
  const row = await db.get<MistakeJobRow>(
    "SELECT * FROM student_mistake_explanations WHERE job_id = ? AND student_id = ? AND item_key = ?", jobId, studentId, itemKey);
  if (!row || Number(row.expires_at_ms) <= Date.now()) throw new MistakeEvidenceError(404, "JOB_NOT_FOUND", "未找到本人的有效讲解任务");
  const provider = await resolveMistakeProvider(current, db);
  const currentCacheKey = cacheIdentity(studentId, itemKey, current.version, provider);
  if (row.item_version !== current.item.version || row.evidence_version !== current.version || row.prompt_version !== MISTAKE_PROMPT_VERSION
    || (row.cache_key !== null && row.cache_key !== currentCacheKey)) {
    if (row.status === "running") await failJob(row.job_id, row.run_id, "EXPLANATION_STALE", db);
    else await db.run("UPDATE student_mistake_explanations SET cache_key = NULL, result_json = NULL, status = 'failed', error_code = 'EXPLANATION_STALE' WHERE job_id = ?", row.job_id);
    throw new MistakeEvidenceError(409, "EXPLANATION_STALE", "成绩或材料已更新，请刷新错题后重试");
  }
  return row;
}

async function executeMistakeJob(row: MistakeJobRow, initial: MistakeEvidence, provider: Awaited<ReturnType<typeof resolveMistakeProvider>>, db: DbAdapter) {
  const start = Date.now();
  try {
    if (!mistakeAiEnabled()) throw new MistakeEvidenceError(409, "AI_DISABLED", "单题讲解已暂停");
    const current = await loadMistakeEvidence(row.student_id, row.item_key, db);
    if (current.version !== initial.version) throw new MistakeEvidenceError(409, "EXPLANATION_STALE", "材料已变化");
    const itemRef = randomUUID();
    const evidence = ["question", "grading"];
    const studentResponse = current.selectedOptions !== null ? { selectedOptions: current.selectedOptions }
      : current.answerImage ? { answerImageIncluded: true } : null;
    if (studentResponse) evidence.push("studentResponse");
    if (current.publishedAnswer !== null) evidence.push("publishedAnswer");
    const image = current.questionImage ?? current.answerImage;
    const response = await fetchLlmClient("/student/mistakes/explain", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        itemRef, model: provider.model, providerOverride: provider.providerOverride,
        question: { type: current.questionType, stem: current.sourceText || "请读取教师确认的本题图片。" },
        grading: { score: current.item.score, maxScore: current.item.maxScore },
        ...(studentResponse ? { studentResponse } : {}),
        ...(current.publishedAnswer !== null ? { publishedAnswer: current.publishedAnswer } : {}), evidence,
        images: image ? [{ kind: current.questionImage ? "question" : "studentResponse", mimeType: "image/jpeg", base64: image.toString("base64") }] : [],
      }),
    }, 120_000, { runId: row.run_id, provider: "llmclient", model: provider.model ?? null, stage: "student_mistake_explanation" });
    if (!response.ok) throw new MistakeEvidenceError(503, `HTTP_${response.status}`, "模型服务暂不可用");
    const raw = await response.text();
    if (raw.length > 64_000) throw new MistakeEvidenceError(502, "OUTPUT_INVALID", "模型输出超过上限");
    let parsed: z.infer<typeof providerResponse>;
    try { parsed = providerResponse.parse(JSON.parse(raw)); }
    catch { throw new MistakeEvidenceError(502, "OUTPUT_INVALID", "模型输出结构不合格"); }
    if (parsed.itemRef !== itemRef || parsed.evidenceRefs.some(ref => !evidence.includes(ref)) ||
      parsed.observations.some(observation => !studentResponse || observation.evidenceRefs.some(ref => !evidence.includes(ref))))
      throw new MistakeEvidenceError(502, "OUTPUT_INVALID", "模型输出与本题证据不符");
    if (!mistakeAiEnabled()) throw new MistakeEvidenceError(409, "AI_DISABLED", "单题讲解已暂停");
    const latest = await loadMistakeEvidence(row.student_id, row.item_key, db);
    if (latest.version !== current.version) throw new MistakeEvidenceError(409, "EXPLANATION_STALE", "成绩或材料已变化");
    const { usage, ...result } = parsed;
    // The opaque provider itemRef has no relation to a student's stable notebook identity.
    const saved = await db.run(`UPDATE student_mistake_explanations SET status = 'completed', result_json = ?, completed_at_ms = ?
      WHERE job_id = ? AND status = 'running' AND deadline_at_ms >= ?`, JSON.stringify(result), Date.now(), row.job_id, Date.now());
    await finalizeAiRun(row.run_id, { success: saved.changes === 1, latencyMs: Date.now() - start,
      tokensIn: usage?.tokensIn ?? null, tokensOut: usage?.tokensOut ?? null, ...(saved.changes === 1 ? {} : { errorCode: "INTERRUPTED" }) });
  } catch (error) {
    const code = error instanceof MistakeEvidenceError ? error.code : error instanceof Error && error.name === "AbortError" ? "TIMEOUT" : "EXPLANATION_FAILED";
    await failJob(row.job_id, row.run_id, code, db).catch(() => undefined);
    // Do not log question text, student work, raw provider output or credentials.
    console.warn("[student-mistake-explanation] job ended", code);
  }
}

export async function requestMistakeJob(studentId: number, itemKey: string, expectedVersion: string, db = getMysqlDb(), expectedEvidenceVersion?: string) {
  const current = await loadMistakeEvidence(studentId, itemKey, db);
  if (current.item.version !== expectedVersion) throw new MistakeEvidenceError(409, "MISTAKE_VERSION_CONFLICT", "题目成绩或材料已更新，请刷新本题");
  if (expectedEvidenceVersion !== undefined && expectedEvidenceVersion !== current.version)
    throw new MistakeEvidenceError(409, "EXPLANATION_STALE", "题目材料已变化，请刷新后重新请求讲解");
  const provider = await resolveMistakeProvider(current, db);
  const cacheKey = cacheIdentity(studentId, itemKey, current.version, provider);
  const admitted = await runInAiAdmission(db, async tx => {
    await cleanMistakeJobsInAdmission(tx);
    const cached = await tx.get<MistakeJobRow>("SELECT * FROM student_mistake_explanations WHERE cache_key = ?", cacheKey);
    if (cached && Number(cached.expires_at_ms) > Date.now()) return { row: cached, created: false };
    if (cached) await tx.run("UPDATE student_mistake_explanations SET cache_key = NULL WHERE job_id = ?", cached.job_id);
    await checkAiQuotaInAdmission(tx, studentId);
    const runId = await insertAiRunRow(tx, { userId: studentId, feature: "student_mistake_explanation", model: provider.model ?? null, stage: "student_mistake_explanation" });
    const now = Date.now();
    const jobId = randomUUID();
    await tx.run(`INSERT INTO student_mistake_explanations
      (job_id,student_id,exam_id,item_key,item_version,evidence_version,cache_key,model,prompt_version,status,run_id,created_at_ms,deadline_at_ms,expires_at_ms)
      VALUES (?,?,?,?,?,?,?,?,?,'running',?,?,?,?)`, jobId,studentId,current.item.examId,itemKey,current.item.version,current.version,cacheKey,
      provider.model ?? "default",MISTAKE_PROMPT_VERSION,runId,now,now+JOB_TIMEOUT_MS,now+CACHE_TTL_MS);
    const row = await tx.get<MistakeJobRow>("SELECT * FROM student_mistake_explanations WHERE job_id = ?", jobId);
    if (!row) throw new Error("Job insert did not persist");
    return { row, created: true };
  });
  if (admitted.created) void executeMistakeJob(admitted.row, current, provider, db);
  return admitted;
}
