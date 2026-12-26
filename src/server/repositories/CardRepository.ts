import { getMysqlDb } from "../db";
import type { DbAdapter } from "../db";
import type { AnswerCard, ObjectiveOptionLayout } from "../../shared/types";
import { normalizeObjectiveQuestions } from "../../shared/grading";
import { DEFAULT_STUDENT_INFO } from "../../shared/defaultCard";
import type { StudentInfoSettings } from "../../shared/types";
import { createDefaultCard, normalizeLayoutVersion } from "../../shared/defaultCard";
import { validateCardScores } from "../../shared/cardScoreValidation";
import { analysisCache } from "../services/analysisCache";

function parseStudentInfo(raw: string | null | undefined, digits: number): StudentInfoSettings {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "null");
  } catch {
    parsed = null;
  }
  // 兼容旧版：student_fields 原存的是字段数组，如 ["姓名","班级"]
  if (Array.isArray(parsed)) {
    const legacyFields = parsed as string[];
    return {
      ...DEFAULT_STUDENT_INFO,
      studentNumberDigits: digits,
      fields: legacyFields as StudentInfoSettings["fields"],
      showName: legacyFields.includes("姓名"),
      showClass: legacyFields.includes("班级"),
      showStudentNumber: legacyFields.includes("学号")
    };
  }
  if (parsed && typeof parsed === "object") {
    return { ...(parsed as StudentInfoSettings), studentNumberDigits: digits };
  }
  return { ...DEFAULT_STUDENT_INFO, studentNumberDigits: digits };
}

export interface CardSummary {
  id: string;
  title: string;
  subject?: string;
  subject_label?: string;
  exam_date?: string | null;
  updated_at: string;
  created_by_name?: string;
  has_original_paper?: boolean;
  original_paper_filename?: string;
}

function normalizeOptionLayout(value: unknown): ObjectiveOptionLayout {
  // 与前端 ObjectiveOptionLayout 联合类型保持一致：历史值仅 horizontal/vertical，新增 vertical-options。
  return value === "vertical" || value === "vertical-options" ? value : "horizontal";
}

/**
 * 题块顺序是整卡级的：客观题和主观题虽然分表存储，`sort_order` 必须在两表之间连续唯一。
 * 新写入按 bodyBlocks 的 JSON 顺序编号；历史行全部为 0（或按类型各自编号）时保留旧的
 * 「先客观后主观」顺序，避免升级后无端重排存量答题卡。
 */
function orderBlocksByCardSequence(entries: Array<{ sortOrder: number; block: any }>): any[] {
  if (entries.length < 2) return entries.map((entry) => entry.block);
  const orders = entries.map((entry) => entry.sortOrder);
  const isCardWideSequence = new Set(orders).size === entries.length
    && Math.min(...orders) === 0
    && Math.max(...orders) === entries.length - 1;
  if (!isCardWideSequence) return entries.map((entry) => entry.block);
  return [...entries].sort((a, b) => a.sortOrder - b.sortOrder).map((entry) => entry.block);
}

export class CardRepository {
  /** 显式传入的是事务连接，必须固定；否则每次取当前单例，恢复后不能还拿着已关闭的库。 */
  private readonly bound?: DbAdapter;

  constructor(db?: DbAdapter) {
    this.bound = db;
  }

  private get db(): DbAdapter { return this.bound ?? getMysqlDb(); }

  async createCard(card: AnswerCard, createdBy?: number): Promise<void> {
    await this.db.run(
      `INSERT INTO answer_cards (id, title, subject, subject_label, exam_date, paper_size, orientation, student_fields, student_number_digits, sided, layout_version, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      card.id, card.title, card.subject ?? null, (card as any).subjectLabel ?? null,
      (card as any).examDate ?? null, card.paper?.size ?? "A4", card.paper?.orientation ?? "portrait",
      JSON.stringify(card.studentInfo ?? { studentNumberDigits: 5 }), card.studentInfo?.studentNumberDigits ?? 5,
      card.sided ?? "double", card.layoutVersion ?? 1, createdBy ?? null
    );
  }

  async updateCard(card: AnswerCard): Promise<number> {
    const revision = await this.db.transaction((tx) => this.updateCardInTx(card, tx));
    // Invalidate only after commit, including every exam sharing this card.
    const exams = await this.db.all<{ id: number }>("SELECT id FROM exams WHERE card_id = ?", card.id);
    for (const exam of exams) analysisCache.invalidateExam(Number(exam.id));
    return revision;
  }

  /** Score-only projection: bounded queries, no answers, images or layout payloads. */
  async getFullScoreMap(cardIds: string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const ids = [...new Set(cardIds)];
    // Bound parameter counts for SQLite as well as MariaDB.
    for (let offset = 0; offset < ids.length; offset += 400) {
      const batch = ids.slice(offset, offset + 400);
      const marks = batch.map(() => "?").join(",");
      const cards = await this.db.all<{ id: string }>(`SELECT id FROM answer_cards WHERE id IN (${marks})`, ...batch);
      const objectives = await this.db.all(`SELECT id, card_id, title, question_start, question_count, option_count, mode, score_per_question, density FROM objective_blocks WHERE card_id IN (${marks})`, ...batch);
      const objectiveQuestions = await this.db.all(`SELECT q.block_id, q.question_number, q.score FROM objective_questions q JOIN objective_blocks b ON b.id = q.block_id WHERE b.card_id IN (${marks}) ORDER BY q.sort_order, q.question_number`, ...batch);
      const subjectives = await this.db.all(`SELECT id, card_id, title, block_kind FROM subjective_blocks WHERE card_id IN (${marks})`, ...batch);
      const subjectiveQuestions = await this.db.all(`SELECT q.block_id, q.id, q.number, q.score, q.style, q.kind FROM subjective_questions q JOIN subjective_blocks b ON b.id = q.block_id WHERE b.card_id IN (${marks}) ORDER BY q.sort_order, q.number`, ...batch);
      const byBlock = (rows: Record<string, any>[]) => {
        const groups = new Map<string, Record<string, any>[]>();
        for (const row of rows) {
          const group = groups.get(row.block_id) ?? [];
          group.push(row);
          groups.set(row.block_id, group);
        }
        return groups;
      };
      const oq = byBlock(objectiveQuestions);
      const sq = byBlock(subjectiveQuestions);
      const projections = new Map(cards.map(row => {
        const card = createDefaultCard(row.id);
        card.bodyBlocks = [];
        return [row.id, card] as const;
      }));
      for (const b of objectives) projections.get(b.card_id)?.bodyBlocks.push({
        id: b.id, type: "objective", title: b.title, questionStart: b.question_start,
        questionCount: b.question_count, optionCount: b.option_count, mode: b.mode,
        scorePerQuestion: b.score_per_question, density: b.density,
        questions: oq.get(b.id)?.map(q => ({ questionNumber: q.question_number, score: q.score })),
      });
      for (const b of subjectives) projections.get(b.card_id)?.bodyBlocks.push({
        id: b.id, type: "subjective", title: b.title,
        blockKind: b.block_kind ?? (String(b.title ?? "").includes("填空") ? "fill_blank" : "answer"),
        questions: (sq.get(b.id) ?? []).map(q => ({ id: q.id, number: q.number, score: q.score, style: q.style, kind: q.kind, minHeightMm: 0 })),
      });
      for (const [id, card] of projections) result.set(id, validateCardScores(card).totalScore);
    }
    return result;
  }

  /** 在调用方已开启的事务内保存答题卡（供「改答案 + 重算成绩」等原子流程复用）。
   *  返回落库后的 revision —— 每次保存 +1，是导出 PDF 绑定快照用的唯一版本令牌。 */
  async updateCardInTx(card: AnswerCard, tx: DbAdapter): Promise<number> {
    await tx.run(
      `UPDATE answer_cards SET title = ?, subject = ?, subject_label = ?, exam_date = ?, paper_size = ?, orientation = ?, student_fields = ?, student_number_digits = ?, sided = ?, layout_version = ?, revision = revision + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
      card.title, card.subject ?? null, (card as any).subjectLabel ?? null, (card as any).examDate ?? null,
      card.paper?.size ?? "A4", card.paper?.orientation ?? "portrait",
      JSON.stringify(card.studentInfo ?? { studentNumberDigits: 5 }), card.studentInfo?.studentNumberDigits ?? 5,
      card.sided ?? "double", card.layoutVersion ?? 1, card.id
    );

    await tx.run("DELETE FROM objective_blocks WHERE card_id = ?", card.id);
    await tx.run("DELETE FROM subjective_blocks WHERE card_id = ?", card.id);

    if (card.bodyBlocks) {
      let sortOrder = 0;
      for (const block of card.bodyBlocks) {
        if (block.type === "objective") {
          await this.insertObjectiveBlock(block as any, card.id, sortOrder++, tx);
        } else if (block.type === "subjective") {
          await this.insertSubjectiveBlock(block as any, card.id, sortOrder++, tx);
        }
      }
    }

    // revision 只由这条 UPDATE 自增，请求体里带的 revision 一律不采信（否则调用方可以自己造版本号）。
    const row = await tx.get<{ revision?: number | null }>("SELECT revision FROM answer_cards WHERE id = ?", card.id);
    return Number(row?.revision ?? 0);
  }

  private async insertObjectiveBlock(block: any, cardId: string, sortOrder: number, tx: DbAdapter): Promise<void> {
    const questions = normalizeObjectiveQuestions(block);
    const firstQuestion = questions[0];
    const blockOptionLayout = normalizeOptionLayout(block.optionLayout);
    await tx.run(
      `INSERT INTO objective_blocks (id, card_id, sort_order, title, title_locked, question_start, question_count, option_count, mode, score_per_question, density, option_layout, wrong_or_extra_score)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      block.id, cardId, sortOrder, block.title ?? "", block.titleLocked ? 1 : 0, firstQuestion?.questionNumber ?? block.questionStart ?? 1,
      questions.length || block.questionCount || 0, firstQuestion?.optionCount ?? block.optionCount ?? 4,
      firstQuestion?.mode ?? block.mode ?? "single", firstQuestion?.score ?? block.scorePerQuestion ?? 0,
      block.density ?? "compact", blockOptionLayout, firstQuestion?.scoringRule?.wrongOrExtraScore ?? block.multipleScoring?.wrongOrExtraScore ?? 0
    );

    for (let i = 0; i < questions.length; i++) {
      const question = questions[i];
      await tx.run(
        `INSERT INTO objective_questions (block_id, question_number, sort_order, mode, option_count, score, option_layout, scoring_rule_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?) -- note: upsert handled by DELETE-then-INSERT in updateCard()`,
        block.id, question.questionNumber, i, question.mode, question.optionCount, question.score,
        normalizeOptionLayout(question.optionLayout ?? blockOptionLayout),
        question.scoringRule ? JSON.stringify(question.scoringRule) : null
      );
      if (question.answerKey && question.answerKey.length > 0) {
        await tx.run(
          `INSERT INTO objective_answer_keys (block_id, question_number, correct_options)
           VALUES (?, ?, ?) -- note: upsert handled by DELETE-then-INSERT`,
          block.id, question.questionNumber, JSON.stringify(question.answerKey)
        );
      }
    }

    if (block.multipleScoring?.partialScores) {
      for (const [partialCount, score] of Object.entries(block.multipleScoring.partialScores)) {
        await tx.run(
          `INSERT INTO objective_multiple_scoring (block_id, correct_count, score)
           VALUES (?, ?, ?) -- note: upsert handled by DELETE-then-INSERT`,
          block.id, Number(partialCount), score as number
        );
      }
    }
  }

  private async insertSubjectiveBlock(block: any, cardId: string, sortOrder: number, tx: DbAdapter): Promise<void> {
    await tx.run(
      `INSERT INTO subjective_blocks (id, card_id, sort_order, block_kind, title, title_locked) VALUES (?, ?, ?, ?, ?, ?)`,
      block.id, cardId, sortOrder, block.blockKind ?? (block.title?.includes("填空") ? "fill_blank" : "answer"), block.title ?? "", block.titleLocked ? 1 : 0
    );

    if (block.questions) {
      for (let qi = 0; qi < block.questions.length; qi++) {
        const q = block.questions[qi];
        await tx.run(
          `INSERT INTO subjective_questions (id, block_id, number, score, style, kind, annotation, min_height_mm, line_grid_enabled, line_spacing_mm, blanks_count, blanks_width_mm, blanks_height_mm, blanks_label_style, blanks_items_json, line_grid_json, essay_grid_json, score_grid_json, sort_order)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          q.id, block.id, q.number, q.score, q.style ?? "manual_score_grid", q.kind ?? "plain_box",
          q.annotation || null, q.minHeightMm ?? 68, q.lineGrid?.enabled ? 1 : 0, q.lineGrid?.lineSpacingMm ?? 8,
          q.blanks?.count ?? null, q.blanks?.widthMm ?? null, q.blanks?.heightMm ?? null, q.blanks?.labelStyle ?? null,
          q.blanks?.items ? JSON.stringify(q.blanks.items) : null,
          q.lineGrid ? JSON.stringify(q.lineGrid) : null,
          q.essayGrid ? JSON.stringify(q.essayGrid) : null,
          q.scoreGrid ? JSON.stringify(q.scoreGrid) : null,
          qi
        );

        if (q.images) {
          for (let ii = 0; ii < q.images.length; ii++) {
            const img = q.images[ii];
            await tx.run(
              `INSERT INTO subjective_question_images (question_id, asset_id, original_name, width_mm, height_mm, align, sort_order, placement_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              q.id, img.assetId, img.originalName, img.widthMm, img.heightMm, img.align ?? "left", ii,
              img.placement ? JSON.stringify(img.placement) : null
            );
          }
        }
      }
    }
  }

  async listCards(): Promise<CardSummary[]> {
    return await this.db.all(`
      SELECT c.id, c.title, c.subject, c.subject_label, c.exam_date, c.updated_at, u.name as created_by_name,
             c.has_original_paper, c.original_paper_filename
      FROM answer_cards c LEFT JOIN users u ON u.id = c.created_by
      ORDER BY c.updated_at DESC
    `);
  }

  async findById(cardId: string): Promise<AnswerCard | null> {
    const cardRow = await this.db.get("SELECT * FROM answer_cards WHERE id = ?", cardId);
    if (!cardRow) return null;

    const card: AnswerCard = {
      id: cardRow.id, title: cardRow.title,
      subject: cardRow.subject ?? undefined, subjectLabel: cardRow.subject_label ?? undefined,
      examDate: cardRow.exam_date ?? undefined,
      paper: { size: cardRow.paper_size, orientation: cardRow.orientation },
      studentInfo: parseStudentInfo(cardRow.student_fields, cardRow.student_number_digits),
      bodyBlocks: [], sided: (cardRow.sided as "single" | "double") ?? "double",
      layoutVersion: normalizeLayoutVersion(cardRow.layout_version), updatedAt: cardRow.updated_at,
      revision: Number(cardRow.revision ?? 0)
    };
    const persistedBlocks: Array<{ sortOrder: number; block: any }> = [];

    const objBlocks = await this.db.all("SELECT * FROM objective_blocks WHERE card_id = ? ORDER BY sort_order", cardId);
    for (const b of objBlocks) {
      const answerKeys: Record<number, string[]> = {};
      const keys = await this.db.all("SELECT * FROM objective_answer_keys WHERE block_id = ?", b.id);
      for (const k of keys) { answerKeys[k.question_number] = JSON.parse(k.correct_options); }

      const partialScores: Record<number, number> = {};
      const scores = await this.db.all("SELECT * FROM objective_multiple_scoring WHERE block_id = ?", b.id);
      for (const s of scores) { partialScores[s.correct_count] = s.score; }

      const questionRows = await this.db.all("SELECT * FROM objective_questions WHERE block_id = ? ORDER BY sort_order, question_number", b.id);
      const blockOptionLayout = normalizeOptionLayout(b.option_layout);
      const block: any = {
        id: b.id, type: "objective", title: b.title, titleLocked: b.title_locked === 1, questionStart: b.question_start,
        questionCount: b.question_count, optionCount: b.option_count, mode: b.mode,
        scorePerQuestion: b.score_per_question, density: b.density, optionLayout: blockOptionLayout,
        answerKey: answerKeys, multipleScoring: { partialScores, wrongOrExtraScore: b.wrong_or_extra_score },
        questions: questionRows.length > 0 ? questionRows.map((q) => ({
          questionNumber: q.question_number, mode: q.mode, optionCount: q.option_count, score: q.score,
          optionLayout: normalizeOptionLayout(q.option_layout ?? blockOptionLayout),
          answerKey: answerKeys[q.question_number] ?? [],
          scoringRule: q.scoring_rule_json ? JSON.parse(q.scoring_rule_json) : undefined
        })) : undefined
      };
      block.questions ??= normalizeObjectiveQuestions(block);
      persistedBlocks.push({ sortOrder: Number(b.sort_order ?? 0), block });
    }

    const subBlocks = await this.db.all("SELECT * FROM subjective_blocks WHERE card_id = ? ORDER BY sort_order", cardId);
    for (const b of subBlocks) {
      const questions = await this.db.all("SELECT * FROM subjective_questions WHERE block_id = ? ORDER BY sort_order, number", b.id);
      const questionsWithImages = await Promise.all(questions.map(async (q: any) => {
        const images = await this.db.all("SELECT * FROM subjective_question_images WHERE question_id = ? ORDER BY sort_order, id", q.id);
        let lineGrid = { enabled: q.line_grid_enabled === 1, lineSpacingMm: q.line_spacing_mm };
        if (q.line_grid_json) {
          try { lineGrid = { ...lineGrid, ...JSON.parse(q.line_grid_json) }; } catch { /* keep fallback */ }
        }
        let essayGrid: unknown;
        if (q.essay_grid_json) {
          try { essayGrid = JSON.parse(q.essay_grid_json); } catch { essayGrid = undefined; }
        }
        let scoreGrid: unknown;
        if (q.score_grid_json) {
          try { scoreGrid = JSON.parse(q.score_grid_json); } catch { scoreGrid = undefined; }
        }
        return {
          id: q.id, number: q.number, score: q.score, style: q.style, kind: q.kind,
          annotation: q.annotation ?? undefined, minHeightMm: q.min_height_mm, lineGrid, essayGrid, scoreGrid,
          blanks: q.blanks_count ? { count: q.blanks_count, widthMm: q.blanks_width_mm, heightMm: q.blanks_height_mm, labelStyle: q.blanks_label_style ?? undefined, items: q.blanks_items_json ? JSON.parse(q.blanks_items_json) : undefined } : undefined,
          images: images.map((img: any) => ({ assetId: img.asset_id, originalName: img.original_name, widthMm: img.width_mm, heightMm: img.height_mm, align: img.align,
            placement: img.placement_json ? JSON.parse(img.placement_json) : undefined }))
        };
      }));
      persistedBlocks.push({
        sortOrder: Number(b.sort_order ?? 0),
        block: { id: b.id, type: "subjective", blockKind: b.block_kind ?? (String(b.title ?? "").includes("填空") ? "fill_blank" : "answer"), title: b.title, titleLocked: b.title_locked === 1, questions: questionsWithImages } as any
      });
    }

    card.bodyBlocks = orderBlocksByCardSequence(persistedBlocks);
    return card;
  }

  async findByTitle(title: string): Promise<{ id: string; title: string } | null> {
    return await this.db.get("SELECT id, title FROM answer_cards WHERE title = ?", title);
  }

  async deleteCard(cardId: string): Promise<boolean> {
    const result = await this.db.run("DELETE FROM answer_cards WHERE id = ?", cardId);
    return result.changes > 0;
  }
}
