import { createHash } from "node:crypto";
import type { DbAdapter } from "../db";
import { buildUpsertSQL } from "../db";
import { reviewUnitPredicate } from "./essayReview";
import { cropQuestionNumbers } from "./AnswerBlockCropService";
import { databaseTimestamp } from "../db/timestamp";

export type MistakeProgressStatus = "review" | "corrected" | "mastered";
export type StudentMistakeStatus = "confirmed" | "pending";

export interface StudentMistakeListItem {
  itemKey: string | null;
  version: string | null;
  examId: number;
  examName: string;
  subject: string | null;
  examDate: string;
  cardId: string | null;
  questionId: string | null;
  blockId: string | null;
  scoreType: string;
  questionNumber: number;
  score: number;
  maxScore: number;
  lostPoints: number;
  status: StudentMistakeStatus;
  progress: MistakeProgressStatus;
  paperVisible: boolean;
  knowledgePoints: string[];
}

export interface StudentMistakeDetail {
  itemKey: string;
  version: string;
  examId: number;
  examName: string;
  subject: string | null;
  examDate: string;
  cardId: string | null;
  questionId: string | null;
  blockId: string | null;
  scoreType: string;
  questionNumber: number;
  score: number;
  maxScore: number;
  selectedOptions: string | null;
  progress: MistakeProgressStatus;
  paperVisible: boolean;
  knowledgePoints: string[];
}

export interface StudentMistakeListFilters {
  examId?: number;
  subject?: string;
  scoreType?: "objective" | "subjective";
  knowledgePoint?: string;
  status?: "all" | "review" | "corrected" | "mastered" | "pending";
}

export interface StudentMistakeListResult {
  items: StudentMistakeListItem[];
  availableKnowledgePoints: string[];
  examsWithoutQuestionDetails: Array<{
    examId: number;
    examName: string;
    subject: string | null;
    examDate: string;
  }>;
  summary: {
    confirmedCount: number;
    pendingCount: number;
    reviewCount: number;
    correctedCount: number;
    masteredCount: number;
    lostPoints: number;
  };
  total: number;
}

type ScoreRow = {
  exam_id: number;
  exam_name: string | null;
  subject: string | null;
  exam_date: string | Date | null;
  card_id: string | null;
  card_revision: number | null;
  answer_key_mode: string | null;
  show_original_paper: number | null;
  published_answer: string | null;
  question_number: number | string | null;
  question_id: string | null;
  block_id: string | null;
  score_type: string | null;
  score: number | string | null;
  max_score: number | string | null;
  selected_options: string | null;
  source_version: number | string | null;
  source_paper_version: string | null;
  current_paper_version?: string;
};

type ReviewCropRow = {
  exam_id: number;
  block_id: string;
  block_type: string;
  question_numbers: string | Array<number | string>;
  status: string | null;
};

type ProgressRow = {
  item_key: string;
  version: string;
  status: string;
};

type PreparedMistake = {
  item: StudentMistakeListItem;
  selectedOptions: string | null;
};

const PENDING_REVIEW_STATUSES = new Set(["ready", "pending", "disputed"]);
const PROGRESS_STATUSES = new Set<MistakeProgressStatus>(["review", "corrected", "mastered"]);

function normalizeDate(value: string | Date | null): string {
  if (!value) return "";
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

function isPublishedPaperAvailable(row: ScoreRow): boolean {
  return row.show_original_paper === 1 || row.answer_key_mode === "file";
}

function itemIdentity(studentId: number, row: ScoreRow, questionNumber: number, scoreType: string): string {
  return createHash("sha256")
    .update([
      studentId,
      row.exam_id,
      scoreType,
      questionNumber,
      row.question_id ?? "",
      row.block_id ?? "",
    ].join("\u0000"))
    .digest("hex");
}

function itemVersion(row: ScoreRow, questionNumber: number, scoreType: string, score: number, maxScore: number): string {
  return createHash("sha256")
    .update(JSON.stringify([
      row.exam_id,
      row.card_id,
      row.card_revision,
      scoreType,
      questionNumber,
      row.question_id,
      row.block_id,
      score,
      maxScore,
      row.selected_options,
      row.answer_key_mode,
      row.show_original_paper,
      row.published_answer,
      row.source_version,
      row.source_paper_version,
      row.current_paper_version,
    ]))
    .digest("hex");
}

function cropMatchesQuestion(crop: ReviewCropRow, examId: number, blockId: string | null, scoreType: string, questionNumber: number): boolean {
  if (Number(crop.exam_id) !== examId) return false;
  const cropType = crop.block_type === "objective" ? "objective" : "subjective";
  if (cropType !== scoreType) return false;
  if (blockId && crop.block_id && blockId !== crop.block_id) return false;
  return cropQuestionNumbers(crop.question_numbers).some((number) => number === questionNumber);
}

async function loadPreparedMistakes(db: DbAdapter, studentId: number): Promise<PreparedMistake[]> {
  const rows = await db.all<ScoreRow>(
    `SELECT
       qs.exam_id,
       e.name AS exam_name,
       e.subject,
       COALESCE(e.start_time, e.end_time, e.created_at, ac.exam_date) AS exam_date,
       e.card_id,
       ac.revision AS card_revision,
       e.answer_key_mode,
       e.show_original_paper,
       eak.answer_text AS published_answer,
       qs.question_number,
       qs.question_id,
       qs.block_id,
       qs.score_type,
       qs.score,
       qs.max_score,
       qs.selected_options,
       eqs.source_version,
       eqs.paper_version AS source_paper_version
     FROM question_scores qs
     JOIN student_scores ss ON ss.exam_id = qs.exam_id AND ss.student_id = qs.student_id
     JOIN exams e ON e.id = qs.exam_id
     LEFT JOIN answer_cards ac ON ac.id = e.card_id
     LEFT JOIN exam_answer_keys eak
       ON eak.exam_id = qs.exam_id AND eak.question_number = qs.question_number
     LEFT JOIN exam_question_sources eqs ON eqs.exam_id = qs.exam_id
       AND eqs.question_number = qs.question_number AND eqs.score_type = qs.score_type
       AND eqs.question_id = COALESCE(qs.question_id, '')
     WHERE qs.student_id = ?
       AND e.score_published = 1
       AND NOT EXISTS (
         SELECT 1 FROM exam_archives ea
         WHERE ea.exam_id = e.id AND ea.is_deleted = 1
       )
     ORDER BY COALESCE(e.start_time, e.end_time, e.created_at) DESC, e.id DESC,
       qs.question_number ASC, qs.score_type ASC`,
    studentId,
  );

  if (rows.length === 0) return [];

  // These annotations belong to the current card and question number. They are
  // revision aids, and do not establish an exam-specific question identity.
  // Keep them behind the original-paper gate because teachers may enter
  // question material in an annotation.
  const visibleCardIds = [...new Set(rows.filter(row => row.show_original_paper === 1 && row.card_id).map(row => row.card_id!))];
  const knowledgeByQuestion = new Map<string, string[]>();
  if (visibleCardIds.length > 0) {
    const knowledgeRows = await db.all<{ card_id: string; question_number: number | string; point_text: string }>(
      `SELECT card_id, question_number, point_text FROM knowledge_points
       WHERE card_id IN (${visibleCardIds.map(() => "?").join(", ")})
       ORDER BY card_id, question_number, sort_order, id`,
      ...visibleCardIds,
    );
    for (const point of knowledgeRows) {
      const key = JSON.stringify([point.card_id, Number(point.question_number)]);
      const points = knowledgeByQuestion.get(key) ?? [];
      if (!points.includes(point.point_text)) points.push(point.point_text);
      knowledgeByQuestion.set(key, points);
    }
  }
  const sourceCardIds = [...new Set(rows.filter(row => row.source_version !== null && row.card_id).map(row => row.card_id!))];
  const currentPaperVersions = new Map<string, string>();
  if (sourceCardIds.length > 0) {
    const { getQuestionPaperVersion } = await import("./studentMistakeEvidence");
    for (const cardId of sourceCardIds) currentPaperVersions.set(cardId, await getQuestionPaperVersion(cardId, db));
  }
  const examIds = [...new Set(rows.map((row) => Number(row.exam_id)))];
  const placeholders = examIds.map(() => "?").join(", ");
  const crops = await db.all<ReviewCropRow>(
    `SELECT abc.exam_id, abc.block_id, abc.block_type, abc.question_numbers, abc.status
     FROM answer_block_crops abc
     JOIN exams e ON e.id = abc.exam_id
     WHERE abc.student_id = ?
       AND e.review_enabled = 1
       AND e.score_published = 1
       AND abc.card_id = e.card_id
       AND abc.exam_id IN (${placeholders})
       AND ${reviewUnitPredicate("abc")}
       AND (
         abc.source_type <> 'scan_record'
         OR NOT EXISTS (
           SELECT 1 FROM scan_records current_record
           JOIN scan_batches current_batch ON current_batch.id = current_record.batch_id
           WHERE current_record.student_id = abc.student_id AND current_batch.exam_id = abc.exam_id
             AND current_batch.status IN ('done', 'partial')
         )
         OR EXISTS (
           SELECT 1 FROM scan_records source_record
           WHERE source_record.id = abc.source_record_id AND source_record.student_id = abc.student_id
             AND source_record.batch_id = (
               SELECT MAX(current_record.batch_id) FROM scan_records current_record
               JOIN scan_batches current_batch ON current_batch.id = current_record.batch_id
               WHERE current_record.student_id = abc.student_id AND current_batch.exam_id = abc.exam_id
                 AND current_batch.status IN ('done', 'partial')
             )
         )
       )
       AND NOT EXISTS (
         SELECT 1 FROM exam_archives ea
         WHERE ea.exam_id = e.id AND ea.is_deleted = 1
       )`,
    studentId,
    ...examIds,
  );
  const progressRows = await db.all<ProgressRow>(
    "SELECT item_key, version, status FROM student_mistake_progress WHERE student_id = ?",
    studentId,
  );
  const progressByKey = new Map(progressRows.map((row) => [row.item_key, row]));
  const prepared: PreparedMistake[] = [];

  for (const row of rows) {
    if ([row.question_number, row.score, row.max_score].some(value => value === null || value === undefined || (typeof value === "string" && !value.trim()))) continue;
    row.current_paper_version = row.card_id ? currentPaperVersions.get(row.card_id) : undefined;
    const questionNumber = Number(row.question_number);
    const score = Number(row.score);
    const maxScore = Number(row.max_score);
    if (!Number.isFinite(questionNumber) || questionNumber <= 0 || !Number.isFinite(score) || !Number.isFinite(maxScore)
      || maxScore <= 0 || score < 0 || score > maxScore) {
      continue;
    }

    const examId = Number(row.exam_id);
    const scoreType = String(row.score_type ?? "unknown");
    const pending = crops.some((crop) =>
      PENDING_REVIEW_STATUSES.has(crop.status ?? "ready")
      && cropMatchesQuestion(crop, examId, row.block_id, scoreType, questionNumber)
    );
    if (!pending && score >= maxScore) continue;

    const itemKey = itemIdentity(studentId, row, questionNumber, scoreType);
    const version = itemVersion(row, questionNumber, scoreType, score, maxScore);
    const storedProgress = progressByKey.get(itemKey);
    const progress = !pending && storedProgress?.version === version
      && PROGRESS_STATUSES.has(storedProgress.status as MistakeProgressStatus)
      ? storedProgress.status as MistakeProgressStatus
      : "review";

    prepared.push({
      item: {
        itemKey: pending ? null : itemKey,
        version: pending ? null : version,
        examId,
        examName: row.exam_name ?? "未命名考试",
        subject: row.subject,
        examDate: normalizeDate(row.exam_date),
        cardId: row.card_id,
        questionId: row.question_id,
        blockId: row.block_id,
        scoreType,
        questionNumber,
        score,
        maxScore,
        lostPoints: pending ? 0 : Math.round((maxScore - score) * 100) / 100,
        status: pending ? "pending" : "confirmed",
        progress,
        paperVisible: isPublishedPaperAvailable(row),
        knowledgePoints: row.show_original_paper === 1
          ? knowledgeByQuestion.get(JSON.stringify([row.card_id, questionNumber])) ?? []
          : [],
      },
      selectedOptions: row.selected_options,
    });
  }

  return prepared;
}

async function loadExamsWithoutQuestionDetails(db: DbAdapter, studentId: number): Promise<StudentMistakeListResult["examsWithoutQuestionDetails"]> {
  const rows = await db.all<{
    exam_id: number;
    exam_name: string | null;
    subject: string | null;
    exam_date: string | Date | null;
  }>(
    `SELECT e.id AS exam_id, e.name AS exam_name, e.subject,
       COALESCE(e.start_time, e.end_time, e.created_at, ac.exam_date) AS exam_date
     FROM student_scores ss
     JOIN exams e ON e.id = ss.exam_id
     LEFT JOIN answer_cards ac ON ac.id = e.card_id
     WHERE ss.student_id = ?
       AND e.score_published = 1
       AND NOT EXISTS (
         SELECT 1 FROM question_scores qs
         WHERE qs.exam_id = ss.exam_id AND qs.student_id = ss.student_id
       )
       AND NOT EXISTS (
         SELECT 1 FROM exam_archives ea
         WHERE ea.exam_id = e.id AND ea.is_deleted = 1
       )
     ORDER BY COALESCE(e.start_time, e.end_time, e.created_at, ac.exam_date) DESC, e.id DESC`,
    studentId,
  );
  return rows.map((row) => ({
    examId: Number(row.exam_id),
    examName: row.exam_name ?? "未命名考试",
    subject: row.subject,
    examDate: normalizeDate(row.exam_date),
  }));
}

export async function getStudentMistakes(
  db: DbAdapter,
  studentId: number,
  filters: StudentMistakeListFilters = {},
): Promise<StudentMistakeListResult> {
  let prepared = await loadPreparedMistakes(db, studentId);
  let examsWithoutQuestionDetails = await loadExamsWithoutQuestionDetails(db, studentId);
  if (filters.examId != null) prepared = prepared.filter(({ item }) => item.examId === filters.examId);
  if (filters.subject != null) prepared = prepared.filter(({ item }) => item.subject === filters.subject);
  if (filters.scoreType != null) prepared = prepared.filter(({ item }) => item.scoreType === filters.scoreType);
  const availableKnowledgePoints = [...new Set(prepared.flatMap(({ item }) => item.knowledgePoints))].sort();
  if (filters.knowledgePoint != null) {
    prepared = prepared.filter(({ item }) => item.knowledgePoints.includes(filters.knowledgePoint!));
  }
  if (filters.examId != null) {
    examsWithoutQuestionDetails = examsWithoutQuestionDetails.filter((exam) => exam.examId === filters.examId);
  }
  if (filters.subject != null) {
    examsWithoutQuestionDetails = examsWithoutQuestionDetails.filter((exam) => exam.subject === filters.subject);
  }

  const confirmed = prepared.filter(({ item }) => item.status === "confirmed");
  const pending = prepared.filter(({ item }) => item.status === "pending");
  const summary = {
    confirmedCount: confirmed.length,
    pendingCount: pending.length,
    reviewCount: confirmed.filter(({ item }) => item.progress === "review").length,
    correctedCount: confirmed.filter(({ item }) => item.progress === "corrected").length,
    masteredCount: confirmed.filter(({ item }) => item.progress === "mastered").length,
    lostPoints: Math.round(confirmed.reduce((sum, { item }) => sum + item.lostPoints, 0) * 100) / 100,
  };

  const selected = filters.status && filters.status !== "all"
    ? prepared.filter(({ item }) => item.status === "pending" ? filters.status === "pending" : item.progress === filters.status)
    : prepared;
  return {
    items: selected.map(({ item }) => item),
    availableKnowledgePoints,
    examsWithoutQuestionDetails,
    summary,
    total: selected.length,
  };
}

export async function getStudentMistake(
  db: DbAdapter,
  studentId: number,
  itemKey: string,
): Promise<StudentMistakeDetail | null> {
  if (!/^[0-9a-f]{64}$/.test(itemKey)) return null;
  const prepared = await loadPreparedMistakes(db, studentId);
  const match = prepared.find(({ item }) => item.status === "confirmed" && item.itemKey === itemKey);
  if (!match?.item.version || !match.item.itemKey) return null;
  return {
    itemKey: match.item.itemKey,
    version: match.item.version,
    examId: match.item.examId,
    examName: match.item.examName,
    subject: match.item.subject,
    examDate: match.item.examDate,
    cardId: match.item.cardId,
    questionId: match.item.questionId,
    blockId: match.item.blockId,
    scoreType: match.item.scoreType,
    questionNumber: match.item.questionNumber,
    score: match.item.score,
    maxScore: match.item.maxScore,
    selectedOptions: match.selectedOptions,
    progress: match.item.progress,
    paperVisible: match.item.paperVisible,
    knowledgePoints: match.item.knowledgePoints,
  };
}

export async function updateStudentMistakeProgress(
  db: DbAdapter,
  studentId: number,
  itemKey: string,
  version: string,
  status: MistakeProgressStatus,
): Promise<{ kind: "updated"; item: StudentMistakeDetail } | { kind: "missing" } | { kind: "stale" }> {
  if (!PROGRESS_STATUSES.has(status)) return { kind: "missing" };
  return db.transaction(async (tx) => {
    const item = await getStudentMistake(tx, studentId, itemKey);
    if (!item) return { kind: "missing" };
    if (item.version !== version) return { kind: "stale" };
    await tx.run(
      buildUpsertSQL(
        tx.dialect,
        "student_mistake_progress",
        ["student_id", "item_key", "version", "status", "updated_at"],
        ["student_id", "item_key"],
        ["version", "status", "updated_at"],
      ),
      studentId,
      itemKey,
      version,
      status,
      databaseTimestamp(),
    );
    return { kind: "updated", item: { ...item, progress: status } };
  });
}
