import express from "express";
import type { Request, Response, NextFunction } from "express";
import { getMysqlDb } from "../db";
import { authMiddleware } from "../middleware/auth";
import { AiProviderSelectionError } from "../services/systemAiProviders";
import { AiQuotaError } from "../services/aiQuota";
import { getStudentMistake } from "../services/studentMistakes";
import { loadMistakeEvidence, mistakeAiEnabled, MistakeEvidenceError } from "../services/studentMistakeEvidence";
import { cleanMistakeJobs, readMistakeJob, requestMistakeJob, serializeMistakeJob, type MistakeJobRow } from "../services/studentMistakeExplanations";

function errorResponse(error: unknown, res: Response) {
  if (error instanceof MistakeEvidenceError || error instanceof AiProviderSelectionError) {
    res.status(error.status).json({ code: error.code, message: error.message }); return;
  }
  if (error instanceof AiQuotaError) {
    res.setHeader("Retry-After", String(error.retryAfterSeconds));
    res.status(429).json({ code: error.code, message: error.message, retryAfterSeconds: error.retryAfterSeconds }); return;
  }
  console.warn("[student-mistake-explanation] request unavailable", error instanceof Error ? error.name : "unknown");
  res.status(503).json({ code: "EXPLANATION_UNAVAILABLE", message: "题目学习资料暂不可用，请稍后重试" });
}
function enabled(req: Request, res: Response, next: NextFunction) {
  res.setHeader("Cache-Control", "no-store");
  if (process.env.PROJECTX_MISTAKES === "0") { res.status(404).json({ message: "错题本暂不可用" }); return; }
  if (req.user?.role_name !== "student") { res.status(403).json({ message: "仅学生可以使用本人错题讲解" }); return; }
  next();
}
function requireAi(res: Response): boolean {
  if (mistakeAiEnabled()) return true;
  res.status(404).json({ code: "AI_DISABLED", message: "单题讲解暂未开放，可继续使用错题清单和原卷" }); return false;
}
const param = (value: unknown) => typeof value === "string" ? value : "";

export function studentMistakeExplanationRoutes() {
  const router = express.Router();
  router.use(authMiddleware, enabled);
  router.get("/me/mistakes/:itemKey/study", async (req, res) => {
    const studentId = req.user!.id, itemKey = param(req.params.itemKey);
    try {
      const item = await getStudentMistake(getMysqlDb(), studentId, itemKey);
      if (!item) throw new MistakeEvidenceError(404, "MISTAKE_UNAVAILABLE", "未找到当前有效的错题记录");
      try {
        const evidence = await loadMistakeEvidence(studentId, itemKey);
        let activeJob = null;
        let aiUnavailableReason: string | null = null;
        if (mistakeAiEnabled()) {
          await cleanMistakeJobs();
          const row = await getMysqlDb().get<MistakeJobRow>(`SELECT * FROM student_mistake_explanations
            WHERE student_id = ? AND item_key = ? AND evidence_version = ? AND expires_at_ms > ? AND status IN ('running','completed')
            ORDER BY created_at_ms DESC LIMIT 1`, studentId, itemKey, evidence.version, Date.now());
          if (row) {
            try { activeJob = serializeMistakeJob(await readMistakeJob(studentId, itemKey, row.job_id, evidence)); }
            catch (error) {
              if (error instanceof AiProviderSelectionError) aiUnavailableReason = error.message;
              else if (!(error instanceof MistakeEvidenceError) || error.status !== 409) throw error;
            }
          }
        }
        res.json({ itemKey, version: item.version, evidenceVersion: evidence.version,
          question: { stem: evidence.sourceText, ...(evidence.questionImage ? { imageUrl: `/api/scores/me/mistakes/${itemKey}/study/question-image?v=${evidence.version}` } : {}) },
          grading: { score: item.score, maxScore: item.maxScore }, selectedOptions: evidence.selectedOptions, publishedAnswer: evidence.publishedAnswer,
          aiEnabled: mistakeAiEnabled() && aiUnavailableReason === null,
          unavailableReason: aiUnavailableReason ?? (mistakeAiEnabled() ? null : "学校尚未开放单题讲解，可先重做并记录复习状态"), activeJob });
      } catch (error) {
        if (!(error instanceof MistakeEvidenceError) || error.status !== 409) throw error;
        res.json({ itemKey, version: item.version, question: null, grading: { score: item.score, maxScore: item.maxScore },
          selectedOptions: null, publishedAnswer: null, aiEnabled: false, unavailableReason: error.message, activeJob: null });
      }
    } catch (error) { errorResponse(error, res); }
  });
  router.get("/me/mistakes/:itemKey/study/question-image", async (req, res) => {
    try {
      const evidence = await loadMistakeEvidence(req.user!.id, param(req.params.itemKey));
      if (req.query.v !== evidence.version) throw new MistakeEvidenceError(409, "QUESTION_SOURCE_STALE", "题目材料已变化，请刷新后查看");
      if (!evidence.questionImage) throw new MistakeEvidenceError(404, "IMAGE_UNAVAILABLE", "本题无可用图片");
      res.type("image/jpeg").send(evidence.questionImage);
    } catch (error) { errorResponse(error, res); }
  });
  router.post("/me/mistakes/:itemKey/explanation", async (req, res) => {
    if (!requireAi(res)) return;
    const version = req.body?.version;
    if (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version)) { res.status(400).json({ message: "请提供当前题目版本" }); return; }
    try {
      const result = await requestMistakeJob(req.user!.id, param(req.params.itemKey), version, getMysqlDb(), typeof req.body?.evidenceVersion === "string" ? req.body.evidenceVersion : undefined);
      // Recheck before returning cached content as well as newly admitted tasks.
      const row = await readMistakeJob(req.user!.id, param(req.params.itemKey), result.row.job_id);
      res.status(row.status === "running" ? 202 : 200).json(serializeMistakeJob(row));
    } catch (error) { errorResponse(error, res); }
  });
  router.get("/me/mistakes/:itemKey/explanation/:jobId", async (req, res) => {
    if (!requireAi(res)) return;
    try {
      const row = await readMistakeJob(req.user!.id, param(req.params.itemKey), param(req.params.jobId));
      res.status(row.status === "running" ? 202 : 200).json(serializeMistakeJob(row));
    } catch (error) { errorResponse(error, res); }
  });
  router.post("/me/mistakes/:itemKey/explanation/:jobId/feedback", async (req, res) => {
    if (!requireAi(res)) return;
    const reason = req.body?.reason;
    const comment = typeof req.body?.comment === "string" ? req.body.comment.trim() : "";
    if (!["incorrect", "unclear", "other"].includes(reason) || comment.length > 1000) { res.status(400).json({ message: "反馈类型无效或文字过长" }); return; }
    try {
      const row = await readMistakeJob(req.user!.id, param(req.params.itemKey), param(req.params.jobId));
      if (row.status !== "completed") throw new MistakeEvidenceError(409, "JOB_NOT_COMPLETED", "讲解完成后才可提交内容反馈");
      await getMysqlDb().run("UPDATE student_mistake_explanations SET feedback_reason = ?, feedback_comment = ?, feedback_at_ms = ? WHERE job_id = ? AND student_id = ?", reason, comment, Date.now(), row.job_id, req.user!.id);
      res.json({ ok: true });
    } catch (error) { errorResponse(error, res); }
  });
  return router;
}
