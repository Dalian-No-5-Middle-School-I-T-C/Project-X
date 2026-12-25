import { getMysqlDb, buildUpsertSQL } from "../../../../server/db";
import type { DbAdapter } from "../../../../server/db";
import { randomUUID } from "node:crypto";

// ── Types ──────────────────────────────────────────────

export interface ScanSession {
  identity_mode: "strict" | "legacy";
  id: string;
  card_id: string;
  exam_id?: number | null;
  exam_origin?: "remote" | "local" | null;
  name: string;
  dpi: number;
  duplex: number;
  color_mode: string;
  paper_size: string;
  page_count: number;
  status: "pending" | "scanning" | "completed" | "cancelled" | "error";
  error_msg: string | null;
  warnings_json?: string | null;
  card_version?: string | null;
  layout_fingerprint?: string | null;
  grading_version?: string | null;
  version_source?: string;
  created_at: string;
  updated_at: string;
}

export interface ScanRecord {
  identity_json?: string | null;
  identity_mode?: "strict" | "legacy";
  id: string;
  session_id: string;
  card_id: string;
  student_id: string | null;
  student_conf: number | null;
  image_path: string;
  page_num: number;
  side: "front" | "back";
  ocr_status: "pending" | "processing" | "done" | "failed" | "review";
  scan_quality: number | null;
  ocr_error: string | null;
  created_at: string;
  recognized_at: string | null;
}

export interface RecognitionResultRow {
  id: string;
  scan_record_id: string;
  objective_json: string | null;
  subjective_json: string | null;
  total_score: number | null;
  max_score: number | null;
  grade_status: string;
  created_at: string;
}

export interface ScanRecordWithResult extends ScanRecord {
  recognition: RecognitionResultRow | null;
}

export interface StudentGradingResultRow {
  session_id: string;
  student_id: string;
  objective_json: string | null;
  subjective_json: string | null;
  total_score: number | null;
  max_score: number | null;
  page_count: number;
  created_at: string;
}

// ── Internal ───────────────────────────────────────────

function db(): DbAdapter {
  return getMysqlDb();
}

function generateId(): string {
  return randomUUID();
}

const MAX_SESSION_WARNINGS = 20;

// ── Session CRUD ──────────────────────────────────────

export async function createSession(
  cardId: string,
  name: string,
  config: { examId?: number | null; examOrigin?: "remote" | "local" | null; dpi?: number; duplex?: boolean; colorMode?: string; paperSize?: string; identityMode?: "strict" | "legacy" } = {}
): Promise<ScanSession> {
  const id = generateId();
  const examOrigin: "remote" | "local" | null =
    config.examOrigin === "remote" ? "remote" : config.examOrigin === "local" ? "local" : null;
  const examId = examOrigin !== "remote" && typeof config.examId === "number" && Number.isSafeInteger(config.examId) && config.examId > 0
    ? config.examId
    : null;
  await db().run(`
    INSERT INTO twain_scan_sessions (id, card_id, exam_id, exam_origin, name, dpi, duplex, color_mode, paper_size, identity_mode, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
  `, id, cardId, examId, examOrigin, name, config.dpi ?? 300, config.duplex ? 1 : 0,
    config.colorMode ?? "color", config.paperSize ?? "A4", config.identityMode ?? "strict");
  return (await getSession(id))!;
}

export async function getSession(id: string): Promise<ScanSession | undefined> {
  return await db().get("SELECT * FROM twain_scan_sessions WHERE id = ?", id) as ScanSession | undefined;
}

export async function listSessions(cardId?: string): Promise<ScanSession[]> {
  if (cardId) {
    return await db().all(
      "SELECT * FROM twain_scan_sessions WHERE card_id = ? ORDER BY created_at DESC",
      cardId
    ) as ScanSession[];
  }
  return await db().all("SELECT * FROM twain_scan_sessions ORDER BY created_at DESC") as ScanSession[];
}

/**
 * 记下这次识别实际使用的答题卡指纹。只在会话还没有版本时写入：
 * 后处理补传必须报扫描当时的版本，不能在卡面后来被改过之后改用最新指纹。
 */
export async function rememberSessionCardVersion(id: string, version: string): Promise<void> {
  await db().run(
    `UPDATE twain_scan_sessions
     SET card_version = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND (card_version IS NULL OR card_version = '')`,
    version, id,
  );
}

/** Record the geometry actually recognized and the grading semantics used for it. */
export async function rememberSessionVersions(
  id: string,
  versions: { cardVersion: string; layoutFingerprint: string; gradingVersion: string },
): Promise<void> {
  await db().run(
    `UPDATE twain_scan_sessions
     SET card_version = ?, layout_fingerprint = ?, grading_version = ?, version_source = 'upload', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND (card_version IS NULL OR card_version = '')`,
    versions.cardVersion, versions.layoutFingerprint, versions.gradingVersion, id,
  );
}

export async function updateSessionGradingVersion(id: string, version: string): Promise<void> {
  await db().run(
    "UPDATE twain_scan_sessions SET grading_version = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    version, id,
  );
}

/** Explicit OCR/retry may upgrade historical geometry, while retaining the original mixed provenance. */
export async function recordSessionRecognitionVersions(
  id: string,
  versions: { cardVersion: string; layoutFingerprint: string; gradingVersion: string },
): Promise<void> {
  await db().run(
    // version_source 必须先于 card_version 求值：MariaDB 按从左到右使用已更新的值，
    // 写在 card_version 之后会把每个新会话都错标成 layout_verified（SQLite 用旧值）。
    `UPDATE twain_scan_sessions
     SET version_source = CASE WHEN card_version IS NULL OR card_version = '' THEN 'upload' ELSE 'layout_verified' END,
         card_version = COALESCE(NULLIF(card_version, ''), ?),
         layout_fingerprint = ?, grading_version = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    versions.cardVersion, versions.layoutFingerprint, versions.gradingVersion, id,
  );
}

export async function updateSessionStatus(
  id: string, status: ScanSession["status"], errorMsg?: string
): Promise<void> {
  await db().run(
    "UPDATE twain_scan_sessions SET status = ?, error_msg = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    status, errorMsg ?? null, id
  );
}

/** 仅允许从 pending 进入 scanning，防止启动异步窗口覆盖已经落库的 cancelled 终态。 */
export async function transitionPendingToScanning(id: string): Promise<boolean> {
  const result = await db().run(
    `UPDATE twain_scan_sessions
     SET status = 'scanning', updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status = 'pending'`,
    id
  );
  return result.changes > 0;
}

/** 只允许从非终态进入终态，避免完成/错误覆盖已经落库的取消或其他终态。 */
export async function transitionSessionStatus(
  id: string,
  status: Extract<ScanSession["status"], "completed" | "error" | "cancelled">,
  errorMsg?: string
): Promise<boolean> {
  const result = await db().run(
    `UPDATE twain_scan_sessions
     SET status = ?, error_msg = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND status NOT IN ('completed', 'error', 'cancelled')`,
    status, errorMsg ?? null, id
  );
  return result.changes > 0;
}

export async function incrementPageCount(id: string): Promise<void> {
  await db().run(
    "UPDATE twain_scan_sessions SET page_count = page_count + 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    id
  );
}

/**
 * 扫描阶段告警（色彩升级、DPI 被替代、全批零红笔）必须跟着会话留下：
 * SSE 只发给当时的监听者，客户端在 202 之后才订阅、或扫描中途断线重连时，
 * 告警已经发完，横幅和「复制诊断」里都不会再出现。
 */
export async function appendSessionWarning(id: string, message: string): Promise<void> {
  const text = message.trim();
  if (!text) return;
  const row = await db().get("SELECT warnings_json FROM twain_scan_sessions WHERE id = ?", id) as
    { warnings_json: string | null } | undefined;
  if (!row) return;
  const stored = parseSessionWarnings(row.warnings_json);
  if (stored.includes(text)) return;
  // 只留最近若干条：告警文案含逐页细节，异常批次不能把会话行撑大。
  const next = [...stored, text].slice(-MAX_SESSION_WARNINGS);
  await db().run(
    "UPDATE twain_scan_sessions SET warnings_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?",
    JSON.stringify(next), id
  );
}

export function parseSessionWarnings(raw: string | null | undefined): string[] {
  try {
    const parsed = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
  } catch {
    return [];
  }
}

export async function deleteSession(id: string): Promise<void> {
  await db().transaction(async tx => {
    await tx.run("DELETE FROM scan_correction_pages WHERE source_type='twain_scan_record' AND source_id IN (SELECT id FROM twain_scan_records WHERE session_id=?)", id);
    await tx.run("DELETE FROM twain_scan_sessions WHERE id = ?", id);
  });
}

// ── Scan Record CRUD ───────────────────────────────────

export async function createScanRecord(params: {
  sessionId: string;
  cardId: string;
  imagePath: string;
  pageNum: number;
  side?: "front" | "back";
}): Promise<ScanRecord> {
  const id = generateId();
  await db().run(`
    INSERT INTO twain_scan_records (id, session_id, card_id, image_path, page_num, side, ocr_status)
    VALUES (?, ?, ?, ?, ?, ?, 'pending')
  `, id, params.sessionId, params.cardId, params.imagePath, params.pageNum, params.side ?? "front");
  return (await getScanRecord(id))!;
}

/**
 * 审查 P1-5：单事务内幂等建档并按实存记录数刷新 page_count。
 * 按 (session_id, page_num, side) 在事务内查重，杜绝流式落页、终态补页或磁盘补录在瞬时异常后重复建档，
 * 同时直接构造返回行，避免提交后回读失败导致调用方误判未落库。
 */
export async function createScanRecordAtomic(params: {
  sessionId: string;
  cardId: string;
  imagePath: string;
  pageNum: number;
  side?: "front" | "back";
}): Promise<{ record: ScanRecord; inserted: boolean }> {
  const side = params.side ?? "front";
  return await db().transaction(async (tx) => {
    // 审查 P2-4：MariaDB InnoDB 默认 REPEATABLE READ，先锁会话行并用 FOR UPDATE 做当前读查重，
    // 确保多连接并发落同会话同页同面时严格串行且幂等返回同一条记录。
    if (tx.dialect === "mariadb") {
      await tx.get("SELECT id FROM twain_scan_sessions WHERE id = ? FOR UPDATE", params.sessionId);
    }
    const existing = await tx.get(
      tx.dialect === "mariadb"
        ? `SELECT * FROM twain_scan_records
           WHERE session_id = ? AND page_num = ? AND side = ?
           LIMIT 1 FOR UPDATE`
        : `SELECT * FROM twain_scan_records
           WHERE session_id = ? AND page_num = ? AND side = ?
           LIMIT 1`,
      params.sessionId,
      params.pageNum,
      side
    ) as ScanRecord | undefined;
    if (existing) {
      return { record: existing, inserted: false };
    }
    const id = generateId();
    const createdAt = new Date().toISOString();
    await tx.run(
      `INSERT INTO twain_scan_records (id, session_id, card_id, image_path, page_num, side, ocr_status)
       VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
      id,
      params.sessionId,
      params.cardId,
      params.imagePath,
      params.pageNum,
      side
    );
    await tx.run(
      `UPDATE twain_scan_sessions
       SET page_count = (SELECT COUNT(*) FROM twain_scan_records WHERE session_id = ?),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`,
      params.sessionId,
      params.sessionId
    );
    return {
      inserted: true,
      record: {
        id,
        session_id: params.sessionId,
        card_id: params.cardId,
        image_path: params.imagePath,
        page_num: params.pageNum,
        side,
        student_id: null,
        student_conf: null,
        ocr_status: "pending",
        ocr_error: null,
        scan_quality: null,
        recognized_at: null,
        created_at: createdAt,
      },
    };
  });
}

export async function getScanRecord(id: string): Promise<ScanRecord | undefined> {
  return await db().get("SELECT * FROM twain_scan_records WHERE id = ?", id) as ScanRecord | undefined;
}

export async function getScanRecordWithResult(id: string): Promise<ScanRecordWithResult | undefined> {
  const record = await db().get("SELECT * FROM twain_scan_records WHERE id = ?", id) as ScanRecord | undefined;
  if (!record) return undefined;
  const recognition = await db().get(
    "SELECT * FROM twain_recognition_results WHERE scan_record_id = ?",
    id
  ) as RecognitionResultRow | undefined;
  return { ...record, recognition: recognition ?? null };
}

export async function listScanRecords(sessionId: string): Promise<ScanRecord[]> {
  return await db().all(
    "SELECT * FROM twain_scan_records WHERE session_id = ? ORDER BY page_num, side",
    sessionId
  ) as ScanRecord[];
}

/** 按物理页序（先正面后反面）取出本会话下一条待识别记录，供有界流式识别 worker 消费。 */
export async function getNextPendingScanRecord(sessionId: string): Promise<ScanRecord | undefined> {
  return await db().get(
    `SELECT * FROM twain_scan_records
     WHERE session_id = ? AND ocr_status = 'pending'
     ORDER BY page_num ASC, CASE side WHEN 'front' THEN 0 ELSE 1 END ASC
     LIMIT 1`,
    sessionId
  ) as ScanRecord | undefined;
}

export async function listRecognitionResultsBySession(sessionId: string): Promise<RecognitionResultRow[]> {
  return await db().all(
    `SELECT r.* FROM twain_recognition_results r
     JOIN twain_scan_records s ON s.id = r.scan_record_id
     WHERE s.session_id = ?`,
    sessionId
  ) as RecognitionResultRow[];
}

export async function listScanRecordsByCard(cardId: string, d = db()): Promise<ScanRecord[]> {
  return await d.all(
    "SELECT * FROM twain_scan_records WHERE card_id = ? ORDER BY created_at DESC",
    cardId
  ) as ScanRecord[];
}

export async function updateScanOcrResult(
  id: string,
  studentId: string | null,
  studentConf: number | null,
  status: ScanRecord["ocr_status"],
  error?: string,
  d = db()
): Promise<void> {
  await d.run(`
    UPDATE twain_scan_records
    SET student_id = ?, student_conf = ?, ocr_status = ?, ocr_error = ?, recognized_at = CURRENT_TIMESTAMP
    WHERE id = ?
  `, studentId, studentConf, status, error ?? null, id);
}

/** 致命错误收尾：把仍停留在 pending/processing 的记录显式标记为 failed，避免错误会话永久卡在 409 无法重识别。 */
export async function failUnfinishedScanRecords(sessionId: string, errorMsg: string): Promise<void> {
  await db().run(`
    UPDATE twain_scan_records
    SET ocr_status = 'failed', ocr_error = ?, recognized_at = CURRENT_TIMESTAMP
    WHERE session_id = ? AND ocr_status IN ('pending', 'processing')
  `, errorMsg, sessionId);
}

export async function updateScanQuality(id: string, quality: number | null, d = db()): Promise<void> {
  await d.run("UPDATE twain_scan_records SET scan_quality = ? WHERE id = ?", quality, id);
}

/** 单条删除的格选清理，供批量删除复用（同一事务内，别再各写一套 SQL）。 */
export async function deleteScanRecordInTransaction(tx: DbAdapter, id: string): Promise<void> {
  await tx.run("DELETE FROM scan_correction_pages WHERE source_type='twain_scan_record' AND source_id=?", id);
  await tx.run("DELETE FROM twain_scan_records WHERE id = ?", id);
}

export async function deleteScanRecord(id: string): Promise<void> {
  await db().transaction(async tx => deleteScanRecordInTransaction(tx, id));
}

// ── Recognition Result CRUD ────────────────────────────

export async function upsertRecognitionResult(params: {
  scanRecordId: string;
  objectiveJson?: string | null;
  subjectiveJson?: string | null;
  totalScore?: number | null;
  maxScore?: number | null;
  gradeStatus?: string;
}, d = db()): Promise<RecognitionResultRow> {
  const existing = await d.get(
    "SELECT id FROM twain_recognition_results WHERE scan_record_id = ?",
    params.scanRecordId
  ) as { id: string } | undefined;

  if (existing) {
    await d.run(`
      UPDATE twain_recognition_results
      SET objective_json = COALESCE(?, objective_json),
          subjective_json = COALESCE(?, subjective_json),
          total_score = COALESCE(?, total_score),
          max_score = COALESCE(?, max_score),
          grade_status = COALESCE(?, grade_status)
      WHERE scan_record_id = ?
    `, params.objectiveJson ?? null, params.subjectiveJson ?? null,
      params.totalScore ?? null, params.maxScore ?? null,
      params.gradeStatus ?? null, params.scanRecordId);
  } else {
    const id = generateId();
    await d.run(`
      INSERT INTO twain_recognition_results (id, scan_record_id, objective_json, subjective_json, total_score, max_score, grade_status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `, id, params.scanRecordId,
      params.objectiveJson ?? null, params.subjectiveJson ?? null,
      params.totalScore ?? null, params.maxScore ?? null,
      params.gradeStatus ?? "pending");
  }

  return await d.get(
    "SELECT * FROM twain_recognition_results WHERE scan_record_id = ?",
    params.scanRecordId
  ) as RecognitionResultRow;
}

export async function deleteRecognitionResult(scanRecordId: string): Promise<void> {
  await db().run("DELETE FROM twain_recognition_results WHERE scan_record_id = ?", scanRecordId);
}

// ── Student Grading Results (combined across pages) ────

const SGR_UPSERT_COLS = ["session_id", "student_id", "objective_json", "subjective_json", "total_score", "max_score", "page_count"];
const SGR_CONFLICT_COLS = ["session_id", "student_id"];
const SGR_UPDATE_COLS = ["objective_json", "subjective_json", "total_score", "max_score", "page_count"];

/** Upsert a combined student grading result */
export async function upsertStudentGradingResult(params: {
  sessionId: string;
  studentId: string;
  objectiveJson?: string | null;
  subjectiveJson?: string | null;
  totalScore?: number | null;
  maxScore?: number | null;
  pageCount?: number;
}, d: DbAdapter = db()): Promise<void> {
  const sql = buildUpsertSQL(d.dialect, "twain_student_grading_results", SGR_UPSERT_COLS, SGR_CONFLICT_COLS, SGR_UPDATE_COLS);
  await d.run(sql,
    params.sessionId, params.studentId,
    params.objectiveJson ?? null, params.subjectiveJson ?? null,
    params.totalScore ?? null, params.maxScore ?? null,
    params.pageCount ?? 1
  );
}

/** Get combined student grading results for a session */
export async function listStudentGradingResults(sessionId: string): Promise<StudentGradingResultRow[]> {
  return await db().all(
    "SELECT * FROM twain_student_grading_results WHERE session_id = ? ORDER BY student_id",
    sessionId
  ) as StudentGradingResultRow[];
}

/** Get scan records for a session grouped by student_id (for combined grading) */
export async function listScanRecordsGroupedByStudent(sessionId: string, sheetRange?: { first: number; last: number }, d = db()): Promise<Array<{
  studentId: string;
  records: ScanRecordWithResult[];
}>> {
  const rangeSql = sheetRange ? " AND r.page_num BETWEEN ? AND ?" : "";
  const params = sheetRange ? [sessionId, sheetRange.first, sheetRange.last] : [sessionId];
  const records = await d.all<ScanRecord>(
    "SELECT r.*, s.identity_mode FROM twain_scan_records r JOIN twain_scan_sessions s ON s.id = r.session_id WHERE r.session_id = ?"
      + rangeSql + " ORDER BY r.student_id, r.page_num, r.side", ...params);
  // One joined read per batch, including pages without recognition. Avoid one round trip per page.
  const results = await d.all<RecognitionResultRow>(
    "SELECT o.* FROM twain_recognition_results o JOIN twain_scan_records r ON r.id = o.scan_record_id WHERE r.session_id = ?"
      + rangeSql, ...params);
  const byRecord = new Map(results.map(result => [result.scan_record_id, result]));
  const grouped = new Map<string, ScanRecordWithResult[]>();
  for (const record of records) {
    const key = record.student_id ?? "__unrecognized__";
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key)!.push({ ...record, recognition: byRecord.get(record.id) ?? null });
  }

  return Array.from(grouped.entries()).map(([studentId, recs]) => ({ studentId, records: recs }));
}

// ── Bulk Operations ────────────────────────────────────

/** Get all scan records for a card with their student IDs, images, and recognition results */
export async function listScansForCard(cardId: string): Promise<Array<{
  record: ScanRecord;
  recognition: RecognitionResultRow | null;
}>> {
  const d = db();
  const records = await d.all(
    "SELECT * FROM twain_scan_records WHERE card_id = ? ORDER BY page_num, side",
    cardId
  ) as ScanRecord[];

  const results: Array<{ record: ScanRecord; recognition: RecognitionResultRow | null }> = [];
  for (const record of records) {
    const recognition = await d.get(
      "SELECT * FROM twain_recognition_results WHERE scan_record_id = ?",
      record.id
    ) as RecognitionResultRow | undefined;
    results.push({ record, recognition: recognition ?? null });
  }
  return results;
}

/** Search scan records by student ID */
export async function findScansByStudentId(cardId: string, studentId: string): Promise<ScanRecord[]> {
  return await db().all(
    "SELECT * FROM twain_scan_records WHERE card_id = ? AND student_id = ? ORDER BY created_at DESC",
    cardId, studentId
  ) as ScanRecord[];
}
