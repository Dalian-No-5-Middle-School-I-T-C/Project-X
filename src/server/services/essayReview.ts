import { accessSync, constants } from "node:fs";
import type { DbAdapter } from "../db";
import { detectDialect } from "../db/mysql";
import { CardRepository } from "../repositories/CardRepository";
import { buildLayout } from "../../shared/layout";
import type { ReviewImage } from "../../shared/types";
import type { ScanBatchPage } from "../../shared/scanPages";

/** Historical releases stored one review row per physical essay panel. Keep the latest
 * existing review (or outstanding claim) as the unit's state and leave the original rows intact. */
export function reviewUnitPredicate(alias: string): string {
  // 原生切图既可能用数字也可能用字符串。只有整张图的题号都明确为零分才跳过，
  // 无卡面定义的历史切图还要走 question_scores 兜底。
  const numbers = detectDialect() === "mariadb"
    ? `JSON_TABLE(${alias}.question_numbers, '$[*]' COLUMNS (value DOUBLE PATH '$'))`
    : `json_each(${alias}.question_numbers)`;
  return `((NOT EXISTS (
    SELECT 1 FROM subjective_questions z WHERE z.block_id=${alias}.block_id AND z.score=0
  ) OR EXISTS (
    SELECT 1 FROM ${numbers} n LEFT JOIN subjective_questions sq
      ON sq.block_id=${alias}.block_id AND sq.number=n.value
    WHERE sq.score IS NULL OR sq.score<>0
  )) AND (NOT EXISTS (
    SELECT 1 FROM subjective_blocks eb WHERE eb.card_id=${alias}.card_id
      AND eb.id=${alias}.block_id AND eb.block_kind='essay'
  ) OR ${alias}.id=(
    SELECT peer.id FROM answer_block_crops peer WHERE peer.exam_id=${alias}.exam_id
      AND peer.student_id=${alias}.student_id AND peer.card_id=${alias}.card_id AND peer.block_id=${alias}.block_id
    ORDER BY CASE WHEN peer.source_type='twain_scan_record' THEN 0 ELSE 1 END,
      (SELECT r.batch_id FROM scan_records r WHERE peer.source_type='scan_record' AND r.id=peer.source_record_id) DESC,
      (peer.reviewed_at IS NULL), peer.reviewed_at DESC, COALESCE(peer.review_round,0) DESC,
      (peer.claimed_by IS NULL), peer.page_number, peer.segment_index, peer.id LIMIT 1
  )))`;
}

// 填空块可把全部分数记在首空。跨页后续图随有分值的切图展示，共用原卷归属核验。
function multiPartBlock(alias: string): string {
  return `(${alias}.block_kind='essay' OR (${alias}.block_kind='fill_blank' AND EXISTS (
    SELECT 1 FROM subjective_questions z WHERE z.block_id=${alias}.id AND z.score=0
  )))`;
}

// The scanner and correction writers take this exam lock before replacing an answer.
export async function lockEssayReview(db: DbAdapter, examId: number, blockId: string): Promise<void> {
  await db.run(`UPDATE exams SET id=id WHERE id=? AND EXISTS (
    SELECT 1 FROM subjective_blocks b WHERE b.card_id=exams.card_id AND b.id=? AND ${multiPartBlock("b")}
  )`, examId, blockId);
}

/** 仲裁入口只有切图 ID，先按同样的题块条件加考试锁，再读取切图快照。 */
export async function lockReviewByCrop(db: DbAdapter, cropId: string): Promise<void> {
  await db.run(`UPDATE exams SET id=id WHERE id=(
    SELECT a.exam_id FROM answer_block_crops a JOIN subjective_blocks b
    ON b.card_id=a.card_id AND b.id=a.block_id AND ${multiPartBlock("b")} WHERE a.id=?
  )`, cropId);
}

type Part = {
  block_kind: string; id: string; card_id: string; student_id: number; block_id: string;
  page_number: number; segment_index: number; source_type: string; source_record_id: string;
  width_px: number; height_px: number; image_path: string; batch_id: number | null; question_numbers: string | Array<number | string>;
  status: string; review_round: number; claimed_by: number | null; is_unit: number;
};

type Essay = {
  unit: Part;
  hasDisputedUnit: boolean;
  pendingReviewers: ReadonlySet<number>;
  images: ReviewImage[];
  files: string[];
  issue?: string;
};

function arrayValue<T>(raw: string | T[]): T[] {
  try {
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export async function loadEssayReviews(db: DbAdapter, examId: number, blockId?: string, studentId?: number): Promise<Map<string, Essay>> {
  const rows = await db.all<Part>(`SELECT eb.block_kind,a.id,a.card_id,a.student_id,a.block_id,a.page_number,
    a.segment_index,a.source_type,a.source_record_id,a.width_px,a.height_px,a.image_path,a.question_numbers,
    a.status,a.review_round,a.claimed_by,b.id AS batch_id,${reviewUnitPredicate("a")} AS is_unit
    FROM answer_block_crops a JOIN subjective_blocks eb ON eb.card_id=a.card_id AND eb.id=a.block_id AND ${multiPartBlock("eb")}
    LEFT JOIN scan_records r ON a.source_type='scan_record' AND r.id=a.source_record_id AND r.student_id=a.student_id
    LEFT JOIN scan_batches b ON b.id=r.batch_id AND b.exam_id=a.exam_id
    WHERE a.exam_id=? AND a.student_id IS NOT NULL${blockId ? " AND a.block_id=?" : ""}${studentId != null ? " AND a.student_id=?" : ""}
    ORDER BY a.page_number,a.segment_index,a.id`, examId, ...(blockId ? [blockId] : []), ...(studentId != null ? [studentId] : []));
  const byCrop = new Map<string, Essay>();
  if (!rows.length) return byCrop;

  const expected = new Map<string, Array<{ page: number; segment: number; questions: string[]; scored: boolean }>>();
  for (const cardId of new Set(rows.map(r => r.card_id))) {
    const card = await new CardRepository(db).findById(cardId);
    if (!card) continue;
    for (const page of buildLayout(card).pages) {
      const crops = page.blocks.filter(b => b.type === "objective" ? b.items.length : b.questions.length);
      crops.forEach((block, i) => {
        if (block.type !== "subjective") return;
        const key = JSON.stringify([cardId, block.blockId]);
        const pieces = expected.get(key) ?? [];
        pieces.push({ page: page.pageNumber, segment: i + 1, questions: block.questions.map(q => String(q.questionNumber)).sort(),
          scored: block.questions.some(q => q.score > 0) });
        expected.set(key, pieces);
      });
    }
  }

  const groups = new Map<string, Part[]>();
  for (const row of rows) {
    const key = JSON.stringify([row.student_id, row.card_id, row.block_id]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  // Imported regrades keep the previous scans. The correction editor also uses the
  // student's latest completed batch when no saved scanner receipt owns the answer.
  const currentBatch = new Map<number, number>();
  if (rows.some(p => p.source_type === "scan_record")) {
    const batches = await db.all<{ student_id: number; batch_id: number }>(
      `SELECT r.student_id, MAX(r.batch_id) AS batch_id FROM scan_records r
       JOIN scan_batches b ON b.id=r.batch_id WHERE b.exam_id=? AND b.status IN ('done','partial')
       ${studentId != null ? "AND r.student_id=?" : ""} GROUP BY r.student_id`,
      examId, ...(studentId != null ? [studentId] : []));
    for (const b of batches) currentBatch.set(b.student_id, b.batch_id);
  }
  // Crop ownership is bound to the student's database id when the scan is saved.
  // The receipt keeps the physical page ids even if that student's number changes or is reused.
  const pageOwners = new Map<string, { receipt: number; layoutPage: number } | null>();
  const neededRecords = new Set<string>();
  for (const group of groups.values()) {
    const scans = group.filter(p => p.source_type === "twain_scan_record");
    if (new Set(scans.map(p => p.page_number)).size > 1) {
      for (const p of scans) neededRecords.add(p.source_record_id);
    }
  }
  if (neededRecords.size) {
    const saved = await db.all<{ pages_json: string }>(
      "SELECT pages_json FROM scanner_submissions WHERE exam_id=? AND state='saved'", examId);
    for (const [receipt, row] of saved.entries()) {
      const pages = arrayValue<ScanBatchPage>(row.pages_json);
      if (pages.some(p => !p?.layoutPage || !p.recordId)
        || new Set(pages.map(p => p.layoutPage)).size !== pages.length) continue;
      for (const p of pages) {
        if (neededRecords.has(p.recordId)) {
          pageOwners.set(p.recordId, pageOwners.has(p.recordId) ? null : { receipt, layoutPage: p.layoutPage });
        }
      }
    }
  }

  for (const history of groups.values()) {
    const units = history.filter(p => Number(p.is_unit) === 1);
    if (!units.length) continue;
    const unit = units.find(p => p.source_type === "twain_scan_record") ?? units.find(p => p.batch_id === currentBatch.get(p.student_id)) ?? units[0];
    const blank = unit.block_kind === "fill_blank";
    const layout = expected.get(JSON.stringify([unit.card_id, unit.block_id]));
    if (blank && (!layout?.some(slot => !slot.scored) || layout.length === 1)) continue;
    const group = history.filter(p => p.source_type === unit.source_type &&
      (p.source_type !== "scan_record" || p.batch_id === unit.batch_id));
    const complete = layout?.length === group.length && group.every((part, i) => {
      const slot = layout[i];
      const questions = arrayValue(part.question_numbers).map(String).sort();
      return part.page_number === slot.page && part.segment_index === slot.segment && questions.length === slot.questions.length
        && questions.every((n, j) => n === slot.questions[j]) && part.source_type === unit.source_type;
    });
    const byPage = new Map(group.map(p => [p.page_number, p.source_record_id]));
    const samePages = group.every(p => byPage.get(p.page_number) === p.source_record_id)
      && new Set(byPage.values()).size === byPage.size;
    const receipt = pageOwners.get(unit.source_record_id)?.receipt;
    const sameAnswer = samePages && (unit.source_type === "scan_record"
      ? unit.batch_id != null && unit.batch_id === currentBatch.get(unit.student_id)
      : byPage.size === 1 || (receipt != null && group.every(part => {
          const owner = pageOwners.get(part.source_record_id);
          return owner?.receipt === receipt && owner.layoutPage === part.page_number;
        })));
    const essay: Essay = {
      unit,
      // 同一组的多个计分切图独立投票，任意一个进入争议都需要核对这组完整作答。
      hasDisputedUnit: group.some(part => Number(part.is_unit) === 1 && part.status === "disputed"),
      pendingReviewers: new Set(group.flatMap(part =>
        blank && Number(part.is_unit) === 1 && part.status === "pending" && part.claimed_by != null
          ? [Number(part.claimed_by)] : [])),
      files: group.map(p => p.image_path),
      images: group.map(p => ({
        ...(blank ? { label: "填空题" } : {}), id: p.id, pageNumber: p.page_number, segmentIndex: p.segment_index, widthPx: p.width_px, heightPx: p.height_px,
        imageUrl: `/api/answer-block-crops/${encodeURIComponent(p.id)}/image`,
      })),
      ...(!complete || !sameAnswer ? { issue: `${blank ? "填空题" : "作文"}切图缺失、重复或原卷归属不一致，请核对扫描记录后重新领取` } : {}),
    };
    for (const part of history) byCrop.set(part.id, essay);
    if (blank) {
      for (const scored of units) if (group.includes(scored)) byCrop.set(scored.id, { ...essay, unit: scored });
    }
  }
  return byCrop;
}

export function essayReviewIssue(group: Essay | undefined, cropId: string): string | undefined {
  if (group && group.unit.id !== cropId) return group.unit.block_kind === "fill_blank" ? "该切图不能单独领取，请领取整份填空题" : "该切图属于同一篇作文，请从试卷池领取整篇作文";
  if (!group || group.issue) return group?.issue;
  try {
    for (const file of group.files) accessSync(file, constants.R_OK);
  } catch {
    return `${group.unit.block_kind === "fill_blank" ? "填空题" : "作文"}切图文件缺失，请恢复原图后再阅卷`;
  }
}
