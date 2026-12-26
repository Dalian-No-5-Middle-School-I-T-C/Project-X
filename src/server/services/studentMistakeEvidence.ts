import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import sharp from "sharp";
import type { DbAdapter } from "../db";
import { getMysqlDb } from "../db";
import { getStudentMistake, type StudentMistakeDetail } from "./studentMistakes";
import { cropQuestionNumbers, getAnswerBlockCropFile, listAnswerBlockCropsForStudent } from "./AnswerBlockCropService";
import { listExamPaperPages, resolvePaperPageFile } from "./ExamPaperViewService";
import { savedReceiptOwnerOfPage } from "./scannerSubmissions";

export type SourceSegment = {
  kind: "text" | "region";
  pageIndex: number | null;
  text?: string;
  rect?: { x: number; y: number; width: number; height: number };
};
type SourceRow = {
  card_id: string;
  card_revision: number | string;
  paper_version: string;
  segments_json: string | SourceSegment[];
  source_version: number | string;
};
export class MistakeEvidenceError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = "MistakeEvidenceError";
  }
}
export const mistakeAiEnabled = () => process.env.PROJECTX_MISTAKES !== "0" && process.env.PROJECTX_MISTAKE_AI === "1";
export const shareMistakeAnswers = () => process.env.PROJECTX_MISTAKE_SHARE_ANSWERS === "1";
export const MAX_MISTAKE_IMAGE_BYTES = 2 * 1024 * 1024;
export const hashMistakeEvidence = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** File identity is part of teacher confirmation, including replacement at the same page index. */
export async function getQuestionPaperVersion(cardId: string, db: DbAdapter = getMysqlDb()): Promise<string> {
  const rows = await db.all("SELECT * FROM original_paper_pages WHERE card_id = ? ORDER BY page_index", cardId);
  const pages = await listExamPaperPages(cardId, db);
  const digests = [];
  for (const page of pages) {
    const resolved = resolvePaperPageFile(cardId, page.pageIndex);
    if (!resolved) continue;
    const hash = createHash("sha256");
    try {
      for await (const chunk of createReadStream(resolved.filePath)) hash.update(chunk);
      digests.push([page.pageIndex, resolved.filename, hash.digest("hex")]);
    } catch {
      digests.push([page.pageIndex, "unavailable"]);
    }
  }
  return hashMistakeEvidence([rows, digests]);
}
function parseSegments(value: SourceRow["segments_json"]): SourceSegment[] {
  try {
    const result: unknown = typeof value === "string" ? JSON.parse(value) : value;
    if (!Array.isArray(result) || !result.length || result.length > 20) return [];
    return result as SourceSegment[];
  } catch { return []; }
}
function parseSelectedOptions(value: string | null): string[] | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length <= 30 && parsed.every(option => typeof option === "string" && option.length <= 100)
      ? parsed : null;
  } catch { return null; }
}
export interface MistakeEvidence {
  item: StudentMistakeDetail;
  version: string;
  sourceText: string;
  segments: SourceSegment[];
  publishedAnswer: string | null;
  selectedOptions: string[] | null;
  questionType: "single" | "multiple" | "fill" | "subjective" | "other";
  questionImage: Buffer | null;
  answerImage: Buffer | null;
}

async function questionRegionImage(cardId: string, segments: SourceSegment[]): Promise<Buffer | null> {
  const regions = segments.filter(segment => segment.kind === "region");
  if (!regions.length) return null;
  const crops: Buffer[] = [];
  try {
    for (const region of regions) {
      const rect = region.rect;
      if (!rect || !Number.isSafeInteger(region.pageIndex) || region.pageIndex! < 1 ||
        ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
        rect.x < 0 || rect.y < 0 || rect.width <= 0 || rect.height <= 0 || rect.x + rect.width > 1 || rect.y + rect.height > 1) return null;
      const page = resolvePaperPageFile(cardId, region.pageIndex!);
      if (!page?.isImage) return null;
      const metadata = await sharp(page.filePath, { limitInputPixels: 40_000_000 }).metadata();
      const width = Number(metadata.width), height = Number(metadata.height);
      if (!width || !height) return null;
      const left = Math.min(width - 1, Math.floor(rect.x * width));
      const top = Math.min(height - 1, Math.floor(rect.y * height));
      crops.push(await sharp(page.filePath, { limitInputPixels: 40_000_000 })
        .extract({ left, top, width: Math.max(1, Math.min(width - left, Math.ceil(rect.width * width))), height: Math.max(1, Math.min(height - top, Math.ceil(rect.height * height))) })
        .resize({ width: 1400, height: 1800, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer());
    }
    if (crops.length === 1) return crops[0].length <= MAX_MISTAKE_IMAGE_BYTES ? crops[0] : null;
    const parts = await Promise.all(crops.map(async input => ({ input, ...await sharp(input).metadata() })));
    const width = Math.max(...parts.map(part => Number(part.width)));
    const height = parts.reduce((sum, part) => sum + Number(part.height), 0);
    if (width * height > 24_000_000) return null;
    let top = 0;
    const composite = parts.map(part => { const result = { input: part.input, left: 0, top }; top += Number(part.height); return result; });
    const result = await sharp({ create: { width, height, channels: 3, background: "white" } })
      .composite(composite).jpeg({ quality: 76 }).toBuffer();
    return result.length <= MAX_MISTAKE_IMAGE_BYTES ? result : null;
  } catch { return null; }
}

async function exactAnswerImage(item: StudentMistakeDetail, studentId: number, db: DbAdapter): Promise<Buffer | null> {
  if (!shareMistakeAnswers() || item.scoreType !== "subjective" || !item.blockId) return null;
  const crops = (await listAnswerBlockCropsForStudent(item.examId, studentId, db)).filter(crop =>
    crop.cardId === item.cardId && crop.blockId === item.blockId && crop.blockType !== "objective" &&
    cropQuestionNumbers(crop.questionNumbers).length === 1 && cropQuestionNumbers(crop.questionNumbers)[0] === item.questionNumber);
  // Never choose one of several overlapping submissions or multi-question images.
  if (crops.length !== 1 || crops[0].status !== "reviewed") return null;
  const crop = crops[0];
  const provenance = await db.get<{ source_type: string; source_record_id: string; correction_revision: number | string | null }>(
    "SELECT source_type, source_record_id, correction_revision FROM answer_block_crops WHERE id = ?", crop.id);
  if (!provenance) return null;
  const snapshot = await db.get<{ revision: number | string }>("SELECT revision FROM scan_correction_pages WHERE source_type = ? AND source_id = ?", provenance.source_type, provenance.source_record_id);
  if (snapshot && (provenance.correction_revision === null || Number(snapshot.revision) !== Number(provenance.correction_revision))) return null;
  if (provenance.source_type === "twain_scan_record") {
    const record = await db.get<{ session_id: string; card_id: string }>("SELECT session_id, card_id FROM twain_scan_records WHERE id = ?", provenance.source_record_id);
    if (!record || record.card_id !== item.cardId) return null;
    const owner = await savedReceiptOwnerOfPage(record.session_id, provenance.source_record_id, false, db);
    if (!owner || owner.exam_id !== item.examId) return null;
    // The crop's persisted database identity supplies the person. A reused number is never sufficient.
    const duplicate = await db.get<{ n: number | string }>("SELECT COUNT(*) AS n FROM answer_block_crops WHERE source_type = ? AND source_record_id = ? AND (student_id <> ? OR exam_id <> ?)", provenance.source_type, provenance.source_record_id, studentId, item.examId);
    if (Number(duplicate?.n ?? 0)) return null;
  } else if (provenance.source_type === "scan_record") {
    const record = await db.get<{ student_id: number; batch_id: number; exam_id: number }>("SELECT r.student_id, r.batch_id, b.exam_id FROM scan_records r JOIN scan_batches b ON b.id = r.batch_id WHERE r.id = ?", provenance.source_record_id);
    const latest = await db.get<{ batch_id: number | string | null }>("SELECT MAX(r.batch_id) AS batch_id FROM scan_records r JOIN scan_batches b ON b.id = r.batch_id WHERE r.student_id = ? AND b.exam_id = ? AND b.status IN ('done', 'partial')", studentId, item.examId);
    if (!record || Number(record.student_id) !== studentId || Number(record.exam_id) !== item.examId || Number(record.batch_id) !== Number(latest?.batch_id)) return null;
  } else return null;
  try {
    const file = await getAnswerBlockCropFile(crops[0].id, db);
    if (!file) return null;
    const bytes = await sharp(file, { limitInputPixels: 40_000_000 })
      .resize({ width: 1400, height: 1800, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 78 }).toBuffer();
    return bytes.length <= MAX_MISTAKE_IMAGE_BYTES ? bytes : null;
  } catch { return null; }
}

/** Re-read both facts and material permissions every time, including before a cached result is served. */
async function readMistakeEvidence(studentId: number, itemKey: string, db: DbAdapter): Promise<MistakeEvidence> {
  const item = await getStudentMistake(db, studentId, itemKey);
  if (!item) throw new MistakeEvidenceError(404, "MISTAKE_UNAVAILABLE", "未找到当前有效的错题记录");
  const exam = await db.get<{ card_id: string | null; card_revision: number | string | null; show_original_paper: number; answer_key_mode: string; score_published: number }>(
    `SELECT e.card_id, e.show_original_paper, e.answer_key_mode, e.score_published, ac.revision AS card_revision
     FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id WHERE e.id = ?`, item.examId);
  if (!exam || exam.score_published !== 1 || exam.show_original_paper !== 1 || !item.cardId || exam.card_id !== item.cardId)
    throw new MistakeEvidenceError(409, "PAPER_NOT_OPEN", "本场原卷尚未向学生开放，可继续复习和记录自评");
  const source = await db.get<SourceRow>(
    `SELECT card_id, card_revision, paper_version, segments_json, source_version FROM exam_question_sources
     WHERE exam_id = ? AND question_number = ? AND score_type = ? AND question_id = ?`,
    item.examId, item.questionNumber, item.scoreType, item.questionId ?? "");
  if (!source || source.card_id !== item.cardId || Number(source.card_revision) !== Number(exam.card_revision ?? 0))
    throw new MistakeEvidenceError(409, "QUESTION_SOURCE_UNCONFIRMED", "教师尚未确认本题当前原卷位置");
  const paperVersion = await getQuestionPaperVersion(item.cardId, db);
  if (!source.paper_version || source.paper_version !== paperVersion)
    throw new MistakeEvidenceError(409, "QUESTION_SOURCE_STALE", "原卷材料已变化，请教师重新确认本题来源");
  const segments = parseSegments(source.segments_json);
  if (!segments.length) throw new MistakeEvidenceError(409, "QUESTION_SOURCE_EMPTY", "本题尚无可用的已确认材料");
  const pages = new Set((await listExamPaperPages(item.cardId, db)).map(page => page.pageIndex));
  if (segments.some(segment => segment.pageIndex !== null && !pages.has(segment.pageIndex)))
    throw new MistakeEvidenceError(409, "QUESTION_SOURCE_STALE", "原卷页已变化，请教师重新确认本题来源");
  const sourceText = segments.filter(segment => segment.kind === "text" && typeof segment.text === "string").map(segment => segment.text!.trim()).filter(Boolean).join("\n");
  if (sourceText.length > 12_000) throw new MistakeEvidenceError(409, "QUESTION_SOURCE_TOO_LARGE", "本题材料超过讲解上限，请教师精简必要内容");
  const questionImage = await questionRegionImage(item.cardId, segments);
  if (segments.some(segment => segment.kind === "region") && !questionImage)
    throw new MistakeEvidenceError(409, "QUESTION_SOURCE_UNREADABLE", "已确认题目图片无法读取，请教师重新核对或补充完整文字");
  if (!sourceText && !questionImage) throw new MistakeEvidenceError(409, "QUESTION_SOURCE_EMPTY", "本题没有可读取的原题材料");
  let publishedAnswer: string | null = null;
  if (exam.answer_key_mode === "text") {
    const identities = await db.all<{ score_type: string; question_id: string | null }>(
      "SELECT DISTINCT score_type, question_id FROM question_scores WHERE exam_id = ? AND question_number = ?", item.examId, item.questionNumber);
    if (identities.length === 1) {
      const answer = await db.get<{ answer_text: string }>("SELECT answer_text FROM exam_answer_keys WHERE exam_id = ? AND question_number = ?", item.examId, item.questionNumber);
      const text = answer?.answer_text?.trim();
      if (text && text.length <= 8000) publishedAnswer = text;
    }
  }
  const selectedOptions = item.scoreType === "objective" ? parseSelectedOptions(item.selectedOptions) : null;
  // One image is allowed by the Python contract. Keep all required question imagery intact.
  const answerImage = !questionImage && sourceText ? await exactAnswerImage(item, studentId, db) : null;
  let questionType: MistakeEvidence["questionType"] = item.scoreType === "subjective" ? "subjective" : "other";
  if (item.scoreType === "objective" && item.blockId) {
    const block = await db.get<{ mode: string }>("SELECT mode FROM objective_blocks WHERE card_id = ? AND id = ?", item.cardId, item.blockId);
    if (block?.mode === "single" || block?.mode === "multiple") questionType = block.mode;
  }
  const version = hashMistakeEvidence([item.version, Number(source.source_version), source.segments_json, paperVersion, publishedAnswer,
    selectedOptions, questionType, questionImage?.toString("base64"), answerImage?.toString("base64"), shareMistakeAnswers()]);
  const refreshed = await getStudentMistake(db, studentId, itemKey);
  const currentExam = await db.get<{ card_id: string; show_original_paper: number; answer_key_mode: string }>("SELECT card_id, show_original_paper, answer_key_mode FROM exams WHERE id = ?", item.examId);
  const currentSource = await db.get<SourceRow>("SELECT card_id, card_revision, paper_version, segments_json, source_version FROM exam_question_sources WHERE exam_id = ? AND question_number = ? AND score_type = ? AND question_id = ?", item.examId, item.questionNumber, item.scoreType, item.questionId ?? "");
  if (!refreshed || refreshed.version !== item.version || !currentExam || currentExam.card_id !== item.cardId || currentExam.show_original_paper !== 1 || currentExam.answer_key_mode !== exam.answer_key_mode ||
    !currentSource || hashMistakeEvidence(currentSource) !== hashMistakeEvidence(source) || await getQuestionPaperVersion(item.cardId, db) !== paperVersion)
    throw new MistakeEvidenceError(409, "EXPLANATION_STALE", "成绩或材料已变化，请刷新本题后重试");
  return { item, version, sourceText, segments, publishedAnswer, selectedOptions, questionType, questionImage, answerImage };
}

/** SQLite shares one connection. Wait for unrelated writes and retry pure reads without retrying a model call. */
export async function loadMistakeEvidence(studentId: number, itemKey: string, db: DbAdapter = getMysqlDb()): Promise<MistakeEvidence> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    while (db.hasOpenTransaction?.() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    if (Date.now() >= deadline) break;
    try {
      const result = await readMistakeEvidence(studentId, itemKey, db);
      if (!db.hasOpenTransaction?.()) return result;
    } catch (error) {
      if (!db.hasOpenTransaction?.()) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new MistakeEvidenceError(409, "EVIDENCE_BUSY", "成绩正在保存，请稍后刷新本题");
}
