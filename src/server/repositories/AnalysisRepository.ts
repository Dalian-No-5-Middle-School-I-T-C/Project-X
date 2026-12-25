import { getMysqlDb } from "../db";
import type { DbAdapter } from "../db";
import { EXAM_NOT_SOFT_DELETED_SQL, GROUP_MEMBER_NOT_SOFT_DELETED_SQL } from "../../apps/answer-card/server/middleware";
import { competitionRank } from "../../shared/ranking";
import { scoreRateChange, scoreRateOf } from "../../shared/scoreProgress";
import { rankPercentile } from "../services/rankingUpdate";
import { getAnalysisThresholds, DEFAULT_ANALYSIS_THRESHOLDS } from "../services/analysisConfig";
import { analysisCache } from "../services/analysisCache";
import { coefficientOfVariation, cronbachAlpha, discriminationByExtremeGroup, difficulty, histogram, histogramSegmentSize, kr20, mean, stdDev, normality, qqPlot } from "../../shared/stats";
import { CardRepository } from "./CardRepository";
import { objectiveQuestionDefinitions } from "../../shared/grading";
import { examClassJoin, examClassPredicate, examDisplayClass, examClassId, examClassJoinedAt } from "../services/examClassMemberships";
import type {
  BorderlineLineKind, BorderlineResponse, BorderlineStudentItem, ClassComparisonClassSummary,
  ClassComparisonOptionStat, ClassComparisonQuestionStat, ClassComparisonResponse, ClassKnowledgeResponse,
  ClassScoreSummary, ComparableExamItem, ComparableResponse, CrossExamAttendanceMode, CrossExamClassSummary,
  CrossExamGroup, CrossExamTotalExam, CrossExamTotalMode,
  CrossExamTotalRequest, CrossExamTotalResponse, CrossExamTotalRow,
  DistributionResult, ExamMetrics, ErrorRateLevel, ExamFilterItem, ExamOverview,
  GroupClassComparisonResponse, GroupMetrics, GroupQuestionAnalysisResponse,
  GroupSubjectMetric, OptionAnalysisQuestion, OptionAnalysisResponse,
  OptionStat, QuestionAnalysisItem, QuestionStudentScore,
  PreviousExamComparison, ScoreSummary, ScoreTrendPoint, StudentRankingItem, StudentTrendPoint,
  SubjectDeviationItem, SubjectDeviationResponse, SubjectQualityPoint, SubjectQualityResponse, SubjectZScore, WrongQuestionRow
} from "../../shared/types";

export interface ExportRow {
  className: string; studentNumber: string; name: string; totalScore: number;
  classRank: number | ""; gradeRank: number; objectiveScore: number; subjectiveScore: number;
  questionScores: (number | "")[];
}
export interface ExportData { students: ExportRow[]; questionHeaders: string[]; }

/**
 * 「当前班级」统一口径（B12 修复「学生名单回到调班前班级」；评审修订：排除归档关系）。
 *
 * 历史问题：归班口径不一致 —— 下钻详情用 joined_at DESC（最新），而偏科/临界生/跨考等
 * 查询用 MIN(class_id)（最旧）。学生只有一次调班记录时两者等价；但 class_students 主键是
 * (class_id, student_id)，多班/残留会产生多行关联，此时 MIN(class_id) 必然命中旧班，
 * 表现为「调班后仍显示旧班级」。
 *
 * 统一为：**在读班级优先**（班级与其所属年级均未归档），再取 joined_at 最新（同刻并列
 * 取 class_id 最大），学生的关联全部归档时回落到最新归档归属。此前只按 joined_at DESC、
 * class_id DESC 选取，加入时间相同且归档班 id 更大时会选中归档班——学生成长曲线的
 * 班均分因此取到归档班（评审实测：应为 30 却显示 73.3）。与 DISPLAY_CLASS_ORDER
 * （成绩表/导出展示班级）同一优先级。
 */
export const CURRENT_CLASS_SUBQUERY = (studentColumn: string): string =>
  `(SELECT cs_cur.class_id FROM class_students cs_cur
     JOIN classes c_cur ON c_cur.id = cs_cur.class_id
     JOIN grades g_cur ON g_cur.id = c_cur.grade_id
     WHERE cs_cur.student_id = ${studentColumn}
     ORDER BY (c_cur.archived_at IS NULL AND g_cur.archived_at IS NULL) DESC,
              cs_cur.joined_at DESC, cs_cur.class_id DESC
     LIMIT 1)`;

/** 生成「每生一行当前班级」的可 LEFT JOIN 子查询（MariaDB 兼容：ORDER BY + 子查询取首条）。 */
export const CURRENT_CLASS_JOIN_SUBQUERY =
  `SELECT cs_pick.student_id, cs_pick.class_id FROM class_students cs_pick
     WHERE cs_pick.class_id = (SELECT cs_inner.class_id FROM class_students cs_inner
       JOIN classes c_in ON c_in.id = cs_inner.class_id
       JOIN grades g_in ON g_in.id = c_in.grade_id
       WHERE cs_inner.student_id = cs_pick.student_id
       ORDER BY (c_in.archived_at IS NULL AND g_in.archived_at IS NULL) DESC,
                cs_inner.joined_at DESC, cs_inner.class_id DESC
       LIMIT 1)`;

function classFilter(classId?: number): { join: string; where: string; params: unknown[] } {
  if (classId === undefined) return { join: "", where: "", params: [] };
  if (classId === 0) return { join: "", where: `AND ${examClassPredicate("ss.student_id", "ss.exam_id", true)}`, params: [] };
  return { join: "", where: `AND ${examClassPredicate("ss.student_id", "ss.exam_id")}`, params: [classId] };
}
function classFilterQs(classId?: number): { join: string; where: string; params: unknown[] } {
  if (classId === undefined) return { join: "", where: "", params: [] };
  if (classId === 0) return { join: "", where: `AND ${examClassPredicate("qs.student_id", "qs.exam_id", true)}`, params: [] };
  return { join: "", where: `AND ${examClassPredicate("qs.student_id", "qs.exam_id")}`, params: [classId] };
}

function round1(v: number): number { return Math.round(v * 10) / 10; }
/** Zero denotes unavailable: a partial sum is not the full score of an aggregate. */
function sumKnownFullScores(scores: number[]): number {
  return scores.length > 0 && scores.every(score => Number.isFinite(score) && score > 0)
    ? scores.reduce((sum, score) => sum + score, 0)
    : 0;
}
function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0; if (sorted.length === 1) return sorted[0];
  const index = (sorted.length - 1) * p; const lower = Math.floor(index), upper = Math.ceil(index);
  if (lower === upper) return sorted[lower];
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}
function errorRateLevel(rate: number, tiers: [number, number, number] = DEFAULT_ANALYSIS_THRESHOLDS.errorTiers): ErrorRateLevel {
  if (rate >= tiers[0]) return "high"; if (rate >= tiers[1]) return "medium"; if (rate >= tiers[2]) return "low"; return "none";
}
function emptyErrorRateBuckets() { return { low: 0, medium: 0, high: 0 }; }
function countErrorRateBuckets(qs: QuestionAnalysisItem[]) {
  return qs.reduce((b, q) => { if (q.errorRateLevel !== "none") b[q.errorRateLevel]++; return b; }, emptyErrorRateBuckets());
}
function placeholders(v: unknown[]): string { return v.map(() => "?").join(","); }

/**
 * 成绩表 / 导出「展示班级」的排序键（配合每生取首行去重使用）。
 *
 * 评审 P2：只按 c.id ASC 去重时，已转入新班的学生会命中 id 更小的归档旧班，
 * 未筛选成绩表/导出显示旧班与其班排。展示班级必须**先选在读班级**（班级与其年级
 * 均未归档），再按 joined_at 最新、同刻取 class_id 最大——与「当前班级」子查询
 * （CURRENT_CLASS_*，v2.5.7 分支引入）同一口径。学生的关联全部归档时（毕业班级）
 * 回落到最新归档归属，保证历史考试的导出仍有班级可看。
 * 注意 c.id IS NOT NULL 守卫：LEFT JOIN 产生的「无班级」行不得按在读参与竞选。
 */
const DISPLAY_CLASS_ORDER = `
      (c.id IS NOT NULL AND c.archived_at IS NULL AND g.archived_at IS NULL) DESC,
      ${examClassJoinedAt()} DESC,
      c.id DESC`;

function normalizeExamIds(v: Array<number | string | null | undefined> | undefined): number[] {
  const s = new Set<number>(); const r: number[] = [];
  for (const raw of v ?? []) { const id = Number(raw); if (Number.isInteger(id) && id > 0 && !s.has(id)) { s.add(id); r.push(id); } }
  return r;
}
function dateOnly(v: string | null | undefined): string | null { if (!v) return null; return String(v).slice(0, 10); }
function addDays(d: string, n: number): string { return new Date(new Date(`${d}T00:00:00.000Z`).getTime() + n * 86400000).toISOString().slice(0, 10); }
const OPTION_LABELS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ".split("");

type ObjectiveDef = { mode: string; optionCount: number; maxScore: number; answerKey: string[] };

export class AnalysisRepository {
  /** 每次取当前连接。恢复备份会关掉旧库并重置适配器，启动时缓存的实例不能继续用。 */
  private get db(): DbAdapter { return getMysqlDb(); }
  private cardRepo = new CardRepository();

  async getExamClasses(examId: number): Promise<Array<{ classId: number; className: string; gradeName?: string }>> {
    const classes = await this.db.all(`SELECT DISTINCT ${examClassId()} as classId, c.name as className, g.name as gradeName FROM student_scores ss ${examClassJoin("ss.student_id", "ss.exam_id")} JOIN classes c ON c.id = ${examClassId()} LEFT JOIN grades g ON g.id = c.grade_id WHERE ss.exam_id = ? ORDER BY g.sort_order, c.sort_order, c.name`, examId);
    const unknown = await this.db.get(`SELECT COUNT(*) as count FROM student_scores ss WHERE ss.exam_id = ? AND ${examClassPredicate("ss.student_id", "ss.exam_id", true)}`, examId) as { count: number };
    const result = classes.map((c: any) => ({ ...c, gradeName: c.gradeName ?? undefined }));
    return unknown.count > 0 ? [...result, { classId: 0, className: "未知班级", gradeName: "无年级" }] : result;
  }

  async getExam(examId: number): Promise<{ name: string } | undefined> {
    return await this.db.get("SELECT name FROM exams WHERE id = ?", examId) ?? undefined;
  }

  async getExamFilterItemsByIds(examIds: number[]): Promise<ExamFilterItem[]> {
    const ids = normalizeExamIds(examIds);
    if (ids.length === 0) return [];
    return await this.db.all(`SELECT e.id, e.name, e.subject, e.grade_id, g.name as grade_name, date(COALESCE(ac.exam_date, e.created_at)) as exam_date, e.status, COUNT(ss.exam_id) as graded_count, ROUND(AVG(ss.total_score), 1) as avg_score, CASE WHEN e.assigned_formula IS NOT NULL AND e.assigned_formula != '' THEN 1 ELSE 0 END as has_assigned_score FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id LEFT JOIN grades g ON g.id = e.grade_id LEFT JOIN student_scores ss ON ss.exam_id = e.id WHERE e.id IN (${placeholders(ids)}) GROUP BY e.id ORDER BY date(COALESCE(ac.exam_date, e.created_at)) ASC, e.id ASC`, ...ids);
  }

  async listExamGroups(createdBy?: number): Promise<CrossExamGroup[]> {
    const rows = createdBy == null
      ? await this.db.all("SELECT * FROM exam_groups WHERE source IN ('cross-manual', 'week') ORDER BY updated_at DESC, id DESC")
      : await this.db.all("SELECT * FROM exam_groups WHERE created_by = ? AND source IN ('cross-manual', 'week') ORDER BY updated_at DESC, id DESC", createdBy);
    const results: CrossExamGroup[] = [];
    for (const row of rows as any[]) results.push(await this.hydrateExamGroup(row));
    return results;
  }

  async getExamGroup(groupId: number): Promise<CrossExamGroup | null> {
    const row = await this.db.get("SELECT * FROM exam_groups WHERE id = ?", groupId);
    return row ? await this.hydrateExamGroup(row) : null;
  }

  async createExamGroup(params: { name: string; examIds: number[]; source?: string; startDate?: string | null; endDate?: string | null; gradeId?: number | null; createdBy?: number | null }): Promise<CrossExamGroup> {
    const examIds = normalizeExamIds(params.examIds);
    if (examIds.length === 0) throw new Error("考试组至少需要一场考试");
    const groupId = await this.db.transaction(async (tx) => {
      const info = await tx.run("INSERT INTO exam_groups (name, source, start_date, end_date, grade_id, created_by) VALUES (?, ?, ?, ?, ?, ?)", params.name.trim(), params.source ?? "manual", params.startDate ?? null, params.endDate ?? null, params.gradeId ?? null, params.createdBy ?? null);
      const gid = info.lastInsertRowid;
      for (let i = 0; i < examIds.length; i++) {
        await tx.run("INSERT INTO exam_group_members (group_id, exam_id, sort_order) VALUES (?, ?, ?)", gid, examIds[i], i);
      }
      return gid;
    });
    return (await this.getExamGroup(groupId))!;
  }

  async deleteExamGroup(groupId: number, userId: number, isAdmin: boolean): Promise<boolean> {
    const row = await this.db.get("SELECT created_by FROM exam_groups WHERE id = ?", groupId) as any;
    if (!row) return false;
    if (!isAdmin && row.created_by !== userId) return false;
    await this.db.run("DELETE FROM exam_groups WHERE id = ?", groupId);
    return true;
  }

  async getExamIdsForDatePackage(params: { startDate?: string; endDate?: string; gradeId?: number; subject?: string; visibleExamIds?: number[] | null }): Promise<number[]> {
    const endDate = params.endDate || new Date().toISOString().slice(0, 10);
    const startDate = params.startDate || addDays(endDate, -6);
    if (params.visibleExamIds && params.visibleExamIds.length === 0) return [];
    // #246 auto_delete：软删除考试不进入周包/跨考统计
    let sql = `SELECT e.id FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id WHERE date(COALESCE(ac.exam_date, e.created_at)) >= date(?) AND date(COALESCE(ac.exam_date, e.created_at)) <= date(?) AND ${EXAM_NOT_SOFT_DELETED_SQL}`;
    const q: unknown[] = [startDate, endDate];
    if (params.gradeId) { sql += " AND e.grade_id = ?"; q.push(params.gradeId); }
    if (params.subject) { sql += " AND e.subject = ?"; q.push(params.subject); }
    if (params.visibleExamIds) { sql += ` AND e.id IN (${placeholders(params.visibleExamIds)})`; q.push(...params.visibleExamIds); }
    sql += " ORDER BY date(COALESCE(ac.exam_date, e.created_at)) ASC, e.id ASC";
    return (await this.db.all(sql, ...q) as Array<{ id: number }>).map(r => r.id);
  }

  async getCrossExamTotal(request: CrossExamTotalRequest, options?: { visibleExamIds?: number[] | null; onlyPublished?: boolean; participatedByStudentId?: number }): Promise<CrossExamTotalResponse> {
    const mode = request.mode;
    const group = mode === "group" && request.groupId ? await this.getExamGroup(request.groupId) : null;
    let examIds = mode === "week"
      ? await this.getExamIdsForDatePackage({ startDate: request.startDate, endDate: request.endDate, gradeId: request.gradeId, subject: request.subject, visibleExamIds: options?.visibleExamIds })
      : mode === "group" ? group?.examIds ?? []
      : normalizeExamIds(request.examIds);
    if (options?.visibleExamIds) { const v = new Set(options.visibleExamIds); examIds = examIds.filter(id => v.has(id)); }
    // PR #256（v41）：学生端跨考聚合仅统计已公布考试（教师端不受限），在考试集合解析后统一过滤
    if (options?.onlyPublished) { examIds = await this.filterPublishedExamIds(examIds); }
    // PR #312 CR7：week/month 等日期模式没有调用者给定的考试集合，走不到路由那道
    // 「明确集合」参与校验，于是学生能读到范围内任意考试的姓名、学号与分数。
    // 集合在此解析完（含公布过滤）后再按「本人参与」收敛，与明确集合模式同一口径。
    if (options?.participatedByStudentId != null) { examIds = await this.filterParticipatedExamIds(examIds, options.participatedByStudentId); }
    examIds = normalizeExamIds(examIds);
    if (examIds.length === 0) return this.emptyCrossExamTotal(mode, group);
    const exams = await this.getCrossExamTotalExams(examIds);
    const examOrder = new Map(exams.map((e, i) => [e.id, i]));
    const totalFullScore = round1(sumKnownFullScores(exams.map(e => e.fullScore)));
    const scores = await this.getCrossExamScoreRows(examIds, request.gradeId, request.classId);
    const byStudent = new Map<number, CrossExamTotalRow>();
    for (const score of scores) {
      const existing = byStudent.get(score.student_id);
      const row = existing ?? { studentId: score.student_id, studentNumber: score.student_number ?? "", studentName: score.name ?? "", className: score.class_name ?? "未知班级", classId: score.class_id, gradeName: score.grade_name, totalScore: 0, totalFullScore, scoreRate: null, attendedCount: 0, absentCount: 0, gradeRank: 0, classRank: 0, scores: exams.map(e => ({ examId: e.id, score: null, absent: true })) };
      const idx = examOrder.get(score.exam_id);
      if (idx != null) { row.scores[idx] = { examId: score.exam_id, score: round1(Number(score.total_score)), absent: false }; }
      byStudent.set(score.student_id, row);
    }
    let rows = Array.from(byStudent.values()).map(row => {
      const att = row.scores.filter(c => !c.absent && c.score != null);
      return { ...row, totalScore: round1(att.reduce((s, c) => s + Number(c.score), 0)), attendedCount: att.length, absentCount: exams.length - att.length, scoreRate: totalFullScore > 0 ? round1((round1(att.reduce((s, c) => s + Number(c.score), 0)) / totalFullScore) * 100) : null };
    });
    if ((request.attendanceMode ?? "all") === "full") rows = rows.filter(r => r.absentCount === 0);
    rows.sort((a, b) => b.totalScore - a.totalScore || a.studentNumber.localeCompare(b.studentNumber));
    competitionRank(rows, r => r.totalScore, (r, rank) => { r.gradeRank = rank; });
    const byClass = new Map<string, CrossExamTotalRow[]>();
    for (const row of rows) { const k = row.classId == null ? "__unknown__" : String(row.classId); if (!byClass.has(k)) byClass.set(k, []); byClass.get(k)!.push(row); }
    for (const cr of byClass.values()) { cr.sort((a, b) => b.totalScore - a.totalScore); competitionRank(cr, r => r.totalScore, (r, rank) => { r.classRank = rank; }); }
    rows.sort((a, b) => a.gradeRank - b.gradeRank);
    return { mode, group, exams, rows, classSummaries: this.buildCrossExamClassSummaries(rows), summary: this.buildCrossExamSummary(rows, exams.length, totalFullScore) };
  }

  /** 概览走内存 LRU 缓存（建议 6），写入口（改分/扫描/阈值/标注）负责失效。 */
  async getExamOverview(examId: number, classId?: number): Promise<ExamOverview> {
    const cacheKey = `overview:${examId}:${classId ?? "all"}`;
    return analysisCache.getOrCompute(cacheKey, () => this.computeExamOverview(examId, classId));
  }

  private async computeExamOverview(examId: number, classId?: number): Promise<ExamOverview> {
    const c = classFilter(classId);
    const thresholds = await getAnalysisThresholds();
    // Bugfix: 使用 GROUP BY + MAX 代替 DISTINCT，避免同一题 max_score 不一致时 fullScore 膨胀
    const fullScore = await this.resolveExamFullScore(examId);
    // 满分不可知（历史考试既无答题卡又无逐题满分）时，0 只是占位而不是真实满分：
    // 按 0 算及格/优秀线会让所有非负分数同时算及格与优秀（评审 P1），也不出分桶。
    const scoreKnown = fullScore > 0;
    const passLine = scoreKnown ? fullScore * thresholds.passRate : 0;
    const excellentLine = scoreKnown ? fullScore * thresholds.excellentRate : 0;
    const stats = await this.db.get(`SELECT COUNT(*) as gradedCount, ROUND(AVG(ss.total_score), 1) as avgScore, AVG(ss.total_score) as avgScoreRaw, ROUND(MAX(ss.total_score), 1) as maxScore, ROUND(MIN(ss.total_score), 1) as minScore, SUM(CASE WHEN ss.total_score >= ? THEN 1 ELSE 0 END) as passCount, SUM(CASE WHEN ss.total_score >= ? THEN 1 ELSE 0 END) as excellentCount FROM student_scores ss ${c.join} WHERE ss.exam_id = ? ${c.where}`, passLine, excellentLine, examId, ...c.params) as any;
    // N+1 收敛：分布/整体分位数/各班汇总一次取分后 JS 分桶，替代逐段 COUNT 与逐班 getScoreSummary
    const filteredScores = await this.fetchExamScores(examId, c);
    const overallScores = classId === undefined ? filteredScores : await this.fetchExamScores(examId, classFilter(undefined));
    const classSummaries = await this.getClassScoreSummaries(examId);
    if (!stats || stats.gradedCount === 0) {
      return { fullScore, totalStudents: 0, gradedCount: 0, avgScore: 0, maxScore: 0, minScore: 0, stdDev: 0, passRate: 0, excellentRate: 0, passScore: round1(passLine), excellentScore: round1(excellentLine), distribution: [], scoreSummary: null, overallScoreSummary: this.buildScoreSummary(overallScores), classSummaries, highErrorQuestionCount: 0, errorRateBuckets: emptyErrorRateBuckets() };
    }
    // 标准差减数用未四舍五入的真实均值，避免 0.1 舍入对小样本方差的系统性偏差
    const meanBase = stats.avgScoreRaw ?? stats.avgScore;
    const stdDevRow = await this.db.get(`SELECT ROUND(SQRT(AVG((ss.total_score - ?) * (ss.total_score - ?))), 1) as stdDev FROM student_scores ss ${c.join} WHERE ss.exam_id = ? ${c.where}`, meanBase, meanBase, examId, ...c.params) as any;
    // 分桶统一走 histogram 的半开区间语义（floor(v/step)），与分布接口口径一致，避免 59.5 这类小数落段错位
    const distribution = scoreKnown ? histogram(filteredScores, fullScore, thresholds.segmentSize) : [];
    const qa = await this.getQuestionAnalysis(examId, classId);
    const eb = countErrorRateBuckets(qa);
    if (!scoreKnown) {
      return { fullScore: 0, totalStudents: stats.gradedCount, gradedCount: stats.gradedCount, avgScore: stats.avgScore, maxScore: stats.maxScore, minScore: stats.minScore, stdDev: stdDevRow?.stdDev ?? 0, passRate: 0, excellentRate: 0, passScore: 0, excellentScore: 0, distribution: [], scoreSummary: this.buildScoreSummary(filteredScores), overallScoreSummary: this.buildScoreSummary(overallScores), classSummaries, highErrorQuestionCount: eb.high, errorRateBuckets: eb };
    }
    return { fullScore, totalStudents: stats.gradedCount, gradedCount: stats.gradedCount, avgScore: stats.avgScore, maxScore: stats.maxScore, minScore: stats.minScore, stdDev: stdDevRow?.stdDev ?? 0, passRate: Math.round((stats.passCount / stats.gradedCount) * 100), excellentRate: Math.round((stats.excellentCount / stats.gradedCount) * 100), passScore: round1(passLine), excellentScore: round1(excellentLine), distribution, scoreSummary: this.buildScoreSummary(filteredScores), overallScoreSummary: this.buildScoreSummary(overallScores), classSummaries, highErrorQuestionCount: eb.high, errorRateBuckets: eb };
  }

  async getClassScoreSummaries(examId: number): Promise<ClassScoreSummary[]> {
    const classes = await this.getExamClasses(examId);
    // N+1 收敛：一次 LEFT JOIN 拉全部成绩并按 class_id 分桶（classId=null 即无班级记录 → 未知班级）
    const rows = await this.db.all(
      `SELECT ss.total_score as totalScore, ${examClassId()} as classId
       FROM student_scores ss
       ${examClassJoin("ss.student_id", "ss.exam_id")}
       WHERE ss.exam_id = ?`,
      examId
    ) as Array<{ totalScore: number; classId: number | null }>;
    const byClass = new Map<number | null, number[]>();
    for (const r of rows) {
      const list = byClass.get(r.classId) ?? [];
      list.push(Number(r.totalScore));
      byClass.set(r.classId, list);
    }
    const results: ClassScoreSummary[] = [];
    const seen = new Set<number>();
    for (const item of classes) {
      if (seen.has(item.classId)) continue;
      seen.add(item.classId);
      const bucket = byClass.get(item.classId === 0 ? null : item.classId);
      if (!bucket) continue;
      // 与旧 getScoreSummary 一致：无该班成绩时跳过，其余排序后算分位数
      const summary = this.buildScoreSummary(bucket.filter(Number.isFinite).sort((a, b) => a - b));
      if (summary) results.push({ ...item, summary });
    }
    return results;
  }

  /** 拉取某场考试（按班级过滤）的全部 total_score 升序列表，供分布/分位数复用，避免逐段 COUNT。 */
  private async fetchExamScores(examId: number, c: { join: string; where: string; params: unknown[] }): Promise<number[]> {
    const rows = await this.db.all(`SELECT ss.total_score as totalScore FROM student_scores ss ${c.join} WHERE ss.exam_id = ? ${c.where} ORDER BY ss.total_score ASC`, examId, ...c.params) as Array<{ totalScore: number }>;
    return rows.map(r => Number(r.totalScore)).filter(s => Number.isFinite(s));
  }

  /** 由升序分数列表构建分位数汇总（与旧 getScoreSummary 行为一致）。 */
  private buildScoreSummary(scores: number[]): ScoreSummary | null {
    if (scores.length === 0) return null;
    const sum = scores.reduce((a, b) => a + b, 0);
    return { min: round1(scores[0]), q1: round1(percentile(scores, 0.25)), median: round1(percentile(scores, 0.5)), q3: round1(percentile(scores, 0.75)), max: round1(scores[scores.length - 1]), avg: round1(sum / scores.length), count: scores.length };
  }

  async getScoreSummary(examId: number, classId?: number): Promise<ScoreSummary | null> {
    return this.buildScoreSummary(await this.fetchExamScores(examId, classFilter(classId)));
  }

  async findPreviousExam(examId: number): Promise<{ id: number; name: string } | null> {
    const row = await this.db.get(
      `SELECT e.id, e.name
       FROM exams e
       LEFT JOIN answer_cards ac ON ac.id = e.card_id
       CROSS JOIN exams current_exam
       LEFT JOIN answer_cards current_card ON current_card.id = current_exam.card_id
       WHERE current_exam.id = ?
         AND e.subject = current_exam.subject
         AND COALESCE(e.grade_id, -1) = COALESCE(current_exam.grade_id, -1)
         AND e.id != current_exam.id
         AND COALESCE(ac.exam_date, e.start_time, e.end_time, e.created_at)
             < COALESCE(current_card.exam_date, current_exam.start_time, current_exam.end_time, current_exam.created_at)
       ORDER BY COALESCE(ac.exam_date, e.start_time, e.end_time, e.created_at) DESC
       LIMIT 1`,
      examId
    ) as { id: number; name: string } | undefined;
    return row ?? null;
  }

  async getPreviousExamComparison(examId: number, classId?: number): Promise<PreviousExamComparison> {
    const empty: PreviousExamComparison = {
      prevExamId: null,
      prevExamName: null,
      prevAvgScore: null,
      prevPassRate: null,
      avgScoreChange: null,
      avgScoreRateChange: null,
      passRateChange: null
    };
    const prevExam = await this.findPreviousExam(examId);
    if (!prevExam) return empty;

    const [current, previous] = await Promise.all([
      this.getExamOverview(examId, classId),
      this.getExamOverview(prevExam.id, classId)
    ]);
    if (current.gradedCount === 0 || previous.gradedCount === 0) {
      return {
        ...empty,
        prevExamId: prevExam.id,
        prevExamName: prevExam.name,
        prevAvgScore: previous.gradedCount > 0 ? previous.avgScore : null,
        prevPassRate: previous.gradedCount > 0 && previous.fullScore > 0 ? previous.passRate : null
      };
    }

    return {
      prevExamId: prevExam.id,
      prevExamName: prevExam.name,
      prevAvgScore: previous.avgScore,
      prevPassRate: previous.fullScore > 0 ? previous.passRate : null,
      // 绝对均分差只作展示：两届满分不同时长短不可比（issue #345）
      avgScoreChange: round1(current.avgScore - previous.avgScore),
      avgScoreRateChange: scoreRateChange(
        scoreRateOf(current.avgScore, current.fullScore),
        scoreRateOf(previous.avgScore, previous.fullScore)
      ),
      // 缺少任一届满分时，及格率没有可比较的基准；均分变化仍然有效。
      passRateChange: current.fullScore > 0 && previous.fullScore > 0
        ? current.passRate - previous.passRate
        : null
    };
  }

  async getScoreTrend(subject: string, classId?: number, visibleExamIds?: number[] | null): Promise<ScoreTrendPoint[]> {
    const s = subject.trim(); if (!s) return [];
    // 可见范围：null=全部；空数组=无可见考试；非空=白名单
    if (visibleExamIds != null && visibleExamIds.length === 0) return [];
    const scopeSql = visibleExamIds == null
      ? ""
      : ` AND e.id IN (${visibleExamIds.map(() => "?").join(",")})`;
    const scopeParams = visibleExamIds ?? [];
    const gradeRows = await this.db.all(`SELECT e.id as examId, e.name as examName, e.subject as subject, COALESCE(e.start_time, e.end_time, e.created_at) as examTime, ROUND(AVG(ss.total_score), 1) as gradeAvg, COUNT(*) as gradeCount FROM exams e JOIN student_scores ss ON ss.exam_id = e.id WHERE e.subject = ? AND ${EXAM_NOT_SOFT_DELETED_SQL}${scopeSql} GROUP BY e.id ORDER BY COALESCE(e.start_time, e.end_time, e.created_at) ASC, e.id ASC`, s, ...scopeParams) as any[];
    if (classId === undefined) return gradeRows.map(r => ({ examId: r.examId, examName: r.examName, subject: r.subject, examTime: r.examTime, gradeAvg: r.gradeAvg, gradeCount: r.gradeCount }));
    const classRows = classId === 0
      ? await this.db.all(`SELECT e.id as examId, ROUND(AVG(ss.total_score), 1) as classAvg, COUNT(*) as classCount FROM exams e JOIN student_scores ss ON ss.exam_id = e.id WHERE e.subject = ? AND ${EXAM_NOT_SOFT_DELETED_SQL}${scopeSql} AND ${examClassPredicate("ss.student_id", "ss.exam_id", true)} GROUP BY e.id`, s, ...scopeParams) as any[]
      : await this.db.all(`SELECT e.id as examId, ROUND(AVG(ss.total_score), 1) as classAvg, COUNT(*) as classCount FROM exams e JOIN student_scores ss ON ss.exam_id = e.id ${examClassJoin("ss.student_id", "ss.exam_id")} WHERE e.subject = ? AND ${EXAM_NOT_SOFT_DELETED_SQL}${scopeSql} AND ${examClassId()} = ? GROUP BY e.id`, s, ...scopeParams, classId) as any[];
    const m = new Map(classRows.map(r => [r.examId, r]));
    return gradeRows.map(r => ({ ...r, classAvg: m.get(r.examId)?.classAvg ?? null, classCount: m.get(r.examId)?.classCount ?? 0 }));
  }

  /**
   * Issue #264 / PR #303 审查 P1：偏科分析需要「跨科」考试集合。
   * 取每个学科最近的一场（可按 perSubject 取多场）供面板默认勾选；
   * 单科考试集合会让相对个人基线的算法永远无法成立（bySubject.size 恒为 1）。
   *
   * PR #303 审查 P2：必须限定到「当前年级 / 当前班级」的作用域。此前只按可见性收敛，
   * 对视全可见的账号等于全校范围取卷——他年级更新的考试会把本班候选整批顶掉，
   * 而面板又会带上 classId 过滤，结果是班级维度静默算成空集。作用域由 getExamScope 提供。
   */
  async getLatestExamPerSubject(options: {
    perSubject?: number;
    visibleExamIds?: number[] | null;
    gradeId?: number | null;
    classId?: number | null;
    /**
     * true 时只取年级统考（class_id 为空）。
     * 用于「全部班级」视图：锚点考试本身就是年级统考时，不能放任某个班的最新考试
     * 顶掉统考候选——否则他班学生只覆盖到部分学科，相对落差恒 0、预警静默丢失。
     */
    gradeWideOnly?: boolean;
  } = {}): Promise<ScoreTrendPoint[]> {
    const perSubject = Math.max(1, options.perSubject ?? 1);
    const visibleExamIds = options.visibleExamIds;
    if (visibleExamIds != null && visibleExamIds.length === 0) return [];

    const conditions: string[] = [];
    const params: unknown[] = [];
    if (visibleExamIds != null) {
      conditions.push(`e.id IN (${visibleExamIds.map(() => "?").join(",")})`);
      params.push(...visibleExamIds);
    }
    if (options.gradeId != null) {
      // 未标注年级的历史考试（grade_id 为空）不参与排除，避免静默丢掉候选
      conditions.push("(e.grade_id = ? OR e.grade_id IS NULL)");
      params.push(options.gradeId);
    }
    if (options.classId != null) {
      // 班级维度：本班考试 + 年级统考（class_id 为空），不把同年级其它班的考试算进候选
      conditions.push("(e.class_id = ? OR e.class_id IS NULL)");
      params.push(options.classId);
    } else if (options.gradeWideOnly) {
      // 全部班级视图：只认年级统考，避免单个班的最新考试顶掉统考候选
      conditions.push("e.class_id IS NULL");
    }
    const scopeSql = conditions.length > 0 ? ` AND ${conditions.join(" AND ")}` : "";
    // 与 getScoreTrend 同口径：只取已有成绩的未删除考试，时间升序后各学科截取尾部
    const rows = await this.db.all(
      `SELECT e.id as examId, e.name as examName, e.subject as subject,
              COALESCE(e.start_time, e.end_time, e.created_at) as examTime,
              ROUND(AVG(ss.total_score), 1) as gradeAvg, COUNT(*) as gradeCount
       FROM exams e
       JOIN student_scores ss ON ss.exam_id = e.id
       WHERE e.subject IS NOT NULL AND e.subject <> '' AND ${EXAM_NOT_SOFT_DELETED_SQL}${scopeSql}
       GROUP BY e.id
       ORDER BY COALESCE(e.start_time, e.end_time, e.created_at) ASC, e.id ASC`,
      ...params
    ) as Array<{ examId: number; examName: string; subject: string; examTime: string; gradeAvg: number; gradeCount: number }>;
    const bySubject = new Map<string, ScoreTrendPoint[]>();
    for (const r of rows) {
      const list = bySubject.get(r.subject) ?? [];
      list.push({ examId: r.examId, examName: r.examName, subject: r.subject, examTime: r.examTime, gradeAvg: r.gradeAvg, gradeCount: r.gradeCount });
      if (list.length > perSubject) list.shift();
      bySubject.set(r.subject, list);
    }
    return Array.from(bySubject.values()).flat().sort((a, b) => a.subject.localeCompare(b.subject, "zh-CN") || a.examTime.localeCompare(b.examTime));
  }

  /**
   * 取某场考试的年级 / 班级锚点，供跨科候选按同年级收敛。
   * 班级为空（年级统考）时只锚年级，避免把年级统考排除在候选之外。
   */
  async getExamScope(examId: number): Promise<{ gradeId: number | null; classId: number | null } | null> {
    const row = await this.db.get<{ grade_id: number | null; class_id: number | null }>(
      "SELECT grade_id, class_id FROM exams WHERE id = ?",
      examId
    );
    if (!row) return null;
    return {
      gradeId: row.grade_id == null ? null : Number(row.grade_id),
      classId: row.class_id == null ? null : Number(row.class_id),
    };
  }

  async getStudentRanking(examId: number, classId?: number): Promise<StudentRankingItem[]> {
    const c = classFilter(classId);
    const thresholds = await getAnalysisThresholds();
    const tiers = thresholds.errorTiers;
    const lowRatio = thresholds.subjectiveLowScoreRatio;
    // N+1 收敛：把逐行 2 个相关子查询改为「每题聚合派生表 LEFT JOIN + 主查询 GROUP BY」。
    // 派生表按 (exam_id, student_id) 每生一行，避免因 class_students 多班级行导致误乘计数。
    const rows = await this.db.all(`
      SELECT u.student_number, u.name, ss.total_score, ss.objective_score, ss.subjective_score,
             COALESCE(MAX(qsum.low_count), 0) as low_score_count,
             COALESCE(MAX(qsum.q_count), 0) as question_count
      FROM student_scores ss
      JOIN users u ON u.id = ss.student_id
      LEFT JOIN (
        SELECT qs.exam_id, qs.student_id,
               SUM(CASE WHEN qs.score < qs.max_score * ? THEN 1 ELSE 0 END) as low_count,
               COUNT(*) as q_count
        FROM question_scores qs
        WHERE qs.exam_id = ?
        GROUP BY qs.exam_id, qs.student_id
      ) qsum ON qsum.exam_id = ss.exam_id AND qsum.student_id = ss.student_id
      ${c.join}
      WHERE ss.exam_id = ? ${c.where}
      GROUP BY ss.student_id, u.student_number, u.name, ss.total_score, ss.objective_score, ss.subjective_score
      ORDER BY ss.total_score DESC
    `, lowRatio, examId, examId, ...c.params) as any[];
    const items = rows.map((r: any) => ({ rank: 0, studentNumber: r.student_number, studentName: r.name, totalScore: r.total_score, objectiveScore: r.objective_score, subjectiveScore: r.subjective_score, lowScoreCount: r.low_score_count ?? 0, questionCount: r.question_count ?? 0, errorRate: (r.question_count ?? 0) > 0 ? Math.round((r.low_score_count ?? 0) / (r.question_count ?? 1) * 100) : 0, errorRateLevel: errorRateLevel((r.question_count ?? 0) > 0 ? Math.round((r.low_score_count ?? 0) / (r.question_count ?? 1) * 100) : 0, tiers) }));
    competitionRank(items, r => r.totalScore, (r, rank) => { r.rank = rank; });
    return items;
  }

  async getQuestionAnalysis(examId: number, classId?: number): Promise<QuestionAnalysisItem[]> {
    const c = classFilterQs(classId);
    // 总分映射基于 student_scores（ss 别名），必须使用 classFilter（其 JOIN 引用 ss.student_id）；
    // 若误用 classFilterQs（JOIN 引用 qs.student_id）会在带 classId 的查询里报“no such column: qs.student_id”。
    const totals = await this.getExamTotalsMap(examId, classFilter(classId));
    return this.computeQuestionAnalysis(examId, c, totals);
  }

  private async getExamTotalsMap(examId: number, c: { join: string; where: string; params: unknown[] }): Promise<Map<number, number>> {
    const rows = await this.db.all(`SELECT ss.student_id, ss.total_score FROM student_scores ss ${c.join} WHERE ss.exam_id = ? ${c.where}`, examId, ...c.params) as Array<{ student_id: number; total_score: number }>;
    const m = new Map<number, number>();
    for (const r of rows) m.set(r.student_id, Number(r.total_score));
    return m;
  }

  private async getKnowledgePointsMap(examId: number): Promise<Map<number, string>> {
    const exam = await this.db.get(`SELECT card_id FROM exams WHERE id = ?`, examId) as { card_id: string | null } | undefined;
    const m = new Map<number, string>();
    if (!exam?.card_id) return m;
    const rows = await this.db.all(`SELECT question_number, point_text FROM knowledge_points WHERE card_id = ? ORDER BY question_number, sort_order`, exam.card_id) as Array<{ question_number: number; point_text: string }>;
    for (const r of rows) {
      const q = Number(r.question_number);
      m.set(q, (m.get(q) ? m.get(q) + "；" : "") + (r.point_text ?? ""));
    }
    return m;
  }

  /** 计算逐题分析（含难度 P 与区分度 D），D 的分组基准由 totalsMap 决定 */
  private async computeQuestionAnalysis(examId: number, c: { join: string; where: string; params: unknown[] }, totalsMap: Map<number, number>): Promise<QuestionAnalysisItem[]> {
    const thresholds = await getAnalysisThresholds();
    const tiers = thresholds.errorTiers;
    const lowRatio = thresholds.subjectiveLowScoreRatio;
    const rows = await this.db.all(`SELECT qs.question_number, qs.score_type as question_type, ROUND(AVG(qs.score), 1) as avgScore, MAX(qs.max_score) as maxScore, COUNT(*) as totalCount, SUM(CASE WHEN qs.score >= qs.max_score THEN 1 ELSE 0 END) as correctCount, SUM(CASE WHEN qs.score < qs.max_score THEN 1 ELSE 0 END) as objectiveErrorCount, SUM(CASE WHEN qs.score < qs.max_score * ? THEN 1 ELSE 0 END) as subjectiveLowScoreCount FROM question_scores qs ${c.join} WHERE qs.exam_id = ? ${c.where} GROUP BY qs.question_number, qs.score_type ORDER BY CASE WHEN MAX(qs.max_score) > 0 THEN AVG(qs.score) / MAX(qs.max_score) ELSE 1 END ASC`, lowRatio, examId, ...c.params) as any[];
    // 逐学生小题得分（用于区分度极端组法）
    const qsRows = await this.db.all(`SELECT qs.student_id, qs.question_number, qs.score_type, qs.score FROM question_scores qs ${c.join} WHERE qs.exam_id = ? ${c.where}`, examId, ...c.params) as Array<{ student_id: number; question_number: number; score_type: string; score: number }>;
    const byQuestion = new Map<string, { studentIds: number[]; scores: Map<number, number> }>();
    for (const r of qsRows) {
      const key = `${r.question_number}:${r.score_type}`;
      let g = byQuestion.get(key);
      if (!g) { g = { studentIds: [], scores: new Map() }; byQuestion.set(key, g); }
      g.studentIds.push(r.student_id);
      g.scores.set(r.student_id, Number(r.score));
    }
    const knowledgePoints = await this.getKnowledgePointsMap(examId);
    return rows.map((r: any) => {
      const isObj = r.question_type === "objective";
      const errCnt = isObj ? r.objectiveErrorCount : r.subjectiveLowScoreCount;
      const errRate = r.totalCount > 0 ? Math.round((errCnt / r.totalCount) * 100) : 0;
      const key = `${r.question_number}:${r.question_type}`;
      const g = byQuestion.get(key);
      let disc = 0;
      if (g && g.studentIds.length > 0) {
        const itemScores: number[] = [];
        const tot: number[] = [];
        for (const sid of g.studentIds) {
          const t = totalsMap.get(sid);
          if (t == null) continue;
          itemScores.push(g.scores.get(sid)!);
          tot.push(t);
        }
        disc = discriminationByExtremeGroup(itemScores, tot, r.maxScore);
      }
      return {
        questionNumber: String(r.question_number),
        questionType: isObj ? "客观" : "主观",
        scoreRate: r.maxScore > 0 ? Math.round((r.avgScore / r.maxScore) * 100) : 0,
        correctRate: isObj && r.totalCount > 0 ? Math.round((r.correctCount / r.totalCount) * 100) : null,
        avgScore: r.avgScore,
        maxScore: r.maxScore,
        errorCount: errCnt,
        errorRate: errRate,
        errorRateLevel: errorRateLevel(errRate, tiers),
        totalCount: r.totalCount,
        difficulty: r.maxScore > 0 ? Math.round((r.avgScore / r.maxScore) * 1000) / 1000 : 0,
        discrimination: disc,
        knowledgePoint: knowledgePoints.get(Number(r.question_number)) ?? null
      };
    });
  }

  /** 普通考试整体难度/区分度指标（D = 逐题区分度均值） */
  async getExamMetrics(examId: number, classId?: number): Promise<ExamMetrics> {
    const ov = await this.getExamOverview(examId, classId);
    const fullScore = await this.resolveExamFullScore(examId);
    const qa = await this.getQuestionAnalysis(examId, classId);
    const disc = qa.length > 0 ? qa.reduce((s, q) => s + (q.discrimination ?? 0), 0) / qa.length : 0;
    // 信度样本与参考人数/逐题区分度同口径：带班级筛选时按该班 student_scores 参与者集合过滤
    const reliabilityParticipants = classId === undefined
      ? undefined
      : Array.from((await this.getExamTotalsMap(examId, classFilter(classId))).keys());
    return {
      difficulty: fullScore > 0 ? Math.round((ov.avgScore / fullScore) * 1000) / 1000 : 0,
      discrimination: Math.round(disc * 1000) / 1000,
      fullScore,
      avgScore: ov.avgScore,
      gradedCount: ov.gradedCount,
      reliability: await this.getExamReliability(examId, reliabilityParticipants),
      cv: coefficientOfVariation(ov.stdDev, ov.avgScore)
    };
  }

  /** 单场考试信度：纯客观卷用 KR-20（二分计分），含主观题用 Cronbach α（原始得分）。
   * 剔除作答不完整的学生；题数 <2 或有效样本 <2 时返回 null（无法评估）。
   * participantIds：可选参与者集合（班级筛选/大考逐科按 totals 口径），缺省为全部作答学生。 */
  private async getExamReliability(examId: number, participantIds?: Iterable<number>): Promise<number | null> {
    const ids = participantIds === undefined ? undefined : Array.from(participantIds);
    if (ids !== undefined && ids.length === 0) return null;
    const idClause = ids !== undefined ? `AND qs.student_id IN (${placeholders(ids)})` : "";
    const rows = await this.db.all(
      `SELECT qs.student_id, qs.question_number, qs.score_type, qs.score, qs.max_score
       FROM question_scores qs
       WHERE qs.exam_id = ? ${idClause}`, examId, ...(ids ?? [])
    ) as Array<{ student_id: number; question_number: number; score_type: string; score: number; max_score: number }>;
    if (rows.length === 0) return null;
    const qKeys = Array.from(new Set(rows.map((r) => String(r.question_number)))).sort((a, b) => Number(a) - Number(b));
    if (qKeys.length < 2) return null;
    const byStudent = new Map<number, Map<string, { score: number; maxScore: number; isObjective: boolean }>>();
    let hasSubjective = false;
    for (const r of rows) {
      if (r.score_type !== "objective") hasSubjective = true;
      const m = byStudent.get(Number(r.student_id)) ?? new Map();
      if (!m.has(String(r.question_number))) {
        m.set(String(r.question_number), { score: Number(r.score), maxScore: Number(r.max_score), isObjective: r.score_type === "objective" });
      }
      byStudent.set(Number(r.student_id), m);
    }
    const matrix: number[][] = [];
    for (const m of byStudent.values()) {
      if (m.size !== qKeys.length) continue; // 作答不完整的学生剔除
      const row: number[] = [];
      let complete = true;
      for (const key of qKeys) {
        const qv = m.get(key);
        if (!qv) { complete = false; break; }
        row.push(hasSubjective ? qv.score : (qv.maxScore > 0 && qv.score >= qv.maxScore ? 1 : 0));
      }
      if (complete) matrix.push(row);
    }
    if (matrix.length < 2) return null;
    return hasSubjective ? cronbachAlpha(matrix) : kr20(matrix);
  }

  /** 大考总体信度：以「各科总分为题目、参与者为样本」的 Cronbach α（须 ≥2 科、≥2 生） */
  private async getGroupReliability(examIds: number[], participantIds: number[], track: "all" | "arts" | "science" = "all"): Promise<number | null> {
    if (examIds.length < 2 || participantIds.length < 2) return null;
    const trackClause = track === "all" ? "" : "AND u.track = ?";
    const rows = await this.db.all(
      `SELECT ss.student_id, ss.exam_id, ss.total_score
       FROM student_scores ss
       JOIN users u ON u.id = ss.student_id
       WHERE ss.exam_id IN (${placeholders(examIds)}) AND ss.student_id IN (${placeholders(participantIds)}) ${trackClause}`,
      ...examIds, ...participantIds, ...(track !== "all" ? [track] : [])
    ) as Array<{ student_id: number; exam_id: number; total_score: number }>;
    const byStudent = new Map<number, Map<number, number>>();
    for (const r of rows) {
      const m = byStudent.get(Number(r.student_id)) ?? new Map();
      m.set(Number(r.exam_id), Number(r.total_score));
      byStudent.set(Number(r.student_id), m);
    }
    const matrix: number[][] = [];
    for (const m of byStudent.values()) {
      if (m.size !== examIds.length) continue; // 缺科学生剔除（与 only_full 口径一致）
      matrix.push(examIds.map((id) => m.get(id) ?? 0));
    }
    if (matrix.length < 2) return null;
    return cronbachAlpha(matrix);
  }

  /** 逐题下钻：全班每人得分（联表 users/classes/knowledge_points） */
  async getQuestionStudentScores(examId: number, questionNumber: string | number, classId?: number): Promise<QuestionStudentScore[]> {
    const classScope = classId === undefined
      ? { where: "", params: [] as unknown[] }
      : classId === 0
        ? { where: `AND ${examClassPredicate("qs.student_id", "qs.exam_id", true)}`, params: [] as unknown[] }
        : { where: `AND ${examClassPredicate("qs.student_id", "qs.exam_id")}`, params: [classId] as unknown[] };
    const displayClassConstraint = classId !== undefined && classId > 0 ? `AND ${examClassId("cs_display")} = ?` : "";
    const displayClassParams = displayClassConstraint ? [classId] : [];
    const rows = await this.db.all(`
      SELECT qs.student_id, qs.score, qs.max_score, u.student_number, u.name,
             (SELECT c.name FROM users display_user
               ${examClassJoin("display_user.id", "qs.exam_id", "cs_display")}
               JOIN classes c ON c.id = ${examClassId("cs_display")}
               JOIN grades g_disp ON g_disp.id = c.grade_id
              WHERE display_user.id = qs.student_id ${displayClassConstraint}
              ORDER BY (c.archived_at IS NULL AND g_disp.archived_at IS NULL) DESC,
                       ${examClassJoinedAt("cs_display")} DESC, ${examClassId("cs_display")} DESC
              LIMIT 1) as class_name
      FROM question_scores qs
      JOIN users u ON u.id = qs.student_id
      WHERE qs.exam_id = ? AND qs.question_number = ? ${classScope.where}
      ORDER BY qs.score DESC
    `, ...displayClassParams, examId, questionNumber, ...classScope.params) as any[];
    const kpMap = await this.getKnowledgePointsMap(examId);
    return rows.map((r: any) => {
      const maxScore = Number(r.max_score);
      const score = Number(r.score);
      return {
        studentId: r.student_id,
        studentNumber: r.student_number ?? "",
        name: r.name ?? "",
        className: r.class_name ?? null,
        score,
        maxScore,
        scoreRate: maxScore > 0 ? Math.round((score / maxScore) * 100) : 0,
        isFull: maxScore > 0 && score >= maxScore,
        knowledgePoint: kpMap.get(Number(questionNumber)) ?? null
      };
    });
  }

  /** 普通考试分布（subject=全卷；class=各班） */
  async getExamDistribution(examId: number, mode: "subject" | "class"): Promise<DistributionResult[]> {
    const thresholds = await getAnalysisThresholds();
    const fullScore = await this.resolveExamFullScore(examId);
    if (mode === "subject") {
      const rows = await this.db.all(`SELECT total_score FROM student_scores WHERE exam_id = ? ORDER BY total_score ASC`, examId) as any[];
      const scores = rows.map((r: any) => Number(r.total_score)).filter(Number.isFinite);
      const qa = await this.getQuestionAnalysis(examId);
      const disc = qa.length > 0 ? qa.reduce((s, q) => s + (q.discrimination ?? 0), 0) / qa.length : 0;
      return [this.buildDistribution("subject", "total", "全卷分布", fullScore, thresholds.segmentSize, scores, disc)];
    }
    const classes = await this.getExamClasses(examId);
    const results: DistributionResult[] = [];
    for (const cls of classes) {
      const c = classFilter(cls.classId);
      const rows = await this.db.all(`SELECT ss.total_score as totalScore FROM student_scores ss ${c.join} WHERE ss.exam_id = ? ${c.where} ORDER BY ss.total_score ASC`, examId, ...c.params) as any[];
      const scores = rows.map((r: any) => Number(r.totalScore)).filter(Number.isFinite);
      const qa = await this.getQuestionAnalysis(examId, cls.classId);
      const disc = qa.length > 0 ? qa.reduce((s, q) => s + (q.discrimination ?? 0), 0) / qa.length : 0;
      results.push(this.buildDistribution("class", String(cls.classId), cls.className, fullScore, thresholds.segmentSize, scores, disc));
    }
    return results;
  }

  private buildDistribution(scope: "subject" | "total" | "class", scopeId: string, label: string, fullScore: number, segmentSize: number, scores: number[], discrimination: number): DistributionResult {
    // 满分不可知时不出分桶：按 0 分桶只会得到误导性的「0-0」一段（评审 P1）。
    const bins = fullScore > 0 ? histogram(scores, fullScore, segmentSize) : [];
    const m = mean(scores);
    const sd = stdDev(scores);
    const norm = normality(scores);
    const P = scores.length > 0 ? difficulty(m, fullScore) : 0;
    return {
      scope, scopeId, label, fullScore, segmentSize: histogramSegmentSize(fullScore, segmentSize),
      bins,
      mean: round1(m),
      stdDev: round1(sd),
      normality: norm,
      difficulty: P,
      discrimination: Math.round(discrimination * 1000) / 1000,
      sampleSize: scores.length,
      assignedAvailable: false,
      qq: scores.length >= 3 ? qqPlot(scores, m, sd) : []
    };
  }

  // ── 大考聚合 ─────────────────────────────────────

  /** 大考整体 + 逐科难度/区分度 */
  /** 文理分科（Issue #177）：考试组内科目归属映射 */
  private async getGroupMemberTrackMap(groupId: number): Promise<Map<number, string>> {
    // #246 auto_delete：软删除成员考试不参与大考组全部统计（该方法是组指标的成员唯一入口）
    const rows = await this.db.all<{ exam_id: number; track_type: string | null }>(
      `SELECT egm.exam_id, egm.track_type FROM exam_group_members egm
       WHERE egm.group_id = ? AND ${GROUP_MEMBER_NOT_SOFT_DELETED_SQL}
       ORDER BY egm.sort_order, egm.exam_id`,
      groupId
    );
    const map = new Map<number, string>();
    for (const row of rows) map.set(Number(row.exam_id), row.track_type || "common");
    return map;
  }

  /** 文理分科（Issue #177）：按筛选返回应纳入统计的科目 id 列表 */
  private groupMemberIdsForTrack(members: Map<number, string>, track: "all" | "arts" | "science"): number[] {
    if (track === "all") return Array.from(members.keys());
    return Array.from(members.entries())
      .filter(([, trackType]) => trackType === "common" || trackType === track)
      .map(([examId]) => examId);
  }

  async getGroupMetrics(groupId: number, track: "all" | "arts" | "science" = "all"): Promise<GroupMetrics> {
    const group = await this.getExamGroup(groupId);
    if (!group) return { difficulty: 0, discrimination: 0, totalFullScore: 0, totalAvg: 0, memberCount: 0, participantCount: 0, reliability: null, cv: null, subjects: [] };
    const memberMap = await this.getGroupMemberTrackMap(groupId);
    const examIds = this.groupMemberIdsForTrack(memberMap, track);
    if (examIds.length === 0) return { difficulty: 0, discrimination: 0, totalFullScore: 0, totalAvg: 0, memberCount: 0, participantCount: 0, reliability: null, cv: null, subjects: [] };
    const qa = await this.getGroupQuestionAnalysis(groupId, track);
    const fullScores = await this.getExamFullScoreMap(examIds);
    const totalFullScore = sumKnownFullScores(examIds.map(id => fullScores.get(id) ?? 0));
    const totals = await this.getGroupTotalsMap(groupId, track);
    const totalAvg = totals.size > 0 ? mean(Array.from(totals.values())) : 0;
    const totalScores = Array.from(totals.values());
    // 逐科参数：复用各科的统计（按大考参与者口径），不再硬编码为 0
    const thresholds = await getAnalysisThresholds();
    const subjects: GroupSubjectMetric[] = [];
    for (const s of qa.subjects) {
      const fullScore = s.fullScore;
      // 科的及格/优秀线 = 该科满分 × 全局阈值（与 getGroupClassComparison 对总分用 totalFull × 阈值口径一致）
      // 该科满分不可知时不按 0 算线（否则全部算及格且优秀），只回 0 表示无依据
      const subjectScoreKnown = fullScore > 0;
      const passLine = subjectScoreKnown ? Math.round(fullScore * thresholds.passRate * 10) / 10 : 0;
      const excellentLine = subjectScoreKnown ? Math.round(fullScore * thresholds.excellentRate * 10) / 10 : 0;
      const c = classFilterQs(undefined);
      // B6：stdDev 用 E[X²]−E[X]² 总体σ公式（与单科「减真实均值」结果一致）。
      // 不用 STDDEV_POP：SQLite 无此聚合函数（仅 MariaDB 有），会导致大考 metrics 接口在默认 SQLite 部署下报错。
      const stat = await this.db.get(
        `SELECT COUNT(*) AS gradedCount, ROUND(AVG(ss.total_score), 1) AS avgScore, ROUND(MAX(ss.total_score), 1) AS maxScore, ROUND(MIN(ss.total_score), 1) AS minScore, ROUND(SQRT(AVG(ss.total_score * ss.total_score) - AVG(ss.total_score) * AVG(ss.total_score)), 1) AS stdDev,
                ROUND(SUM(CASE WHEN ss.total_score >= ? THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 0) AS passRate,
                ROUND(SUM(CASE WHEN ss.total_score >= ? THEN 1 ELSE 0 END) * 100.0 / COUNT(*), 0) AS excellentRate
         FROM student_scores ss ${c.join}
         WHERE ss.exam_id = ? AND ss.student_id IN (${totals.size > 0 ? Array.from(totals.keys()).map(() => "?").join(",") : "SELECT 0 WHERE 0"}) ${c.where}`,
        passLine, excellentLine, s.examId, ...Array.from(totals.keys()), ...c.params
      ) as any;
      subjects.push({
        examId: s.examId, examName: s.examName, subject: s.subject,
        gradedCount: stat?.gradedCount ?? 0,
        avgScore: stat?.avgScore ?? s.avgScore,
        maxScore: stat?.maxScore ?? 0,
        minScore: stat?.minScore ?? 0,
        stdDev: stat?.stdDev ?? 0,
        passRate: subjectScoreKnown ? (stat?.passRate ?? 0) : 0,
        excellentRate: subjectScoreKnown ? (stat?.excellentRate ?? 0) : 0,
        fullScore, hasAssignedScore: false,
        difficulty: s.difficulty, discrimination: s.discrimination,
        reliability: await this.getExamReliability(s.examId, totals.keys()),
        cv: coefficientOfVariation(stat?.stdDev ?? 0, stat?.avgScore ?? 0)
      });
    }
    const disc = subjects.length > 0 ? subjects.reduce((s, x) => s + (x.discrimination ?? 0), 0) / subjects.length : 0;
    const overallStd = stdDev(totalScores);
    return {
      difficulty: totalFullScore > 0 ? Math.round((totalAvg / totalFullScore) * 1000) / 1000 : 0,
      discrimination: Math.round(disc * 1000) / 1000,
      totalFullScore: Math.round(totalFullScore * 10) / 10,
      totalAvg: Math.round(totalAvg * 10) / 10,
      memberCount: examIds.length,
      participantCount: totals.size,
      reliability: await this.getGroupReliability(examIds, Array.from(totals.keys()), track),
      cv: coefficientOfVariation(overallStd, totalAvg),
      subjects
    };
  }

  /** 大考逐题分析（整体 + 逐科），D 分组基准=大考总分 */
  async getGroupQuestionAnalysis(groupId: number, track: "all" | "arts" | "science" = "all"): Promise<GroupQuestionAnalysisResponse> {
    const group = await this.getExamGroup(groupId);
    const empty: GroupQuestionAnalysisResponse = { overall: { difficulty: 0, discrimination: 0, sampleSize: 0 }, subjects: [] };
    if (!group) return empty;
    const memberMap = await this.getGroupMemberTrackMap(groupId);
    const examIds = this.groupMemberIdsForTrack(memberMap, track);
    if (examIds.length === 0) return empty;
    const totals = await this.getGroupTotalsMap(groupId, track);
    const participantIds = Array.from(totals.keys());
    const participantFilter = participantIds.length > 0
      ? { join: "", where: `AND qs.student_id IN (${participantIds.map(() => "?").join(",")})`, params: participantIds }
      : { join: "", where: "AND 1=0", params: [] };
    // N+1 收敛：满分与考试元信息一次性批量取（缺题分数据时按统一兜底口径，见 getExamFullScoreMap）
    const fullByExam = await this.getExamFullScoreMap(examIds);
    const examRows = await this.db.all(
      `SELECT id, name, subject FROM exams WHERE id IN (${placeholders(examIds)})`,
      ...examIds
    ) as Array<{ id: number; name: string; subject: string | null }>;
    const examById = new Map<number, { name: string; subject: string | null }>(
      examRows.map((r) => [Number(r.id), { name: r.name, subject: r.subject }])
    );
    const avgRows = participantIds.length > 0
      ? await this.db.all(
          `SELECT ss.exam_id, COUNT(*) AS sampleSize, ROUND(AVG(ss.total_score), 1) AS avg
           FROM student_scores ss
           WHERE ss.exam_id IN (${placeholders(examIds)})
             AND ss.student_id IN (${placeholders(participantIds)})
           GROUP BY ss.exam_id`,
          ...examIds,
          ...participantIds
        ) as Array<{ exam_id: number; sampleSize: number; avg: number | null }>
      : [];
    const avgByExam = new Map<number, { sampleSize: number; avg: number }>(
      avgRows.map((r) => [Number(r.exam_id), { sampleSize: Number(r.sampleSize), avg: r.avg ?? 0 }])
    );
    const subjects: GroupQuestionAnalysisResponse["subjects"] = [];
    let discSum = 0;
    // ponytail: 逐题的 computeQuestionAnalysis 仍按考试逐个跑（每题要查知识库/极端组）。
    // 年级规模无碍；若一场大考科目数变多且出现慢查询，再把 qs 聚合按 exam_id 批量化。
    for (const examId of examIds) {
      const items = await this.computeQuestionAnalysis(examId, participantFilter, totals);
      const fullScore = fullByExam.get(examId) ?? 0;
      const avgRow = avgByExam.get(examId) ?? { sampleSize: 0, avg: 0 };
      const avgScore = avgRow.avg;
      const subjectSampleSize = avgRow.sampleSize;
      const disc = items.length > 0 ? items.reduce((s, q) => s + (q.discrimination ?? 0), 0) / items.length : 0;
      const exam = examById.get(examId);
      discSum += disc;
      subjects.push({
        examId, subject: exam?.subject ?? "", examName: exam?.name ?? String(examId),
        fullScore, avgScore, difficulty: fullScore > 0 ? Math.round((avgScore / fullScore) * 1000) / 1000 : 0,
        discrimination: Math.round(disc * 1000) / 1000, sampleSize: subjectSampleSize, questions: items
      });
    }
    const overallDisc = subjects.length > 0 ? discSum / subjects.length : 0;
    const totalFullScore = sumKnownFullScores(subjects.map(x => x.fullScore));
    const totalAvg = subjects.reduce((s, x) => s + x.avgScore, 0);
    return {
      overall: {
        difficulty: totalFullScore > 0 ? Math.round((totalAvg / totalFullScore) * 1000) / 1000 : 0,
        discrimination: Math.round(overallDisc * 1000) / 1000,
        sampleSize: totals.size
      },
      subjects
    };
  }

  /** 大考总分（逐学生跨成员考试合计）
   *
   * 遵守 exam_groups 表的两个核心策略：
   * - `only_full_participants = 1`：只统计参加全部成员考试的学生（用 `COUNT(DISTINCT exam_id) = member_count` 过滤）；
   *   即缺一科即被排除，避免被当「低分」拉低均分与难度系数。
   * - `total_score_mode = 'assigned'`：当该成员考试设置了 `assigned_formula`（赋分公式）时，
   *   使用 `assigned_score`；否则回退到 `total_score`。这样大考总分按业务策略口径汇总。 */
  private async getGroupTotalsMap(groupId: number, track: "all" | "arts" | "science" = "all"): Promise<Map<number, number>> {
    const m = new Map<number, number>();
    const memberMap = await this.getGroupMemberTrackMap(groupId);
    const examIds = this.groupMemberIdsForTrack(memberMap, track);
    if (examIds.length === 0) return m;
    const cfg = await this.db.get(
      `SELECT COALESCE(only_full_participants, 0) AS only_full, COALESCE(total_score_mode, 'raw') AS mode FROM exam_groups WHERE id = ?`,
      groupId
    ) as { only_full: number; mode: string } | undefined;
    const onlyFull = !!(cfg && cfg.only_full);
    const useAssigned = !!(cfg && cfg.mode === "assigned");
    const scoreExpr = useAssigned
      ? `CASE WHEN e.assigned_formula IS NOT NULL AND e.assigned_formula != '' 
              THEN COALESCE(ss.assigned_score, ss.total_score) 
              ELSE ss.total_score END`
      : `ss.total_score`;
    const trackClause = track === "all" ? "" : "AND u.track = ?";
    let sql = `
      SELECT ss.student_id, SUM(${scoreExpr}) AS total
      FROM student_scores ss
      JOIN exams e ON e.id = ss.exam_id
      JOIN users u ON u.id = ss.student_id
      WHERE ss.exam_id IN (${examIds.map(() => "?").join(",")}) ${trackClause}
      GROUP BY ss.student_id
    `;
    if (onlyFull) sql += ` HAVING COUNT(DISTINCT ss.exam_id) = ${examIds.length}`;
    const params: unknown[] = [...examIds];
    if (track !== "all") params.push(track);
    const rows = await this.db.all(sql, ...params) as Array<{ student_id: number; total: number }>;
    for (const r of rows) m.set(r.student_id, Number(r.total));
    return m;
  }

  /** 大考参与者集合：与 getGroupTotalsMap 保持同一口径（用于 getGroupDistribution/ClassComparison
   * 与 exam-groups-analysis 路由的概览/班级查询按参与者过滤）。 */
  async getGroupParticipantIds(groupId: number, track: "all" | "arts" | "science" = "all"): Promise<Set<number>> {
    const totals = await this.getGroupTotalsMap(groupId, track);
    return new Set(totals.keys());
  }

  /** 大考分布（subject=各科；total=总分；class=各班总分）
   * 所有模式按 getGroupTotalsMap 的参与者口径过滤，保持与总指标一致。 */
  async getGroupDistribution(groupId: number, mode: "subject" | "total" | "class", track: "all" | "arts" | "science" = "all"): Promise<DistributionResult[]> {
    const group = await this.getExamGroup(groupId);
    if (!group) return [];
    const memberMap = await this.getGroupMemberTrackMap(groupId);
    const examIds = this.groupMemberIdsForTrack(memberMap, track);
    if (examIds.length === 0) return [];
    const thresholds = await getAnalysisThresholds();
    const totals = await this.getGroupTotalsMap(groupId, track);
    const participants = Array.from(totals.keys());
    const participantClause = participants.length > 0
      ? `AND ss.student_id IN (${participants.map(() => "?").join(",")})`
      : `AND 1=0`;
    const results: DistributionResult[] = [];
    if (mode === "total" || mode === "class") {
      const classRows = await this.db.all(`
        SELECT ss.exam_id, ss.student_id, c.id as class_id, c.name as class_name
        FROM student_scores ss
        ${examClassJoin("ss.student_id", "ss.exam_id")}
        LEFT JOIN classes c ON c.id = ${examClassId()}
        LEFT JOIN grades g ON g.id = c.grade_id
        WHERE ss.exam_id IN (${examIds.map(() => "?").join(",")}) ${participantClause}
        ORDER BY c.id IS NULL ASC, (c.id IS NOT NULL AND c.archived_at IS NULL AND g.archived_at IS NULL) DESC, ${examClassJoinedAt()} DESC, c.id DESC
      `, ...examIds, ...participants) as Array<{ exam_id: number; student_id: number; class_id: number | null; class_name: string | null }>;
      // Each student contributes once per exam-time class, even with several
      // group subjects. Display-class selection must not discard memberships.
      const classesOf = new Map<number, Map<number, string>>();
      for (const r of this.groupReferenceClassRows(classRows, examIds)) {
        const memberships = classesOf.get(r.student_id) ?? new Map<number, string>();
        memberships.set(r.class_id ?? 0, r.class_name ?? "未知班级");
        classesOf.set(r.student_id, memberships);
      }
      const fullScoreMap = await this.getExamFullScoreMap(examIds);
      const totalFull = sumKnownFullScores(examIds.map(id => fullScoreMap.get(id) ?? 0));
      // B9：赋分可用性——模式为 assigned 且存在「带赋分公式并已落库 assigned_score」的成员考试才算点亮
      const assignedCfg = await this.db.get(
        `SELECT COALESCE(total_score_mode, 'raw') AS mode FROM exam_groups WHERE id = ?`, groupId
      ) as { mode: string } | undefined;
      let assignedAvailable = false;
      if (assignedCfg?.mode === "assigned" && totals.size > 0) {
        const hasAssigned = await this.db.get(
          `SELECT 1 FROM exam_group_members egm
           JOIN exams e ON e.id = egm.exam_id
           WHERE egm.group_id = ? AND e.assigned_formula IS NOT NULL AND e.assigned_formula != ''
             AND EXISTS (SELECT 1 FROM student_scores ss2 WHERE ss2.exam_id = e.id AND ss2.assigned_score IS NOT NULL)
             AND ${GROUP_MEMBER_NOT_SOFT_DELETED_SQL}
           LIMIT 1`, groupId
        ) as any;
        assignedAvailable = !!hasAssigned;
      }
      if (mode === "total") {
        const scores = Array.from(totals.values());
        const disc = await this.groupOverallDiscrimination(groupId, track);
        const res = this.buildDistribution("total", "total", "大考总分分布", totalFull, thresholds.segmentSize, scores, disc);
        if (assignedAvailable) {
          // 赋分模式下 bins 已为赋分后总分（getGroupTotalsMap 口径）；附原始分分布作对照
          const rawRows = await this.db.all(`
            SELECT ss.student_id, SUM(ss.total_score) AS total
            FROM student_scores ss
            JOIN users u ON u.id = ss.student_id
            WHERE ss.exam_id IN (${placeholders(examIds)}) AND ss.student_id IN (${participants.map(() => "?").join(",")})
            ${track === "all" ? "" : "AND u.track = ?"}
            GROUP BY ss.student_id
          `, ...examIds, ...participants, ...(track !== "all" ? [track] : [])) as Array<{ student_id: number; total: number }>;
          res.assignedAvailable = true;
          res.assignedBins = totalFull > 0 ? histogram(rawRows.map((r) => Number(r.total)), totalFull, thresholds.segmentSize) : [];
        }
        results.push(res);
      } else {
        // B8：班级分布纳入真实区分度——与 subject/total 模式一致，使用大考整体区分度（原硬编码 0）
        const classDisc = await this.groupOverallDiscrimination(groupId, track);
        const byClass = new Map<number, { className: string; scores: number[] }>();
        for (const [sid, t] of totals) {
          for (const [classId, className] of classesOf.get(sid) ?? new Map([[0, "未知班级"]])) {
            if (!byClass.has(classId)) byClass.set(classId, { className, scores: [] });
            byClass.get(classId)!.scores.push(t);
          }
        }
        for (const [classId, info] of byClass) {
          const classRes = this.buildDistribution("class", String(classId), info.className, totalFull, thresholds.segmentSize, info.scores, classDisc);
          classRes.assignedAvailable = assignedAvailable;
          results.push(classRes);
        }
      }
      return results;
    }
    // N+1 收敛：逐题区分度只需算一次（原实现每个科目都重跑整组题目分析，O(n²)）；
    // 成绩行与考试元信息也批量取出后在内存按科目分组，顺序语义与逐科查询一致。
    const qa = await this.getGroupQuestionAnalysis(groupId, track);
    const scoreRows = participants.length > 0
      ? await this.db.all(
          `SELECT ss.exam_id, ss.total_score FROM student_scores ss
           WHERE ss.exam_id IN (${placeholders(examIds)}) ${participantClause}
           ORDER BY ss.exam_id ASC, ss.total_score ASC`,
          ...examIds,
          ...participants
        ) as Array<{ exam_id: number; total_score: number }>
      : [];
    const scoresByExam = new Map<number, number[]>();
    for (const r of scoreRows) {
      const list = scoresByExam.get(Number(r.exam_id)) ?? [];
      list.push(Number(r.total_score));
      scoresByExam.set(Number(r.exam_id), list);
    }
    const fullByExam = await this.getExamFullScoreMap(examIds);
    const examRows = await this.db.all(
      `SELECT id, name, subject FROM exams WHERE id IN (${placeholders(examIds)})`,
      ...examIds
    ) as Array<{ id: number; name: string; subject: string | null }>;
    const examById = new Map<number, { name: string; subject: string | null }>(
      examRows.map((r) => [Number(r.id), { name: r.name, subject: r.subject }])
    );
    for (const examId of examIds) {
      const scores = (scoresByExam.get(examId) ?? []).filter(Number.isFinite);
      const fullScore = fullByExam.get(examId) ?? 0;
      const exam = examById.get(examId);
      const disc = qa.subjects.find((s) => s.examId === examId)?.discrimination ?? 0;
      results.push(this.buildDistribution("subject", String(examId), exam?.subject ?? exam?.name ?? String(examId), fullScore, thresholds.segmentSize, scores, disc));
    }
    return results;
  }

  private async groupOverallDiscrimination(groupId: number, track: "all" | "arts" | "science" = "all"): Promise<number> {
    const qa = await this.getGroupQuestionAnalysis(groupId, track);
    return qa.overall.discrimination;
  }

  /** For groups spanning a move, totals use the first attended member in group
   * order; subjects retain their own exam-time classes. All memberships of the
   * reference exam are retained, rather than selecting only a display class. */
  private groupReferenceClassRows<T extends { exam_id: number; student_id: number }>(rows: T[], examIds: number[]): T[] {
    const order = new Map(examIds.map((id, index) => [id, index]));
    const first = new Map<number, number>();
    for (const row of rows) {
      const index = order.get(row.exam_id)!;
      first.set(row.student_id, Math.min(first.get(row.student_id) ?? index, index));
    }
    return rows.filter(row => order.get(row.exam_id) === first.get(row.student_id));
  }

  /** 大考班级对比（班级总分统计 + 逐科班级均分对比） */
  async getGroupClassComparison(groupId: number, track: "all" | "arts" | "science" = "all"): Promise<GroupClassComparisonResponse> {
    const group = await this.getExamGroup(groupId);
    const empty: GroupClassComparisonResponse = { fullScore: 0, classes: [], subjectClassSummaries: [] };
    if (!group) return empty;
    const memberMap = await this.getGroupMemberTrackMap(groupId);
    const examIds = this.groupMemberIdsForTrack(memberMap, track);
    if (examIds.length === 0) return empty;
    const thresholds = await getAnalysisThresholds();
    const totals = await this.getGroupTotalsMap(groupId, track);
    const fullScoreMap = await this.getExamFullScoreMap(examIds);
    const totalFull = sumKnownFullScores(examIds.map(id => fullScoreMap.get(id) ?? 0));
    const classRows = await this.db.all(`
      SELECT ss.exam_id, ss.student_id, c.id as class_id, c.name as class_name, g.name as grade_name
      FROM student_scores ss
      ${examClassJoin("ss.student_id", "ss.exam_id")}
      LEFT JOIN classes c ON c.id = ${examClassId()}
      LEFT JOIN grades g ON g.id = c.grade_id
      WHERE ss.exam_id IN (${examIds.map(() => "?").join(",")})
      ORDER BY c.id IS NULL ASC, (c.id IS NOT NULL AND c.archived_at IS NULL AND g.archived_at IS NULL) DESC, ${examClassJoinedAt()} DESC, c.id DESC
    `, ...examIds) as Array<{ exam_id: number; student_id: number; class_id: number | null; class_name: string | null; grade_name: string | null }>;
    const classMeta = new Map<number, { className: string; gradeName?: string }>();
    for (const r of classRows) classMeta.set(r.class_id ?? 0, { className: r.class_name ?? "未知班级", gradeName: r.grade_name ?? undefined });
    const classesOf = new Map<number, Set<number>>();
    for (const r of this.groupReferenceClassRows(classRows, examIds)) {
      const memberships = classesOf.get(r.student_id) ?? new Set<number>();
      memberships.add(r.class_id ?? 0);
      classesOf.set(r.student_id, memberships);
    }

    const byClass = new Map<number, number[]>();
    for (const [sid, t] of totals) {
      for (const cid of classesOf.get(sid) ?? new Set([0])) {
        if (!byClass.has(cid)) byClass.set(cid, []);
        byClass.get(cid)!.push(t);
      }
    }
    const classes: GroupClassComparisonResponse["classes"] = [];
    for (const [classId, scores] of byClass) {
      if (scores.length === 0) continue;
      const sArr = scores.slice().sort((a, b) => a - b);
      const sum = sArr.reduce((a, b) => a + b, 0);
      const avg = sum / sArr.length;
      const variance = sArr.reduce((a, b) => a + (b - avg) ** 2, 0) / sArr.length;
      // 大考满分不可知（成员里有缺满分依据的考试）时不出分桶、不算及格/优秀率，
      // 否则线=0 会把所有非负分数算成及格且优秀（评审 P1）。
      const totalKnown = totalFull > 0;
      const bins = totalKnown ? histogram(sArr, totalFull, thresholds.segmentSize) : [];
      const meta = classMeta.get(classId) ?? { className: "未知班级" };
      classes.push({
        classId, className: meta.className, gradeName: meta.gradeName,
        count: sArr.length,
        avgScore: round1(avg),
        maxScore: round1(sArr[sArr.length - 1]),
        minScore: round1(sArr[0]),
        median: round1(percentile(sArr, 0.5)),
        stdDev: round1(Math.sqrt(variance)),
        // Bugfix: 遵守 getAnalysisThresholds() 配置，不再硬编码 0.6 / 0.9
        passRate: totalKnown ? Math.round((sArr.filter((x) => x >= totalFull * thresholds.passRate).length / sArr.length) * 100) : 0,
        excellentRate: totalKnown ? Math.round((sArr.filter((x) => x >= totalFull * thresholds.excellentRate).length / sArr.length) * 100) : 0,
        distribution: bins
      });
    }
    const participantIds = Array.from(totals.keys());
    const participantClause = participantIds.length > 0
      ? `AND ss.student_id IN (${participantIds.map(() => "?").join(",")})`
      : `AND 1=0`;
    const subjectClassSummaries: GroupClassComparisonResponse["subjectClassSummaries"] = [];
    // N+1 收敛：逐科成绩行 / 满分 / 考试名批量查询，内存按科分组；结果与逐科查询一致。
    const fullByExam = await this.getExamFullScoreMap(examIds);
    const examRows = await this.db.all(
      `SELECT id, name, subject FROM exams WHERE id IN (${placeholders(examIds)})`,
      ...examIds
    ) as Array<{ id: number; name: string; subject: string | null }>;
    const examById = new Map<number, { name: string; subject: string | null }>(
      examRows.map((r) => [Number(r.id), { name: r.name, subject: r.subject }])
    );
    const subjectRows = participantIds.length > 0
      ? await this.db.all(
          `SELECT ss.exam_id, ss.student_id, ss.total_score, c.id as class_id
           FROM student_scores ss
           ${examClassJoin("ss.student_id", "ss.exam_id")}
           LEFT JOIN classes c ON c.id = ${examClassId()}
           WHERE ss.exam_id IN (${placeholders(examIds)}) ${participantClause}`,
          ...examIds,
          ...participantIds
        ) as Array<{ exam_id: number; student_id: number; total_score: number; class_id: number | null }>
      : [];
    const subjectRowsByExam = new Map<number, Array<{ student_id: number; total_score: number; class_id: number | null }>>();
    for (const r of subjectRows) {
      const list = subjectRowsByExam.get(Number(r.exam_id)) ?? [];
      list.push({ student_id: r.student_id, total_score: r.total_score, class_id: r.class_id });
      subjectRowsByExam.set(Number(r.exam_id), list);
    }
    for (const examId of examIds) {
      const fullScore = fullByExam.get(examId) ?? 0;
      const exam = examById.get(examId);
      const rows = subjectRowsByExam.get(examId) ?? [];
      const byCls = new Map<number, number[]>();
      for (const r of rows) {
        const cid = r.class_id ?? 0;
        if (!byCls.has(cid)) byCls.set(cid, []);
        byCls.get(cid)!.push(Number(r.total_score));
      }
      const byClass = Array.from(byCls.entries()).map(([cid, sc]) => ({
        classId: cid,
        avgScore: round1(sc.reduce((a, b) => a + b, 0) / sc.length),
        scoreRate: fullScore > 0 ? Math.round((sc.reduce((a, b) => a + b, 0) / sc.length / fullScore) * 100) : 0
      }));
      subjectClassSummaries.push({ examId, fullScore, subject: exam?.subject ?? exam?.name ?? String(examId), byClass });
    }
    return { fullScore: totalFull, classes, subjectClassSummaries };
  }

  /** 从答题卡解析客观题元数据（题号 → 模式/选项数/满分/标准答案） */
  private async getObjectiveDefs(examId: number): Promise<Map<number, ObjectiveDef>> {
    const defs = new Map<number, ObjectiveDef>();
    const exam = await this.db.get("SELECT card_id FROM exams WHERE id = ?", examId) as { card_id: string | null } | undefined;
    if (!exam?.card_id) return defs;
    const card = await this.cardRepo.findById(exam.card_id);
    if (!card) return defs;
    for (const block of card.bodyBlocks) {
      if (block.type !== "objective") continue;
      for (const def of objectiveQuestionDefinitions(block)) {
        defs.set(def.questionNumber, {
          mode: def.mode, optionCount: def.optionCount,
          maxScore: def.score, answerKey: def.answerKey ?? []
        });
      }
    }
    return defs;
  }

  /** B2: 逐题选项分析 — 每道客观题各选项的选择人数/比例、未答人数、满分率 */
  async getOptionAnalysis(examId: number, classId?: number): Promise<OptionAnalysisResponse> {
    const empty: OptionAnalysisResponse = { hasOptionData: false, questions: [] };
    const defs = await this.getObjectiveDefs(examId);
    if (defs.size === 0) return empty;

    const c = classFilterQs(classId);
    const rows = await this.db.all(`
      SELECT qs.question_number, qs.selected_options, qs.score, qs.max_score
      FROM question_scores qs ${c.join}
      WHERE qs.exam_id = ? AND qs.score_type = 'objective' AND qs.selected_options IS NOT NULL ${c.where}
    `, examId, ...c.params) as Array<{ question_number: number; selected_options: string | null; score: number; max_score: number }>;
    if (rows.length === 0) return empty;

    type Agg = { total: number; unanswered: number; fullScore: number; counts: Map<string, number> };
    const byQuestion = new Map<number, Agg>();
    for (const r of rows) {
      let agg = byQuestion.get(r.question_number);
      if (!agg) { agg = { total: 0, unanswered: 0, fullScore: 0, counts: new Map() }; byQuestion.set(r.question_number, agg); }
      agg.total++;
      if (r.max_score > 0 && r.score >= r.max_score) agg.fullScore++;
      let opts: string[] = [];
      try { opts = r.selected_options ? JSON.parse(r.selected_options) : []; } catch { opts = []; }
      if (opts.length === 0) { agg.unanswered++; continue; }
      for (const o of opts) agg.counts.set(o, (agg.counts.get(o) ?? 0) + 1);
    }

    const questions: OptionAnalysisQuestion[] = [];
    for (const [qNum, def] of Array.from(defs.entries()).sort((a, b) => a[0] - b[0])) {
      const agg = byQuestion.get(qNum);
      const options: OptionStat[] = OPTION_LABELS.slice(0, def.optionCount).map((label) => {
        const count = agg?.counts.get(label) ?? 0;
        return {
          option: label, count,
          rate: agg && agg.total > 0 ? Math.round((count / agg.total) * 100) : 0,
          isCorrect: def.answerKey.includes(label)
        };
      });
      questions.push({
        questionNumber: qNum,
        mode: def.mode,
        optionCount: def.optionCount,
        maxScore: def.maxScore,
        answerKey: def.answerKey,
        correctRate: agg && agg.total > 0 ? Math.round((agg.fullScore / agg.total) * 100) : null,
        answeredCount: agg ? agg.total - agg.unanswered : 0,
        unansweredCount: agg?.unanswered ?? 0,
        options
      });
    }
    return { hasOptionData: true, questions };
  }

  /** B3: 跨班对比 — 总分统计/分段分布/逐题得分率/（可选）逐题选项，按所选班级拆分 */
  async getClassComparison(examId: number, classIds: number[], includeOptions: boolean): Promise<ClassComparisonResponse> {
    const thresholds = await getAnalysisThresholds();
    // Bugfix: 使用 GROUP BY + MAX 代替 DISTINCT，避免同一题 max_score 不一致时 fullScore 膨胀
    const fullScore = await this.resolveExamFullScore(examId);
    // 满分不可知时 0 是占位：按 0 算线会让所有非负分数同时算及格与优秀，分桶也只剩误导性的「0-0」。
    const scoreKnown = fullScore > 0;
    const passLine = scoreKnown ? fullScore * thresholds.passRate : 0;
    const excellentLine = scoreKnown ? fullScore * thresholds.excellentRate : 0;

    const examClasses = await this.getExamClasses(examId);
    const selected = examClasses.filter((cls) => classIds.includes(cls.classId));

    // ① 各班总分统计 + 分段分布
    const classes: ClassComparisonClassSummary[] = [];
    for (const cls of selected) {
      const c = classFilter(cls.classId);
      const rows = await this.db.all(
        `SELECT ss.total_score as totalScore FROM student_scores ss ${c.join} WHERE ss.exam_id = ? ${c.where} ORDER BY ss.total_score ASC`,
        examId, ...c.params
      ) as Array<{ totalScore: number }>;
      const scores = rows.map((r) => Number(r.totalScore)).filter((s) => Number.isFinite(s));
      if (scores.length === 0) continue;
      const sum = scores.reduce((a, b) => a + b, 0);
      const avg = sum / scores.length;
      const variance = scores.reduce((a, b) => a + (b - avg) ** 2, 0) / scores.length;
      const distribution = scoreKnown ? histogram(scores, fullScore, thresholds.segmentSize) : [];
      // Issue #175: 每班难度/区分度（与 getExamMetrics 口径一致：D = 逐题区分度均值）
      const qa = await this.getQuestionAnalysis(examId, cls.classId);
      const disc = qa.length > 0 ? qa.reduce((s, q) => s + (q.discrimination ?? 0), 0) / qa.length : 0;
      classes.push({
        classId: cls.classId, className: cls.className, gradeName: cls.gradeName,
        count: scores.length,
        avgScore: round1(avg),
        maxScore: round1(scores[scores.length - 1]),
        minScore: round1(scores[0]),
        median: round1(percentile(scores, 0.5)),
        stdDev: round1(Math.sqrt(variance)),
        passRate: scoreKnown ? Math.round((scores.filter((s) => s >= passLine).length / scores.length) * 100) : 0,
        excellentRate: scoreKnown ? Math.round((scores.filter((s) => s >= excellentLine).length / scores.length) * 100) : 0,
        difficulty: fullScore > 0 ? Math.round((avg / fullScore) * 1000) / 1000 : 0,
        discrimination: Math.round(disc * 1000) / 1000,
        distribution
      });
    }

    // ② 逐题 × 逐班得分率（客观题含正确率）
    const qMap = new Map<string, ClassComparisonQuestionStat>();
    for (const cls of selected) {
      const c = classFilterQs(cls.classId);
      const rows = await this.db.all(`
        SELECT qs.question_number, qs.score_type, ROUND(AVG(qs.score), 1) as avgScore, MAX(qs.max_score) as maxScore,
               SUM(CASE WHEN qs.score >= qs.max_score THEN 1 ELSE 0 END) as correctCount, COUNT(*) as cnt
        FROM question_scores qs ${c.join}
        WHERE qs.exam_id = ? ${c.where}
        GROUP BY qs.question_number, qs.score_type
      `, examId, ...c.params) as any[];
      for (const r of rows) {
        const key = `${r.question_number}:${r.score_type}`;
        let item = qMap.get(key);
        if (!item) {
          item = { questionNumber: r.question_number, scoreType: r.score_type, maxScore: r.maxScore, byClass: [] };
          qMap.set(key, item);
        }
        item.byClass.push({
          classId: cls.classId,
          scoreRate: r.maxScore > 0 ? Math.round((r.avgScore / r.maxScore) * 100) : 0,
          correctRate: r.score_type === "objective" && r.cnt > 0 ? Math.round((r.correctCount / r.cnt) * 100) : null
        });
      }
    }
    const questionStats = Array.from(qMap.values()).sort((a, b) => a.questionNumber - b.questionNumber);

    // ③ （可选）逐题 × 逐班 × 选项选择率
    let optionStats: ClassComparisonOptionStat[] | undefined;
    if (includeOptions) {
      const defs = await this.getObjectiveDefs(examId);
      if (defs.size > 0) {
        // per class: 题号 → (选项 → 人次)，及每题总行数（rate 基数）
        const perClass: Array<{ classId: number; totals: Map<number, number>; counts: Map<number, Map<string, number>> }> = [];
        let anyRows = 0;
        for (const cls of selected) {
          const c = classFilterQs(cls.classId);
          const rows = await this.db.all(`
            SELECT qs.question_number, qs.selected_options
            FROM question_scores qs ${c.join}
            WHERE qs.exam_id = ? AND qs.score_type = 'objective' AND qs.selected_options IS NOT NULL ${c.where}
          `, examId, ...c.params) as Array<{ question_number: number; selected_options: string | null }>;
          anyRows += rows.length;
          const totals = new Map<number, number>();
          const counts = new Map<number, Map<string, number>>();
          for (const r of rows) {
            totals.set(r.question_number, (totals.get(r.question_number) ?? 0) + 1);
            let opts: string[] = [];
            try { opts = r.selected_options ? JSON.parse(r.selected_options) : []; } catch { opts = []; }
            if (opts.length === 0) continue;
            let m = counts.get(r.question_number);
            if (!m) { m = new Map(); counts.set(r.question_number, m); }
            for (const o of opts) m.set(o, (m.get(o) ?? 0) + 1);
          }
          perClass.push({ classId: cls.classId, totals, counts });
        }
        if (anyRows > 0) {
          optionStats = [];
          for (const [qNum, def] of Array.from(defs.entries()).sort((a, b) => a[0] - b[0])) {
            optionStats.push({
              questionNumber: qNum,
              answerKey: def.answerKey,
              byClass: perClass.map((pc) => {
                const total = pc.totals.get(qNum) ?? 0;
                const counts = pc.counts.get(qNum);
                return {
                  classId: pc.classId,
                  options: OPTION_LABELS.slice(0, def.optionCount).map((label) => {
                    const count = counts?.get(label) ?? 0;
                    return {
                      option: label, count,
                      rate: total > 0 ? Math.round((count / total) * 100) : 0,
                      isCorrect: def.answerKey.includes(label)
                    } as OptionStat;
                  })
                };
              })
            });
          }
        }
      }
    }

    return { fullScore, classes, questionStats, ...(optionStats ? { optionStats } : {}) };
  }

  async getExportData(examId: number, classId?: number): Promise<ExportData> {
    // 与 getScoreTableData 同口径：一名学生可有多行班级关联，导出必须按学生去重；
    // 首行按 DISPLAY_CLASS_ORDER 从考试快照（旧数据回落现有花名册）选出展示班级。
    const memberships = await this.db.all(`SELECT ss.student_id, u.student_number, u.name, ss.total_score, ss.objective_score, ss.subjective_score, c.name as class_name, c.id as class_id FROM student_scores ss JOIN users u ON u.id = ss.student_id ${examClassJoin("ss.student_id", "ss.exam_id")} LEFT JOIN classes c ON c.id = ${examClassId()} LEFT JOIN grades g ON g.id = c.grade_id WHERE ss.exam_id = ? ORDER BY ss.total_score DESC, ss.student_id ASC,${DISPLAY_CLASS_ORDER}`, examId) as any[];
    if (memberships.length === 0) return { students: [], questionHeaders: [] };
    const questionList = await this.db.all(`SELECT question_number, score_type, MAX(max_score) as max_score FROM question_scores WHERE exam_id = ? GROUP BY question_number, score_type ORDER BY question_number`, examId) as any[];
    const qHeaders = questionList.map((q: any) => String(q.question_number));
    const allQS = await this.db.all(`SELECT student_id, question_number, score FROM question_scores WHERE exam_id = ?`, examId) as any[];
    const qsLookup = new Map<number, Map<number, number>>();
    for (const qs of allQS) { if (!qsLookup.has(qs.student_id)) qsLookup.set(qs.student_id, new Map()); qsLookup.get(qs.student_id)!.set(qs.question_number, qs.score); }
    type R = any;
    // 年排按「每生一名考生」计算，班排仍用各班完整成员；班级分组键用 class_id 而非 class_name，
    // 否则两个同名班（不同年级的「一班」）会被并成一个班排名，班排整体失真。
    const uniqueStudents = new Map<number, any>();
    for (const s of memberships) if (!uniqueStudents.has(s.student_id)) uniqueStudents.set(s.student_id, s);
    const allStudents = [...uniqueStudents.values()];
    const gradeRanks = new Map<number, number>();
    competitionRank(allStudents, (r: R) => r.total_score, (r: R, rank: number) => { gradeRanks.set(r.student_id, rank); });
    const graded: R[] = memberships.map((s: any) => ({ ...s, gradeRank: gradeRanks.get(s.student_id)!, classRank: "" }));
    const cg = new Map<number | null, R[]>();
    for (const s of graded) { const k = s.class_id ?? null; if (!cg.has(k)) cg.set(k, []); cg.get(k)!.push(s); }
    for (const g of cg.values()) competitionRank(g, (r: R) => r.total_score, (r: R, rank: number) => { r.classRank = rank; });
    let filtered = graded;
    if (classId === 0) filtered = graded.filter((s: any) => s.class_id == null);
    else if (classId !== undefined) filtered = graded.filter((s: any) => s.class_id === classId);
    else {
      const seen = new Set<number>();
      filtered = graded.filter((s: R) => { if (seen.has(s.student_id)) return false; seen.add(s.student_id); return true; });
    }
    return { students: filtered.map((s: any) => ({ className: s.class_name ?? "未知班级", studentNumber: s.student_number ?? "", name: s.name ?? "", totalScore: s.total_score, classRank: s.classRank, gradeRank: s.gradeRank, objectiveScore: s.objective_score, subjectiveScore: s.subjective_score, questionScores: questionList.map((q: any) => { const m = qsLookup.get(s.student_id); if (!m) return ""; const sc = m.get(q.question_number); return sc !== undefined ? sc : ""; }) })), questionHeaders: qHeaders };
  }

  async getScoreTableData(examId: number, classId?: number, displayMode: "deviation" | "zscore" | "percentile" = "deviation"): Promise<any> {
    const computed = await this.computeExamScoreRows(examId, displayMode);
    if (!computed) {
      throw new Error("考试不存在");
    }
    if (computed.allMembershipRows.length === 0) {
      return {
        examName: computed.examName,
        subject: computed.subject,
        examDate: computed.examDate,
        hasAssignedScore: computed.hasAssignedScore,
        rows: [],
        totalCount: 0,
      };
    }

    let rows: any[];
    if (classId === 0) {
      rows = computed.allMembershipRows
        .filter((s) => s.classId == null)
        .sort((a, b) => a.gradeRank - b.gradeRank);
    } else if (classId !== undefined) {
      rows = computed.allMembershipRows
        .filter((s) => s.classId === classId)
        .sort((a, b) => a.classRank - b.classRank);
    } else {
      rows = computed.summaryRows;
    }

    return {
      examName: computed.examName,
      subject: computed.subject,
      examDate: computed.examDate,
      hasAssignedScore: computed.hasAssignedScore,
      rows,
      totalCount: rows.length,
    };
  }

  /**
   * 成绩导出专用数据（单次查询同时产出「总表」与各班分表，沿用考试历史班级快照及多班去重口径）。
   * - 指定 classId 时仅返回该班数据（含解析出的班级名称，供单 Sheet 命名）；
   * - 未指定 classId 时返回去重总表（按年排排序）及各班完整成员分表（按班排排序，自然序排列）。
   */
  async getScoreExportSheetsData(
    examId: number,
    classId?: number,
    displayMode: "deviation" | "zscore" | "percentile" = "deviation"
  ): Promise<{
    examName: string;
    subject: string | null;
    examDate: string | null;
    hasAssignedScore: boolean;
    selectedClassName: string | null;
    summaryRows: any[];
    classSheets: Array<{ classId: number | null; className: string; gradeName: string | null; rows: any[] }>;
  }> {
    const computed = await this.computeExamScoreRows(examId, displayMode);
    if (!computed) {
      throw new Error("考试不存在");
    }

    if (classId !== undefined) {
      let rows: any[];
      let selectedClassName: string | null = null;
      if (classId === 0) {
        rows = computed.allMembershipRows
          .filter((s) => s.classId == null)
          .sort((a, b) => a.gradeRank - b.gradeRank);
        selectedClassName = "未分班";
      } else {
        rows = computed.allMembershipRows
          .filter((s) => s.classId === classId)
          .sort((a, b) => a.classRank - b.classRank);
        if (rows.length > 0) {
          selectedClassName = rows[0].className;
        } else {
          const cls = await this.db.get<{ name: string }>("SELECT name FROM classes WHERE id = ?", classId);
          selectedClassName = cls?.name ?? null;
        }
      }
      return {
        examName: computed.examName,
        subject: computed.subject,
        examDate: computed.examDate,
        hasAssignedScore: computed.hasAssignedScore,
        selectedClassName,
        summaryRows: rows,
        classSheets: [],
      };
    }

    // 按 classId（null 归入未分班）聚合各班完整成员，保留多班学生在各自班级的成绩与班排
    const groupMap = new Map<string, { classId: number | null; className: string; gradeName: string | null; rows: any[] }>();
    for (const row of computed.allMembershipRows) {
      const key = row.classId == null ? "__unassigned__" : String(row.classId);
      let group = groupMap.get(key);
      if (!group) {
        group = {
          classId: row.classId ?? null,
          className: row.classId == null ? "未分班" : (row.className || "未知班级"),
          gradeName: row.gradeName ?? null,
          rows: [],
        };
        groupMap.set(key, group);
      }
      group.rows.push(row);
    }

    const classSheets = Array.from(groupMap.values());
    for (const g of classSheets) {
      if (g.classId == null) g.rows.sort((a, b) => a.gradeRank - b.gradeRank);
      else g.rows.sort((a, b) => a.classRank - b.classRank);
    }
    classSheets.sort((a, b) => {
      if (a.classId == null && b.classId != null) return 1;
      if (a.classId != null && b.classId == null) return -1;
      const gradeCmp = (a.gradeName ?? "").localeCompare(b.gradeName ?? "", "zh-CN", { numeric: true });
      if (gradeCmp !== 0) return gradeCmp;
      const nameCmp = a.className.localeCompare(b.className, "zh-CN", { numeric: true });
      if (nameCmp !== 0) return nameCmp;
      return (a.classId ?? 0) - (b.classId ?? 0);
    });

    return {
      examName: computed.examName,
      subject: computed.subject,
      examDate: computed.examDate,
      hasAssignedScore: computed.hasAssignedScore,
      selectedClassName: null,
      summaryRows: computed.summaryRows,
      classSheets,
    };
  }

  private async computeExamScoreRows(
    examId: number,
    displayMode: "deviation" | "zscore" | "percentile"
  ): Promise<{
    examName: string;
    subject: string | null;
    examDate: string | null;
    hasAssignedScore: boolean;
    summaryRows: any[];
    allMembershipRows: any[];
  } | null> {
    const exam = await this.db.get(`SELECT e.name, e.subject, ac.exam_date, e.assigned_formula FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id WHERE e.id = ?`, examId) as any;
    if (!exam) return null;
    const hasAssigned = !!(exam.assigned_formula && exam.assigned_formula !== "");
    const memberships = await this.db.all(`SELECT ss.student_id, u.student_number, u.name, ss.total_score, ss.objective_score, ss.subjective_score, ss.assigned_score, c.name as class_name, c.id as class_id, g.name as grade_name FROM student_scores ss JOIN users u ON u.id = ss.student_id ${examClassJoin("ss.student_id", "ss.exam_id")} LEFT JOIN classes c ON c.id = ${examClassId()} LEFT JOIN grades g ON g.id = c.grade_id WHERE ss.exam_id = ? ORDER BY ss.total_score DESC, ss.student_id ASC,${DISPLAY_CLASS_ORDER}`, examId) as any[];
    if (memberships.length === 0) {
      return {
        examName: exam.name,
        subject: exam.subject,
        examDate: exam.exam_date,
        hasAssignedScore: hasAssigned,
        summaryRows: [],
        allMembershipRows: [],
      };
    }
    // 一名学生可属于多个班级：年排/人数/分布按学生计算，班排仍使用各班完整成员。
    // 无筛选时每生取首行作为展示班级；优先使用考试快照，调班不改写历史班级。
    const uniqueStudents = new Map<number, any>();
    for (const s of memberships) if (!uniqueStudents.has(s.student_id)) uniqueStudents.set(s.student_id, s);
    const allStudents = [...uniqueStudents.values()];
    const gradeRanks = new Map<number, number>();
    competitionRank(allStudents, (r: any) => r.total_score, (r: any, rank: number) => { gradeRanks.set(r.student_id, rank); });
    const gradeRanked = memberships.map((s: any) => ({ ...s, gradeRank: gradeRanks.get(s.student_id)!, classRank: 0 }));
    const cg = new Map<number | null, typeof gradeRanked>();
    for (const s of gradeRanked) { const k = s.class_id ?? null; if (!cg.has(k)) cg.set(k, []); cg.get(k)!.push(s); }
    for (const g of cg.values()) competitionRank(g, (r: any) => r.total_score, (r: any, rank: number) => { r.classRank = rank; });

    // P1-6: 偏差值/Z值的均值与标准差应基于全体考生，而非筛选后的班级
    const allScores = allStudents.map((s: any) => s.total_score);
    const populationMean = allScores.reduce((a: number, b: number) => a + b, 0) / allScores.length;
    const populationVariance = allScores.reduce((a: number, b: number) => a + (b - populationMean) ** 2, 0) / allScores.length;
    const populationStd = Math.sqrt(populationVariance);
    const prevExam = await this.findPreviousExam(examId);
    let prevRankMap = new Map<number, number>();
    if (prevExam) {
      const prevStudents = await this.db.all(`SELECT student_id, total_score FROM student_scores WHERE exam_id = ? ORDER BY total_score DESC`, prevExam.id) as any[];
      competitionRank(prevStudents, (r: any) => r.total_score, (r: any, rank: number) => prevRankMap.set(r.student_id, rank));
    }
    // 「需要复核」的数据源是扫描回执里保存的识别结论；学号文本列在 MariaDB 上可能与
    // users 的排序规则不同，不能直接 JOIN 比较，按回执逐条解析后再按学号匹配。
    const receiptRows = await this.db.all(
      `SELECT student_id, student_number, result_json FROM scanner_submissions
       WHERE exam_id = ? AND state = 'saved' AND result_json IS NOT NULL
       ORDER BY session_id ASC, group_id ASC`,
      examId
    ) as Array<{ student_id: number | null; student_number: string; result_json: string }>;
    const needsReviewById = new Map<number, boolean>();
    const needsReviewByNumber = new Map<string, boolean>();
    for (const receipt of receiptRows) {
      let flagged: boolean;
      try {
        const parsed = JSON.parse(receipt.result_json) as { needsReviewCount?: number };
        flagged = Number(parsed.needsReviewCount ?? 0) > 0;
      } catch {
        // 旧版回执可能不是合法 JSON；没有可信结论时不标记复核。
        continue;
      }
      if (receipt.student_id != null) needsReviewById.set(Number(receipt.student_id), flagged);
      else needsReviewByNumber.set(String(receipt.student_number), flagged);
    }

    const toRow = (s: any) => {
      const prevRank = prevRankMap.get(s.student_id) ?? null;
      const rankChange = prevRank != null ? prevRank - s.gradeRank : null;
      let dv: number | null = null;
      if (displayMode === "deviation") dv = populationStd > 0 ? Math.round((50 + 10 * (s.total_score - populationMean) / populationStd) * 10) / 10 : 50;
      else if (displayMode === "zscore") dv = populationStd > 0 ? Math.round(((s.total_score - populationMean) / populationStd) * 100) / 100 : 0;
      else if (displayMode === "percentile") dv = rankPercentile(s.gradeRank, allStudents.length);
      // 学号可被复用：已绑定学生 ID 的回执优先按 ID 匹配，只有旧回执才退回学号。
      const needsReview = needsReviewById.has(Number(s.student_id))
        ? needsReviewById.get(Number(s.student_id))!
        : (needsReviewByNumber.get(String(s.student_number)) ?? false);
      return {
        studentId: s.student_id,
        studentNumber: s.student_number,
        studentName: s.name,
        className: s.class_name ?? "未知班级",
        classId: s.class_id ?? null,
        gradeName: s.grade_name ?? null,
        totalScore: s.total_score,
        assignedScore: s.assigned_score,
        gradeRank: s.gradeRank,
        classRank: s.classRank ?? 0,
        rankChange,
        prevRank,
        prevExamName: prevExam?.name ?? null,
        displayValue: dv,
        objectiveScore: s.objective_score,
        subjectiveScore: s.subjective_score,
        needsReview,
      };
    };

    const allMembershipRows = gradeRanked.map(toRow);
    const seen = new Set<number>();
    const summaryRows = allMembershipRows
      .filter((r) => {
        if (seen.has(r.studentId)) return false;
        seen.add(r.studentId);
        return true;
      })
      .sort((a, b) => a.gradeRank - b.gradeRank);

    return {
      examName: exam.name,
      subject: exam.subject,
      examDate: exam.exam_date,
      hasAssignedScore: hasAssigned,
      summaryRows,
      allMembershipRows,
    };
  }

  // ── 建议 3：学生个人跨考试成长曲线 ──────────────────
  // 一次拉该生全部历史成绩 + 每场考试的年级/班级统计（批量化，避免循环查询）；
  // 排名优先复用 rankingUpdate 已落库的 rank/percentile，缺失时现场按总分排。
  // visibleExamIds 非空时仅统计调用者可见考试内的数据（越权防护，见 /students/:id/trend）。
  // null 表示不过滤；空数组表示无任何可见考试 → 直接返回空。
  async getStudentTrend(studentId: number, visibleExamIds: number[] | null = null): Promise<StudentTrendPoint[]> {
    if (visibleExamIds !== null && visibleExamIds.length === 0) return [];
    const filterVisible = visibleExamIds !== null;
    const params: Array<number | string> = [studentId];
    const visibleClause = filterVisible ? ` AND ss.exam_id IN (${placeholders(visibleExamIds!)})` : "";
    if (filterVisible) params.push(...visibleExamIds!);
    const s = await this.db.all(
      `SELECT ss.exam_id as examId, e.name as examName, e.subject,
              COALESCE(e.start_time, e.end_time, e.created_at) as examTime,
              ss.total_score as totalScore, ss.rank as rankStored, ss.percentile as pctStored
       FROM student_scores ss JOIN exams e ON e.id = ss.exam_id
       WHERE ss.student_id = ?${visibleClause}
       ORDER BY COALESCE(e.start_time, e.end_time, e.created_at) ASC, e.id ASC`,
      ...params
    ) as Array<{ examId: number; examName: string; subject: string | null; examTime: string; totalScore: number; rankStored: number | null; pctStored: number | null }>;
    if (s.length === 0) return [];
    const examIds = s.map((r) => r.examId);

    const gradeRows = await this.db.all(
      `SELECT ss.exam_id, ROUND(AVG(ss.total_score), 1) as gradeAvg, COUNT(*) as classSize
       FROM student_scores ss
       WHERE ss.exam_id IN (${placeholders(examIds)}) GROUP BY ss.exam_id`,
      ...examIds
    ) as Array<{ exam_id: number; gradeAvg: number | null; classSize: number }>;
    const gradeByExam = new Map<number, { gradeAvg: number; classSize: number }>();
    for (const r of gradeRows) gradeByExam.set(Number(r.exam_id), { gradeAvg: r.gradeAvg ?? 0, classSize: r.classSize });

    const classAvgByExam = new Map<number, number>();
    const classRows = await this.db.all(
      `SELECT ss.exam_id, ROUND(AVG(ss.total_score), 1) as classAvg
       FROM student_scores ss
       WHERE ${examClassPredicate("ss.student_id", "ss.exam_id", false, examDisplayClass("?", "ss.exam_id"))}
         AND ss.exam_id IN (${placeholders(examIds)}) GROUP BY ss.exam_id`,
      studentId, ...examIds
    ) as Array<{ exam_id: number; classAvg: number | null }>;
    for (const r of classRows) classAvgByExam.set(Number(r.exam_id), r.classAvg ?? 0);

    // 排名兜底：未落库 rank 时按每场总分 competitionRank 现算
    const rankByExam = new Map<number, number>();
    const missingIds = [...new Set(s.filter((r) => r.rankStored == null).map((r) => r.examId))];
    if (missingIds.length > 0) {
      const scoreRows = await this.db.all(
        `SELECT exam_id, student_id, total_score FROM student_scores
         WHERE exam_id IN (${placeholders(missingIds)}) ORDER BY exam_id ASC, total_score DESC`,
        ...missingIds
      ) as Array<{ exam_id: number; student_id: number; total_score: number }>;
      const byExam = new Map<number, Array<{ student_id: number; total_score: number; rank: number }>>();
      for (const r of scoreRows) {
        const list = byExam.get(Number(r.exam_id)) ?? [];
        list.push({ student_id: r.student_id, total_score: r.total_score, rank: 0 });
        byExam.set(Number(r.exam_id), list);
      }
      for (const [eid, list] of byExam) {
        competitionRank(list, (r) => r.total_score, (r, rank) => { r.rank = rank; });
        const self = list.find((r) => r.student_id === studentId);
        if (self) rankByExam.set(eid, self.rank);
      }
    }

    const fullScores = await this.getExamFullScoreMap(examIds);
    return s.map((r) => {
      const grade = gradeByExam.get(r.examId) ?? { gradeAvg: 0, classSize: 0 };
      const rank = r.rankStored ?? rankByExam.get(r.examId) ?? 1;
      const pct = r.pctStored != null ? r.pctStored : rankPercentile(rank, grade.classSize);
      const fullScore = fullScores.get(r.examId) ?? 0;
      const total = Number(r.totalScore);
      const scoreRate = scoreRateOf(total, fullScore);
      return {
        examId: r.examId, examName: r.examName, subject: r.subject ?? "",
        examTime: r.examTime, totalScore: total,
        classAvg: classAvgByExam.get(r.examId) ?? 0, gradeAvg: grade.gradeAvg,
        classSize: grade.classSize, rank, percentile: Math.round(pct * 10) / 10,
        // 满分解析不出来时给 null 而不是 0，消费端据此显示「—」，也避免把「得 0 分」当成「算不出得分率」
        fullScore: scoreRate == null ? null : fullScore, scoreRate,
      };
    });
  }

  // ── 建议 4：临界生（踩线生）名单 ────────────────────
  async getBorderlineStudents(
    examId: number,
    options: { classId?: number; lineKind?: BorderlineLineKind; lineValue?: number; margin?: number } = {}
  ): Promise<BorderlineResponse> {
    const fullScore = await this.resolveExamFullScore(examId);
    const thresholds = await getAnalysisThresholds();
    const lineKind: BorderlineLineKind = options.lineKind ?? "pass";
    const rawLine = options.lineValue ?? 60;
    let line: number;
    let lineLabel: string;
    switch (lineKind) {
      case "excellent":
        line = fullScore * thresholds.excellentRate; lineLabel = "优秀线";
        break;
      case "custom":
        line = rawLine; lineLabel = `自定义 ${rawLine} 分`;
        break;
      case "percent":
        line = fullScore * (Math.min(100, Math.max(0, rawLine)) / 100); lineLabel = `总分 ${rawLine}% 线`;
        break;
      default:
        line = fullScore * thresholds.passRate; lineLabel = "及格线";
    }
    const margin = options.margin ?? Math.max(1, Math.round(line * 0.05));

    const classId = options.classId;
    // 班级显示用「每生一行」的 csm（当前班 = joined_at DESC），过滤用 EXISTS 归属语义（多班级学生可命中任一所属班）
    const csmJoin = `LEFT JOIN classes csm ON csm.id = ${examDisplayClass("ss.student_id", "ss.exam_id")}`;
    const clsWhere = classId === 0
      ? `AND ${examClassPredicate("ss.student_id", "ss.exam_id", true)}`
      : classId != null
        ? `AND ${examClassPredicate("ss.student_id", "ss.exam_id")}`
        : "";
    const clsParams = classId != null && classId > 0 ? [classId] : [];
    const rows = await this.db.all(
      `SELECT ss.student_id, ss.total_score, u.student_number, u.name, csm.id as class_id, c.name as class_name
       FROM student_scores ss
       JOIN users u ON u.id = ss.student_id
       ${csmJoin}
       LEFT JOIN classes c ON c.id = csm.id
       WHERE ss.exam_id = ? ${clsWhere}
       ORDER BY ss.total_score DESC`,
      examId, ...clsParams
    ) as Array<{ student_id: number; total_score: number; student_number: string; name: string; class_id: number | null; class_name: string | null }>;
    const ranked = rows.map((r) => ({ ...r, rank: 0 }));
    competitionRank(ranked, (r) => r.total_score, (r, rank) => { r.rank = rank; });
    const items: BorderlineStudentItem[] = [];
    for (const r of ranked) {
      const totalScore = Number(r.total_score);
      if (Math.abs(totalScore - line) > margin) continue;
      items.push({
        rank: r.rank, studentId: r.student_id, studentNumber: r.student_number ?? "",
        studentName: r.name ?? "", className: r.class_name ?? "未知班级", classId: r.class_id ?? null,
        totalScore, line: Math.round(line * 10) / 10, distance: Math.round(Math.abs(totalScore - line) * 10) / 10,
        distanceAbove: Math.round((totalScore - line) * 10) / 10,
        side: totalScore >= line ? "above" : "below",
      });
    }
    items.sort((a, b) => a.distance - b.distance || a.totalScore - b.totalScore);
    return { examId, lineKind, lineLabel, line: Math.round(line * 10) / 10, margin, fullScore, items };
  }

  // ── 建议 7 / Issue #264：偏科预警（相对个人跨科基线的 Z 分）──
  async getSubjectDeviation(examIds: number[], options: { classId?: number; threshold?: number } = {}): Promise<SubjectDeviationResponse> {
    const ids = normalizeExamIds(examIds);
    const threshold = options.threshold ?? 0.8;
    if (ids.length === 0) return { examIds: [], threshold, items: [] };
    const exams = await this.db.all(`SELECT id, subject FROM exams WHERE id IN (${placeholders(ids)})`, ...ids) as Array<{ id: number; subject: string | null }>;
    const subjectOf = new Map(exams.map((e) => [Number(e.id), e.subject ?? String(e.id)]));
    const scoreRows = await this.db.all(
      `SELECT ss.exam_id, ss.student_id, ss.total_score, u.student_number, u.name,
              csm.id as class_id, c.name as class_name
       FROM student_scores ss
       JOIN users u ON u.id = ss.student_id
       LEFT JOIN classes csm ON csm.id = ${examDisplayClass("ss.student_id", "ss.exam_id")}
       LEFT JOIN classes c ON c.id = csm.id
       WHERE ss.exam_id IN (${placeholders(ids)})`,
      ...ids
    ) as Array<{ exam_id: number; student_id: number; total_score: number; student_number: string; name: string; class_id: number | null; class_name: string | null }>;
    // 年级均分/标准差：Z 基准为年级全体，classId 只过滤输出学生
    const scoresByExam = new Map<number, number[]>();
    for (const r of scoreRows) {
      const list = scoresByExam.get(Number(r.exam_id)) ?? [];
      list.push(Number(r.total_score));
      scoresByExam.set(Number(r.exam_id), list);
    }
    const statsByExam = new Map<number, { mean: number; std: number }>();
    for (const [eid, list] of scoresByExam) statsByExam.set(eid, { mean: mean(list), std: stdDev(list) });

    const classFilter = options.classId;
    const round2 = (x: number) => Math.round(x * 100) / 100;
    type RawRow = { examId: number; subject: string; score: number; gradeAvg: number; gradeStd: number; z: number; zRaw: number };
    type StudentAcc = { item: Omit<SubjectDeviationItem, "subjects" | "ownMeanZ" | "lowestZ" | "lowestSubject" | "flagged">; rows: RawRow[] };
    const byStudent = new Map<number, StudentAcc>();
    for (const r of scoreRows) {
      if (classFilter != null) {
        if (classFilter === 0 && r.class_id != null) continue;
        if (classFilter > 0 && Number(r.class_id) !== classFilter) continue;
      }
      let acc = byStudent.get(r.student_id);
      if (!acc) {
        acc = {
          item: { studentId: r.student_id, studentNumber: r.student_number ?? "", studentName: r.name ?? "", className: r.class_name ?? "未知班级" },
          rows: [],
        };
        byStudent.set(r.student_id, acc);
      }
      const st = statsByExam.get(Number(r.exam_id)) ?? { mean: 0, std: 0 };
      const score = Number(r.total_score);
      // 未修约的 z 参与基线计算，修约值仅用于展示（Issue #294 评审期间确定的精度策略）
      const zRaw = st.std > 0 ? (score - st.mean) / st.std : 0;
      acc.rows.push({
        examId: Number(r.exam_id), subject: subjectOf.get(Number(r.exam_id)) ?? "",
        score, gradeAvg: Math.round(st.mean * 10) / 10, gradeStd: Math.round(st.std * 10) / 10,
        z: round2(zRaw), zRaw,
      });
    }
    const items: SubjectDeviationItem[] = [];
    for (const acc of byStudent.values()) {
      // 同一科目多场考试先求平均 Z，得到该科目的个人水平
      const bySubject = new Map<string, { sum: number; count: number }>();
      for (const row of acc.rows) {
        const g = bySubject.get(row.subject) ?? { sum: 0, count: 0 };
        g.sum += (row as RawRow & { zRaw: number }).zRaw;
        g.count += 1;
        bySubject.set(row.subject, g);
      }
      const subjectMeans = Array.from(bySubject.values()).map((g) => g.sum / g.count);
      // 个人整体水平基线 = 各科平均 Z 的均值；偏科看「单科相对个人基线」而非各自比年级
      const ownMeanZ = mean(subjectMeans);
      const subjects: SubjectZScore[] = acc.rows.map((row) => ({
        examId: row.examId, subject: row.subject, score: row.score,
        gradeAvg: row.gradeAvg, gradeStd: row.gradeStd, z: row.z,
        relativeZ: round2((row as RawRow & { zRaw: number }).zRaw - ownMeanZ),
      }));
      let lowestSubject = "";
      let lowestRelative = 0;
      for (const [subj, g] of bySubject) {
        const relative = g.sum / g.count - ownMeanZ;
        if (lowestSubject === "" || relative < lowestRelative) {
          lowestSubject = subj;
          lowestRelative = relative;
        }
      }
      items.push({
        ...acc.item,
        subjects,
        ownMeanZ: round2(ownMeanZ),
        lowestZ: round2(lowestRelative),
        lowestSubject,
        // 只有 1 科时无法判定偏科（相对值恒为 0），需至少 2 科
        flagged: bySubject.size >= 2 && lowestRelative < -threshold,
      });
    }
    items.sort((a, b) => Number(b.flagged) - Number(a.flagged) || a.lowestZ - b.lowestZ);
    return { examIds: ids, threshold, items };
  }

  // ── 建议 10：班级知识点掌握对比 ────────────────────
  async getClassKnowledgeStats(examId: number, classIds?: number[]): Promise<ClassKnowledgeResponse> {
    // 分子、分母均按题目作答计数；EXISTS 避免一题多知识点扩行，也不连接学生班级表。
    const taggedRow = await this.db.get(
      `SELECT COUNT(*) as cnt FROM question_scores qs
       JOIN exams e ON e.id = qs.exam_id
       WHERE qs.exam_id = ? AND EXISTS (
         SELECT 1 FROM knowledge_points kp
         WHERE kp.card_id = e.card_id AND kp.question_number = qs.question_number
       )`,
      examId
    ) as { cnt: number } | undefined;
    const taggedTotal = taggedRow?.cnt ?? 0;
    const allRow = await this.db.get(`SELECT COUNT(*) as cnt FROM question_scores WHERE exam_id = ?`, examId) as { cnt: number };
    const coverageRate = allRow.cnt > 0 ? Math.round((taggedTotal / allRow.cnt) * 100) : (taggedTotal > 0 ? 100 : 0);
    const empty = taggedTotal === 0;

    const classFilterClause = classIds && classIds.length > 0
      ? `AND ${examClassId()} IN (${placeholders(classIds)})`
      : "";
    const params: unknown[] = [examId];
    if (classIds && classIds.length > 0) params.push(...classIds);
    const rows = await this.db.all(
      `SELECT qs.student_id, qs.question_number, qs.score, qs.max_score,
              ${examClassId()} AS class_id, c.name as class_name, kp.point_text
       FROM question_scores qs
       JOIN exams e ON e.id = qs.exam_id
       JOIN knowledge_points kp ON kp.card_id = e.card_id AND kp.question_number = qs.question_number
       ${examClassJoin("qs.student_id", "qs.exam_id")}
       LEFT JOIN classes c ON c.id = ${examClassId()}
       WHERE qs.exam_id = ? ${classFilterClause}`,
      ...params
    ) as Array<{ student_id: number; question_number: number; score: number; max_score: number; class_id: number | null; class_name: string | null; point_text: string }>;

    interface PointAgg { byClass: Map<number, { sum: number; max: number; className: string; questions: Set<number> }> }
    const points = new Map<string, PointAgg>();
    const classes = new Map<number, string>();
    for (const r of rows) {
      const cid = Number(r.class_id);
      if (cid > 0 && !classes.has(cid)) classes.set(cid, r.class_name ?? `班级${cid}`);
      const key = r.point_text ?? "";
      let agg = points.get(key);
      if (!agg) { agg = { byClass: new Map() }; points.set(key, agg); }
      const a = agg.byClass.get(cid) ?? { sum: 0, max: 0, className: r.class_name ?? "", questions: new Set<number>() };
      a.sum += Number(r.score); a.max += Number(r.max_score); a.questions.add(Number(r.question_number));
      agg.byClass.set(cid, a);
    }
    const knowledgePoints = Array.from(points.keys()).sort((a, b) => a.localeCompare(b, "zh"));
    const classEntries = Array.from(classes.entries()).map(([classId, className]) => ({ classId, className }));
    const matrix = knowledgePoints.map((point) => {
      const agg = points.get(point)!;
      return {
        knowledgePoint: point,
        byClass: classEntries.map((c) => {
          const a = agg.byClass.get(c.classId);
          return {
            classId: c.classId,
            scoreRate: a && a.max > 0 ? Math.round((a.sum / a.max) * 1000) / 10 : null,
            questionCount: a ? a.questions.size : 0,
          };
        }),
      };
    });
    return { examId, knowledgePoints, classes: classEntries, matrix, coverageRate, empty };
  }

  // ── 建议 14：年级间同类考试对比（同答题卡模板）──────
  async getComparableExams(examId: number): Promise<ComparableResponse> {
    const exam = await this.db.get(
      `SELECT e.card_id, ac.title, e.subject FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id WHERE e.id = ?`,
      examId
    ) as { card_id: string | null; title: string | null } | undefined;
    if (!exam?.card_id) return { cardId: null, cardTitle: "", currentExamId: examId, exams: [] };
    const rows = await this.db.all(
      `SELECT e.id, e.name, g.name as grade_name, date(COALESCE(ac.exam_date, e.created_at)) as exam_date
       FROM exams e
       LEFT JOIN answer_cards ac ON ac.id = e.card_id
       LEFT JOIN grades g ON g.id = e.grade_id
       WHERE e.card_id = ?
       ORDER BY date(COALESCE(ac.exam_date, e.created_at)) ASC, e.id ASC`,
      exam.card_id
    ) as Array<{ id: number; name: string; grade_name: string | null; exam_date: string | null }>;
    const examsOut: ComparableExamItem[] = [];
    for (const r of rows.slice(0, 20)) {
      const metrics = await this.getExamMetrics(Number(r.id));
      const ov = await this.getExamOverview(Number(r.id));
      examsOut.push({
        examId: Number(r.id), examName: r.name, gradeName: r.grade_name,
        examDate: dateOnly(r.exam_date), gradedCount: metrics.gradedCount,
        avgScore: metrics.avgScore, stdDev: ov.stdDev,
        difficulty: metrics.difficulty, discrimination: metrics.discrimination, fullScore: metrics.fullScore,
      });
    }
    return { cardId: exam.card_id, cardTitle: exam.title ?? "", currentExamId: examId, exams: examsOut };
  }

  // ── 建议 15：学科命题质量趋势追踪（历次 P/D）────────
  async getSubjectQuality(subject?: string, examIds?: number[] | null): Promise<SubjectQualityResponse> {
    const s = (subject ?? "").trim();
    if (!s) return { subject: "", points: [] };
    // #246：EXAM_NOT_SOFT_DELETED 排除软删除考试；examIds 为教师可见范围（null = 不限）
    let sql = `SELECT e.id, e.name, date(COALESCE(ac.exam_date, e.created_at)) as exam_date,
              (SELECT COUNT(*) FROM student_scores ss WHERE ss.exam_id = e.id) as graded_count
       FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id
       WHERE e.subject = ? AND (SELECT COUNT(*) FROM student_scores ss WHERE ss.exam_id = e.id) > 0
         AND ${EXAM_NOT_SOFT_DELETED_SQL}`;
    const params: unknown[] = [s];
    if (examIds != null) {
      if (examIds.length === 0) return { subject: s, points: [] };
      sql += ` AND e.id IN (${examIds.map(() => "?").join(",")})`;
      params.push(...examIds);
    }
    sql += ` ORDER BY date(COALESCE(ac.exam_date, e.created_at)) ASC, e.id ASC LIMIT 60`;
    const rows = await this.db.all(sql, ...params) as Array<{ id: number; name: string; exam_date: string | null; graded_count: number }>;
    const points: SubjectQualityPoint[] = [];
    for (const r of rows) {
      const metrics = await this.getExamMetrics(Number(r.id));
      points.push({
        examId: Number(r.id), examName: r.name, examDate: dateOnly(r.exam_date),
        difficulty: metrics.difficulty, discrimination: metrics.discrimination,
        avgScore: metrics.avgScore, fullScore: metrics.fullScore, gradedCount: Number(r.graded_count),
      });
    }
    return { subject: s, points };
  }

  // ── 建议 11：错题本数据行（score < max_score × threshold）──
  async getWrongQuestionRows(examId: number, options: { classId?: number; threshold?: number } = {}): Promise<WrongQuestionRow[]> {
    const threshold = Math.min(0.99, Math.max(0, options.threshold ?? 0.6));
    const classId = options.classId;
    // 班级显示用 csm（每生一行），过滤用 EXISTS 归属语义
    const clsWhere = classId === 0
      ? `AND ${examClassPredicate("ss.student_id", "ss.exam_id", true)}`
      : classId != null
        ? `AND ${examClassPredicate("ss.student_id", "ss.exam_id")}`
        : "";
    const clsParams = classId != null && classId > 0 ? [classId] : [];
    const rows = await this.db.all(
      `SELECT ss.student_id, u.student_number, u.name, c.name as class_name, ss.total_score,
              qs.question_number, qs.max_score, qs.score
       FROM question_scores qs
       JOIN student_scores ss ON ss.exam_id = qs.exam_id AND ss.student_id = qs.student_id
       JOIN users u ON u.id = ss.student_id
       LEFT JOIN classes csm ON csm.id = ${examDisplayClass("ss.student_id", "ss.exam_id")}
       LEFT JOIN classes c ON c.id = csm.id
       WHERE qs.exam_id = ? AND qs.max_score > 0 AND qs.score < qs.max_score * ${threshold} ${clsWhere}
       ORDER BY ss.total_score DESC, u.student_number, qs.question_number`,
      examId, ...clsParams
    ) as Array<{ student_id: number; student_number: string; name: string; class_name: string | null; total_score: number; question_number: number; max_score: number; score: number }>;
    return rows.map((r) => ({
      studentId: r.student_id, studentNumber: r.student_number ?? "", studentName: r.name ?? "",
      className: r.class_name ?? "未知班级", totalScore: Number(r.total_score), wrongCount: 1,
      questionNumber: Number(r.question_number), maxScore: Number(r.max_score), score: Number(r.score),
      scoreRate: Number(r.max_score) > 0 ? Math.round((Number(r.score) / Number(r.max_score)) * 100) : 0,
    }));
  }

  private async hydrateExamGroup(row: any): Promise<CrossExamGroup> {
    // #246 auto_delete：软删除考试不进跨场对比组的成员列表
    const items = await this.db.all(`SELECT exam_id FROM exam_group_members egm WHERE egm.group_id = ? AND ${GROUP_MEMBER_NOT_SOFT_DELETED_SQL} ORDER BY egm.sort_order ASC, egm.exam_id ASC`, row.id) as Array<{ exam_id: number }>;
    const examIds = items.map(i => i.exam_id);
    return { id: row.id, name: row.name, source: row.source, startDate: row.start_date, endDate: row.end_date, gradeId: row.grade_id ?? null, examIds, exams: await this.getExamFilterItemsByIds(examIds), createdAt: row.created_at, updatedAt: row.updated_at };
  }

  private emptyCrossExamTotal(mode: CrossExamTotalMode, group: CrossExamGroup | null): CrossExamTotalResponse {
    return { mode, group, exams: [], rows: [], classSummaries: [], summary: { examCount: 0, studentCount: 0, totalFullScore: 0, avgTotalScore: 0, maxTotalScore: 0, minTotalScore: 0, fullAttendanceCount: 0 } };
  }

  /** PR #256（v41）：仅保留已公布（score_published=1）考试，保持原顺序；供学生端聚合过滤。 */
  async filterPublishedExamIds(examIds: number[]): Promise<number[]> {
    if (examIds.length === 0) return [];
    const rows = await this.db.all<{ id: number }>(
      `SELECT id FROM exams WHERE id IN (${placeholders(examIds)}) AND score_published = 1`,
      ...examIds
    );
    const pub = new Set(rows.map((r) => Number(r.id)));
    return examIds.filter((id) => pub.has(id));
  }

  /**
   * 安全 R13 + PR #312 CR7：仅保留该生**真的参加**过的考试，保持原顺序。
   *
   * 「参加」= 冻结/显式应考名单里有他，或该场已有他的成绩记录（存量库未冻结快照时仍能查分）。
   * 判定口径与 `examParticipants` 的名单来源一致，但这里只问「在不在名单」，
   * 不用当前班级关系反推——天梯是按场聚合的历史事实，班级可能早已变动（CR10 同源）。
   */
  async filterParticipatedExamIds(examIds: number[], studentId: number): Promise<number[]> {
    if (examIds.length === 0) return [];
    const rows = await this.db.all<{ eid: number }>(
      `SELECT DISTINCT eid FROM (
         SELECT exam_id AS eid FROM exam_participants WHERE student_id = ? AND exam_id IN (${placeholders(examIds)})
         UNION
         SELECT exam_id AS eid FROM student_scores WHERE student_id = ? AND exam_id IN (${placeholders(examIds)})
       ) t`,
      studentId, ...examIds, studentId, ...examIds
    );
    const joined = new Set(rows.map((r) => Number(r.eid)));
    return examIds.filter((id) => joined.has(id));
  }

  private async getCrossExamTotalExams(examIds: number[]): Promise<CrossExamTotalExam[]> {
    const fullScores = await this.getExamFullScoreMap(examIds);
    // #246：软删除考试不进跨考聚合（selected 模式可经构造 examIds 触达，此处为统一收口）
    const rows = await this.db.all(`SELECT e.id, e.name, e.subject, g.name as gradeName, date(COALESCE(ac.exam_date, e.created_at)) as examDate, COUNT(ss.exam_id) as gradedCount, ROUND(AVG(ss.total_score), 1) as avgScore FROM exams e LEFT JOIN answer_cards ac ON ac.id = e.card_id LEFT JOIN grades g ON g.id = e.grade_id LEFT JOIN student_scores ss ON ss.exam_id = e.id WHERE e.id IN (${placeholders(examIds)}) AND ${EXAM_NOT_SOFT_DELETED_SQL} GROUP BY e.id ORDER BY date(COALESCE(ac.exam_date, e.created_at)) ASC, e.id ASC`, ...examIds) as any[];
    return rows.map((r: any) => ({ id: r.id, name: r.name, subject: r.subject, gradeName: r.gradeName, examDate: dateOnly(r.examDate), fullScore: round1(fullScores.get(r.id) ?? 0), gradedCount: r.gradedCount, avgScore: r.avgScore }));
  }

  /** 单场满分与批量解析保持一致，不以学生最高得分推断考试满分。 */
  private async resolveExamFullScore(examId: number): Promise<number> {
    return (await this.getExamFullScoreMap([examId])).get(examId) ?? 0;
  }

  async getExamFullScoreMap(examIds: number[]): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    // 空数组早退：IN () 空表在 MySQL/MariaDB 均 1064（五轮A2 加固）
    if (examIds.length === 0) return result;
    const exams = await this.db.all<{ id: number; card_id: string | null }>(
      `SELECT id, card_id FROM exams WHERE id IN (${placeholders(examIds)})`, ...examIds
    );
    const cardScores = await this.cardRepo.getFullScoreMap(exams.flatMap(exam => exam.card_id ? [exam.card_id] : []));
    for (const exam of exams) {
      if (!exam.card_id) continue;
      const fullScore = cardScores.get(exam.card_id) ?? 0;
      if (Number.isFinite(fullScore) && fullScore > 0) result.set(Number(exam.id), fullScore);
    }
    // 历史考试可能没有答题卡，保留逐题满分汇总；不使用实际得分兜底。
    // 五轮A2: 原两层嵌套派生表（内层 MAX 分组 + 外层 SUM 按 exam 归并）改为单层
    // 分组 + JS 侧归并，行为等价且无嵌套聚合的方言差异。
    const qRows = await this.db.all(
      `SELECT qs.exam_id, qs.question_number, qs.score_type, MAX(qs.max_score) AS max_score
       FROM question_scores qs
       WHERE qs.exam_id IN (${placeholders(examIds)})
       GROUP BY qs.exam_id, qs.question_number, qs.score_type`,
      ...examIds
    ) as any[];
    const perExam = new Map<number, number>();
    for (const r of qRows) {
      const examId = Number(r.exam_id);
      const val = Number(r.max_score ?? 0);
      perExam.set(examId, (perExam.get(examId) ?? 0) + val);
    }
    for (const [examId, sum] of perExam) if (!result.has(examId) && Number.isFinite(sum) && sum > 0) result.set(examId, sum);
    for (const id of examIds) if (!result.has(id)) result.set(id, 0);
    return result;
  }

  private async getCrossExamScoreRows(examIds: number[], gradeId?: number, classId?: number): Promise<Array<any>> {
    let sql = `SELECT ss.exam_id, ss.student_id, u.student_number, u.name, c.id as class_id, c.name as class_name, g.name as grade_name, ss.total_score FROM student_scores ss JOIN users u ON u.id = ss.student_id ${examClassJoin("ss.student_id", "ss.exam_id")} LEFT JOIN classes c ON c.id = ${examClassId()} LEFT JOIN grades g ON g.id = c.grade_id WHERE ss.exam_id IN (${placeholders(examIds)})`;
    const params: unknown[] = [...examIds];
    if (classId === 0) sql += " AND c.id IS NULL";
    else if (classId !== undefined) { sql += " AND c.id = ?"; params.push(classId); }
    else if (gradeId) { sql += " AND g.id = ?"; params.push(gradeId); }
    sql += " ORDER BY ss.exam_id ASC, ss.total_score DESC";
    return await this.db.all(sql, ...params) as any[];
  }

  private buildCrossExamSummary(rows: CrossExamTotalRow[], examCount: number, totalFullScore: number): any {
    if (rows.length === 0) return { examCount, studentCount: 0, totalFullScore, avgTotalScore: 0, maxTotalScore: 0, minTotalScore: 0, fullAttendanceCount: 0 };
    const totals = rows.map(r => r.totalScore), sum = totals.reduce((a, b) => a + b, 0);
    return { examCount, studentCount: rows.length, totalFullScore, avgTotalScore: round1(sum / rows.length), maxTotalScore: round1(Math.max(...totals)), minTotalScore: round1(Math.min(...totals)), fullAttendanceCount: rows.filter(r => r.absentCount === 0).length };
  }

  private buildCrossExamClassSummaries(rows: CrossExamTotalRow[]): CrossExamClassSummary[] {
    const groups = new Map<string, CrossExamTotalRow[]>();
    for (const r of rows) { const k = r.classId == null ? "__unknown__" : String(r.classId); if (!groups.has(k)) groups.set(k, []); groups.get(k)!.push(r); }
    return Array.from(groups.values()).map(cr => {
      const first = cr[0], totals = cr.map(r => r.totalScore), sum = totals.reduce((a, b) => a + b, 0);
      return { classId: first.classId, className: first.className, gradeName: first.gradeName, count: cr.length, avgScore: round1(sum / cr.length), maxScore: round1(Math.max(...totals)), minScore: round1(Math.min(...totals)) };
    }).sort((a, b) => (a.gradeName ?? "").localeCompare(b.gradeName ?? "") || a.className.localeCompare(b.className));
  }
}
