import { databaseTimestamp } from "../db/timestamp";
import { getMysqlDb, buildUpsertSQL } from "../db";
import type { DbAdapter } from "../db";
import { roundScore } from "../services/rankingUpdate";
import { assertActiveClassScope } from "../services/activeClassScope";
import { captureExamClasses } from "../services/examClassMemberships";

export interface ExamRecord {
  id: number;
  name: string;
  card_id: string | null;
  grade_id: number | null;
  class_id: number | null;
  subject: string | null;
  start_time: string | null;
  end_time: string | null;
  status: string;
  closed_at: string | null;
  /** v41: 0=未公布 1=已公布 2=已撤回（学生端仅见 1） */
  score_published?: number;
  /** v54: 0=不向学生展示原卷 1=成绩公布后可查看原卷与逐题答案解析 */
  show_original_paper?: number;
  /** v66: 正确答案展示模式 text=逐题文字答案 file=答案原文件直发（缺列的旧库按 text） */
  answer_key_mode?: string;
  assigned_formula: string | null;
  retention_policy_id: number | null;
  exam_mode?: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
  /** 考试日期：答题卡 exam_date，缺省回退到创建日期（YYYY-MM-DD，仅列表查询填充） */
  exam_date?: string | null;
}

export interface ScanRecordInput {
  batch_id: number;
  file_path: string;
  file_name: string;
  student_number?: string;
  student_id?: number;
  expires_at?: string;
}

export class ExamRepository {
  /** 显式传入的是事务连接，必须固定；否则每次取当前单例，恢复后不能还拿着已关闭的库。 */
  private readonly bound?: DbAdapter;

  constructor(db?: DbAdapter) {
    this.bound = db;
  }

  private get db(): DbAdapter { return this.bound ?? getMysqlDb(); }

  async createExam(params: {
    name: string; card_id: string; grade_id?: number; class_id?: number;
    subject?: string; start_time?: string; end_time?: string;
    retention_policy_id?: number | null; created_by?: number;
    exam_mode?: "quiz" | "formal";
  }): Promise<ExamRecord> {
    await assertActiveClassScope(this.db, params.grade_id, params.class_id);
    // 按考试类型分配数据保留策略（评审 P1，2026-08-22）：
    // - 显式传入 retention_policy_id 时原样采用（null = 明确不绑定）；
    // - 未显式指定时：quiz（晨测/周测）→ 默认绑定「周测」策略（存在则绑定）；
    //   formal（大考）默认不绑定 —— 月考/期中期末等正式考试不再被统一挂到周测
    //   策略下（管理员开启该策略自动删除会误伤所有大考），需要生命周期管理的
    //   正式考试由管理员创建时显式指定或事后经 PATCH 重新绑定。
    let retentionPolicyId: number | null = null;
    if (params.retention_policy_id !== undefined) {
      retentionPolicyId = params.retention_policy_id;
    } else if (params.exam_mode === "quiz") {
      const policy = await this.db.get(
        `SELECT id FROM data_retention_policies
         WHERE id = 1 OR name = '周测'
         ORDER BY (name = '周测') DESC, id ASC LIMIT 1`
      ) as { id: number } | undefined;
      retentionPolicyId = policy?.id ?? null;
    }
    const result = await this.db.run(
      `INSERT INTO exams (name, card_id, grade_id, class_id, subject, start_time, end_time, status, retention_policy_id, exam_mode, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
      params.name, params.card_id, params.grade_id ?? null, params.class_id ?? null,
      params.subject ?? null, params.start_time ?? null, params.end_time ?? null,
      retentionPolicyId, params.exam_mode ?? "formal", params.created_by ?? null
    );
    return (await this.findExamById(result.lastInsertRowid))!;
  }

  async findExamById(id: number): Promise<ExamRecord | null> {
    return await this.db.get("SELECT * FROM exams WHERE id = ?", id);
  }

  async findExamByName(name: string): Promise<ExamRecord | null> {
    return await this.db.get("SELECT * FROM exams WHERE name = ?", name);
  }

  async listExams(filters?: {
    status?: string; grade_id?: number; class_id?: number;
    subject?: string; created_by?: number; examIds?: number[];
  }): Promise<ExamRecord[]> {
    // 考试日期语义与 listExamsForSelection 保持一致：取答题卡 exam_date，缺省回退创建日期
    // #246 auto_delete：按保留策略软删除（exam_archives.is_deleted=1）的考试不再出现在列表
    // #392：补齐答题卡标题、年级/班级名与应考/已录统计，使扫描端本机与远端模式展示一致
    let sql = `SELECT e.*,
        ac.title as card_title,
        ac.sided as card_sided,
        g.name as grade_name,
        c.name as class_name,
        COALESCE(ac.exam_date, date(e.created_at)) as exam_date,
        (SELECT COUNT(*) FROM exam_participants ep WHERE ep.exam_id = e.id) as participant_count,
        (SELECT COUNT(*) FROM student_scores ss WHERE ss.exam_id = e.id) as graded_count
      FROM exams e
      LEFT JOIN answer_cards ac ON ac.id = e.card_id
      LEFT JOIN grades g ON g.id = e.grade_id
      LEFT JOIN classes c ON c.id = e.class_id
      WHERE 1=1
        AND NOT EXISTS (SELECT 1 FROM exam_archives ea WHERE ea.exam_id = e.id AND ea.is_deleted = 1)`;
    const params: unknown[] = [];
    if (filters?.status) { sql += " AND e.status = ?"; params.push(filters.status); }
    if (filters?.grade_id) { sql += " AND e.grade_id = ?"; params.push(filters.grade_id); }
    if (filters?.class_id) { sql += " AND e.class_id = ?"; params.push(filters.class_id); }
    if (filters?.subject) { sql += " AND e.subject = ?"; params.push(filters.subject); }
    if (filters?.created_by) { sql += " AND e.created_by = ?"; params.push(filters.created_by); }
    if (filters?.examIds && filters.examIds.length > 0) {
      sql += ` AND e.id IN (${filters.examIds.map(() => "?").join(",")})`;
      params.push(...filters.examIds);
    }
    sql += " ORDER BY e.created_at DESC";
    return await this.db.all(sql, ...params);
  }

  async listExamsForSelection(filters?: {
    grade_id?: number; subject?: string; academic_year?: string; examIds?: number[];
  }): Promise<Array<{
    id: number; name: string; subject: string | null;
    grade_id: number | null; grade_name: string | null;
    exam_date: string | null; status: string; score_published: number;
    graded_count: number; avg_score: number; has_assigned_score: number;
  }>> {
    // #246 auto_delete：按保留策略软删除的考试不再出现在选择列表
    let sql = `SELECT e.id, e.name, e.subject, e.grade_id, g.name as grade_name,
        COALESCE(ac.exam_date, date(e.created_at)) as exam_date, e.status,
        COALESCE(e.score_published, 0) as score_published,
        COUNT(ss.exam_id) as graded_count, ROUND(AVG(ss.total_score), 1) as avg_score,
        CASE WHEN e.assigned_formula IS NOT NULL AND e.assigned_formula != '' THEN 1 ELSE 0 END as has_assigned_score
      FROM exams e
      LEFT JOIN answer_cards ac ON ac.id = e.card_id
      LEFT JOIN grades g ON g.id = e.grade_id
      LEFT JOIN student_scores ss ON ss.exam_id = e.id
      WHERE 1=1
        AND NOT EXISTS (SELECT 1 FROM exam_archives ea WHERE ea.exam_id = e.id AND ea.is_deleted = 1)`;
    const params: unknown[] = [];
    if (filters?.grade_id) { sql += " AND e.grade_id = ?"; params.push(filters.grade_id); }
    if (filters?.subject) { sql += " AND e.subject = ?"; params.push(filters.subject); }
    if (filters?.academic_year) {
      const [startYear] = filters.academic_year.split("-").map(Number);
      sql += ` AND ((ac.exam_date >= ? AND ac.exam_date < ?) OR (ac.exam_date IS NULL AND e.created_at >= ? AND e.created_at < ?))`;
      params.push(`${startYear}-09-01`, `${startYear + 1}-08-01`, `${startYear}-09-01T00:00:00.000Z`, `${startYear + 1}-08-01T00:00:00.000Z`);
    }
    if (filters?.examIds && filters.examIds.length > 0) {
      sql += ` AND e.id IN (${filters.examIds.map(() => "?").join(",")})`;
      params.push(...filters.examIds);
    }
    sql += ` GROUP BY e.id ORDER BY COALESCE(ac.exam_date, e.created_at) DESC`;
    return await this.db.all(sql, ...params);
  }

  async getAcademicYears(): Promise<string[]> {
    const rows = await this.db.all(`SELECT DISTINCT COALESCE(ac.exam_date, e.created_at) as dt
      FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id`);
    const years = new Set<string>();
    for (const row of rows as Array<{ dt: string }>) {
      if (!row.dt) continue;
      const d = new Date(row.dt);
      const month = d.getMonth() + 1;
      const year = month >= 9 ? d.getFullYear() : d.getFullYear() - 1;
      years.add(`${year}-${year + 1}`);
    }
    return Array.from(years).sort().reverse();
  }

  async getSubjects(): Promise<string[]> {
    const rows = await this.db.all(
      "SELECT DISTINCT subject FROM exams WHERE subject IS NOT NULL AND subject != '' ORDER BY subject"
    );
    return (rows as Array<{ subject: string }>).map(r => r.subject);
  }

  async updateStatus(id: number, status: string): Promise<void> {
    if (status === "closed") {
      // 出分时间语义：从非 closed 状态进入 closed（含重新阅卷后再次结考）视为一次新的出分，
      // 刷新 closed_at；closed → closed（重复调用）保留首次出分时间。
      await this.db.run(
        `UPDATE exams
         SET closed_at = CASE WHEN status = 'closed' THEN closed_at ELSE CURRENT_TIMESTAMP END,
             status = 'closed',
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`,
        id
      );
    } else {
      await this.db.run("UPDATE exams SET status = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?", status, id);
    }
    // P1-1 快照固化：阅卷开始/结考时冻结应考名单，之后调班不改历史判断
    if (status === "grading" || status === "closed") {
      try {
        const { ensureExamParticipants } = await import("../services/examParticipants");
        await ensureExamParticipants(this.db, id);
      } catch {}
    }
  }

  async createScanBatch(examId: number, name: string, createdBy?: number): Promise<number> {
    const result = await this.db.run("INSERT INTO scan_batches (exam_id, name, created_by) VALUES (?, ?, ?)",
      examId, name, createdBy ?? null);
    return result.lastInsertRowid;
  }

  async addScanRecord(input: ScanRecordInput): Promise<number> {
    let expiresAt = input.expires_at;
    if (!expiresAt) {
      const d = new Date();
      d.setDate(d.getDate() + 30);
      expiresAt = databaseTimestamp(d);
    }
    const result = await this.db.run(
      "INSERT INTO scan_records (batch_id, file_path, file_name, student_number, student_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
      input.batch_id, input.file_path, input.file_name,
      input.student_number ?? null, input.student_id ?? null, expiresAt
    );
    return result.lastInsertRowid;
  }

  /**
   * @deprecated 主流程从未调用此方法（persistGradingResults 直接写 question_scores.selected_options）。
   * objective_recognitions 表在当前版本中始终为空，仅作为历史遗留回退源。
   * 如需写入识别结果，请优先考虑写入 question_scores.selected_options。
   */
  async saveRecognition(recordId: number, blockId: string, questionNumber: number, selectedOptions: string[], confidence?: number): Promise<void> {
    await this.db.run(
      "REPLACE INTO objective_recognitions (record_id, block_id, question_number, selected_options, confidence) VALUES (?, ?, ?, ?, ?)",
      recordId, blockId, questionNumber, JSON.stringify(selectedOptions), confidence ?? null);
  }

  async saveObjectiveGrade(recordId: number, questionNumber: number, blockId: string, score: number, maxScore: number, isCorrect: number): Promise<void> {
    await this.db.run(
      "REPLACE INTO objective_grades (record_id, question_number, block_id, score, max_score, is_correct) VALUES (?, ?, ?, ?, ?, ?)",
      recordId, questionNumber, blockId, score, maxScore, isCorrect);
  }

  async saveStudentScore(examId: number, studentId: number, objectiveScore: number, subjectiveScore: number): Promise<void> {
    const obj = roundScore(objectiveScore);
    const subj = roundScore(subjectiveScore);
    const total = roundScore(obj + subj);
    const gradedAt = databaseTimestamp();
    const upsertSQL = buildUpsertSQL(
      this.db.dialect,
      "student_scores",
      ["exam_id", "student_id", "objective_score", "subjective_score", "total_score", "graded_at"],
      ["exam_id", "student_id"],
      ["objective_score", "subjective_score", "total_score", "graded_at"]
    );
    // ON CONFLICT 仅更新分数列，保留 rank/percentile/assigned_score/manually_modified 等
    await captureExamClasses(this.db, examId, studentId);
    await this.db.run(upsertSQL, examId, studentId, obj, subj, total, gradedAt);
  }

  async getExamResults(examId: number): Promise<Array<{
    student_id: number; student_number: string; name: string;
    total_score: number; objective_score: number; subjective_score: number;
  }>> {
    return await this.db.all(`SELECT ss.*, u.student_number, u.name
      FROM student_scores ss JOIN users u ON u.id = ss.student_id
      WHERE ss.exam_id = ? ORDER BY ss.total_score DESC`, examId);
  }

  async finishBatch(batchId: number): Promise<void> {
    await this.db.run("UPDATE scan_batches SET status = 'done', finished_at = CURRENT_TIMESTAMP WHERE id = ?", batchId);
  }

  async finishBatchWithOutcome(
    batchId: number,
    status: "done" | "partial" | "error",
    successCount: number,
    failureCount: number,
    errorSummary: string | null
  ): Promise<void> {
    await this.db.run(
      `UPDATE scan_batches
       SET status = ?, success_count = ?, failure_count = ?, error_summary = ?,
           file_count = ?, finished_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      status, successCount, failureCount, errorSummary,
      successCount + failureCount, batchId
    );
  }
}
