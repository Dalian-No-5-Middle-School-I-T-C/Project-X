import { competitionRank } from "../../shared/ranking";
import { roundScore } from "./rankingUpdate";

export interface ExamGroupExportMember {
  exam_id: number;
  exam_name: string;
  subject: string | null;
  sort_order: number;
  assigned_formula?: string | null;
}

export interface ExamGroupExportScore {
  student_id: number;
  exam_id: number;
  total_score: number;
  assigned_score: number | null;
  student_number: string;
  name: string;
  class_id: number | null;
  class_name: string | null;
}

export type ExamGroupExportRows = Array<Record<string, string | number>>;

type SubjectSelection =
  | { ok: true; examIds: number[] }
  | { ok: false; message: string };

/** undefined means all members; an explicit empty array means overview only. */
export function selectExamGroupExportMembers(
  members: ExamGroupExportMember[],
  requested: unknown,
): SubjectSelection {
  if (requested === undefined) return { ok: true, examIds: members.map((member) => member.exam_id) };
  if (!Array.isArray(requested)) return { ok: false, message: "subjectExamIds 必须是考试 ID 数组" };
  const memberIds = new Set(members.map((member) => member.exam_id));
  const examIds: number[] = [];
  for (const value of requested) {
    const id = typeof value === "number" ? value : Number(value);
    if (!Number.isInteger(id) || id <= 0 || !memberIds.has(id)) {
      return { ok: false, message: `无效的大考科目考试 ID：${String(value)}` };
    }
    examIds.push(id);
  }
  return { ok: true, examIds };
}

type ClassScore = Pick<ExamGroupExportScore, "student_id" | "class_id" | "total_score">;

/** 同一学生的第一条班级记录是展示班。该生参与全部所属班级的排名，只展示首选班名次。 */
export function rankExportClasses(scores: ClassScore[]): Map<number, number> {
  const displayClasses = new Map<number, number | null>();
  const groups = new Map<number | null, ClassScore[]>();
  for (const score of scores) {
    if (!displayClasses.has(score.student_id)) displayClasses.set(score.student_id, score.class_id);
    if (!groups.has(score.class_id)) groups.set(score.class_id, []);
    groups.get(score.class_id)!.push(score);
  }
  const ranks = new Map<number, number>();
  for (const [classId, group] of groups) {
    group.sort((a, b) => b.total_score - a.total_score);
    competitionRank(group, row => row.total_score, (row, rank) => {
      if (displayClasses.get(row.student_id) === classId) ranks.set(row.student_id, rank);
    });
  }
  return ranks;
}

/**
 * 同一科目在大考里可以有多场考试（如多次模考）；裸科目名会让表头与行键互相覆盖，
 * 后一场的分数顶掉前一场。重名时用考试名区分，考试名也重名时再补考试 ID。
 */
export function examGroupSubjectLabels(members: ExamGroupExportMember[]): Map<number, string> {
  const baseCounts = new Map<string, number>();
  const baseOf = (member: ExamGroupExportMember) => member.subject || `科目${member.exam_id}`;
  for (const member of members) {
    const base = baseOf(member);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const labels = new Map<number, string>();
  const used = new Set<string>();
  for (const member of members) {
    const base = baseOf(member);
    let label = (baseCounts.get(base) ?? 0) > 1 ? `${base}（${member.exam_name}）` : base;
    if (used.has(label)) label = `${base}（${member.exam_name}#${member.exam_id}）`;
    used.add(label);
    labels.set(member.exam_id, label);
  }
  return labels;
}

export function buildExamGroupExportOverview(
  members: ExamGroupExportMember[],
  scores: ExamGroupExportScore[],
  totalScoreMode: "raw" | "assigned",
): { headers: string[]; rows: ExamGroupExportRows } {
  const subjectLabels = examGroupSubjectLabels(members);
  const subjectLabelOf = (member: ExamGroupExportMember) =>
    subjectLabels.get(member.exam_id) ?? (member.subject || `科目${member.exam_id}`);
  const studentMap = new Map<number, {
    number: string;
    name: string;
    referenceExamId: number;
    classIds: Set<number | null>;
    className: string;
    exams: Map<number, { raw: number; assigned: number | null }>;
  }>();
  const subjectScores = new Map<number, ClassScore[]>();
  for (const score of scores) {
    if (!subjectScores.has(score.exam_id)) subjectScores.set(score.exam_id, []);
    subjectScores.get(score.exam_id)!.push(score);
    let student = studentMap.get(score.student_id);
    if (!student) {
      student = {
        number: score.student_number,
        name: score.name,
        referenceExamId: score.exam_id,
        classIds: new Set(),
        className: score.class_name || "未知班级",
        exams: new Map(),
      };
      studentMap.set(score.student_id, student);
    }
    // 与大考排行榜一致，总分班排取该生首场参考考试的班级快照。
    if (score.exam_id === student.referenceExamId) student.classIds.add(score.class_id);
    student.exams.set(score.exam_id, { raw: score.total_score, assigned: score.assigned_score });
  }

  const headers = ["班级", "姓名", "考号", "原始总分", "赋分总分", "总分年排", "总分班排"];
  for (const member of members) {
    const subject = subjectLabelOf(member);
    headers.push(`${subject}原始分`);
    if (member.assigned_formula) headers.push(`${subject}赋分`);
    headers.push(`${subject}年排`, `${subject}班排`);
  }

  const rows: ExamGroupExportRows = [];
  const rowStudentIds = new Map<ExamGroupExportRows[number], number>();
  const totalKey = totalScoreMode === "assigned" ? "赋分总分" : "原始总分";
  const totalScores: ClassScore[] = [];
  for (const [studentId, student] of studentMap) {
    let totalRaw = 0;
    let totalAssigned = 0;
    const row: Record<string, string | number> = {
      "班级": student.className,
      "姓名": student.name,
      "考号": student.number,
      "原始总分": 0,
      "赋分总分": 0,
      "总分年排": "",
      "总分班排": "",
    };
    for (const member of members) {
      const subject = subjectLabelOf(member);
      const score = student.exams.get(member.exam_id);
      if (!score) {
        row[`${subject}原始分`] = "";
        if (member.assigned_formula) row[`${subject}赋分`] = "";
        row[`${subject}年排`] = "";
        row[`${subject}班排`] = "";
        continue;
      }
      totalRaw += score.raw;
      totalAssigned += score.assigned ?? score.raw;
      row[`${subject}原始分`] = score.raw;
      if (member.assigned_formula) row[`${subject}赋分`] = score.assigned ?? score.raw;
      row[`${subject}年排`] = "";
      row[`${subject}班排`] = "";
    }
    row["原始总分"] = roundScore(totalRaw);
    row["赋分总分"] = roundScore(totalAssigned);
    rows.push(row);
    rowStudentIds.set(row, studentId);
    for (const classId of student.classIds) {
      totalScores.push({ student_id: studentId, class_id: classId, total_score: Number(row[totalKey]) });
    }
  }

  const totalRanks = rankExportClasses(totalScores);
  rows.sort((a, b) => Number(b[totalKey]) - Number(a[totalKey]));
  competitionRank(rows, (row) => Number(row[totalKey]), (row, rank) => {
    row["总分年排"] = rank;
    row["总分班排"] = totalRanks.get(rowStudentIds.get(row)!) ?? "";
  });

  for (const member of members) {
    const subject = subjectLabelOf(member);
    const rawKey = `${subject}原始分`;
    const gradeKey = `${subject}年排`;
    const classKey = `${subject}班排`;
    const withScore = rows.filter((row) => row[rawKey] !== "");
    withScore.sort((a, b) => Number(b[rawKey]) - Number(a[rawKey]));
    competitionRank(withScore, (row) => Number(row[rawKey]), (row, rank) => { row[gradeKey] = rank; });

    const subjectRanks = rankExportClasses(subjectScores.get(member.exam_id) ?? []);
    for (const row of withScore) row[classKey] = subjectRanks.get(rowStudentIds.get(row)!) ?? "";
  }

  return { headers, rows };
}
