import { randomInt } from "node:crypto";
import { Router } from "express";
import type { Request, Response } from "express";
import { getMysqlDb } from "../../../../server/db/mysql";
import { requireExamAccess } from "../middleware";
import { answerCardDataOperation } from "../../../../server/lib/answerCardDataLock";
import { authMiddleware, requirePermission, refreshAuthenticatedUser, recheckWritePermission } from "../../../../server/middleware/auth";
import { PERMISSIONS } from "../../../../server/auth/permissions";
import { getQuestionPaperVersion } from "../../../../server/services/studentMistakeEvidence";
import { listExamPaperPages } from "../../../../server/services/ExamPaperViewService";

type SourceSegment = {
  pageIndex: number | null;
  kind: "text" | "region";
  text?: string;
  rect?: { x: number; y: number; width: number; height: number };
};

type SourceRow = {
  exam_id: number;
  question_number: number | string;
  score_type: string;
  question_id: string;
  card_id: string;
  card_revision: number;
  paper_version: string;
  segments_json: string | SourceSegment[];
  source_version: number;
  confirmed_by: number;
  confirmed_at: string;
};

function parseSegments(value: SourceRow["segments_json"]): SourceSegment[] {
  if (Array.isArray(value)) return value;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed as SourceSegment[] : [];
  } catch {
    return [];
  }
}

function normalizeQuestionNumber(value: unknown): number | null {
  const questionNumber = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? Number(value.trim())
      : Number.NaN;
  return Number.isFinite(questionNumber) && questionNumber > 0 && questionNumber <= 100_000
    ? questionNumber
    : null;
}

function normalizeSegments(value: unknown): SourceSegment[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) return null;
  const normalized: SourceSegment[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const row = raw as Record<string, unknown>;
    const kind = row.kind;
    if (kind !== "text" && kind !== "region") return null;
    const pageIndex = row.pageIndex == null ? null : Number(row.pageIndex);
    if (pageIndex !== null && (!Number.isInteger(pageIndex) || pageIndex < 1 || pageIndex > 10_000)) return null;
    const text = typeof row.text === "string" ? row.text.trim() : "";
    if (text.length > 12_000) return null;
    if (kind === "text" && !text) return null;
    const segment: SourceSegment = { kind, pageIndex, ...(text ? { text } : {}) };
    if (kind === "region") {
      if (!row.rect || typeof row.rect !== "object" || Array.isArray(row.rect)) return null;
      const rect = row.rect as Record<string, unknown>;
      const x = Number(rect.x);
      const y = Number(rect.y);
      const width = Number(rect.width);
      const height = Number(rect.height);
      if (
        pageIndex === null ||
        ![x, y, width, height].every(Number.isFinite) ||
        x < 0 || y < 0 || width <= 0 || height <= 0 ||
        x + width > 1 || y + height > 1
      ) return null;
      segment.rect = { x, y, width, height };
    }
    normalized.push(segment);
  }
  return normalized.reduce((sum, segment) => sum + (segment.text?.length ?? 0), 0) <= 12_000 ? normalized : null;
}

function validExamId(req: Request, res: Response): number | null {
  const examId = Number(req.params.examId);
  if (!Number.isSafeInteger(examId) || examId <= 0) {
    res.status(400).json({ message: "无效的考试 ID" });
    return null;
  }
  return examId;
}

async function examCard(examId: number): Promise<{ cardId: string; cardRevision: number } | null> {
  return await getMysqlDb().get<{ cardId: string; cardRevision: number }>(
    `SELECT e.card_id AS cardId, COALESCE(c.revision, 0) AS cardRevision
       FROM exams e
       LEFT JOIN answer_cards c ON c.id = e.card_id
      WHERE e.id = ?`,
    examId,
  ) ?? null;
}

/**
 * Exam-scoped, teacher-confirmed mapping from a scored item to the exact source
 * material in this exam. It never changes the shared answer card or its answers.
 */
export function examQuestionSourceRoutes(): Router {
  const router = Router();
  router.use("/api/exams/:examId/question-sources", authMiddleware, requirePermission(PERMISSIONS.EXAM_READ), (req, res, next) => {
    if (req.user?.role_name !== "teacher" && req.user?.role_name !== "admin") {
      res.status(403).json({ message: "仅教师或管理员可以配置考试原题来源" });
      return;
    }
    next();
  });

  router.get("/api/exams/:examId/question-sources", requireExamAccess, async (req, res) => {
    const examId = validExamId(req, res);
    if (examId === null) return;
    const exam = await examCard(examId);
    if (!exam?.cardId) {
      res.status(404).json({ message: "考试或答题卡不存在" });
      return;
    }
    const db = getMysqlDb();
    const paperVersion = await getQuestionPaperVersion(exam.cardId, db);
    const [questions, sourceRows, pages] = await Promise.all([
      db.all<{ questionNumber: number | string; scoreType: string; questionId: string; maxScore: number | string }>(
        `SELECT question_number AS questionNumber, score_type AS scoreType,
                COALESCE(question_id, '') AS questionId, MAX(max_score) AS maxScore
           FROM question_scores
          WHERE exam_id = ? AND question_number IS NOT NULL AND score_type IN ('objective', 'subjective')
          GROUP BY question_number, score_type, question_id
          ORDER BY question_number, score_type, question_id`,
        examId,
      ),
      db.all<SourceRow>(
        `SELECT exam_id, question_number, score_type, question_id, card_id, card_revision, paper_version,
                segments_json, source_version, confirmed_by, confirmed_at
           FROM exam_question_sources WHERE exam_id = ?`,
        examId,
      ),
      listExamPaperPages(exam.cardId, db),
    ]);
    const byKey = new Map(sourceRows.map(row => [
      `${Number(row.question_number)}\u0000${row.score_type}\u0000${row.question_id}`,
      row,
    ]));
    const pageIndexes = new Set(pages.map(page => page.pageIndex));
    res.json({
      examId,
      cardId: exam.cardId,
      cardRevision: Number(exam.cardRevision) || 0,
      paperVersion,
      pages: pages.map(page => ({
        pageIndex: page.pageIndex,
        filename: page.filename,
        mimeType: page.mimeType,
        isImage: page.isImage,
        imageUrl: `/api/cards/${encodeURIComponent(exam.cardId)}/paper?page=${page.pageIndex}`,
      })),
      questions: questions.map(question => {
        const questionNumber = Number(question.questionNumber);
        const questionId = question.questionId ?? "";
        const source = byKey.get(`${questionNumber}\u0000${question.scoreType}\u0000${questionId}`);
        return {
          questionNumber,
          scoreType: question.scoreType,
          questionId,
          maxScore: Number(question.maxScore) || 0,
          mapping: source ? {
            cardRevision: Number(source.card_revision),
            segments: parseSegments(source.segments_json),
            version: Number(source.source_version),
            confirmedAt: source.confirmed_at,
            stale: source.card_id !== exam.cardId || source.paper_version !== paperVersion || Number(source.card_revision) !== (Number(exam.cardRevision) || 0)
              || parseSegments(source.segments_json).some(segment =>
                segment.pageIndex !== null && !pageIndexes.has(segment.pageIndex)
              ),
          } : null,
        };
      }),
    });
  });

  router.put(
    "/api/exams/:examId/question-sources",
    answerCardDataOperation(
      refreshAuthenticatedUser,
      recheckWritePermission(PERMISSIONS.EXAM_WRITE),
      requireExamAccess,
      async (req: Request, res: Response) => {
        const examId = validExamId(req, res);
        if (examId === null) return;
        const questionNumber = normalizeQuestionNumber(req.body?.questionNumber);
        const scoreType = req.body?.scoreType;
        const questionId = typeof req.body?.questionId === "string" ? req.body.questionId.slice(0, 128) : "";
        const cardRevision = Number(req.body?.cardRevision);
        const expectedVersion = req.body?.expectedVersion == null ? null : Number(req.body.expectedVersion);
        const expectedPaperVersion = req.body?.paperVersion;
        if ((expectedVersion !== null && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1))
          || typeof expectedPaperVersion !== "string" || !/^[a-f0-9]{64}$/.test(expectedPaperVersion)) {
          res.status(400).json({ message: "原题来源版本无效，请刷新后重试" });
          return;
        }
        const segments = normalizeSegments(req.body?.segments);
        if (questionNumber === null || !["objective", "subjective"].includes(scoreType)) {
          res.status(400).json({ message: "题号或题型无效" });
          return;
        }
        if (!Number.isSafeInteger(cardRevision) || cardRevision < 0 || !segments) {
          res.status(400).json({ message: "原题来源或答题卡版本无效" });
          return;
        }

        const db = getMysqlDb();
        const exam = await examCard(examId);
        if (!exam?.cardId) {
          res.status(404).json({ message: "考试或答题卡不存在" });
          return;
        }
        if (Number(exam.cardRevision) !== cardRevision) {
          res.status(409).json({ code: "CARD_VERSION_CHANGED", message: "答题卡已更新，请重新核对原题位置后保存" });
          return;
        }
        const paperVersion = await getQuestionPaperVersion(exam.cardId, db);
        if (paperVersion !== expectedPaperVersion) {
          res.status(409).json({ code: "PAPER_VERSION_CHANGED", message: "原卷已变化，请重新核对题目来源后保存" });
          return;
        }
        const question = await db.get(
          `SELECT 1 AS present FROM question_scores
            WHERE exam_id = ? AND question_number = ? AND score_type = ?
              AND COALESCE(question_id, '') = ? LIMIT 1`,
          examId, questionNumber, scoreType, questionId,
        );
        if (!question) {
          res.status(404).json({ message: "本场考试中没有这道题的成绩记录" });
          return;
        }
        const pages = await listExamPaperPages(exam.cardId, db);
        const pageIndexes = new Set(pages.map(page => page.pageIndex));
        if (segments.some(segment => segment.pageIndex !== null && !pageIndexes.has(segment.pageIndex))) {
          res.status(409).json({ code: "PAPER_PAGE_CHANGED", message: "原卷页已变化，请重新核对题目来源" });
          return;
        }

        const userId = req.user?.id;
        if (!userId) {
          res.status(401).json({ message: "请重新登录后再保存" });
          return;
        }
        const saved = await db.transaction(async tx => {
          const existing = await tx.get<{ source_version: number | string }>(
            `SELECT source_version FROM exam_question_sources
              WHERE exam_id = ? AND question_number = ? AND score_type = ? AND question_id = ?`,
            examId, questionNumber, scoreType, questionId,
          );
          if ((existing ? Number(existing.source_version) : null) !== expectedVersion) return null;
          // Random versions also prevent a revoked and recreated mapping from matching an old job.
          const nextVersion = randomInt(1, 2 ** 48 - 1);
          const params = [
            exam.cardId, cardRevision, paperVersion, JSON.stringify(segments), nextVersion, userId,
            examId, questionNumber, scoreType, questionId,
          ];
          if (existing) {
            const updated = await tx.run(
              `UPDATE exam_question_sources
                  SET card_id = ?, card_revision = ?, paper_version = ?, segments_json = ?, source_version = ?,
                      confirmed_by = ?, confirmed_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
                WHERE exam_id = ? AND question_number = ? AND score_type = ? AND question_id = ?
                  AND source_version = ?`,
              ...params, Number(existing.source_version),
            );
            return updated.changes === 1 ? nextVersion : null;
          }
          await tx.run(
            `INSERT INTO exam_question_sources
               (card_id, card_revision, paper_version, segments_json, source_version, confirmed_by,
                exam_id, question_number, score_type, question_id, confirmed_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
            ...params,
          );
          return nextVersion;
        });
        if (saved === null) {
          res.status(409).json({ code: "SOURCE_VERSION_CHANGED", message: "原题位置已被其他人修改，请刷新后重新确认" });
          return;
        }
        res.json({ ok: true, version: saved, cardRevision });
      },
    ),
  );

  router.delete(
    "/api/exams/:examId/question-sources",
    answerCardDataOperation(
      refreshAuthenticatedUser,
      recheckWritePermission(PERMISSIONS.EXAM_WRITE),
      requireExamAccess,
      async (req: Request, res: Response) => {
        const examId = validExamId(req, res);
        if (examId === null) return;
        const questionNumber = normalizeQuestionNumber(req.body?.questionNumber);
        const scoreType = req.body?.scoreType;
        const questionId = typeof req.body?.questionId === "string" ? req.body.questionId.slice(0, 128) : "";
        const expectedVersion = Number(req.body?.expectedVersion);
        if (questionNumber === null || !["objective", "subjective"].includes(scoreType) ||
            !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
          res.status(400).json({ message: "题号、题型或来源版本无效" });
          return;
        }
        const result = await getMysqlDb().run(
          `DELETE FROM exam_question_sources
            WHERE exam_id = ? AND question_number = ? AND score_type = ? AND question_id = ? AND source_version = ?`,
          examId, questionNumber, scoreType, questionId, expectedVersion,
        );
        if (result.changes === 0) {
          res.status(409).json({ code: "SOURCE_VERSION_CHANGED", message: "原题位置已变化，请刷新后重试" });
          return;
        }
        res.json({ ok: true });
      },
    ),
  );

  return router;
}
