import { studentCorrection, saveStudentCorrection, recognizeStudentCorrection } from "../services/scanCorrection";
import { correctionCallerLimiter, correctionSessionLimiter, guardCorrectionRequest } from "../middleware/scanCorrectionRequests";
import { databaseTimestamp } from "../db/timestamp";
/**
 * 成绩修改 API
 * 挂载点: /api/exams (由 server/index.ts 的业务路由 RBAC 网关保护)
 *
 * 功能:
 * - 获取学生全部题目得分详情
 * - 逐题手动修改分数（教师/管理员）
 * - 修改答案并自动重算所有学生分数
 * - 查看答题卡答案配置
 */

import express from "express";
import type { Request, Response } from "express";
import path from "node:path";
import { getMysqlDb, type DbAdapter } from "../db";
import { CardRepository } from "../repositories/CardRepository";
import { listAnswerBlockCropsForStudent } from "../services/AnswerBlockCropService";
import { recomputeExamRankings, roundScore } from "../services/rankingUpdate";
import { analysisCache } from "../services/analysisCache";
import { resolveReviewConfidenceThreshold } from "../services/userSettings";
import {
  requireExamAccess, validateExamIdsAccess,
  makeViewPermissionGate,
  requirePermissionCompat,
  requireWholeExamGradingAccess,
  requireWholeExamGradingAccessForExam,
  isBlockedToOwnGradingBlocks,
} from "../../apps/answer-card/server/middleware";
import { PERMISSIONS } from "../auth/permissions";
import { markScoreMutated } from "../services/examPublishEvents";
import { gradingVersion } from "../../shared/cardVersion";
import {
  objectiveQuestionDefinitions,
  objectiveScoreHint,
  objectiveScoringStep,
  objectiveMinimumScore,
  gradeObjectiveQuestion,
  isLegalObjectiveScore,
} from "../../shared/grading";
import type { AnswerCard, ObjectiveRecognitionQuestion } from "../../shared/types";

const router = express.Router();

type ObjectiveDefinition = ReturnType<typeof objectiveQuestionDefinitions>[number];

function objectiveDefinitions(card: AnswerCard): Map<number, { blockId: string; definition: ObjectiveDefinition }> {
  const definitions = new Map<number, { blockId: string; definition: ObjectiveDefinition }>();
  for (const block of card.bodyBlocks) {
    if (block.type !== "objective") continue;
    for (const definition of objectiveQuestionDefinitions(block)) {
      definitions.set(definition.questionNumber, { blockId: block.id, definition });
    }
  }
  return definitions;
}

function scoreDefinitions(card: AnswerCard) {
  const definitions = objectiveDefinitions(card);
  const subjectiveDefinitions = new Map<number, number>();
  for (const block of card.bodyBlocks) {
    if (block.type !== "subjective") continue;
    for (const question of block.questions) {
      // 题号允许小数（如 13.1）：parseInt 会把 13.1 截成 13，批量改分因此拒绝合法题号。
      const questionNumber = Number(question.number);
      if (Number.isFinite(questionNumber) && questionNumber > 0) subjectiveDefinitions.set(questionNumber, question.score);
    }
  }
  return { definitions, subjectiveDefinitions };
}

function canonicalAnswer(options: string[], optionCount: number, mode: string): string[] {
  const allowed = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZ".slice(0, optionCount).split(""));
  const normalized = [...new Set(options.map((option) => option.toUpperCase()).filter((option) => allowed.has(option)))].sort();
  return mode === "single" ? normalized.slice(0, 1) : normalized;
}

function sameAnswer(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((option, index) => option === right[index]);
}

function isObjectiveScoreType(scoreType: string): boolean {
  return scoreType === "objective";
}

class ScoreBatchValidationError extends Error {
  readonly status: 400 | 404 | 409;
  constructor(status: 400 | 404 | 409, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * 安全（R08）：学生读「本人逐题明细」是小程序成绩详情的既有契约（PR #232），而学生角色
 * 本就不持有 `grade:read`，权限矩阵也只描述教师。因此这条链路上的教师侧门（grade:read +
 * 查看矩阵）对学生不适用，学生由 `requireStudentOwnDetail` 单独收敛为「只能读本人」。
 */
const requireStudentOwnDetail: express.RequestHandler = (req, res, next) => {
  const user = (req as Request & { user?: { id?: number; role_name?: string } }).user;
  if (user?.role_name !== "student") {
    next();
    return;
  }
  if (Number(user.id) === Number(req.params.studentId)) {
    next();
    return;
  }
  res.status(403).json({ message: "权限不足：只能查看本人的逐题成绩明细" });
};

/** 只在非学生身份上生效的包装（学生由上一道门处理） */
const teacherSideOnly = (handler: express.RequestHandler): express.RequestHandler => (req, res, next) => {
  const user = (req as Request & { user?: { role_name?: string } }).user;
  if (user?.role_name === "student") {
    next();
    return;
  }
  handler(req, res, next);
};

// ── 搜索考生（考号/姓名） ──────────────────────────
// 评审 P1：考生搜索返回姓名/考号（名单类），叠加 can_view_students 查看门，
// 防止 can_view_scores=1 但学生查看被关闭的教师经此旁路读取学生名单
router.get("/:examId/students/search", requireExamAccess, makeViewPermissionGate("can_view_students"), async (req: Request, res: Response) => {
  const examId = Number(req.params.examId);
  const q = (req.query.q as string || "").trim();
  if (!Number.isFinite(examId) || !q) {
    res.status(400).json({ message: "非法参数" });
    return;
  }

  const db = getMysqlDb();
  // 转义 LIKE 通配符，避免用户输入 % / _ 时匹配到无关学生
  const escaped = q.replace(/[!%_]/g, (m) => `!${m}`);
  const students = await db.all(`
    SELECT DISTINCT u.id, u.name, u.student_number
    FROM student_scores ss
    JOIN users u ON u.id = ss.student_id
    WHERE ss.exam_id = ? AND (u.student_number = ? OR u.name LIKE ? ESCAPE '!')
    ORDER BY u.student_number
    LIMIT 20
  `, examId, q, `%${escaped}%`) as Array<{ id: number; name: string; student_number: string | null }>;

  res.json(students.map((s) => ({
    id: s.id,
    name: s.name,
    studentNumber: s.student_number ?? ""
  })));
});

// ── 获取某学生全部题目得分 + 答题卡图片路径 ──────────
// 安全（R08）：这份详情包含全卷逐题分、总分、班级均分、学生姓名考号与扫描记录，
// 属于「整卷 + 名单」级数据。此前只过 requireExamAccess，于是
// ① 学生只要参加了本场考试，就能按 studentId 读走**任意同学**的完整成绩单；
// ② 被关闭「成绩/学生名单」查看权限的教师可经此旁路绕过权限矩阵；
// ③ 只被分配了单个题块的阅卷教师能读到整卷数据。
// 现按「代查逐题明细」的既有口径收口：学生只读本人；教师需要 grade:read + 两个查看门 + 非题块级受限。
router.get(
  "/:examId/student/:studentId/scores",
  requireExamAccess,
  requireStudentOwnDetail,
  teacherSideOnly(requirePermissionCompat(PERMISSIONS.GRADE_READ)),
  teacherSideOnly(makeViewPermissionGate("can_view_scores")),
  teacherSideOnly(makeViewPermissionGate("can_view_students")),
  async (req: Request, res: Response) => {
  const examId = Number(req.params.examId);
  const studentId = Number(req.params.studentId);
  if (!Number.isFinite(examId) || !Number.isFinite(studentId)) {
    res.status(400).json({ message: "非法考试或学生 ID" });
    return;
  }

  // 仅持有**题块级阅卷授权**的教师不得读取整卷详情（CR11：没有任何阅卷授权的只读教师不受此门约束，
  // 其读取权由上面的 GRADE_READ + 两个查看门决定）
  const blockScope = await isBlockedToOwnGradingBlocks(req.user, examId);
  if (blockScope !== null) {
    res.status(403).json({
      message: "权限不足：你仅有题块级阅卷授权，请从题块网阅界面查看，整卷成绩详情需要整卷授权"
    });
    return;
  }

  const db = getMysqlDb();

  const exam = await db.get("SELECT id, card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
  if (!exam) { res.status(404).json({ message: "考试不存在" }); return; }
  const cardId = exam.card_id;
  if (!cardId) { res.status(404).json({ message: "此考试未关联答题卡" }); return; }

  const student = await db.get(
    "SELECT id, name, username, student_number FROM users WHERE id = ?",
    studentId
  ) as { id: number; name: string; username: string; student_number: string | null } | undefined;
  if (!student) { res.status(404).json({ message: "学生不存在" }); return; }

  const totalRow = await db.get(
    "SELECT * FROM student_scores WHERE exam_id = ? AND student_id = ?",
    examId, studentId
  ) as any;

  const questionScores = await db.all(`
    SELECT id, question_number, question_id, block_id, score, max_score, score_type,
           selected_options, manually_modified, modified_at
    FROM question_scores
    WHERE exam_id = ? AND student_id = ?
    ORDER BY question_number
  `, examId, studentId) as any[];

  const scans: Array<{ recordId: number; fileName: string; pageNum: number }> = [];
  try {
    const scanRows = await db.all(`
      SELECT sr.id as recordId, sr.file_path as fileName
      FROM scan_records sr
      JOIN scan_batches sb ON sb.id = sr.batch_id
      WHERE sb.exam_id = ? AND sr.student_id = ?
      ORDER BY sr.id
    `, examId, studentId) as Array<{ recordId: number; fileName: string | null }>;
    // 安全：只回传文件名，不回传服务器绝对路径（图片端点本身按 basename 取图）。
    scans.push(...scanRows.filter((r) => r.fileName).map((r, idx) => ({
      recordId: r.recordId, fileName: path.basename(r.fileName!), pageNum: idx + 1
    })));
  } catch {
    // scan_records may not have expected columns in all DB versions
  }

  const classQuestionStats: Record<number, { avgScore: number; maxScore: number; count: number }> = {};
  const classRow = await db.get(
    "SELECT cs.class_id FROM class_students cs WHERE cs.student_id = ?",
    studentId
  ) as { class_id: number } | undefined;
  if (classRow) {
    const classAvgs = await db.all(`
      SELECT qs.question_number, qs.score_type, ROUND(AVG(qs.score), 1) as avgScore, MAX(qs.max_score) as maxScore, COUNT(*) as cnt
      FROM question_scores qs
      JOIN class_students cs ON cs.student_id = qs.student_id
      WHERE qs.exam_id = ? AND cs.class_id = ?
      GROUP BY qs.question_number, qs.score_type
      ORDER BY qs.question_number
    `, examId, classRow.class_id) as Array<{ question_number: number; score_type: string; avgScore: number; maxScore: number; cnt: number }>;
    for (const row of classAvgs) {
      classQuestionStats[row.question_number] = { avgScore: row.avgScore, maxScore: row.maxScore, count: row.cnt };
    }
  }
  const cardRepo = new CardRepository();
  const card = await cardRepo.findById(cardId);
  if (!card) { res.status(404).json({ message: "答题卡数据不存在" }); return; }

  const questionDefMap = new Map<number, {
    mode: string; optionCount: number; answerKey: string[];
    scoringRule: any; step: number; blockType: string;
  }>();
  for (const block of card.bodyBlocks) {
    if (block.type === "objective") {
      for (const def of objectiveQuestionDefinitions(block)) {
        questionDefMap.set(def.questionNumber, {
          mode: def.mode, optionCount: def.optionCount,
          answerKey: def.answerKey ?? [], scoringRule: def.scoringRule ?? null,
          step: objectiveScoringStep(def), blockType: "objective"
        });
      }
    } else if (block.type === "subjective") {
      for (const q of block.questions) {
        const qNum = typeof q.number === "number" ? q.number : parseInt(String(q.number), 10);
        if (!Number.isFinite(qNum)) continue;
        questionDefMap.set(qNum, {
          mode: "manual", optionCount: 0, answerKey: [],
          scoringRule: null, step: q.score, blockType: "subjective"
        });
      }
    }
  }

  const enrichedScores = questionScores.map((qs: any) => {
    const def = questionDefMap.get(qs.question_number);
    // 前端批量改分需要与后端相同的存量分下限（错选扣分产生的合法负分）。
    const minimumScore = def?.blockType === "objective"
      ? objectiveMinimumScore(qs.max_score, def.scoringRule)
      : 0;
    return { ...qs, ...(def ?? {}), minimumScore };
  });

  // v29: 优先从 question_scores.selected_options 构造 recognition（主数据源）；
  // objective_recognitions 仅作为历史遗留数据与 confidence 的回退来源。
  const recognitionMap = new Map<number, { selectedOptions: string[]; confidence: number }>();
  for (const qs of questionScores) {
    if (qs.score_type !== "objective" || qs.selected_options == null) continue;
    let opts: string[] = [];
    try { opts = JSON.parse(qs.selected_options); } catch { opts = []; }
    recognitionMap.set(qs.question_number, { selectedOptions: opts, confidence: 1 });
  }

  const recognitionRows = await db.all(`
    SELECT orr.question_number, orr.selected_options, orr.confidence
    FROM objective_recognitions orr
    JOIN scan_records sr ON sr.id = orr.record_id
    JOIN scan_batches sb ON sb.id = sr.batch_id
    WHERE sb.exam_id = ? AND sr.student_id = ? AND orr.selected_options IS NOT NULL
    ORDER BY orr.confidence DESC, orr.id DESC
  `, examId, studentId) as any[];

  for (const r of recognitionRows) {
    const existing = recognitionMap.get(r.question_number);
    if (existing) {
      // 已有 question_scores 数据，仅补充真实置信度
      existing.confidence = r.confidence ?? existing.confidence;
      continue;
    }
    recognitionMap.set(r.question_number, {
      selectedOptions: r.selected_options ? JSON.parse(r.selected_options) : [],
      confidence: r.confidence
    });
  }

  const answerBlocks = await listAnswerBlockCropsForStudent(examId, studentId, db);

  res.json({
    student: { id: student.id, name: student.name, studentNumber: student.student_number ?? "" },
    totalScore: totalRow ? {
      objectiveScore: totalRow.objective_score, subjectiveScore: totalRow.subjective_score,
      totalScore: totalRow.total_score, assignedScore: totalRow.assigned_score ?? null,
      manuallyModified: !!totalRow.manually_modified,
    } : null,
    questionScores: enrichedScores,
    recognition: Object.fromEntries(recognitionMap),
    scans: scans.map((s) => ({ recordId: s.recordId, fileName: s.fileName, pageNum: s.pageNum })),
    answerBlocks,
    classQuestionStats,
    cardId
  });
});

// Whole-card corrections are independent from review submission/assignment routes.
router.post("/:examId/student/:studentId/correction/recognize",
  requireExamAccess, requirePermissionCompat(PERMISSIONS.GRADE_WRITE), requireWholeExamGradingAccess,
  correctionCallerLimiter, correctionSessionLimiter, guardCorrectionRequest(async (req,res) => {
    try {
      const exam = await getMysqlDb().get<{card_id:string}>("SELECT card_id FROM exams WHERE id=?",Number(req.params.examId));
      const card = exam && await new CardRepository().findById(exam.card_id);
      if (!card) { res.status(404).json({message:"答题卡不存在"}); return; }
      res.json(await recognizeStudentCorrection(card,Number(req.params.examId),Number(req.params.studentId),req.body));
    } catch (error) { res.status(409).json({message:error instanceof Error ? error.message : "重新识别失败"}); }
  }));
router.route("/:examId/student/:studentId/correction")
  .all(requireExamAccess, requirePermissionCompat(PERMISSIONS.GRADE_WRITE), requireWholeExamGradingAccess)
  .get(async (req, res) => {
    try {
      const exam = await getMysqlDb().get<{card_id:string}>("SELECT card_id FROM exams WHERE id=?",Number(req.params.examId));
      const card = exam && await new CardRepository().findById(exam.card_id);
      if (!card) { res.status(404).json({message:"答题卡不存在"}); return; }
      res.json(await studentCorrection(card,Number(req.params.examId),Number(req.params.studentId)));
    } catch (error) { res.status(409).json({message:error instanceof Error ? error.message : "加载失败"}); }
  }).put(async (req,res) => {
    try {
      const exam = await getMysqlDb().get<{card_id:string}>("SELECT card_id FROM exams WHERE id=?",Number(req.params.examId));
      const card = exam && await new CardRepository().findById(exam.card_id);
      if (!card) { res.status(404).json({message:"答题卡不存在"}); return; }
      await saveStudentCorrection(card,Number(req.params.examId),Number(req.params.studentId),req.body?.pages,req.user?.id ?? null);
      res.json({ok:true});
    } catch (error) { res.status(409).json({message:error instanceof Error ? error.message : "保存失败"}); }
  });

// ── 逐题修改分数 ──────────────────────────────────
// 安全（R09）：这里会改写 question_scores、重算 student_scores 总分与全场排名，并可能按管理员
// 策略撤回已公布状态——是整卷级写操作，但此前只过 requireExamAccess：
// 晨测经 `withQuizExamIds` 对**全体教师**可见，于是「可见」直接变成「可写」，
// 任意教师都能改写与自己无关的晨测成绩；can_grade=0 或仅有单题块授权的教师同样能整卷改分。
// 现叠加 grade:write 与整卷写授权门（矩阵/分配优先，兼容回退时再要求组织归属）。
router.put(
  "/:examId/student/:studentId/scores",
  requireExamAccess,
  requirePermissionCompat(PERMISSIONS.GRADE_WRITE),
  requireWholeExamGradingAccess,
  async (req: Request, res: Response) => {
  const examId = Number(req.params.examId);
  const studentId = Number(req.params.studentId);
  if (!Number.isFinite(examId) || !Number.isFinite(studentId)) {
    res.status(400).json({ message: "非法考试或学生 ID" });
    return;
  }

  const updatesRaw = req.body?.scores;
  if (!Array.isArray(updatesRaw) || updatesRaw.length === 0) {
    res.status(400).json({ message: "未提供分数修改数据" });
    return;
  }
  // 逐元素校验，防止非法数据进入 SQL / 计分计算
  for (const u of updatesRaw) {
    if (
      !u || typeof u !== "object" ||
      typeof u.questionNumber !== "number" || !Number.isFinite(u.questionNumber) ||
      typeof u.scoreType !== "string" || u.scoreType.length === 0 ||
      typeof u.score !== "number" || !Number.isFinite(u.score)
    ) {
      res.status(400).json({ message: "分数修改数据格式非法" });
      return;
    }
  }
  const updates = updatesRaw as Array<{ questionNumber: number; scoreType: string; score: number }>;

  const db = getMysqlDb();
  const userId = req.user!.id;
  const now = databaseTimestamp();

  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
  if (!exam) { res.status(404).json({ message: "考试不存在" }); return; }
  if (!exam.card_id) { res.status(404).json({ message: "考试未关联答题卡" }); return; }
  const card = await new CardRepository().findById(exam.card_id);
  if (!card) { res.status(404).json({ message: "答题卡数据不存在" }); return; }
  const definitions = objectiveDefinitions(card);

  // 校验每道题存在且分数在 [0, max_score] 内；客观题还必须符合共享候选分值规则。
  const scoreRows = await db.all(
    "SELECT question_number, score_type, max_score FROM question_scores WHERE exam_id = ? AND student_id = ?",
    examId, studentId
  ) as Array<{ question_number: number; score_type: string; max_score: number }>;
  const maxByKey = new Map<string, number>();
  for (const row of scoreRows) maxByKey.set(`${row.question_number}_${row.score_type}`, Number(row.max_score));
  const updatesByKey = new Map<string, { questionNumber: number; scoreType: string; score: number }>();
  for (const u of updates) {
    const key = `${u.questionNumber}_${u.scoreType}`;
    const max = maxByKey.get(key);
    if (max == null || !Number.isFinite(max)) {
      res.status(400).json({ message: `题号 ${u.questionNumber}（${u.scoreType}）不存在或尚未评分` });
      return;
    }
    if (u.score < 0 || u.score > max) {
      res.status(400).json({ message: `题号 ${u.questionNumber} 的分数需在 [0, ${max}] 范围内` });
      return;
    }
    if (isObjectiveScoreType(u.scoreType)) {
      const target = definitions.get(u.questionNumber);
      if (!target) {
        res.status(400).json({ message: `题号 ${u.questionNumber} 不在当前答题卡的客观题范围内` });
        return;
      }
      if (!isLegalObjectiveScore(u.score, max, objectiveScoringStep(target.definition), target.definition.mode)) {
        const hint = objectiveScoreHint(max, objectiveScoringStep(target.definition), target.definition.mode);
        res.status(400).json({ message: `题号 ${u.questionNumber} 的合法分值为 ${hint}` });
        return;
      }
    }
    updatesByKey.set(key, u);
  }
  const validatedUpdates = [...updatesByKey.values()];

  let assignedScoreWarning: string | undefined;
  let updatedCount = 0;
  await db.transaction(async (tx) => {
    for (const u of validatedUpdates) {
      const existing = await tx.get(
        "SELECT id, score, max_score FROM question_scores WHERE exam_id = ? AND student_id = ? AND question_number = ? AND score_type = ?",
        examId, studentId, u.questionNumber, u.scoreType
      ) as { id: number; score: number; max_score: number } | undefined;
      if (!existing) throw new Error(`题号 ${u.questionNumber} 的成绩在提交前被删除`);
      if (Number(existing.score) === u.score) continue;

      await tx.run(
        `UPDATE question_scores SET score = ?, manually_modified = 1, modified_by = ?, modified_at = ?
         WHERE exam_id = ? AND student_id = ? AND question_number = ? AND score_type = ?`,
        u.score, userId, now, examId, studentId, u.questionNumber, u.scoreType
      );
      await tx.run(
        `INSERT INTO answer_overrides (exam_id, card_id, question_number, score_type, override_type, old_value, new_value, created_by, created_at)
         VALUES (?, ?, ?, ?, 'score', ?, ?, ?, ?)`,
        examId, exam.card_id, u.questionNumber, u.scoreType,
        JSON.stringify(existing.score), JSON.stringify(u.score), userId, now
      );
      updatedCount += 1;
    }

    if (updatedCount === 0) return;

    const rows = await tx.all(
      "SELECT score, score_type FROM question_scores WHERE exam_id = ? AND student_id = ?",
      examId, studentId
    ) as any[];

    let totalObjective = 0, totalSubjective = 0;
    for (const s of rows) {
      if (s.score_type === "objective") totalObjective += Number(s.score ?? 0);
      else totalSubjective += Number(s.score ?? 0);
    }
    totalObjective = roundScore(totalObjective);
    totalSubjective = roundScore(totalSubjective);
    const newTotal = roundScore(totalObjective + totalSubjective);

    await tx.run(`
      UPDATE student_scores SET objective_score = ?, subjective_score = ?, total_score = ?,
        manually_modified = 1, modified_by = ?, modified_at = ?
      WHERE exam_id = ? AND student_id = ?
    `, totalObjective, totalSubjective, newTotal, userId, now, examId, studentId);

    await markScoreMutated(tx, examId, userId, "score_edit");
    const recalc = await recomputeExamRankings(tx, examId);
    if (recalc.assignedScoresRecalculated === false) {
      assignedScoreWarning = recalc.assignedScoreError;
    }
  });

  if (updatedCount > 0) analysisCache.invalidateExam(examId);

  res.json({
    ok: true,
    updatedCount,
    ...(assignedScoreWarning ? { warnings: { assignedScoreError: assignedScoreWarning } } : {})
  });
});

// ── 批量送分 / 加分 ────────────────────────────────
// 所有学生、题目与目标分先在命名锁事务内完成校验；任一缺成绩或非法操作整批回滚。
// 写分、审计、总分、排名与公布策略共用同一事务，且整场最多执行一次后两项。
router.post(
  "/:examId/scores/batch",
  requireExamAccess,
  requirePermissionCompat(PERMISSIONS.GRADE_WRITE),
  (req, res, next) => requireWholeExamGradingAccessForExam(req, res, next, Number(req.params.examId)),
  async (req: Request, res: Response) => {
  const examId = Number(req.params.examId);
  if (!Number.isFinite(examId)) {
    res.status(400).json({ message: "非法考试 ID" });
    return;
  }

  const studentIdsRaw = req.body?.studentIds;
  const scoresRaw = req.body?.scores;
  if (!Array.isArray(studentIdsRaw) || studentIdsRaw.length === 0 ||
      !studentIdsRaw.every((id: unknown) => typeof id === "number" && Number.isInteger(id) && id > 0)) {
    res.status(400).json({ message: "请至少选择一名有效学生" });
    return;
  }
  if (!Array.isArray(scoresRaw) || scoresRaw.length === 0) {
    res.status(400).json({ message: "未提供批量操作数据" });
    return;
  }

  const operationsByKey = new Map<string, {
    questionNumber: number;
    scoreType: "objective" | "subjective";
    operation: "full" | "add";
    amount?: number;
  }>();
  for (const item of scoresRaw) {
    if (!item || typeof item !== "object" ||
        typeof item.questionNumber !== "number" || !Number.isFinite(item.questionNumber) || item.questionNumber <= 0 ||
        (item.scoreType !== "objective" && item.scoreType !== "subjective") ||
        (item.operation !== "full" && item.operation !== "add")) {
      res.status(400).json({ message: "批量操作数据格式非法" });
      return;
    }
    if (item.operation === "add" && (typeof item.amount !== "number" || !Number.isFinite(item.amount) || item.amount <= 0)) {
      res.status(400).json({ message: "加分操作的加分值必须为正数" });
      return;
    }
    const key = `${item.questionNumber}_${item.scoreType}`;
    if (operationsByKey.has(key)) {
      res.status(400).json({ message: `题号 ${item.questionNumber} 包含重复操作` });
      return;
    }
    operationsByKey.set(key, {
      questionNumber: item.questionNumber,
      scoreType: item.scoreType,
      operation: item.operation,
      ...(item.operation === "add" ? { amount: item.amount } : {})
    });
  }
  const operations = [...operationsByKey.values()];
  const studentIds = [...new Set(studentIdsRaw as number[])];

  const db = getMysqlDb();
  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
  if (!exam) { res.status(404).json({ message: "考试不存在" }); return; }
  if (!exam.card_id) { res.status(404).json({ message: "考试未关联答题卡" }); return; }
  const card = await new CardRepository().findById(exam.card_id);
  if (!card) { res.status(404).json({ message: "答题卡数据不存在" }); return; }

  const initialDefinitions = scoreDefinitions(card);
  let definitions = initialDefinitions.definitions;
  const subjectiveDefinitions = initialDefinitions.subjectiveDefinitions;
  for (const operation of operations) {
    if (operation.scoreType === "objective" && !definitions.has(operation.questionNumber)) {
      res.status(400).json({ message: `题号 ${operation.questionNumber} 不在当前答题卡的客观题范围内` });
      return;
    }
    if (operation.scoreType === "subjective" && !subjectiveDefinitions.has(operation.questionNumber)) {
      res.status(400).json({ message: `题号 ${operation.questionNumber} 不在当前答题卡的主观题范围内` });
      return;
    }
  }

  const userId = req.user!.id;
  const now = databaseTimestamp();
  let updatedCount = 0;
  let updatedStudents = 0;
  let assignedScoreWarning: string | undefined;

  try {
    await db.transactionWithNamedLock(`projectx:exam-scores:${examId}`, 10_000, async (tx) => {
      // 与扫描入库/重判共用 exams 行锁，并且必须先锁再读：MariaDB 的首个一致性读
      // 要在等待其它写事务提交之后才建立快照，否则批量送分会用旧题分清空重判新分。
      await tx.run("UPDATE exams SET id = id WHERE id = ?", examId);
      // 锁外读取的答题卡可能已被制卡器修改。先按 exams→answer_cards 的固定顺序加锁，
      // 再重读考试与答题卡并核对判分版本，避免用旧计分规则规划出正式分不接受的批量结果。
      const lock = tx.dialect === "mariadb" ? " FOR UPDATE" : "";
      const lockedExam = await tx.get<{ card_id: string | null }>(
        "SELECT card_id FROM exams WHERE id = ?" + lock,
        examId,
      );
      if (!lockedExam?.card_id) throw new ScoreBatchValidationError(409, "考试当前未关联答题卡，请刷新后重试");
      if (lockedExam.card_id !== exam.card_id) {
        throw new ScoreBatchValidationError(409, "考试关联答题卡已变化，请刷新后重试");
      }
      if (tx.dialect === "mariadb") {
        await tx.get("SELECT id FROM answer_cards WHERE id = ? FOR UPDATE", lockedExam.card_id);
      }
      const currentCard = await new CardRepository(tx).findById(lockedExam.card_id);
      if (!currentCard) throw new ScoreBatchValidationError(409, "答题卡已删除，请刷新后重试");
      if (gradingVersion(currentCard) !== gradingVersion(card)) {
        throw new ScoreBatchValidationError(409, "答题卡判分规则已变化，请刷新后重试");
      }
      const currentDefinitions = scoreDefinitions(currentCard);
      for (const operation of operations) {
        if (operation.scoreType === "objective" && !currentDefinitions.definitions.has(operation.questionNumber)) {
          throw new ScoreBatchValidationError(409, `题号 ${operation.questionNumber} 不在当前答题卡的客观题范围内`);
        }
        if (operation.scoreType === "subjective" && !currentDefinitions.subjectiveDefinitions.has(operation.questionNumber)) {
          throw new ScoreBatchValidationError(409, `题号 ${operation.questionNumber} 不在当前答题卡的主观题范围内`);
        }
      }
      definitions = currentDefinitions.definitions;
      type PlannedChange = {
        studentId: number;
        questionNumber: number;
        scoreType: "objective" | "subjective";
        oldScore: number;
        newScore: number;
        maxScore: number;
      };
      const plannedChanges: PlannedChange[] = [];

      // 第一阶段只读并校验，不产生任何写入。
      for (const studentId of studentIds) {
        const studentScore = await tx.get(
          "SELECT id FROM student_scores WHERE exam_id = ? AND student_id = ?",
          examId, studentId
        );
        if (!studentScore) {
          throw new ScoreBatchValidationError(404, `学生 ${studentId} 缺少本场成绩记录`);
        }
        for (const operation of operations) {
          const existing = await tx.get(
            `SELECT id, score, max_score FROM question_scores
             WHERE exam_id = ? AND student_id = ? AND question_number = ? AND score_type = ?`,
            examId, studentId, operation.questionNumber, operation.scoreType
          ) as { id: number; score: number; max_score: number } | undefined;
          if (!existing) {
            throw new ScoreBatchValidationError(404,
              `学生 ${studentId} 的题号 ${operation.questionNumber} 缺少成绩记录`);
          }
          const maxScore = Number(existing.max_score);
          const oldScore = Number(existing.score);
          // 判分规则配置了负向错选扣分时，机改会按 -maxScore 夹紧后把负分写进 question_scores。
          // 这种存量负分不是脏数据：若按 oldScore < 0 直接判异常，批量满分/加分会把整批 409 掉。
          const objectiveDefinition = operation.scoreType === "objective"
            ? definitions.get(operation.questionNumber)!.definition
            : null;
          const minimumExistingScore = objectiveDefinition
            ? objectiveMinimumScore(maxScore, objectiveDefinition.scoringRule)
            : 0;
          if (!Number.isFinite(maxScore) || maxScore < 0 || !Number.isFinite(oldScore)
            || oldScore < minimumExistingScore || oldScore > maxScore) {
            throw new ScoreBatchValidationError(409,
              `学生 ${studentId} 的题号 ${operation.questionNumber} 成绩数据异常`);
          }
          const targetScore = operation.operation === "full"
            ? maxScore
            : roundScore(Math.min(maxScore, oldScore + operation.amount!));
          if (targetScore < 0 || targetScore > maxScore) {
            throw new ScoreBatchValidationError(400,
              `学生 ${studentId} 的题号 ${operation.questionNumber} 目标分超出范围`);
          }
          if (objectiveDefinition) {
            const step = objectiveScoringStep(objectiveDefinition);
            if (!isLegalObjectiveScore(targetScore, maxScore, step, objectiveDefinition.mode)) {
              const hint = objectiveScoreHint(maxScore, step, objectiveDefinition.mode);
              throw new ScoreBatchValidationError(400,
                `学生 ${studentId} 的题号 ${operation.questionNumber} 目标分不属于合法分值：${hint}`);
            }
          }
          plannedChanges.push({
            studentId, questionNumber: operation.questionNumber, scoreType: operation.scoreType,
            oldScore, newScore: targetScore, maxScore
          });
        }
      }

      // 第二阶段统一提交；前面的任何异常都会由事务回滚。
      const changedStudents = new Set<number>();
      for (const change of plannedChanges) {
        if (change.oldScore === change.newScore) continue;
        await tx.run(
          `UPDATE question_scores SET score = ?, manually_modified = 1, modified_by = ?, modified_at = ?
           WHERE exam_id = ? AND student_id = ? AND question_number = ? AND score_type = ?`,
          change.newScore, userId, now, examId, change.studentId,
          change.questionNumber, change.scoreType
        );
        await tx.run(
          `INSERT INTO answer_overrides
           (exam_id, card_id, question_number, score_type, override_type, old_value, new_value, created_by, created_at)
           VALUES (?, ?, ?, ?, 'score', ?, ?, ?, ?)`,
          examId, currentCard.id, change.questionNumber, change.scoreType,
          JSON.stringify(change.oldScore), JSON.stringify(change.newScore), userId, now
        );
        updatedCount += 1;
        changedStudents.add(change.studentId);
      }

      for (const studentId of changedStudents) {
        const rows = await tx.all(
          "SELECT score, score_type FROM question_scores WHERE exam_id = ? AND student_id = ?",
          examId, studentId
        ) as Array<{ score: number | null; score_type: string }>;
        let objectiveScore = 0;
        let subjectiveScore = 0;
        for (const row of rows) {
          if (row.score_type === "objective") objectiveScore += Number(row.score ?? 0);
          else subjectiveScore += Number(row.score ?? 0);
        }
        objectiveScore = roundScore(objectiveScore);
        subjectiveScore = roundScore(subjectiveScore);
        await tx.run(`
          UPDATE student_scores SET objective_score = ?, subjective_score = ?, total_score = ?,
            manually_modified = 1, modified_by = ?, modified_at = ?
          WHERE exam_id = ? AND student_id = ?
        `, objectiveScore, subjectiveScore, roundScore(objectiveScore + subjectiveScore),
          userId, now, examId, studentId);
      }
      updatedStudents = changedStudents.size;

      if (updatedStudents > 0) {
        const recalc = await recomputeExamRankings(tx, examId);
        if (recalc.assignedScoresRecalculated === false) {
          assignedScoreWarning = recalc.assignedScoreError;
        }
        await markScoreMutated(tx, examId, userId, "score_edit");
      }
    });
  } catch (error) {
    if (error instanceof ScoreBatchValidationError) {
      res.status(error.status).json({ message: error.message });
      return;
    }
    throw error;
  }

  if (updatedStudents > 0) analysisCache.invalidateExam(examId);
  res.json({
    ok: true,
    updatedCount,
    updatedStudents,
    ...(assignedScoreWarning ? { warnings: { assignedScoreError: assignedScoreWarning } } : {})
  });
});

// ── 获取考试的答题卡答案配置 ──────────────────────
router.get("/:examId/answers", requireExamAccess, async (req: Request, res: Response) => {
  const examId = Number(req.params.examId);
  if (!Number.isFinite(examId)) {
    res.status(400).json({ message: "非法考试 ID" });
    return;
  }

  const db = getMysqlDb();
  const exam = await db.get(
    "SELECT id, card_id, name FROM exams WHERE id = ?",
    examId
  ) as { card_id: string | null; name: string } | undefined;
  if (!exam) { res.status(404).json({ message: "考试不存在" }); return; }
  if (!exam.card_id) { res.status(404).json({ message: "此考试未关联答题卡" }); return; }

  const cardRepo = new CardRepository();
  const card = await cardRepo.findById(exam.card_id);
  if (!card) { res.status(404).json({ message: "答题卡数据不存在" }); return; }

  const questions: Array<Record<string, unknown>> = [];
  for (const block of card.bodyBlocks) {
    if (block.type === "objective") {
      for (const def of objectiveQuestionDefinitions(block)) {
        questions.push({
          questionNumber: def.questionNumber, questionType: "objective",
          mode: def.mode, optionCount: def.optionCount, score: def.score,
          answerKey: def.answerKey ?? [], scoringRule: def.scoringRule ?? null,
        });
      }
    } else if (block.type === "subjective") {
      for (const q of block.questions) {
        questions.push({ questionNumber: q.number, questionType: "subjective", score: q.score });
      }
    }
  }

  res.json({ examId, examName: exam.name, cardId: exam.card_id, revision: card.revision, questions, sided: card.sided ?? "double" });
});

type ObjectiveRecalcTarget = {
  questionNumber: number;
  blockId: string;
  overrideType: "answer" | "regrade";
  oldAnswer?: string[];
  newAnswer?: string[];
};

async function recalculateObjectiveQuestionsInTx(
  tx: DbAdapter,
  card: AnswerCard,
  examIds: number[],
  targets: ObjectiveRecalcTarget[],
  confidenceThreshold: number,
  userId: number,
  now: string,
  assignedScoreWarnings: Array<{ examId: number; error: string }>,
): Promise<number> {
  let updatedCount = 0;
  const targetNumbers = targets.map(item => item.questionNumber);
  for (const examId of examIds) {
    for (const target of targets) {
      if (target.overrideType === "answer") {
        await tx.run(
          `INSERT INTO answer_overrides (exam_id, card_id, question_number, score_type, override_type, old_value, new_value, created_by, created_at)
           VALUES (?, ?, ?, 'objective', 'answer', ?, ?, ?, ?)`,
          examId, card.id, target.questionNumber,
          JSON.stringify(target.oldAnswer ?? []), JSON.stringify(target.newAnswer ?? []), userId, now
        );
      }
    }

    const students = await tx.all("SELECT student_id FROM student_scores WHERE exam_id = ?", examId) as Array<{ student_id: number }>;
    for (const { student_id: studentId } of students) {
      const optionRows = await tx.all(`
        SELECT question_number, selected_options
        FROM question_scores
        WHERE exam_id = ? AND student_id = ? AND score_type = 'objective' AND selected_options IS NOT NULL
      `, examId, studentId) as any[];
      const recognitionMap = new Map<number, { selectedOptions: string[]; confidence: number }>();
      for (const row of optionRows) {
        let options: string[] = [];
        try { options = row.selected_options ? JSON.parse(row.selected_options) : []; } catch { options = []; }
        recognitionMap.set(Number(row.question_number), { selectedOptions: options, confidence: 1 });
      }

      // NULL 才需要历史识别兜底。明确保存的 [] 表示空选，不能被旧扫描覆盖。
      const missing = targetNumbers.filter(number => !recognitionMap.has(number));
      if (missing.length) {
        const recognitionRows = await tx.all(`
          SELECT orr.question_number, orr.selected_options, orr.confidence
          FROM objective_recognitions orr
          JOIN scan_records sr ON sr.id = orr.record_id
          JOIN scan_batches sb ON sb.id = sr.batch_id
          WHERE sb.exam_id = ? AND sr.student_id = ?
            AND orr.selected_options IS NOT NULL
            AND orr.question_number IN (${missing.map(() => "?").join(",")})
          ORDER BY orr.confidence DESC, orr.id DESC
        `, examId, studentId, ...missing) as Array<{ question_number: number; selected_options: string | null; confidence: number }>;
        for (const row of recognitionRows) {
          const qNum = Number(row.question_number);
          if (recognitionMap.has(qNum)) continue;
          recognitionMap.set(qNum, {
            selectedOptions: row.selected_options ? JSON.parse(row.selected_options) : [],
            confidence: row.confidence
          });
        }
      }

      for (const target of targets) {
        const questionNumber = target.questionNumber;
        const existing = await tx.get(
          `SELECT id, score, max_score, selected_options, manually_modified
           FROM question_scores
           WHERE exam_id = ? AND student_id = ? AND question_number = ? AND score_type = 'objective'`,
          examId, studentId, questionNumber
        ) as { id: number; score: number; max_score: number; selected_options: string | null; manually_modified: number } | undefined;
        let selectedOptions = recognitionMap.get(questionNumber)?.selectedOptions ?? [];
        if (existing?.selected_options != null) {
          try { selectedOptions = JSON.parse(existing.selected_options); } catch { selectedOptions = []; }
        }
        const recognition = recognitionMap.get(questionNumber);
        const grade = gradeObjectiveQuestion(card, {
          questionNumber,
          selectedOptions,
          confidence: recognition?.confidence ?? 1,
        } as ObjectiveRecognitionQuestion, confidenceThreshold);

        if (existing) {
          await tx.run(
            `UPDATE question_scores SET score = ?, max_score = ?, manually_modified = 0, modified_by = ?, modified_at = ?,
               selected_options = COALESCE(selected_options, ?)
             WHERE id = ?`,
            grade.score, grade.maxScore, userId, now, recognition ? JSON.stringify(selectedOptions) : null, existing.id
          );
        } else {
          await tx.run(
            `INSERT INTO question_scores
             (exam_id, student_id, question_number, question_id, block_id, score, max_score, score_type,
              manually_modified, modified_by, modified_at, selected_options)
             VALUES (?, ?, ?, NULL, ?, ?, ?, 'objective', 0, ?, ?, ?)`,
            examId, studentId, questionNumber, target.blockId, grade.score, grade.maxScore,
            userId, now, JSON.stringify(selectedOptions)
          );
        }

        await tx.run(
          `INSERT INTO answer_overrides
           (exam_id, card_id, question_number, score_type, override_type, old_value, new_value, created_by, created_at)
           VALUES (?, ?, ?, 'objective', ?, ?, ?, ?, ?)`,
          examId, card.id, questionNumber, target.overrideType === "regrade" ? "regrade" : "score",
          JSON.stringify(existing?.score ?? null), JSON.stringify(grade.score), userId, now
        );
      }

      const rows = await tx.all(
        "SELECT score, score_type FROM question_scores WHERE exam_id = ? AND student_id = ?",
        examId, studentId
      ) as Array<{ score: number | null; score_type: string }>;
      let objectiveScore = 0;
      let subjectiveScore = 0;
      for (const row of rows) {
        if (row.score_type === "objective") objectiveScore += Number(row.score ?? 0);
        else subjectiveScore += Number(row.score ?? 0);
      }
      objectiveScore = roundScore(objectiveScore);
      subjectiveScore = roundScore(subjectiveScore);
      await tx.run(`
        UPDATE student_scores SET objective_score = ?, subjective_score = ?, total_score = ?,
          modified_by = ?, modified_at = ?
        WHERE exam_id = ? AND student_id = ?
      `, objectiveScore, subjectiveScore, roundScore(objectiveScore + subjectiveScore),
        userId, now, examId, studentId);
      updatedCount += 1;
    }

    if (students.length > 0) {
      const recalc = await recomputeExamRankings(tx, examId);
      if (recalc.assignedScoresRecalculated === false) {
        assignedScoreWarnings.push({ examId, error: recalc.assignedScoreError || "赋分重算失败" });
      }
      await markScoreMutated(tx, examId, userId, "answer_edit");
    }
  }
  return updatedCount;
}

// ── 修改答案并自动重算所有学生分数 ────────────────
// 安全（R09）：本端点改写答题卡标准答案并重算**全场**学生成绩（还会 upsert question_scores），
// 破坏面比逐题改分更大，同样必须过整卷写授权而不是「可见即可写」。
router.put(
  "/:examId/answers",
  requireExamAccess,
  requirePermissionCompat(PERMISSIONS.GRADE_WRITE),
  requireWholeExamGradingAccess,
  async (req: Request, res: Response) => {
  const examId = Number(req.params.examId);
  if (!Number.isFinite(examId)) {
    res.status(400).json({ message: "非法考试 ID" });
    return;
  }

  const answerUpdatesRaw = req.body?.answers;
  if (!answerUpdatesRaw || typeof answerUpdatesRaw !== "object" || Array.isArray(answerUpdatesRaw)) {
    res.status(400).json({ message: "未提供答案修改数据" });
    return;
  }
  const answerEntries = Object.entries(answerUpdatesRaw);
  if (answerEntries.length === 0) {
    res.status(400).json({ message: "未提供答案修改数据" });
    return;
  }
  // 校验题号键为数字、值为字符串数组，防止非法键/值进入答案重写
  for (const [key, val] of answerEntries) {
    const questionNumber = Number(key);
    if (!/^[1-9]\d*(?:\.\d+)?$/.test(key)
      || !Number.isFinite(questionNumber)
      || String(questionNumber) !== key) {
      res.status(400).json({ message: `题号非法: ${key}` });
      return;
    }
    if (!Array.isArray(val) || !val.every((x: unknown) => typeof x === "string")) {
      res.status(400).json({ message: `题号 ${key} 的答案必须是字符串数组` });
      return;
    }
  }
  const answerUpdates = answerUpdatesRaw as Record<string, string[]>;

  const db = getMysqlDb();
  const userId = req.user!.id;
  const now = databaseTimestamp();

  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
  if (!exam || !exam.card_id) { res.status(404).json({ message: "考试不存在或未关联答题卡" }); return; }

  const cardRepo = new CardRepository();
  const card = await cardRepo.findById(exam.card_id);
  if (!card) { res.status(404).json({ message: "答题卡数据不存在" }); return; }

  // 单场旧客户端可直接提交。预览和确认必须沿用打开编辑页时的同一张卡、同一版答案。
  const hasVersion = req.body.cardId !== undefined || req.body.revision !== undefined;
  if ((hasVersion || req.body.previewOnly === true || req.body.confirmedExamIds !== undefined)
      && (req.body.cardId !== card.id || req.body.revision !== card.revision)) {
    res.status(409).json({ message: "答题卡或标准答案已变化，请刷新后重新核对" });
    return;
  }

  const definitions = objectiveDefinitions(card);
  for (const [key] of answerEntries) {
    const definition = definitions.get(Number(key))?.definition;
    if (!definition) {
      res.status(400).json({ message: `题号 ${key} 不在当前答题卡的客观题范围内` });
      return;
    }
    const options = answerUpdates[key];
    if (!options.length || canonicalAnswer(options, definition.optionCount, definition.mode).length !== options.length) {
      res.status(400).json({ message: `第 ${key} 题答案不能为空、重复或越界，单选题只能选一项` });
      return;
    }
  }

  const changedQuestions = new Map<number, {
    blockId: string;
    oldAnswer: string[];
    newAnswer: string[];
  }>();

  for (const block of card.bodyBlocks) {
    if (block.type !== "objective") continue;
    const answers = block.answerKey ?? {};
    if (block.questions && block.questions.length > 0) {
      for (const q of block.questions) {
        const key = String(q.questionNumber);
        if (!(key in answerUpdates)) continue;
        const target = definitions.get(q.questionNumber)!;
        const oldAnswer = canonicalAnswer(target.definition.answerKey ?? [], target.definition.optionCount, target.definition.mode);
        const newAnswer = canonicalAnswer(answerUpdates[key], target.definition.optionCount, target.definition.mode);
        if (!sameAnswer(oldAnswer, newAnswer)) {
          changedQuestions.set(q.questionNumber, {
            blockId: block.id, oldAnswer, newAnswer
          });
        }
        q.answerKey = newAnswer;
        (block.answerKey ??= {})[q.questionNumber] = newAnswer;
      }
    } else {
      for (const key of Object.keys(answerUpdates)) {
        const qNum = Number(key);
        if (qNum < block.questionStart || qNum >= block.questionStart + block.questionCount) continue;
        const target = definitions.get(qNum)!;
        const oldAnswer = canonicalAnswer(answers[qNum] ?? [], target.definition.optionCount, target.definition.mode);
        const newAnswer = canonicalAnswer(answerUpdates[key], target.definition.optionCount, target.definition.mode);
        if (!sameAnswer(oldAnswer, newAnswer)) {
          changedQuestions.set(qNum, { blockId: block.id, oldAnswer, newAnswer });
        }
        answers[qNum] = newAnswer;
      }
      block.answerKey = answers;
    }
  }

  if (changedQuestions.size === 0) {
    res.json({ ok: true, updatedCount: 0, modifiedAnswers: 0 });
    return;
  }

  // 软删除可以恢复，不能让恢复后的旧成绩对应新版答案。锁定时也要复查归档状态。
  type LinkedExam = { id: number; name: string; deleted: number | null };
  const scopeSql = `SELECT e.id, e.name, a.is_deleted AS deleted FROM exams e
    LEFT JOIN exam_archives a ON a.exam_id = e.id AND a.is_deleted = 1
    WHERE e.card_id = ? ORDER BY e.id`;
  const linked = await db.all<LinkedExam>(scopeSql, card.id);
  const affected = linked.map(({ id, name }) => ({ id, name }));
  const ids = affected.map(row => Number(row.id));
  if (!ids.includes(examId)) { res.status(409).json({ message: "考试用卡已变更，请刷新" }); return; }
  if (ids.length > 1) {
    if (!await validateExamIdsAccess(req, res, ids)) return;
    for (const id of ids) {
      let allowed = false;
      await requireWholeExamGradingAccessForExam(req, res, () => { allowed = true; }, id);
      if (!allowed) return;
    }
  }
  if (linked.some(row => row.deleted != null)) {
    res.status(409).json({ message: "这张答题卡还有考试在回收站，请联系管理员恢复后再修改答案" });
    return;
  }
  if (req.body.previewOnly === true) {
    res.json({ affected, revision: card.revision });
    return;
  }
  if ((ids.length > 1 || req.body.confirmedExamIds !== undefined) && JSON.stringify(req.body.confirmedExamIds) !== JSON.stringify(ids)) {
    res.status(409).json({ message: "请重新预览并确认共用答题卡的全部考试" });
    return;
  }
  let updatedCount = 0;
  const confidenceThreshold = await resolveReviewConfidenceThreshold(req.user?.id);
  const assignedScoreWarnings: Array<{ examId: number; error: string }> = [];
  const targets: ObjectiveRecalcTarget[] = [...changedQuestions.entries()].map(([questionNumber, changed]) => ({
    questionNumber, blockId: changed.blockId, overrideType: "answer", oldAnswer: changed.oldAnswer, newAnswer: changed.newAnswer,
  }));
  const committed = await db.transaction(async (tx) => {
    const lock = tx.dialect === "mariadb" ? " FOR UPDATE" : "";
    const locked = await tx.all<LinkedExam>(scopeSql + lock, card.id);
    const current = await tx.get<{ revision: number }>("SELECT revision FROM answer_cards WHERE id = ?" + lock, card.id);
    if (locked.some(row => row.deleted != null) || JSON.stringify(locked.map(row => Number(row.id))) !== JSON.stringify(ids) || current?.revision !== card.revision) {
      return false;
    }
    await cardRepo.updateCardInTx(card, tx);
    updatedCount = await recalculateObjectiveQuestionsInTx(
      tx, card, ids, targets, confidenceThreshold, userId, now, assignedScoreWarnings
    );
    return true;
  });

  if (!committed) { res.status(409).json({ message: "答题卡或关联考试已变化，请刷新后重试" }); return; }
  for (const id of ids) analysisCache.invalidateExam(id);

  const assignedScoreWarning = assignedScoreWarnings.length === 1
    ? assignedScoreWarnings[0].error
    : assignedScoreWarnings.length > 1
      ? assignedScoreWarnings.map(item => `考试 #${item.examId}: ${item.error}`).join("；")
      : undefined;
  res.json({
    ok: true,
    updatedCount,
    modifiedAnswers: changedQuestions.size,
    ...(assignedScoreWarning ? {
      warnings: {
        assignedScoreError: assignedScoreWarning,
        ...(assignedScoreWarnings.length > 1 ? { assignedScoreErrors: assignedScoreWarnings } : {}),
      }
    } : {})
  });
});

// ── 按已保存的答题卡最新答案/分值重算指定客观题（制卡器保存后的闭环入口） ──
// 仅重算显式指定的客观题，保留未改动题目的原始分与人工改分；复用与修改答案完全相同的
// 整卷写权限门、软删检查、多考试确认、行锁及赋分/公布策略。
router.post(
  "/:examId/regrade-objective",
  requireExamAccess,
  requirePermissionCompat(PERMISSIONS.GRADE_WRITE),
  requireWholeExamGradingAccess,
  async (req: Request, res: Response) => {
  const examId = Number(req.params.examId);
  if (!Number.isFinite(examId)) {
    res.status(400).json({ message: "非法考试 ID" });
    return;
  }
  const rawNumbers = req.body?.questionNumbers;
  if (!Array.isArray(rawNumbers) || rawNumbers.length === 0) {
    res.status(400).json({ message: "请指定需要重算的客观题题号" });
    return;
  }
  const questionNumbers = [...new Set(rawNumbers.map(Number))];
  if (questionNumbers.some(n => !Number.isInteger(n) || n <= 0)) {
    res.status(400).json({ message: "客观题题号必须为正整数" });
    return;
  }

  const db = getMysqlDb();
  const userId = req.user!.id;
  const now = databaseTimestamp();

  const exam = await db.get("SELECT card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
  if (!exam || !exam.card_id) { res.status(404).json({ message: "考试不存在或未关联答题卡" }); return; }

  const cardRepo = new CardRepository();
  const card = await cardRepo.findById(exam.card_id);
  if (!card) { res.status(404).json({ message: "答题卡数据不存在" }); return; }
  if (req.body.cardId !== card.id || req.body.revision !== card.revision) {
    res.status(409).json({ message: "答题卡版本已变化，请刷新后重试" });
    return;
  }

  const definitions = objectiveDefinitions(card);
  const targets: ObjectiveRecalcTarget[] = [];
  for (const questionNumber of questionNumbers) {
    const entry = definitions.get(questionNumber);
    if (!entry) {
      res.status(400).json({ message: `题号 ${questionNumber} 不在当前答题卡的客观题范围内` });
      return;
    }
    targets.push({ questionNumber, blockId: entry.blockId, overrideType: "regrade" });
  }

  type LinkedExam = { id: number; name: string; deleted: number | null };
  const scopeSql = `SELECT e.id, e.name, a.is_deleted AS deleted FROM exams e
    LEFT JOIN exam_archives a ON a.exam_id = e.id AND a.is_deleted = 1
    WHERE e.card_id = ? ORDER BY e.id`;
  const linked = await db.all<LinkedExam>(scopeSql, card.id);
  const ids = linked.map(row => Number(row.id));
  if (!ids.includes(examId)) { res.status(409).json({ message: "考试用卡已变更，请刷新" }); return; }
  if (ids.length > 1) {
    if (!await validateExamIdsAccess(req, res, ids)) return;
    for (const id of ids) {
      let allowed = false;
      await requireWholeExamGradingAccessForExam(req, res, () => { allowed = true; }, id);
      if (!allowed) return;
    }
  }
  if (linked.some(row => row.deleted != null)) {
    res.status(409).json({ message: "这张答题卡还有考试在回收站，请联系管理员恢复后再重算" });
    return;
  }
  if ((ids.length > 1 || req.body.confirmedExamIds !== undefined) && JSON.stringify(req.body.confirmedExamIds) !== JSON.stringify(ids)) {
    res.status(409).json({ message: "关联考试列表已变化或尚未确认全部共用考试，请刷新后重新确认" });
    return;
  }

  let updatedCount = 0;
  const confidenceThreshold = await resolveReviewConfidenceThreshold(req.user?.id);
  const assignedScoreWarnings: Array<{ examId: number; error: string }> = [];
  const committed = await db.transaction(async (tx) => {
    const lock = tx.dialect === "mariadb" ? " FOR UPDATE" : "";
    const locked = await tx.all<LinkedExam>(scopeSql + lock, card.id);
    const current = await tx.get<{ revision: number }>("SELECT revision FROM answer_cards WHERE id = ?" + lock, card.id);
    if (locked.some(row => row.deleted != null) || JSON.stringify(locked.map(row => Number(row.id))) !== JSON.stringify(ids) || current?.revision !== card.revision) {
      return false;
    }
    updatedCount = await recalculateObjectiveQuestionsInTx(
      tx, card, ids, targets, confidenceThreshold, userId, now, assignedScoreWarnings
    );
    return true;
  });

  if (!committed) { res.status(409).json({ message: "答题卡或关联考试已变化，请刷新后重试" }); return; }
  for (const id of ids) analysisCache.invalidateExam(id);

  const assignedScoreWarning = assignedScoreWarnings.length === 1
    ? assignedScoreWarnings[0].error
    : assignedScoreWarnings.length > 1
      ? assignedScoreWarnings.map(item => `考试 #${item.examId}: ${item.error}`).join("；")
      : undefined;
  res.json({
    ok: true,
    updatedCount,
    regradedQuestions: targets.length,
    affectedExamIds: ids,
    ...(assignedScoreWarning ? {
      warnings: {
        assignedScoreError: assignedScoreWarning,
        ...(assignedScoreWarnings.length > 1 ? { assignedScoreErrors: assignedScoreWarnings } : {}),
      }
    } : {})
  });
});

export default router;
