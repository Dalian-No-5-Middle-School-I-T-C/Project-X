import { getMysqlDb } from "../db";
import type { DbAdapter } from "../db";
import type { AssignedFormula, AssignedFormulaType } from "../../shared/types";

/**
 * 赋分科目列表（新高考选考科目）
 */
export const ASSIGNED_SCORE_SUBJECTS = ["化学", "生物", "地理", "政治"];

/**
 * 赋分引擎 v1.4.0
 *
 * 两种内置公式；历史 custom 配置仅保留数据，不再执行：
 * A. proportional — 等比例转换
 *    assigned = minOut + (raw - minIn) / (maxIn - minIn) × (maxOut - minOut)
 * B. linear — 线性公式
 *    assigned = raw × a + b
 */
export class AssignedScoreService {
  /** 每次取当前连接。恢复备份会关掉旧库并重置适配器，启动时缓存的实例不能继续用。 */
  private get db(): DbAdapter { return getMysqlDb(); }
  private customWarningLogged = false;

  /**
   * 获取考试的赋分公式配置
   */
  async getFormula(examId: number, db: DbAdapter = this.db): Promise<AssignedFormula | null> {
    const exam = await db.get(
      "SELECT assigned_formula FROM exams WHERE id = ?",
      examId
    ) as { assigned_formula: string | null } | undefined;

    if (!exam?.assigned_formula) return null;
    try {
      return JSON.parse(exam.assigned_formula) as AssignedFormula;
    } catch {
      return null;
    }
  }

  /**
   * 保存赋分公式配置
   */
  async saveFormula(examId: number, formula: AssignedFormula): Promise<void> {
    await this.db.run(
      "UPDATE exams SET assigned_formula = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      JSON.stringify(formula), examId
    );
  }

  /**
   * 删除赋分公式（禁用赋分）
   * 传入外部 db（如事务适配器）时在调用方事务内执行；未传时使用自身连接。
   */
  async disableFormula(examId: number, db: DbAdapter = this.db): Promise<void> {
    await db.run(
      "UPDATE exams SET assigned_formula = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
      examId
    );
    await db.run("UPDATE student_scores SET assigned_score = NULL WHERE exam_id = ?", examId);
  }

  /**
   * 计算单个学生的赋分
   */
  calculateAssignedScore(
    rawScore: number,
    formula: AssignedFormula,
    stats: { max: number; min: number; avg: number; std: number }
  ): number {
    if (!formula.enabled) return rawScore;

    switch (formula.type) {
      case "proportional": {
        const { minIn = 0, maxIn = 100, minOut = 30, maxOut = 100 } = formula.params;
        const span = (maxIn - minIn) || 1;
        const result = minOut + ((rawScore - minIn) / span) * (maxOut - minOut);
        return Math.round(Math.max(minOut - 10, Math.min(maxOut + 10, result)) * 10) / 10;
      }
      case "linear": {
        const { a = 0.7, b = 30 } = formula.params;
        const result = rawScore * a + b;
        return Math.round(Math.max(0, Math.min(120, result)) * 10) / 10;
      }
      case "custom": {
        if (!this.customWarningLogged) {
          console.warn("[AssignedScore] CUSTOM_FORMULA_DISABLED: 历史自定义表达式未执行，保留原始分数");
          this.customWarningLogged = true;
        }
        return rawScore;
      }
      default:
        return rawScore;
    }
  }

  /**
   * 对整场考试执行赋分重算。
   * 传入外部 db（如事务适配器）时在调用方事务内执行；未传时使用自身连接。
   * 按 500 人分批以 CASE WHEN 写入，避免触发 SQLite 变量上限；
   * 超过单批时，独立调用走事务、外层事务内走 SAVEPOINT（兼容 SQLite 与 MariaDB），
   * 确保任一批次失败时全体学生保持原赋分，不残留半新半旧状态。
   */
  async recalculateAll(examId: number, db: DbAdapter = this.db): Promise<{ updated: number; skipped: number }> {
    const formula = await this.getFormula(examId, db);
    if (!formula || !formula.enabled) {
      return { updated: 0, skipped: 0 };
    }
    if (formula.type === "custom") {
      console.warn(`[AssignedScore] CUSTOM_FORMULA_DISABLED: exam ${examId} 未执行重算`);
      return { updated: 0, skipped: 0 };
    }

    const stats = await db.get(`
      SELECT
        MAX(total_score) as max,
        MIN(total_score) as min,
        AVG(total_score) as avg
      FROM student_scores WHERE exam_id = ?
    `, examId) as { max: number; min: number; avg: number };

    const scores = await db.all(
      "SELECT total_score FROM student_scores WHERE exam_id = ?",
      examId
    ) as Array<{ total_score: number }>;

    const vals = scores.map((s) => s.total_score);
    const mean = vals.reduce((a, b) => a + b, 0) / vals.length;
    const variance = vals.reduce((sum, v) => sum + (v - mean) ** 2, 0) / vals.length;
    const std = Math.sqrt(variance);
    const stdStats = { max: stats.max, min: stats.min, avg: stats.avg, std };

    const students = await db.all(
      "SELECT student_id, total_score FROM student_scores WHERE exam_id = ?",
      examId
    ) as Array<{ student_id: number; total_score: number }>;

    const pending = students
      .filter((s) => s.total_score != null)
      .map((s) => ({
        studentId: s.student_id,
        assigned: this.calculateAssignedScore(s.total_score, formula, stdStats)
      }));
    const skipped = students.length - pending.length;

    if (pending.length > 0) {
      // 按 500 人分批写入（每批 3n+1 = 1501 参数，远低于 SQLite 32766 变量上限），
      // 并在同一事务内执行，保证任一批次失败时全体学生保持原赋分。
      const batchSize = 500;
      const writeAssigned = async (tx: DbAdapter) => {
        for (let start = 0; start < pending.length; start += batchSize) {
          const batch = pending.slice(start, start + batchSize);
          const cases = batch.map(() => "WHEN student_id = ? THEN ?").join(" ");
          const ids = batch.map((p) => p.studentId);
          const params: unknown[] = [];
          for (const p of batch) params.push(p.studentId, p.assigned);
          params.push(examId, ...ids);
          await tx.run(
            `UPDATE student_scores
             SET assigned_score = CASE ${cases} ELSE assigned_score END
             WHERE exam_id = ? AND student_id IN (${ids.map(() => "?").join(",")})`,
            ...params
          );
        }
      };
      if (pending.length <= batchSize) {
        await writeAssigned(db);
      } else if (db.transactionBound || db.hasOpenTransaction?.()) {
        // 复用外层事务时，调用方可能捕获赋分异常并继续提交外层事务（如 score-editing.ts）；
        // 用 SAVEPOINT 保证多批写入整体原子，避免前批已写、后批失败导致半新半旧。
        const savepoint = "px_assigned_recalc";
        await db.exec(`SAVEPOINT ${savepoint}`);
        try {
          await writeAssigned(db);
          await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        } catch (err) {
          try {
            await db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            await db.exec(`RELEASE SAVEPOINT ${savepoint}`);
          } catch { /* ignore cleanup error; rethrow original */ }
          throw err;
        }
      } else {
        await db.transaction(writeAssigned);
      }
    }

    return { updated: pending.length, skipped };
  }

  /**
   * 判断科目是否需要赋分
   */
  static isAssignedSubject(subject: string): boolean {
    return ASSIGNED_SCORE_SUBJECTS.includes(subject);
  }

  /**
   * 获取所有可用公式预设
   */
  static getFormulaPresets(): Array<{ id: string; name: string; formula: AssignedFormula }> {
    return [
      {
        id: "proportional-default",
        name: "等比例转换 (新高考常用)",
        formula: {
          type: "proportional", enabled: true,
          params: { minIn: 0, maxIn: 100, minOut: 30, maxOut: 100 }
        }
      },
      {
        id: "linear-070",
        name: "线性公式 (原始分×0.7+30)",
        formula: {
          type: "linear", enabled: true,
          params: { a: 0.7, b: 30 }
        }
      }
    ];
  }
}
