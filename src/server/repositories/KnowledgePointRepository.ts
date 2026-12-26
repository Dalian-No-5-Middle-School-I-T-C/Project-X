import type { DbAdapter } from "../db/mysql";
import { getMysqlDb, buildInsertIgnore } from "../db/mysql";
import { examClassPredicate } from "../services/examClassMemberships";
import { getAnalysisThresholds } from "../services/analysisConfig";
import { discriminationByExtremeGroup } from "../../shared/stats";
import type { KnowledgeSeverity, KnowledgeWeaknessItem } from "../../shared/types";
import { createHash } from "node:crypto";

export interface KnowledgePointRow {
  id: number;
  card_id: string;
  question_number: number;
  point_text: string;
  category: string | null;
  sort_order: number;
  created_at: string;
}

export interface KnowledgePointInput {
  question_number: number;
  point_text: string;
  category?: string | null;
  sort_order?: number;
}

export class KnowledgePointVersionConflictError extends Error {
  constructor() {
    super("原卷、答题卡或已保存知识点已发生变化，请重新分析并确认。");
    this.name = "KnowledgePointVersionConflictError";
  }
}

export class KnowledgePointValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KnowledgePointValidationError";
  }
}

const MAX_KNOWLEDGE_POINTS_PER_CARD = 2000;
export const MAX_QUESTION_NUMBER = 100_000;
const MAX_POINT_TEXT_LENGTH = 50;
const MAX_CATEGORY_LENGTH = 50;
const MAX_INT32 = 2_147_483_647;

/**
 * 校验并规范化知识点写入载荷，兼容驼峰/下划线别名，
 * 支持 v65 小数题号（如 13.1/17.1），按 MariaDB 大小写不敏感口径去重，
 * 并杜绝 undefined、超长文本与整数溢出流入 MariaDB (mysql2) / SQLite 参数绑定。
 */
export function normalizeKnowledgePointInputs(rawPoints: unknown[]): Array<{
  question_number: number;
  point_text: string;
  category: string | null;
  sort_order: number;
}> {
  if (rawPoints.length > MAX_KNOWLEDGE_POINTS_PER_CARD) {
    throw new KnowledgePointValidationError(`单张答题卡最多保存 ${MAX_KNOWLEDGE_POINTS_PER_CARD} 条知识点`);
  }

  const result: Array<{
    question_number: number;
    point_text: string;
    category: string | null;
    sort_order: number;
  }> = [];
  const seen = new Set<string>();

  for (let i = 0; i < rawPoints.length; i++) {
    const raw = rawPoints[i];
    if (!raw || typeof raw !== "object") {
      throw new KnowledgePointValidationError(`第 ${i + 1} 条知识点数据格式无效`);
    }
    const item = raw as Record<string, unknown>;
    const rawQn = item.question_number ?? item.questionNumber;
    const qn = typeof rawQn === "number"
      ? rawQn
      : (typeof rawQn === "string" && rawQn.trim() !== "" ? Number(rawQn.trim()) : NaN);
    if (!Number.isFinite(qn) || qn <= 0 || qn > MAX_QUESTION_NUMBER) {
      throw new KnowledgePointValidationError(`第 ${i + 1} 条知识点缺少有效的正数题号`);
    }

    const rawText = item.point_text ?? item.pointText;
    const text = typeof rawText === "string" ? rawText.trim() : "";
    if (!text) {
      throw new KnowledgePointValidationError(`第 ${i + 1} 条知识点内容不能为空`);
    }
    if (Array.from(text).length > MAX_POINT_TEXT_LENGTH) {
      throw new KnowledgePointValidationError(`第 ${i + 1} 条知识点内容不能超过 ${MAX_POINT_TEXT_LENGTH} 个字符`);
    }

    const rawCategory = item.category;
    const category = typeof rawCategory === "string" && rawCategory.trim() !== ""
      ? rawCategory.trim()
      : null;
    if (category && Array.from(category).length > MAX_CATEGORY_LENGTH) {
      throw new KnowledgePointValidationError(`第 ${i + 1} 条知识点分类不能超过 ${MAX_CATEGORY_LENGTH} 个字符`);
    }

    // MariaDB 默认校对规则大小写不敏感，统一按小写去重避免触发 ER_DUP_ENTRY
    const dedupeKey = `${qn}\0${text.toLowerCase()}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const rawOrder = item.sort_order ?? item.sortOrder;
    const parsedOrder = typeof rawOrder === "number"
      && Number.isInteger(rawOrder)
      && rawOrder >= 0
      && rawOrder <= MAX_INT32
      ? rawOrder
      : result.length;

    result.push({
      question_number: qn,
      point_text: text,
      category,
      sort_order: parsedOrder,
    });
  }

  return result;
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, "utf8") <= maxBytes) return input;
  let bytes = 0;
  let out = "";
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}

const MAX_KNOWLEDGE_POINTS_TEXT_BYTES = 60_000;

export class KnowledgePointRepository {
  /** 每次取当前连接。恢复备份会关掉旧库并重置适配器，启动时缓存的实例不能继续用。 */
  private get db(): DbAdapter { return getMysqlDb(); }

  async findByCardId(cardId: string): Promise<KnowledgePointRow[]> {
    return await this.db.all(
      "SELECT * FROM knowledge_points WHERE card_id = ? ORDER BY question_number, sort_order",
      cardId
    );
  }

  async findByCardIdGrouped(cardId: string): Promise<Array<{ question_number: number; points: string[] }>> {
    const rows = await this.findByCardId(cardId);
    const map = new Map<number, string[]>();
    for (const row of rows) {
      const list = map.get(row.question_number) || [];
      list.push(row.point_text);
      map.set(row.question_number, list);
    }
    return Array.from(map.entries()).map(([question_number, points]) => ({ question_number, points }));
  }

  private async snapshotVersion(cardId: string, tx: DbAdapter = this.db): Promise<string> {
    const card = await tx.get<{ revision?: number | null }>("SELECT revision FROM answer_cards WHERE id = ?", cardId);
    if (!card) throw new KnowledgePointValidationError("答题卡不存在");
    const paperPages = await tx.all(
      "SELECT id, page_index, filename FROM original_paper_pages WHERE card_id = ? ORDER BY page_index, id",
      cardId,
    );
    const points = await tx.all(
      "SELECT id, question_number, point_text, category, sort_order FROM knowledge_points WHERE card_id = ? ORDER BY question_number, sort_order, id",
      cardId,
    );
    return createHash("sha256")
      .update(JSON.stringify([Number(card.revision ?? 0), paperPages, points]))
      .digest("hex");
  }

  async getVersion(cardId: string): Promise<string> {
    return this.db.transaction((tx) => this.snapshotVersion(cardId, tx), "readSnapshot");
  }

  /**
   * Replace annotations only for teacher-confirmed questions; other questions stay intact.
   * The version check and writes share one transaction on both supported databases.
   */
  async addConfirmedQuestions(
    cardId: string,
    expectedVersion: string,
    confirmedQuestions: number[],
    points: KnowledgePointInput[],
  ): Promise<{ count: number; version: string }> {
    const confirmed = Array.from(new Set(confirmedQuestions));
    if (!expectedVersion || confirmed.length === 0) {
      throw new KnowledgePointValidationError("请确认至少一道题，并重新分析过期结果");
    }
    if (confirmed.some((number) => !Number.isFinite(number) || number <= 0 || number > MAX_QUESTION_NUMBER)) {
      throw new KnowledgePointValidationError("已确认题号无效");
    }
    const normalized = normalizeKnowledgePointInputs(points);
    const allowed = new Set(confirmed);
    if (normalized.some((point) => !allowed.has(point.question_number))) {
      throw new KnowledgePointValidationError("知识点题号超出已确认范围");
    }

    return this.db.transaction(async (tx) => {
      const lock = tx.dialect === "mariadb" ? " FOR UPDATE" : "";
      const card = await tx.get("SELECT id FROM answer_cards WHERE id = ?" + lock, cardId);
      if (!card) throw new KnowledgePointValidationError("答题卡不存在");
      if (await this.snapshotVersion(cardId, tx) !== expectedVersion) {
        throw new KnowledgePointVersionConflictError();
      }
      await tx.run(
        `DELETE FROM knowledge_points WHERE card_id = ? AND question_number IN (${confirmed.map(() => "?").join(",")})`,
        cardId, ...confirmed,
      );
      let count = 0;
      for (const point of normalized) {
        await tx.run(
          "INSERT INTO knowledge_points (card_id, question_number, point_text, category, sort_order) VALUES (?, ?, ?, ?, ?)",
          cardId, point.question_number, point.point_text, point.category, point.sort_order,
        );
        count += 1;
      }
      const allPoints = await tx.all<{ question_number: number; point_text: string }>(
        "SELECT question_number, point_text FROM knowledge_points WHERE card_id = ? ORDER BY question_number, sort_order, id",
        cardId,
      );
      const textBackup = truncateUtf8Bytes(
        allPoints.map((point) => `${point.question_number}. ${point.point_text}`).join("\n"),
        MAX_KNOWLEDGE_POINTS_TEXT_BYTES,
      );
      await tx.run(
        "UPDATE answer_cards SET knowledge_points_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
        textBackup, cardId,
      );
      return { count, version: await this.snapshotVersion(cardId, tx) };
    });
  }

  async replaceAll(
    cardId: string,
    points: KnowledgePointInput[],
    options?: { syncCardTextBackup?: boolean }
  ): Promise<number> {
    const normalized = normalizeKnowledgePointInputs(points);
    await this.db.transaction(async (tx) => {
      const lock = tx.dialect === "mariadb" ? " FOR UPDATE" : "";
      await tx.get("SELECT id FROM answer_cards WHERE id = ?" + lock, cardId);
      await tx.run("DELETE FROM knowledge_points WHERE card_id = ?", cardId);
      for (const p of normalized) {
        await tx.run(
          "INSERT INTO knowledge_points (card_id, question_number, point_text, category, sort_order) VALUES (?, ?, ?, ?, ?)",
          cardId, p.question_number, p.point_text, p.category, p.sort_order
        );
      }
      if (options?.syncCardTextBackup) {
        const textBackup = truncateUtf8Bytes(
          normalized.map((p) => `${p.question_number}. ${p.point_text}`).join("\n"),
          MAX_KNOWLEDGE_POINTS_TEXT_BYTES
        );
        await tx.run(
          "UPDATE answer_cards SET knowledge_points_text = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
          textBackup, cardId
        );
      }
    });
    return normalized.length;
  }

  async deleteByCardId(cardId: string): Promise<void> {
    await this.db.run("DELETE FROM knowledge_points WHERE card_id = ?", cardId);
  }

  /** 建议 8：合并写入（已有 (card, question, point) 保留），不覆盖既有标注。 */
  async mergeByCard(cardId: string, points: KnowledgePointInput[]): Promise<number> {
    if (points.length === 0) return 0;
    const normalized = normalizeKnowledgePointInputs(points);
    const insert = buildInsertIgnore(
      this.db.dialect,
      "knowledge_points",
      ["card_id", "question_number", "point_text", "category", "sort_order"],
    );
    // 逐题去重、计数可作为 sort_order 的有序复现；已有相同 point 会被 IGNORE 跳过
    await this.db.transaction(async (tx) => {
      const lock = tx.dialect === "mariadb" ? " FOR UPDATE" : "";
      await tx.get("SELECT id FROM answer_cards WHERE id = ?" + lock, cardId);
      for (const p of normalized) {
        await tx.run(
          insert,
          cardId, p.question_number, p.point_text, p.category, p.sort_order
        );
      }
    });
    return normalized.length;
  }

  async getWeaknessesForExam(examId: number, classId?: number | null): Promise<Array<KnowledgeWeaknessItem>> {
    // #176：单次查询取回知识点 × 题目 × 学生的原始小题分，避免逐题 N+1 查询。
    // 同一查询既算得分率（难度 P），也能用极端组法算区分度 D。
    let sql = `
      SELECT kp.point_text,
             kp.question_number,
             qs.student_id,
             qs.score,
             qs.max_score
      FROM question_scores qs
      JOIN exams e ON qs.exam_id = e.id
      JOIN knowledge_points kp ON kp.card_id = e.card_id AND kp.question_number = qs.question_number
      WHERE qs.exam_id = ?
    `;
    const params: any[] = [examId];

    if (classId) {
      sql += ` AND ${examClassPredicate("qs.student_id", "qs.exam_id")}`;
      params.push(classId);
    }

    sql += " ORDER BY kp.point_text, kp.question_number, qs.student_id";
    const rows = await this.db.all(sql, ...params);

    // 分组基准：学生总分（用于极端组法区分度）
    const totalRows = await this.db.all(
      `SELECT ss.student_id, ss.total_score FROM student_scores ss
       WHERE ss.exam_id = ?
       ${classId ? ` AND ${examClassPredicate("ss.student_id", "ss.exam_id")}` : ""}`,
      ...(classId ? [examId, classId] : [examId])
    ) as Array<{ student_id: number; total_score: number }>;
    const totalsMap = new Map(totalRows.map((r) => [r.student_id, r.total_score]));

    // 按知识点聚合：point_text → 题目号 → 学生小题分数组
    const map = new Map<string, {
      point_text: string;
      questions: Map<number, Array<{ student_id: number; score: number; max_score: number }>>;
      studentIds: Set<number>;
    }>();
    for (const row of rows as Array<{ point_text: string; question_number: number; student_id: number; score: number; max_score: number }>) {
      let entry = map.get(row.point_text);
      if (!entry) {
        entry = { point_text: row.point_text, questions: new Map(), studentIds: new Set() };
        map.set(row.point_text, entry);
      }
      const list = entry.questions.get(row.question_number) ?? [];
      list.push({ student_id: row.student_id, score: row.score, max_score: row.max_score });
      entry.questions.set(row.question_number, list);
      entry.studentIds.add(row.student_id);
    }

    const totalAttempts = rows.length;
    const { passRate } = await getAnalysisThresholds();
    // 知识点预警线沿用及格线比例（×100 得分率阈值），覆盖人次占比阈值取 50%
    const weakRateThreshold = Math.round(passRate * 100);
    const coverageThreshold = 50;

    const result: Array<KnowledgeWeaknessItem> = Array.from(map.values()).map((entry) => {
      const questionNumbers = Array.from(entry.questions.keys()).sort((a, b) => a - b);
      let sumRate = 0;
      let totalWeight = 0;
      const discValues: number[] = [];
      for (const qn of questionNumbers) {
        const attempts = entry.questions.get(qn)!;
        const weight = attempts.length;
        const avgRateQ = attempts.reduce((s, a) => s + (a.max_score > 0 ? (a.score / a.max_score) * 100 : 0), 0) / Math.max(1, weight);
        sumRate += avgRateQ * weight;
        totalWeight += weight;
        const maxScore = attempts[0]?.max_score ?? 0;
        const paired = attempts
          .filter((a) => totalsMap.has(a.student_id))
          .map((a) => ({ score: a.score, total: totalsMap.get(a.student_id)! }));
        if (paired.length > 0 && maxScore > 0) {
          discValues.push(discriminationByExtremeGroup(
            paired.map((p) => p.score),
            paired.map((p) => p.total),
            maxScore
          ));
        }
      }
      const avgRate = totalWeight > 0 ? Math.round((sumRate / totalWeight) * 10) / 10 : 0;
      const discrimination = discValues.length > 0
        ? Math.round((discValues.reduce((s, d) => s + d, 0) / discValues.length) * 1000) / 1000
        : 0;
      const coverageRate = totalAttempts > 0
        ? Math.round((totalWeight / totalAttempts) * 100)
        : (entry.studentIds.size > 0 ? 100 : 0);
      let severity: KnowledgeSeverity = "ok";
      if (avgRate < weakRateThreshold) {
        severity = coverageRate >= coverageThreshold ? "common_weak" : "weak";
      }
      return {
        point_text: entry.point_text,
        question_numbers: questionNumbers.join(","),
        avg_rate: avgRate,
        difficulty: Math.round((avgRate / 100) * 1000) / 1000,
        discrimination,
        student_count: entry.studentIds.size,
        total_questions: questionNumbers.length,
        severity,
        coverage_rate: coverageRate
      };
    });
    // 按 severity 严重度 → 得分率升序 排序，薄弱项在前
    const sevOrder: Record<KnowledgeSeverity, number> = { common_weak: 0, weak: 1, ok: 2 };
    result.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity] || a.avg_rate - b.avg_rate);
    return result;
  }

  async getWeaknessesForStudent(examId: number, studentId: number): Promise<Array<{
    point_text: string;
    question_numbers: string;
    scored: number;
    max_score: number;
    rate: number;
  }>> {
    const rows = await this.db.all(
      `SELECT kp.point_text,
              kp.question_number,
              SUM(qs.score) AS scored,
              SUM(qs.max_score) AS max_score,
              ROUND(SUM(qs.score) * 100.0 / NULLIF(SUM(qs.max_score), 0), 1) AS rate
       FROM question_scores qs
       JOIN exams e ON qs.exam_id = e.id
       JOIN knowledge_points kp ON kp.card_id = e.card_id AND kp.question_number = qs.question_number
       WHERE qs.exam_id = ? AND qs.student_id = ?
       GROUP BY kp.point_text, kp.question_number
       ORDER BY kp.point_text, kp.question_number`,
      examId, studentId
    );

    const map = new Map<string, { point_text: string; scored: number; max_score: number; rate: number; question_numbers: number[] }>();
    for (const row of rows) {
      const pointText = (row as any).point_text;
      if (!map.has(pointText)) {
        map.set(pointText, {
          point_text: pointText,
          scored: (row as any).scored,
          max_score: (row as any).max_score,
          rate: (row as any).rate,
          question_numbers: []
        });
      }
      const entry = map.get(pointText)!;
      const qn = (row as any).question_number;
      if (!entry.question_numbers.includes(qn)) {
        entry.question_numbers.push(qn);
      }
    }

    return Array.from(map.values()).map((entry) => {
      entry.question_numbers.sort((a, b) => a - b);
      return {
        point_text: entry.point_text,
        question_numbers: entry.question_numbers.join(","),
        scored: entry.scored,
        max_score: entry.max_score,
        rate: entry.rate,
      };
    });
  }
}
