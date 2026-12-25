import express from "express";
import type { Request, Response } from "express";
import { authMiddleware, requirePermission } from "../middleware/auth";
import { requireExamAccess, makeViewPermissionGate } from "../../apps/answer-card/server/middleware";
import { PERMISSIONS } from "../auth/permissions";
import { getMysqlDb, buildUpsertSQL } from "../db";
import XLSX from "xlsx";
import { AnalysisRepository } from "../repositories/AnalysisRepository";
import type { ExportTemplate, ExportConfigRequest, ScoreTableRow } from "../../shared/types";

const router = express.Router();
router.use(authMiddleware);

// ── 模板 CRUD ──────────────────────────────────────────

/** GET /api/export/templates — 获取当前用户的导出模板 */
router.get("/templates", async (req: Request, res: Response) => {
  const db = getMysqlDb();
  const rows = await db.all(
    "SELECT id, slot, name, columns, side_table_n, gap_cols FROM export_templates WHERE user_id = ? ORDER BY slot",
    req.user!.id
  ) as Array<{ id: number; slot: number; name: string; columns: string; side_table_n: number; gap_cols: number }>;
  const templates = rows.map((r) => ({
    ...r,
    columns: (() => { try { return JSON.parse(r.columns); } catch { return []; } })()
  }));
  res.json(templates);
});

/** PUT /api/export/templates/:slot — 保存/更新模板 */
router.put("/templates/:slot", async (req: Request, res: Response) => {
  const db = getMysqlDb();
  const slot = Number(req.params.slot);
  if (slot < 1 || slot > 4) { res.status(400).json({ message: "模板槽位必须为 1–4。" }); return; }

  const { name, columns, sideTableN, gapCols } = req.body as {
    name?: string; columns?: string[]; sideTableN?: number; gapCols?: number;
  };

  const insertCols = ["user_id", "slot", "name", "columns", "side_table_n", "gap_cols"];
  const sql = buildUpsertSQL(db.dialect, "export_templates", insertCols, ["user_id", "slot"]);
  await db.run(sql,
    req.user!.id, slot,
    name ?? "未命名",
    JSON.stringify(columns ?? []),
    sideTableN ?? 0,
    gapCols ?? 3
  );
  res.json({ ok: true, slot });
});

/** DELETE /api/export/templates/:slot — 删除模板 */
router.delete("/templates/:slot", async (req: Request, res: Response) => {
  const db = getMysqlDb();
  const slot = Number(req.params.slot);
  await db.run("DELETE FROM export_templates WHERE user_id = ? AND slot = ?",
    req.user!.id, slot);
  res.json({ ok: true });
});

// ── 成绩导出 ───────────────────────────────────────────

const ALL_COLUMNS: Record<string, { label: string; category: string }> = {
  studentNumber: { label: "考号", category: "basic" },
  grade: { label: "年级", category: "basic" },
  className: { label: "班级", category: "basic" },
  studentName: { label: "姓名", category: "basic" },
  totalScore: { label: "原始分", category: "score" },
  assignedScore: { label: "赋分", category: "score" },
  objectiveScore: { label: "客观分", category: "score" },
  subjectiveScore: { label: "主观分", category: "score" },
  gradeRank: { label: "年排", category: "ranking" },
  classRank: { label: "班排", category: "ranking" },
  rankChange: { label: "名次变化", category: "ranking" },
  displayValue: { label: "偏差值/Z值", category: "other" },
  needsReview: { label: "需要复核", category: "other" },
  confidence: { label: "置信度", category: "other" },
  objectiveSubScores: { label: "客观题小分", category: "questions" },
  subjectiveSubScores: { label: "主观题小分", category: "questions" }
};

/** GET /api/export/columns — 获取可用列定义 */
router.get("/columns", (_req: Request, res: Response) => {
  res.json({ columns: ALL_COLUMNS });
});

const EXCEL_SHEET_MAX_LEN = 31;
const MAX_INT32 = 2_147_483_647;

/** 按完整 Unicode 码点截断，同时保证 UTF-16 长度（Excel / SheetJS 校验口径）不超过 maxUnits。 */
function sliceUtf16Safe(input: string, maxUnits: number): string {
  if (input.length <= maxUnits) return input;
  let out = "";
  for (const ch of input) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

function stripOuterQuotesAndSpaces(input: string): string {
  return input.trim().replace(/^'+|'+$/g, "").trim();
}

function encodeRFC5987(value: string): string {
  return encodeURIComponent(value).replace(/['()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

function sanitizeFileSegment(raw: string): string {
  // eslint-disable-next-line no-control-regex
  return raw.replace(/[\x00-\x1f\x7f\\/:*?"<>|]/g, "_").trim() || "export";
}

function parseOptionalNonNegInt(
  raw: unknown,
  max: number,
  options?: { allowEmptyString?: boolean }
): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw === "number") {
    if (Number.isInteger(raw) && raw >= 0 && raw <= max) return { ok: true, value: raw };
    return { ok: false };
  }
  if (typeof raw === "string") {
    if (options?.allowEmptyString && raw === "") return { ok: true, value: undefined };
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return { ok: false };
    const n = Number(trimmed);
    if (Number.isInteger(n) && n >= 0 && n <= max) return { ok: true, value: n };
    return { ok: false };
  }
  return { ok: false };
}

function parseOptionalClassId(raw: unknown): { ok: true; value: number | undefined } | { ok: false } {
  return parseOptionalNonNegInt(raw, MAX_INT32, { allowEmptyString: true });
}

/**
 * 清洗并去重 Excel 工作表名：
 * 先去空白再剥首尾单引号，替换 Excel 禁止字符 \ / ? * [ ] :，
 * 按 Unicode 码点限制在 31 字符内（截断后再剥首尾单引号），并按大小写不敏感去重。
 */
export function buildUniqueSheetName(rawName: string, usedNames: Set<string>): string {
  const cleaned = stripOuterQuotesAndSpaces(rawName.replace(/[\\/?*[\]:]/g, "_"));
  const base = stripOuterQuotesAndSpaces(sliceUtf16Safe(cleaned, EXCEL_SHEET_MAX_LEN)) || "未命名";
  if (!usedNames.has(base.toLowerCase())) {
    usedNames.add(base.toLowerCase());
    return base;
  }
  for (let i = 2; i < 1000; i++) {
    const suffix = ` (${i})`;
    const stem = stripOuterQuotesAndSpaces(sliceUtf16Safe(base, EXCEL_SHEET_MAX_LEN - suffix.length)) || "Sheet";
    const candidate = `${stem}${suffix}`;
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase());
      return candidate;
    }
  }
  const fallback = `Sheet_${usedNames.size + 1}`.slice(0, EXCEL_SHEET_MAX_LEN);
  usedNames.add(fallback.toLowerCase());
  return fallback;
}

type SheetKind = "summary" | "class" | "unassigned";

function buildScoreWorksheet(options: {
  rows: ScoreTableRow[];
  baseCols: string[];
  headers: string[];
  colWidths: number[];
  hasAssignedScore: boolean;
  needObjSub: boolean;
  needSubjSub: boolean;
  objQuestionDefs: Array<{ questionNumber: number; maxScore: number }>;
  subQuestionDefs: Array<{ questionNumber: number; maxScore: number }>;
  subScoreMap: Map<number, Map<number, number>>;
  sideTableN: number;
  gapCols: number;
  sheetKind: SheetKind;
}): XLSX.WorkSheet {
  const {
    rows, baseCols, headers, colWidths, hasAssignedScore,
    needObjSub, needSubjSub, objQuestionDefs, subQuestionDefs, subScoreMap,
    sideTableN, gapCols, sheetKind,
  } = options;

  const data: Record<string, string | number | null>[] = [];
  for (const row of rows) {
    const exportRow: Record<string, string | number | null> = {};
    for (const col of baseCols) {
      switch (col) {
        case "studentNumber": exportRow["考号"] = row.studentNumber; break;
        case "grade": exportRow["年级"] = row.gradeName || "-"; break;
        case "className": exportRow["班级"] = row.className; break;
        case "studentName": exportRow["姓名"] = row.studentName; break;
        case "totalScore": exportRow["原始分"] = row.totalScore; break;
        case "assignedScore": if (hasAssignedScore) exportRow["赋分"] = row.assignedScore; break;
        case "objectiveScore": exportRow["客观分"] = row.objectiveScore; break;
        case "subjectiveScore": exportRow["主观分"] = row.subjectiveScore; break;
        case "gradeRank": exportRow["年排"] = row.gradeRank; break;
        case "classRank": exportRow["班排"] = row.classRank; break;
        case "rankChange": {
          const ch = row.rankChange;
          exportRow["名次变化"] = ch == null ? "-" : (ch > 0 ? `↑+${ch}` : ch < 0 ? `↓${ch}` : "0");
          break;
        }
        case "displayValue": exportRow["偏差值/Z值"] = row.displayValue; break;
        case "needsReview": exportRow["需要复核"] = row.needsReview ? "是" : ""; break;
        case "confidence": exportRow["置信度"] = null; break;
      }
    }

    if (needObjSub) {
      const scoreMap = subScoreMap.get(row.studentId);
      objQuestionDefs.forEach((q) => {
        const key = `客观Q${q.questionNumber}(${q.maxScore}分)`;
        exportRow[key] = scoreMap?.get(q.questionNumber) ?? "";
      });
    }
    if (needSubjSub) {
      const scoreMap = subScoreMap.get(row.studentId);
      subQuestionDefs.forEach((q) => {
        const key = `主观Q${q.questionNumber}(${q.maxScore}分)`;
        exportRow[key] = scoreMap?.get(q.questionNumber) ?? "";
      });
    }

    data.push(exportRow);
  }

  const ws = XLSX.utils.json_to_sheet(data, { header: headers });
  ws["!cols"] = colWidths.map((w) => ({ wch: w }));

  if (sideTableN > 0 && rows.length > 0) {
    const topN = rows.slice(0, sideTableN);
    const useClassRank = sheetKind === "class";
    const sideRankHeader = useClassRank ? "班排" : "年排";
    const sideTitle = sheetKind === "class"
      ? `本班前${sideTableN}名`
      : sheetKind === "unassigned"
        ? `未分班前${sideTableN}名`
        : `年级前${sideTableN}名`;
    const sideData = topN.map((r) => ({
      [sideRankHeader]: useClassRank ? r.classRank : r.gradeRank,
      "班级": r.className,
      "原始分": r.totalScore,
    }));

    const originCol = colWidths.length + gapCols;

    XLSX.utils.sheet_add_json(ws, sideData, { origin: { r: 0, c: originCol } });
    const sideWidths = [6, 10, 8];
    for (let i = 0; i < sideWidths.length; i++) {
      if (!ws["!cols"]) ws["!cols"] = [];
      ws["!cols"][originCol + i] = { wch: sideWidths[i] };
    }

    XLSX.utils.sheet_add_json(ws, [{ "": sideTitle }], {
      origin: { r: topN.length + 2, c: originCol },
      skipHeader: true,
    });
  }

  return ws;
}

/** POST /api/export/exams/:examId/scores — 按配置导出 Excel
 *  评审 P1：导出表同时含分数与姓名/考号（名单），须叠加 can_view_scores 与
 *  can_view_students 双查看门 —— 任一维度被管理员关闭即禁止整表导出，
 *  防止「成绩可看但名单被关」的教师经导出旁路读取学生名单。 */
router.post(
  "/exams/:examId/scores",
  requireExamAccess,
  makeViewPermissionGate("can_view_scores"),
  makeViewPermissionGate("can_view_students"),
  requirePermission(PERMISSIONS.GRADE_READ),
  async (req: Request, res: Response) => {
  try {
    const examId = Number(req.params.examId);
    const body = (req.body && typeof req.body === "object" ? req.body : {}) as Partial<ExportConfigRequest> & { classId?: unknown };
    const { columns, classId: rawClassId } = body;

    if (!Array.isArray(columns) || columns.length === 0 || !columns.every((c) => typeof c === "string")) {
      res.status(400).json({ message: "请至少选择一列" });
      return;
    }

    const classIdParsed = parseOptionalClassId(rawClassId);
    if (!classIdParsed.ok) {
      res.status(400).json({ message: "无效的班级参数" });
      return;
    }
    const parsedClassId = classIdParsed.value;

    const sideParsed = parseOptionalNonNegInt(body.sideTableN, 1000);
    if (!sideParsed.ok) {
      res.status(400).json({ message: "无效的侧表人数参数" });
      return;
    }
    const sideTableN = sideParsed.value ?? 0;

    const gapParsed = parseOptionalNonNegInt(body.gapCols, 20);
    if (!gapParsed.ok) {
      res.status(400).json({ message: "无效的间隙列数参数" });
      return;
    }
    const gapCols = gapParsed.value ?? 3;

    const db = getMysqlDb();
    const analysisRepo = new AnalysisRepository();
    const exportData = await analysisRepo.getScoreExportSheetsData(examId, parsedClassId);
    const { examName, hasAssignedScore, selectedClassName, summaryRows, classSheets } = exportData;

    if (parsedClassId !== undefined && parsedClassId > 0 && selectedClassName === null) {
      res.status(404).json({ message: "指定的班级不存在" });
      return;
    }

    // Determine if we need sub-scores
    const needObjSub = columns.includes("objectiveSubScores");
    const needSubjSub = columns.includes("subjectiveSubScores");

    // Fetch question definitions and scores if needed
    let objQuestionDefs: Array<{ questionNumber: number; maxScore: number }> = [];
    let subQuestionDefs: Array<{ questionNumber: number; maxScore: number }> = [];
    const subScoreMap: Map<number, Map<number, number>> = new Map();

    if (needObjSub || needSubjSub) {
      const allQs = await db.all(`
        SELECT question_number as questionNumber, score_type, MAX(max_score) as maxScore
        FROM question_scores WHERE exam_id = ?
        GROUP BY question_number, score_type
        ORDER BY question_number
      `, examId) as Array<{ questionNumber: number; score_type: string; maxScore: number }>;

      objQuestionDefs = allQs.filter((q) => q.score_type === "objective");
      subQuestionDefs = allQs.filter((q) => q.score_type === "subjective");

      const allSubScores = await db.all(`
        SELECT student_id as studentId, question_number as questionNumber, score
        FROM question_scores WHERE exam_id = ?
      `, examId) as Array<{ studentId: number; questionNumber: number; score: number }>;

      for (const s of allSubScores) {
        if (!subScoreMap.has(s.studentId)) subScoreMap.set(s.studentId, new Map());
        subScoreMap.get(s.studentId)!.set(s.questionNumber, s.score);
      }
    }

    // Build headers dynamically
    const baseCols = columns.filter((c) => c !== "objectiveSubScores" && c !== "subjectiveSubScores");
    const headers: string[] = [];

    for (const col of baseCols) {
      switch (col) {
        case "studentNumber": headers.push("考号"); break;
        case "grade": headers.push("年级"); break;
        case "className": headers.push("班级"); break;
        case "studentName": headers.push("姓名"); break;
        case "totalScore": headers.push("原始分"); break;
        case "assignedScore": if (hasAssignedScore) headers.push("赋分"); break;
        case "objectiveScore": headers.push("客观分"); break;
        case "subjectiveScore": headers.push("主观分"); break;
        case "gradeRank": headers.push("年排"); break;
        case "classRank": headers.push("班排"); break;
        case "rankChange": headers.push("名次变化"); break;
        case "displayValue": headers.push("偏差值/Z值"); break;
        case "needsReview": headers.push("需要复核"); break;
        case "confidence": headers.push("置信度"); break;
      }
    }

    if (needObjSub) {
      objQuestionDefs.forEach((q) => headers.push(`客观Q${q.questionNumber}(${q.maxScore}分)`));
    }
    if (needSubjSub) {
      subQuestionDefs.forEach((q) => headers.push(`主观Q${q.questionNumber}(${q.maxScore}分)`));
    }

    const colWidths: number[] = [];
    for (const h of headers) {
      if (h.startsWith("客观Q") || h.startsWith("主观Q")) {
        colWidths.push(8);
      } else {
        const wMap: Record<string, number> = {
          "考号": 14, "年级": 8, "班级": 10, "姓名": 10,
          "原始分": 8, "赋分": 8, "客观分": 8, "主观分": 8,
          "年排": 6, "班排": 6, "名次变化": 10, "偏差值/Z值": 12,
          "需要复核": 8, "置信度": 8
        };
        colWidths.push(wMap[h] ?? 10);
      }
    }

    const sharedOpts = {
      baseCols, headers, colWidths, hasAssignedScore,
      needObjSub, needSubjSub, objQuestionDefs, subQuestionDefs, subScoreMap,
      sideTableN, gapCols,
    };

    const wb = XLSX.utils.book_new();
    const usedSheetNames = new Set<string>();

    if (parsedClassId !== undefined) {
      const sheetName = buildUniqueSheetName(selectedClassName || "成绩表", usedSheetNames);
      const ws = buildScoreWorksheet({
        ...sharedOpts,
        rows: summaryRows as ScoreTableRow[],
        sheetKind: parsedClassId === 0 ? "unassigned" : "class",
      });
      XLSX.utils.book_append_sheet(wb, ws, sheetName);
    } else {
      const summarySheetName = buildUniqueSheetName("总表", usedSheetNames);
      const summaryWs = buildScoreWorksheet({
        ...sharedOpts,
        rows: summaryRows as ScoreTableRow[],
        sheetKind: "summary",
      });
      XLSX.utils.book_append_sheet(wb, summaryWs, summarySheetName);

      // 不同年级存在同名班级时拼接年级前缀消歧
      const nameFreq = new Map<string, number>();
      for (const group of classSheets) {
        nameFreq.set(group.className, (nameFreq.get(group.className) ?? 0) + 1);
      }
      for (const group of classSheets) {
        const rawLabel = (nameFreq.get(group.className) ?? 0) > 1 && group.gradeName
          ? `${group.gradeName}-${group.className}`
          : group.className;
        const sheetName = buildUniqueSheetName(rawLabel, usedSheetNames);
        const classWs = buildScoreWorksheet({
          ...sharedOpts,
          rows: group.rows as ScoreTableRow[],
          sheetKind: group.classId == null ? "unassigned" : "class",
        });
        XLSX.utils.book_append_sheet(wb, classWs, sheetName);
      }
    }

    const safeExamName = sanitizeFileSegment(examName);
    const safeClassSuffix = parsedClassId !== undefined && selectedClassName
      ? `_${sanitizeFileSegment(selectedClassName)}`
      : "";
    const fileName = `${safeExamName}${safeClassSuffix}_成绩表.xlsx`;
    const buf = Buffer.from(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="scores.xlsx"; filename*=UTF-8''${encodeRFC5987(fileName)}`);
    res.send(buf);
  } catch (error) {
    res.status(500).json({ message: error instanceof Error ? error.message : "导出失败" });
  }
});

export default router;
