import { resolveScannerExam } from "./scannerExam";
import { getMysqlDb, buildUpsertSQL, type DbAdapter } from "../db";
import type { AnswerCard, SubjectiveQuestionGrade, SubjectiveQuestionNumber } from "../../shared/types";
import type { CombinedStudentResult } from "../../shared/grading";
import { CardRepository } from "../repositories/CardRepository";
import { objectiveMinimumScore, objectiveQuestionDefinitions } from "../../shared/grading";
import { gradingVersion, layoutFingerprint } from "../../shared/cardVersion";
import type { ScanBatchResponse, ScanConflictCard, ScanBatchPage } from "../../shared/scanPages";
import { validateSessionGroupStructure, collectSessionResults, gradeSessionGroup, groupSessionPages, legacySessionBlockReason, type SavedSessionGrade } from "../../apps/answer-card/server/scanner/session-results";
import { listScanRecordsGroupedByStudent, upsertStudentGradingResult, type ScanRecordWithResult, type StudentGradingResultRow } from "../../apps/answer-card/server/database/scan-store";
import { persistScannerResultToMainDb } from "./scannerResultPersistence";
import { recomputeExamRankings, roundScore } from "./rankingUpdate";
import { analysisCache } from "./analysisCache";
import { assertCorrectionPageProvenance, needsCorrectionProvenance, upgradeSessionLayoutVersions } from "./scanCorrectionProvenance";
import { ensureExamParticipants, isExamParticipant } from "./examParticipants";
import { databaseTimestamp } from "../db/timestamp";
import { markScoreMutated } from "./examPublishEvents";
import { captureExamClasses } from "./examClassMemberships";
import { scannerDuplicateEvidence } from "./scannerDuplicateEvidence";
import { retireSupersededCropImages } from "./AnswerBlockCropService";

/** Resolve persisted receipt ownership, including retries after exam closure. */
export async function findSavedScannerOwners(db: DbAdapter, sessionId: string, groupId: string,
  studentNumber: string, cardId: string, studentId?: number | null): Promise<Array<{ exam_id: number; student_id: number }>> {
  // 学号可以被改给他人复用；未绑定 student_id 的旧回执不能按“当前学号持有者”猜归属。
  // 只有已经绑定账号 ID 的回执才能建立/修复切图关联。
  if (studentId == null) return [];
  // 新回执在学生首次入库时就绑定了账号 ID，不再跟随可能被复用的学号。
  return db.all<{ exam_id: number; student_id: number }>(
    `SELECT s.exam_id, ss.student_id FROM scanner_submissions s
     JOIN exams e ON e.id = s.exam_id
     JOIN student_scores ss ON ss.exam_id = s.exam_id AND ss.student_id = s.student_id
     WHERE s.session_id = ? AND s.group_id = ? AND s.student_number = ? AND s.student_id = ? AND s.state = 'saved'
       AND e.card_id = ?
       AND NOT EXISTS (SELECT 1 FROM exam_archives ea WHERE ea.exam_id = e.id AND ea.is_deleted = 1)`,
    sessionId, groupId, studentNumber, studentId, cardId);
}

interface Receipt {
  exam_id: number; session_id: string; group_id: string; student_number: string;
  student_id: number | null;
  state: string; previously_saved: number; pages_json: string;
  result_json: string | null; score_snapshot: string | null;
}

/** Bind only the pages owned by a saved receipt, in the caller's save transaction. */
export async function linkSavedScannerCrops(db: DbAdapter, cardId: string, receipt: Receipt): Promise<void> {
  if (receipt.student_id == null) {
    throw new Error("未绑定账号 ID 的旧回执不能自动关联原卷切图，请先核验归属");
  }
  const owners = await findSavedScannerOwners(db, receipt.session_id, receipt.group_id, receipt.student_number, cardId,
    receipt.student_id);
  if (owners.length !== 1 || Number(owners[0].exam_id) !== Number(receipt.exam_id)) {
    throw new Error("扫描成绩回执归属缺失或不唯一，切图关联未完成");
  }
  const owner = owners[0];
  for (const page of JSON.parse(receipt.pages_json) as ScanBatchPage[]) {
    const record = await db.get<{ card_id: string; session_id: string; student_id: string | null }>(
      "SELECT card_id, session_id, student_id FROM twain_scan_records WHERE id = ?", page.recordId);
    if (!record || record.card_id !== cardId || record.session_id !== receipt.session_id || record.student_id !== receipt.student_number) {
      throw new Error("原卷与保存回执不匹配，切图关联未完成");
    }
    const crops = await db.all<{ card_id: string; exam_id: number | null; student_id: number | null }>(
      "SELECT card_id, exam_id, student_id FROM answer_block_crops WHERE source_type = 'twain_scan_record' AND source_record_id = ?"
        + (db.dialect === "mariadb" ? " FOR UPDATE" : ""), page.recordId);
    if (crops.some(crop => crop.card_id !== cardId
      || (crop.exam_id !== null && Number(crop.exam_id) !== Number(owner.exam_id))
      || (crop.student_id !== null && Number(crop.student_id) !== Number(owner.student_id)))) {
      throw new Error("原卷切图已属于其他成绩，无法关联");
    }
    await db.run(
      `UPDATE answer_block_crops SET exam_id = ?, student_id = ?
       WHERE source_type = 'twain_scan_record' AND source_record_id = ? AND card_id = ?`,
      owner.exam_id, owner.student_id, page.recordId, cardId);
  }
}
/**
 * 该扫描页是否已被一张 `state='saved'` 的回执认领（PR #312 复核 CR2）。
 *
 * `/complete` 只在**全部**分组入库成功时把会话与页面推到 `completed`；部分失败时它先 409 返回，
 * 那些已经保存成功的分组留下 `saved` 回执，但页面状态仍是 `uploaded`、会话仍是 `incomplete`。
 * 于是 R02 的「会话已完成/页面已入库」闸门对它们不生效，历史上传队列仍能把这一页的图片与
 * 识别结果换掉，再点一次提交就会覆盖已入库成绩。归属判据用回执，不用状态字段。
 */
export async function savedReceiptOwnerOfPage(sessionId: string,
  recordId: string, includeDiscarded = false, db = getMysqlDb()): Promise<{ exam_id: number; group_id: string; student_number: string; student_id: number | null; pages_json: string; result_json: string | null; state: string } | null> {
  const rows = await db.all<Receipt>(
    "SELECT * FROM scanner_submissions WHERE session_id = ? AND (state = 'saved' OR (? = 1 AND state = 'discarded'))", sessionId, includeDiscarded ? 1 : 0);
  for (const row of rows) {
    let pages: ScanBatchPage[] = [];
    try { pages = JSON.parse(row.pages_json) as ScanBatchPage[]; } catch { pages = []; }
    if (pages.some(page => page.recordId === recordId)) {
      return { exam_id: Number(row.exam_id), group_id: row.group_id, student_number: row.student_number,
        student_id: row.student_id != null ? Number(row.student_id) : null,
        pages_json: row.pages_json, result_json: row.result_json, state: row.state };
    }
  }
  return null;
}

/** 学号文本比较与数据库排序规则对齐（*_ci 召回的行在 JS 侧大小写/重音不敏感比较）。 */
export function sameStudentNumberText(left: string | null | undefined, right: string | null | undefined): boolean {
  const normalize = (value: string | null | undefined) => (value ?? "").trim().normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
  return normalize(left) === normalize(right);
}

/**
 * 同一候选学号的“本人相关回执”：当前学号持有者已绑定的回执，或尚未绑定账号的同号旧回执。
 * 已绑定到其他账号的回执即使保留着复用的旧学号，也不得参与当前候选的冲突/重复判定。
 */
async function peersForStudentNumber(
  db: DbAdapter,
  rows: readonly Receipt[],
  studentNumber: string,
): Promise<{ holderId: number | null; peers: Receipt[] }> {
  const hasBoundSameNumber = rows.some(r =>
    r.student_id != null && sameStudentNumberText(r.student_number, studentNumber));
  const holder = hasBoundSameNumber
    ? await db.get<{ id: number }>(
      "SELECT id FROM users WHERE student_number = ? AND role_id = 3", studentNumber)
    : undefined;
  const holderId = holder ? Number(holder.id) : null;
  return {
    holderId,
    peers: rows.filter(r => r.student_id != null
      ? holderId != null && Number(r.student_id) === holderId
      : sameStudentNumberText(r.student_number, studentNumber)),
  };
}

/**
 * 旧回执（`student_id` 为 NULL、无 `gradingVersion`）的归属证据核验，只读不写。
 *
 * 自动核验只信 answer_block_crops 按原卷 UUID 持久化的账号归属；学号现持有者、
 * 当前分数和逐题作答一致性都可能来自学号复用或老师改分，不再作为身份证据。
 * 没有唯一物理证据时返回 null，必须由教师通过显式归属核验入口确认并留下审计。
 */
export async function resolveLegacyReceiptStudentId(db: DbAdapter, receipt: {
  exam_id: number; session_id: string; group_id: string; student_number: string;
  pages_json: string; result_json: string | null;
}): Promise<number | null> {
  let result: CombinedStudentResult | null = null;
  try { result = receipt.result_json ? JSON.parse(receipt.result_json) as CombinedStudentResult : null; } catch { result = null; }
  if (!result || !sameStudentNumberText(result.studentId, receipt.student_number)) return null;
  let ownedPages: ScanBatchPage[] = [];
  try { ownedPages = JSON.parse(receipt.pages_json) as ScanBatchPage[]; } catch { return null; }
  const ownedIds = ownedPages.map(page => page?.recordId).filter((id): id is string => typeof id === "string" && id.length > 0);
  if (!ownedIds.length || new Set(ownedIds).size !== ownedIds.length) return null;
  if (Array.isArray(result.pages) && result.pages.length) {
    const resultIds = result.pages.map(page => page.recordId);
    if (resultIds.length !== ownedIds.length || resultIds.some(id => !ownedIds.includes(id))) return null;
  }
  const records = await db.all<{ id: string; session_id: string }>(
    `SELECT id, session_id FROM twain_scan_records WHERE id IN (${ownedIds.map(() => "?").join(",")})`, ...ownedIds);
  if (records.length !== ownedIds.length || records.some(record => record.session_id !== receipt.session_id)) return null;

  // 唯一的自动核验证据：answer_block_crops 按扫描页 UUID（source_record_id）直接绑定了
  // 本场考试与学生账号 ID。当前成绩分数、逐题作答和学号现持有者都可能因老师改分或学号复用
  // 而与旧回执“完全一致”，不能再拿来推断原主；证据缺失或冲突时必须走人工归属核验。
  const exam = await db.get<{ card_id: string | null }>("SELECT card_id FROM exams WHERE id = ?", receipt.exam_id);
  if (!exam?.card_id) return null;
  const cropRows = await db.all<{ card_id: string; exam_id: number | null; student_id: number | null }>(
    `SELECT card_id, exam_id, student_id FROM answer_block_crops
     WHERE source_type = 'twain_scan_record' AND source_record_id IN (${ownedIds.map(() => "?").join(",")})`,
    ...ownedIds);
  if (!cropRows.length || cropRows.some(crop =>
    crop.card_id !== exam.card_id
      || (crop.exam_id != null && Number(crop.exam_id) !== Number(receipt.exam_id))
      || (crop.student_id != null && (crop.exam_id == null || Number(crop.exam_id) !== Number(receipt.exam_id))))) {
    return null;
  }
  const cropStudentIds = [...new Set(
    cropRows
      .filter(crop => crop.exam_id != null && Number(crop.exam_id) === Number(receipt.exam_id) && crop.student_id != null)
      .map(crop => Number(crop.student_id))
  )];
  if (cropStudentIds.length !== 1) return null;
  const owner = await db.get<{ id: number }>(
    "SELECT id FROM users WHERE id = ? AND role_id = 3 AND is_active = 1", cropStudentIds[0],
  );
  if (!owner) return null;
  const hasScore = await db.get<{ student_id: number }>(
    "SELECT student_id FROM student_scores WHERE exam_id = ? AND student_id = ?",
    receipt.exam_id, owner.id);
  return hasScore ? Number(owner.id) : null;
}

/** 人工核验绑定审计：旧回执只能通过显式入口写入稳定账号 ID，且每次绑定都可追溯。 */
export async function hasManualReceiptBindingAudit(db: DbAdapter, receipt: {
  exam_id: number; session_id: string; group_id: string; student_id: number | null;
}): Promise<boolean> {
  if (receipt.student_id == null) return false;
  const rows = await db.all<{ new_value: string }>(
    "SELECT new_value FROM answer_overrides WHERE exam_id = ? AND override_type = 'receipt_owner'",
    receipt.exam_id,
  );
  return rows.some(row => {
    try {
      const value = JSON.parse(row.new_value) as { sessionId?: unknown; groupId?: unknown; studentId?: unknown };
      return value.sessionId === receipt.session_id
        && String(value.groupId ?? "") === String(receipt.group_id)
        && Number(value.studentId) === Number(receipt.student_id);
    } catch {
      return false;
    }
  });
}

export interface BindLegacyReceiptOwnerInput {
  sessionId: string;
  groupId: string;
  studentId: number;
  expectedPages: readonly string[];
  actorId: number;
  /** 路由已按该考试完成整卷授权；并发换绑他场考试时必须拒绝而不是沿用旧授权。 */
  expectedExamId?: number;
}

/**
 * 旧回执归属人工核验入口：仅在教师/管理员明确确认后，把 scan receipt 绑定到稳定账号 ID。
 * 服务端仍强制核对原卷页集合、来源记录、应考名单、切图冲突与重复有效回执，并写审计。
 */
export async function bindLegacyReceiptOwner(input: BindLegacyReceiptOwnerInput): Promise<{
  examId: number; cardId: string; sessionId: string; groupId: string;
  studentId: number; studentNumber: string; pages: string[];
}> {
  return enqueueScannerSubmission(async () => {
    const db = getMysqlDb();
    // 锁前只用于发现目标考试；事务内取得 exams→answer_cards 行锁后再建立一致性读快照。
    const discoveredSession = await db.get<{ card_id: string }>(
      "SELECT card_id FROM twain_scan_sessions WHERE id = ?", input.sessionId);
    if (!discoveredSession) throw Object.assign(new Error("扫描会话不存在"), { status: 404 });
    const discovered = await resolveScannerExam(discoveredSession.card_id, input.sessionId, db);
    if (!discovered.exam) throw Object.assign(new Error("无法确定原卷所属考试，不能绑定归属"), { status: 409 });
    if (input.expectedExamId !== undefined && Number(discovered.exam.id) !== Number(input.expectedExamId)) {
      throw Object.assign(new Error("原卷所属考试已变化，请刷新后重试"), { status: 409 });
    }
    const examId = Number(discovered.exam.id);
    const cardId = discoveredSession.card_id;
    return db.transaction(async tx => {
      await lockExam(tx, examId);
      await lockAnswerCard(tx, cardId);
      const session = await tx.get<{ card_id: string }>(
        "SELECT card_id FROM twain_scan_sessions WHERE id = ?", input.sessionId);
      if (!session || session.card_id !== cardId) {
        throw Object.assign(new Error("扫描会话归属已变化，请刷新后重试"), { status: 409 });
      }
      const resolved = await resolveScannerExam(cardId, input.sessionId, tx);
      if (!resolved.exam || Number(resolved.exam.id) !== examId) {
        throw Object.assign(new Error("原卷所属考试已变化，请刷新后重试"), { status: 409 });
      }
      const examRow = await tx.get<{ card_id: string | null }>(
        "SELECT card_id FROM exams WHERE id = ?", examId);
      if (!examRow || examRow.card_id !== cardId) {
        throw Object.assign(new Error("考试关联答题卡已变化，请刷新后重试"), { status: 409 });
      }
      const card = await new CardRepository(tx).findById(cardId);
      if (!card) throw Object.assign(new Error("答题卡不存在"), { status: 404 });
      const receipt = await tx.get<Receipt>(
        `SELECT * FROM scanner_submissions
         WHERE exam_id = ? AND session_id = ? AND group_id = ?
           AND state NOT IN ('superseded', 'discarded')${tx.dialect === "mariadb" ? " FOR UPDATE" : ""}`,
        resolved.exam.id, input.sessionId, input.groupId,
      );
      if (!receipt) throw Object.assign(new Error("扫描回执不存在或已作废"), { status: 404 });
      if (!receipt.result_json && !receipt.score_snapshot) {
        throw Object.assign(new Error("该回执没有可核对的历史成绩证据"), { status: 409 });
      }
      if (receipt.result_json) {
        let resultStudentId: unknown;
        try {
          resultStudentId = (JSON.parse(receipt.result_json) as { studentId?: unknown })?.studentId;
        } catch {
          throw Object.assign(new Error("历史成绩回执已损坏，不能绑定归属"), { status: 409 });
        }
        if (typeof resultStudentId === "string" && resultStudentId && !sameStudentNumberText(resultStudentId, receipt.student_number)) {
          throw Object.assign(new Error("历史成绩回执的学号证据不一致"), { status: 409 });
        }
      }
      let pages: string[];
      try {
        pages = (JSON.parse(receipt.pages_json) as Array<{ recordId?: unknown }>)
          .map(page => String(page?.recordId ?? "")).filter(Boolean);
      } catch {
        throw Object.assign(new Error("历史回执的页面清单已损坏"), { status: 409 });
      }
      const expectedPages = [...input.expectedPages];
      if (!pages.length || pages.length !== expectedPages.length
        || new Set(pages).size !== pages.length || new Set(expectedPages).size !== expectedPages.length
        || pages.some(pageId => !expectedPages.includes(pageId))) {
        throw Object.assign(new Error("原卷页集合已变化，请刷新后核对"), { status: 409 });
      }
      const records = await tx.all<{ id: string; session_id: string; card_id: string; student_id: string | null }>(
        `SELECT id, session_id, card_id, student_id FROM twain_scan_records
         WHERE id IN (${pages.map(() => "?").join(",")})`,
        ...pages,
      );
      if (records.length !== pages.length || records.some(record =>
        record.session_id !== input.sessionId || record.card_id !== card.id
          || !sameStudentNumberText(record.student_id, receipt.student_number))) {
        throw Object.assign(new Error("原卷来源记录与历史回执不一致"), { status: 409 });
      }
      if (receipt.student_id != null) {
        if (Number(receipt.student_id) === Number(input.studentId)) {
          return {
            examId: Number(resolved.exam.id), cardId: card.id, sessionId: input.sessionId,
            groupId: input.groupId, studentId: Number(receipt.student_id),
            studentNumber: receipt.student_number, pages,
          };
        }
        throw Object.assign(new Error("该回执已绑定其他学生，不能重复改绑"), { status: 409 });
      }
      const target = await tx.get<{ id: number; student_number: string | null }>(
        "SELECT id, student_number FROM users WHERE id = ? AND role_id = 3 AND is_active = 1",
        input.studentId,
      );
      if (!target) throw Object.assign(new Error("目标学生账号不存在或已停用"), { status: 400 });
      const roster = await ensureExamParticipants(tx, resolved.exam.id);
      if (roster.rosterKnown && roster.participantCount > 0
        && !await isExamParticipant(tx, resolved.exam.id, target.id)) {
        throw Object.assign(new Error("目标学生不在本场应考名单中"), { status: 409 });
      }
      if (!await tx.get("SELECT id FROM student_scores WHERE exam_id = ? AND student_id = ?", resolved.exam.id, target.id)
        && !receipt.score_snapshot) {
        throw Object.assign(new Error("目标学生在本场没有可核对的正式成绩或历史快照"), { status: 409 });
      }
      const duplicate = await tx.get<{ session_id: string; group_id: string }>(
        `SELECT session_id, group_id FROM scanner_submissions
         WHERE exam_id = ? AND student_id = ? AND state NOT IN ('superseded', 'discarded')
           AND NOT (session_id = ? AND group_id = ?)
         LIMIT 1`,
        resolved.exam.id, target.id, input.sessionId, input.groupId,
      );
      if (duplicate) {
        throw Object.assign(new Error("目标学生已有其他有效答卷回执，请先处理重复卷"), { status: 409 });
      }
      const cropRows = await tx.all<{ card_id: string; exam_id: number | null; student_id: number | null }>(
        `SELECT card_id, exam_id, student_id FROM answer_block_crops
         WHERE source_type = 'twain_scan_record' AND source_record_id IN (${pages.map(() => "?").join(",")})`,
        ...pages,
      );
      if (cropRows.some(crop => crop.card_id !== card.id
        || (crop.exam_id != null && Number(crop.exam_id) !== Number(resolved.exam!.id))
        || (crop.student_id != null && Number(crop.student_id) !== Number(target.id)))) {
        throw Object.assign(new Error("原卷切图已属于其他考试或学生，不能改绑"), { status: 409 });
      }
      const updated = await tx.run(
        `UPDATE scanner_submissions SET student_id = ?
         WHERE exam_id = ? AND session_id = ? AND group_id = ? AND student_id IS NULL`,
        target.id, resolved.exam.id, input.sessionId, input.groupId,
      );
      if (Number(updated.changes ?? 0) !== 1) {
        throw Object.assign(new Error("扫描回执归属已变化，请刷新后重试"), { status: 409 });
      }
      for (const pageId of pages) {
        await tx.run(
          `UPDATE answer_block_crops SET exam_id = ?, student_id = ?
           WHERE source_type = 'twain_scan_record' AND source_record_id = ? AND card_id = ?
             AND student_id IS NULL AND (exam_id IS NULL OR exam_id = ?)`,
          resolved.exam.id, target.id, pageId, card.id, resolved.exam.id,
        );
      }
      await tx.run(
        `INSERT INTO answer_overrides
         (exam_id, card_id, question_number, score_type, override_type, old_value, new_value, created_by, created_at)
         VALUES (?, ?, NULL, 'objective', 'receipt_owner', ?, ?, ?, ?)`,
        resolved.exam.id, card.id,
        JSON.stringify({ sessionId: input.sessionId, groupId: input.groupId, studentId: null, studentNumber: receipt.student_number }),
        JSON.stringify({
          sessionId: input.sessionId, groupId: input.groupId, studentId: target.id,
          studentNumber: receipt.student_number, currentStudentNumber: target.student_number,
          pages, source: "manual_verification",
        }),
        input.actorId, databaseTimestamp(),
      );
      return {
        examId: Number(resolved.exam.id), cardId: card.id, sessionId: input.sessionId,
        groupId: input.groupId, studentId: Number(target.id),
        studentNumber: receipt.student_number, pages,
      };
    });
  });
}

// SQLite uses one connection. MariaDB additionally locks the exam row, including across processes.
let writes: Promise<unknown> = Promise.resolve();
export function enqueueScannerSubmission<T>(work: () => Promise<T>): Promise<T> {
  const next = writes.then(work, work);
  writes = next.catch(() => undefined);
  return next;
}

/** SQLite readers share the scanner write queue. MariaDB readers share one MVCC snapshot. */
export function runScannerCommittedRead<T>(work: (db: DbAdapter) => Promise<T>): Promise<T> {
  const db = getMysqlDb();
  return db.dialect === "sqlite" ? enqueueScannerSubmission(() => work(db)) : db.transaction(work, "readSnapshot");
}

async function lockExam(db: DbAdapter, examId: number) {
  await db.run("UPDATE exams SET id = id WHERE id = ?", examId);
}

/** 答题卡行锁（MariaDB）：普通设计保存不拿考试锁，与扫描事务串行化；SQLite 单连接写入事务互斥。锁顺序固定在考试行锁之后。 */
async function lockAnswerCard(tx: DbAdapter, cardId: string) {
  if (tx.dialect === "mariadb") await tx.get("SELECT id FROM answer_cards WHERE id=? FOR UPDATE", cardId);
}
/** Exam row locks and one DB transaction for scanner session mutations (caller supplies queue scope). */
export async function runScannerSessionTransaction<T>(sessionId: string, work: (tx: DbAdapter) => Promise<T>): Promise<T> {
  const db = getMysqlDb();
  // Discover locks before BEGIN so MariaDB's first consistent read follows the locks.
  const exams = await db.all<{ id: number }>(
    "SELECT e.id FROM exams e JOIN twain_scan_sessions s ON s.card_id=e.card_id WHERE s.id=? ORDER BY e.id", sessionId);
  return db.transaction(async tx => {
    for (const exam of exams) await lockExam(tx, exam.id);
    return work(tx);
  });
}
/** Upload mutations share the grading queue and exam row locks through commit. */
export function writeScannerSession<T>(sessionId: string, work: (tx: DbAdapter) => Promise<T>): Promise<T> {
  return enqueueScannerSubmission(() => runScannerSessionTransaction(sessionId, work));
}
async function receipts(db: DbAdapter, examId: number): Promise<Receipt[]> {
  return db.all<Receipt>("SELECT * FROM scanner_submissions WHERE exam_id = ? AND state NOT IN ('superseded', 'discarded')", examId);
}
/** 重卡副本在被收成冲突前已经能独立判分。保留其中一份时，复核和分数必须跟这份卷走。 */
function localConflictCard(card: AnswerCard,
  groups: ReadonlyMap<string, Array<{ record: ScanRecordWithResult; page: ScanBatchPage }>>,
  sessionId: string, groupId: string, studentNumber: string, pages: ScanBatchPage[]): ScanConflictCard {
  const rows = groups.get(groupId);
  let graded: CombinedStudentResult | undefined;
  if (rows) {
    try { graded = gradeSessionGroup(card, rows, studentNumber); } catch { graded = undefined; }
  }
  return {
    sessionId, groupId, studentId: studentNumber, previouslySaved: false, pages,
    totalScore: graded?.totalScore, maxScore: graded?.totalMaxScore,
    objectiveScore: graded?.objectiveScore, subjectiveScore: graded?.subjectiveScore,
    needsReviewCount: graded?.needsReviewCount,
  };
}
function conflictCard(row: Receipt): ScanConflictCard {
  const result = row.result_json ? JSON.parse(row.result_json) as CombinedStudentResult : null;
  const snapshot = row.score_snapshot ? JSON.parse(row.score_snapshot) : null;
  return { sessionId: row.session_id, groupId: row.group_id, studentId: row.student_number,
    previouslySaved: Boolean(row.previously_saved), formalScoreRetained: row.state === "saved",
    totalScore: snapshot?.score?.total_score ?? result?.totalScore,
    maxScore: result?.totalMaxScore, objectiveScore: result?.objectiveScore, subjectiveScore: result?.subjectiveScore,
    needsReviewCount: result?.needsReviewCount,
    pages: JSON.parse(row.pages_json) as ScanBatchPage[] };
}
async function withdraw(db: DbAdapter, examId: number, studentId: number | null | undefined, reason: "scanner_duplicate" | "scanner_retry" = "scanner_duplicate") {
  // 学号可被复用：撤分必须按稳定账号 ID 执行，不能拿当前学号持有者当旧回执归属。
  if (studentId == null) return;
  const user = await db.get<{ id: number }>("SELECT id FROM users WHERE id = ? AND role_id = 3", studentId);
  if (!user) return;
  const score = await db.get("SELECT * FROM student_scores WHERE exam_id = ? AND student_id = ?", examId, user.id);
  if (score) {
    await markScoreMutated(db, examId, null, reason);
    const questions = await db.all("SELECT * FROM question_scores WHERE exam_id = ? AND student_id = ?", examId, user.id);
    // 快照只能写进明确绑定到该账号的回执；同号的未绑定回执可能属于前任，不能借撤分顺手污染。
    await db.run("UPDATE scanner_submissions SET score_snapshot = ?, previously_saved = 1 WHERE exam_id = ? AND student_id = ? AND state = 'saved'",
      JSON.stringify({ score, questions }), examId, user.id);
    await db.run("DELETE FROM question_scores WHERE exam_id = ? AND student_id = ?", examId, user.id);
    await db.run("DELETE FROM student_scores WHERE exam_id = ? AND student_id = ?", examId, user.id);
    const sources = await db.all<Receipt>("SELECT * FROM scanner_submissions WHERE exam_id = ? AND student_id = ?", examId, user.id);
    for (const source of sources) for (const page of JSON.parse(source.pages_json) as ScanBatchPage[]) {
      await db.run(
        "UPDATE answer_block_crops SET exam_id = NULL, student_id = NULL WHERE source_type = 'twain_scan_record' AND source_record_id = ? AND exam_id = ? AND student_id = ?",
        page.recordId, examId, user.id);
    }
    // 冲突成绩移除后回到阅卷阶段；公布状态由管理员策略决定。
    await db.run("UPDATE exams SET status = 'grading', updated_at = CURRENT_TIMESTAMP WHERE id = ?", examId);
  }
  await db.run(
    "UPDATE scanner_submissions SET state = 'conflict' WHERE exam_id = ? AND student_id = ? AND state NOT IN ('superseded', 'discarded')",
    examId, user.id);
}

export async function invalidateScanRecognitionInTransaction(
  tx: DbAdapter,
  sessionId: string,
  recordId: string,
  options?: { previewOnly?: boolean }
): Promise<{ changedExams: Set<number>; retiredCropPaths: string[] }> {
  const changedExams = new Set<number>();
  const owned = await tx.all<Receipt>("SELECT * FROM scanner_submissions WHERE session_id = ? AND state NOT IN ('superseded', 'discarded')", sessionId);
  const matchingReceipts = owned.filter(receipt => (JSON.parse(receipt.pages_json) as ScanBatchPage[]).some(p => p.recordId === recordId));
  if (options?.previewOnly) {
    if (matchingReceipts.some(r =>
      r.state === "saved"
      || Boolean(r.previously_saved)
      || r.score_snapshot !== null
      || ["pending", "held", "conflict", "roster", "correction"].includes(r.state)
    )) {
      throw Object.assign(
        new Error("该原卷已关联本机正式成绩或待处理回执，不能在远端预览模式下重新识别，请切回本地存储处理"),
        { status: 409 }
      );
    }
  } else {
    for (const receipt of matchingReceipts) {
      await lockExam(tx, receipt.exam_id);
      if (receipt.student_id == null
        && (receipt.state === "saved" || receipt.previously_saved || receipt.score_snapshot)) {
        throw Object.assign(
          new Error("此旧回执尚未完成学生归属核验，请先人工核验再重新识别"),
          { status: 409 }
        );
      }
      if (receipt.state === "saved") {
        if (await tx.get("SELECT id FROM exams WHERE id=? AND (score_published=1 OR EXISTS (SELECT 1 FROM exam_publish_events p WHERE p.exam_id=exams.id))",receipt.exam_id)) throw new Error("已公布的正式原卷不能重新识别覆盖，请上传新卷并由老师确认");
        await withdraw(tx, receipt.exam_id, receipt.student_id, "scanner_retry");
        changedExams.add(receipt.exam_id);
      }
      await tx.run("UPDATE scanner_submissions SET state = ?, result_json = NULL, score_snapshot = NULL WHERE exam_id = ? AND session_id = ? AND group_id = ?",
        receipt.previously_saved || receipt.state === "pending" ? "pending" : "correction", receipt.exam_id, sessionId, receipt.group_id);
    }
  }
  await tx.run("UPDATE twain_scan_records SET identity_json = NULL, student_id = NULL, student_conf = NULL, scan_quality = NULL, ocr_status = 'processing', ocr_error = NULL WHERE id = ? AND session_id = ?", recordId, sessionId);
  await tx.run("DELETE FROM twain_recognition_results WHERE scan_record_id = ?", recordId);
  await tx.run("DELETE FROM scan_correction_pages WHERE source_type = 'twain_scan_record' AND source_id = ?", recordId);
  const priorCrops = await tx.all<{ image_path: string }>(
    "SELECT image_path FROM answer_block_crops WHERE source_type = ? AND source_record_id = ?",
    "twain_scan_record",
    recordId,
  );
  await tx.run("DELETE FROM answer_block_crops WHERE source_type = ? AND source_record_id = ?", "twain_scan_record", recordId);
  await tx.run("DELETE FROM twain_student_grading_results WHERE session_id = ?", sessionId);
  return {
    changedExams,
    retiredCropPaths: priorCrops.map((row) => row.image_path).filter((filePath) => Boolean(filePath)),
  };
}

/** Invalidate a page before retry; saved grades are withdrawn only through their owning receipt. */
export async function invalidateScanRecognition(sessionId: string, recordId: string): Promise<void> {
  return enqueueScannerSubmission(() => invalidateScanRecognitionInQueue(sessionId, recordId));
}

/** Caller owns the scanner queue for the entire recognition-and-write sequence. */
export async function invalidateScanRecognitionInQueue(
  sessionId: string,
  recordId: string,
  options?: { previewOnly?: boolean }
): Promise<void> {
  const db = getMysqlDb();
  const changedExams = new Set<number>();
  let retiredCropPaths: string[] = [];
  await db.transaction(async tx => {
    const invalidated = await invalidateScanRecognitionInTransaction(tx, sessionId, recordId, options);
    for (const id of invalidated.changedExams) changedExams.add(id);
    retiredCropPaths = invalidated.retiredCropPaths;
  });
  await retireSupersededCropImages(retiredCropPaths);
  for (const examId of changedExams) {
    analysisCache.invalidateExam(examId);
    await recomputeExamRankings(db, examId);
  }
}

/** Archive only a verified conflict copy; retain all source evidence for review. */
export async function discardScannerGroup(card: AnswerCard, sessionId: string, groupId: string): Promise<void> {
  return enqueueScannerSubmission(async () => {
    const db = getMysqlDb();
    await db.transaction(async tx => {
      const receipt = await tx.get<Receipt>(
        "SELECT * FROM scanner_submissions WHERE session_id = ? AND group_id = ? AND state NOT IN ('superseded','discarded')", sessionId, groupId);
      if (!receipt) throw new Error("该分组没有可作废的回执，请刷新结果");
      await lockExam(tx, receipt.exam_id);
      if (!await tx.get("SELECT id FROM exams WHERE id = ? AND card_id = ?", receipt.exam_id, card.id)) throw new Error("答题卡与考试不匹配");
      const all = await receipts(tx, receipt.exam_id);
      const current = all.find(r => r.session_id === sessionId && r.group_id === groupId);
      if (!current) throw new Error("此卷不构成重复学号冲突，不能作废");
      if (current.previously_saved || current.score_snapshot || current.state === "saved") throw new Error("原已入库卷及成绩快照不能作废，请核对其它副本");
      if (current.state !== "conflict") throw new Error("此卷不构成重复学号冲突，不能作废");
      const { peers } = await peersForStudentNumber(tx, all, current.student_number);
      if (peers.length < 2) throw new Error("该学号只有一份有效回执，不能作废");
      await tx.run("UPDATE scanner_submissions SET state = 'discarded' WHERE exam_id = ? AND session_id = ? AND group_id = ?", receipt.exam_id, sessionId, groupId);
      const remaining = peers.filter(r => !(r.session_id === sessionId && r.group_id === groupId));
      if (remaining.length === 1 && remaining[0].state === "conflict") {
        await tx.run(
          "UPDATE scanner_submissions SET state = CASE WHEN previously_saved=1 THEN 'pending' ELSE 'correction' END WHERE exam_id = ? AND session_id = ? AND group_id = ? AND state = 'conflict'",
          receipt.exam_id, remaining[0].session_id, remaining[0].group_id);
      }
    });
  });
}

async function restoreScoreSnapshot(tx: DbAdapter, row: Receipt): Promise<void> {
  const examId = row.exam_id;
  if (row.student_id == null) throw new Error("旧回执尚未完成归属核验，不能恢复成绩快照");
  const user = await tx.get<{ id: number }>("SELECT id FROM users WHERE id = ? AND role_id = 3", row.student_id);
  if (!user) throw new Error("订正学号不在学生名单中");
  const roster = await ensureExamParticipants(tx, examId);
  if (roster.rosterKnown && roster.participantCount > 0 && !await isExamParticipant(tx, examId, user.id)) throw new Error("订正学号不在应考名单中");
  if (await tx.get("SELECT id FROM student_scores WHERE exam_id = ? AND student_id = ?", examId, user.id)) throw new Error("该学号已有其他成绩，不能覆盖");
  if (!row.score_snapshot) throw new Error("历史成绩快照不存在");
  const snapshot = JSON.parse(row.score_snapshot) as { score: Record<string, unknown>; questions: Record<string, unknown>[] };
  const value = (record: Record<string, unknown>, column: string) => {
    const raw = record[column];
    return typeof raw === "string" && column.endsWith("_at") ? databaseTimestamp(raw, tx.dialect) : raw ?? null;
  };
  if (!row.session_id.startsWith("legacy:")) {
    for (const page of JSON.parse(row.pages_json) as ScanBatchPage[]) {
      if (await tx.get("SELECT id FROM answer_block_crops WHERE source_type = 'twain_scan_record' AND source_record_id = ? AND exam_id IS NOT NULL AND (exam_id <> ? OR (student_id IS NOT NULL AND student_id <> ?))",
        page.recordId, examId, user.id)) throw new Error("原卷切图已属于其他成绩，无法恢复");
      await tx.run("UPDATE answer_block_crops SET exam_id = ?, student_id = ? WHERE source_type = 'twain_scan_record' AND source_record_id = ?",
        examId, user.id, page.recordId);
    }
  }
  const scoreColumns = ["exam_id", "student_id", "objective_score", "subjective_score", "total_score", "assigned_score", "graded_at", "manually_modified", "modified_by", "modified_at"];
  await markScoreMutated(tx, examId, null, "scanner_save");
  await captureExamClasses(tx, examId, user.id);
  await tx.run(buildUpsertSQL(tx.dialect, "student_scores", scoreColumns, ["exam_id", "student_id"]),
    examId, user.id, ...scoreColumns.slice(2).map(c => value(snapshot.score, c)));
  const questionColumns = ["exam_id", "student_id", "question_number", "question_id", "block_id", "score", "max_score", "score_type", "selected_options", "manually_modified", "modified_by", "modified_at"];
  for (const question of snapshot.questions) await tx.run(buildUpsertSQL(tx.dialect, "question_scores", questionColumns, ["exam_id", "student_id", "question_number", "score_type"]),
    examId, user.id, ...questionColumns.slice(2).map(c => value(question, c)));
}

/** Teacher-directed recovery for pre-receipt grades; never infer a new owner from old images. */
export function recoverLegacyScannerSubmission(examId: number, groupId: string, studentNumber?: string) {
  return recoverScannerSubmissionSnapshot(examId, `legacy:${examId}`, groupId, studentNumber);
}

/** Restore the full withdrawn score, including human marks, without regrading it. */
export async function recoverScannerSubmissionSnapshot(examId: number, sessionId: string, groupId: string, studentNumber?: string) {
  return enqueueScannerSubmission(async () => {
    const db = getMysqlDb();
    await db.transaction(async tx => {
      await lockExam(tx, examId);
      if (!await tx.get("SELECT e.id FROM exams e WHERE e.id = ? AND NOT EXISTS (SELECT 1 FROM exam_archives ea WHERE ea.exam_id = e.id AND ea.is_deleted = 1)", examId)) throw new Error("考试不存在或已删除");
      const row = await tx.get<Receipt>("SELECT * FROM scanner_submissions WHERE exam_id = ? AND session_id = ? AND group_id = ?", examId, sessionId, groupId);
      if (!row?.score_snapshot || row.state === "discarded" || row.state === "superseded") throw new Error("历史成绩快照不存在或已撤销");
      if (studentNumber) {
        if (sessionId !== `legacy:${examId}`) throw new Error("扫描原卷请通过会话订正学号");
        if (row.state === "saved") throw new Error("成绩已保存，请先处理重复冲突");
        const target = await tx.get<{ id: number }>("SELECT id FROM users WHERE student_number=? AND role_id=3", studentNumber);
        if (!target) throw new Error("订正学号不在学生名单中");
        const existingSources = await receipts(tx, examId);
        if (!existingSources.some(r => r.student_number === studentNumber && (r.result_json || r.score_snapshot))) {
          const otherScore = await tx.get<{ student_id: number }>("SELECT ss.* FROM student_scores ss JOIN users u ON u.id = ss.student_id WHERE ss.exam_id = ? AND u.student_number = ?", examId, studentNumber);
          if (otherScore) {
            const questions = await tx.all("SELECT * FROM question_scores WHERE exam_id = ? AND student_id = ?", examId, otherScore.student_id);
            await tx.run(buildUpsertSQL(tx.dialect, "scanner_submissions",
              ["exam_id", "session_id", "group_id", "student_number", "student_id", "state", "previously_saved", "pages_json", "score_snapshot"], ["exam_id", "session_id", "group_id"]),
              examId, `legacy:${examId}`, String(otherScore.student_id), studentNumber, otherScore.student_id, "saved", 1, "[]", JSON.stringify({ score: otherScore, questions }));
          }
        }
        await tx.run("UPDATE scanner_submissions SET student_number = ?, student_id = ?, state = 'pending' WHERE exam_id = ? AND session_id = ? AND group_id = ?", studentNumber, target.id, examId, row.session_id, groupId);
        const current = await receipts(tx, examId);
        const targetRelated = current.filter(r =>
          Number(r.student_id) === Number(target.id)
          || (r.student_id == null && sameStudentNumberText(r.student_number, studentNumber)));
        if (targetRelated.length > 1) await withdraw(tx, examId, target.id);
        else await tx.run(
          "UPDATE scanner_submissions SET state = CASE WHEN previously_saved=1 THEN 'pending' ELSE 'correction' END WHERE exam_id = ? AND student_id = ? AND state = 'conflict'",
          examId, target.id);
        return;
      }
      if ((await receipts(tx, examId)).filter(r => r.student_number === row.student_number).length > 1) throw new Error("重复学号尚未解决，历史成绩不能恢复");
      if (row.state === "saved") return;
      await restoreScoreSnapshot(tx, row);
      await tx.run("UPDATE scanner_submissions SET state = 'saved' WHERE exam_id = ? AND session_id = ? AND group_id = ?", examId, row.session_id, groupId);
      await tx.run("UPDATE exams SET status = 'grading', updated_at = CURRENT_TIMESTAMP WHERE id = ?", examId);
    });
    analysisCache.invalidateExam(examId);
    await recomputeExamRankings(db, examId);
    return { ok: true };
  });
}

export type ScannerRegradeItemResult = {
  groupId: string;
  ok: boolean;
  status?: "regraded" | "unchanged";
  saved?: boolean;
  totalScore?: number;
  message?: string;
};

type StoredQuestionScore = {
  question_number: number | string;
  score_type: string;
  score: number | null;
  selected_options: string | null;
  manually_modified: number | null;
};

function sameStoredScore(left: unknown, right: unknown): boolean {
  if (left == null || right == null) return left == null && right == null;
  const a = Number(left);
  const b = Number(right);
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= 1e-9;
}

/** 保留的人工分同样受当前满分约束：改小满分后旧分不能以 5/3 的形式继续参与总分。 */
function clampPreservedScore(score: unknown, maxScore: number, minimum = 0): number {
  const value = Number(score);
  const max = Number.isFinite(maxScore) ? Math.max(0, maxScore) : 0;
  if (!Number.isFinite(value)) return 0;
  return Math.max(minimum, Math.min(value, max));
}

/** Keep teacher/online-review marks authoritative while applying current answer keys and rules. */
async function preserveReviewedScannerScores(tx: DbAdapter, examId: number, studentId: number,
  result: CombinedStudentResult, card: AnswerCard): Promise<CombinedStudentResult> {
  const stored = await tx.all<StoredQuestionScore>(
    "SELECT question_number,score_type,score,selected_options,manually_modified FROM question_scores WHERE exam_id=? AND student_id=?",
    examId, studentId,
  );
  const rules = new Map(card.bodyBlocks.flatMap(block => block.type === "objective" ? objectiveQuestionDefinitions(block) : [])
    .map(q => [q.questionNumber, q.scoringRule]));
  const objectiveQuestions = result.objectiveQuestions.map(question => {
    const prior = stored.find(row => row.score_type === "objective" && String(row.question_number) === String(question.questionNumber));
    if (!prior || !Number(prior.manually_modified ?? 0)) return question;
    let selectedOptions = question.selectedOptions;
    try {
      const parsed = prior.selected_options ? JSON.parse(prior.selected_options) : null;
      if (Array.isArray(parsed) && parsed.every(value => typeof value === "string")) selectedOptions = parsed;
    } catch { /* retain the recognized options if an old manual row is malformed */ }
    return { ...question, score: clampPreservedScore(prior.score ?? 0, question.maxScore,
      objectiveMinimumScore(question.maxScore, rules.get(question.questionNumber))), selectedOptions };
  });
  const recognizedSubjective = new Map(result.subjectiveQuestions.map(question => [String(question.questionNumber), question]));
  const storedSubjective = new Map(stored
    .filter(row => row.score_type === "subjective" && row.score !== null)
    .map(row => [String(row.question_number), Number(row.score)]));
  type SubjectiveDefinition = { id: string; number: SubjectiveQuestionNumber; score: number };
  const subjectiveDefinitions: SubjectiveDefinition[] = card.bodyBlocks.flatMap(block =>
    block.type === "subjective" ? block.questions.map(question => ({
      id: question.id,
      number: question.number,
      score: question.score,
    })) : []
  );
  const subjectiveQuestions: SubjectiveQuestionGrade[] = subjectiveDefinitions.flatMap(definition => {
    const key = String(definition.number);
    const recognized = recognizedSubjective.get(key);
    const storedScore = storedSubjective.get(key);
    if (!recognized && storedScore === undefined) return [];
    const maxScore = Number.isFinite(definition.score) ? Math.max(0, definition.score) : 0;
    if (recognized) {
      // 红笔识别、网上阅卷与仲裁分都优先于按答案键重判出的新分。
      return [{
        ...recognized,
        score: storedScore !== undefined ? clampPreservedScore(storedScore, recognized.maxScore) : recognized.score,
      }];
    }
    // 禁用分数格的主观题不会出现在原生识别数组中，但已保存的网阅分仍是正式成绩。
    return [{
      questionId: definition.id,
      questionNumber: definition.number,
      score: clampPreservedScore(storedScore, maxScore),
      maxScore,
      status: "ok",
      needsReview: false,
      confidence: 1,
      validCells: [],
      invalidCells: [],
      message: "保留已保存的人工/网阅成绩",
    }];
  });
  const objectiveScore = roundScore(objectiveQuestions.reduce((sum, question) => sum + question.score, 0));
  const objectiveMaxScore = roundScore(objectiveQuestions.reduce((sum, question) => sum + question.maxScore, 0));
  const subjectiveScore = roundScore(subjectiveQuestions.reduce((sum, question) => sum + question.score, 0));
  const subjectiveMaxScore = roundScore(subjectiveQuestions.reduce((sum, question) => sum + question.maxScore, 0));
  return {
    ...result, objectiveQuestions, subjectiveQuestions,
    objectiveScore, objectiveMaxScore, subjectiveScore, subjectiveMaxScore,
    totalScore: roundScore(objectiveScore + subjectiveScore),
    totalMaxScore: roundScore(objectiveMaxScore + subjectiveMaxScore),
  };
}

/**
 * 重判是否真的改变成绩：只比逐题得分、分项分与总分。
 * result_json 与识别结果里还有 correctOptions 等判分元数据，答案键调整而学生得分不变时
 * 它们也会变化，不能据此触发撤回公布与改分审计。
 */
async function scannerResultScoresChanged(tx: DbAdapter, examId: number, studentId: number,
  priorScore: Record<string, unknown>, result: CombinedStudentResult): Promise<boolean> {
  if (!sameStoredScore(priorScore.objective_score, result.objectiveScore)
    || !sameStoredScore(priorScore.subjective_score, result.subjectiveScore)
    || !sameStoredScore(priorScore.total_score, result.totalScore)) return true;
  const stored = await tx.all<{ question_number: number | string; score_type: string; score: number | null }>(
    "SELECT question_number,score_type,score FROM question_scores WHERE exam_id=? AND student_id=?",
    examId, studentId,
  );
  const byKey = new Map(stored.map(row => [`${row.score_type}:${String(row.question_number)}`, row.score]));
  for (const question of result.objectiveQuestions) {
    const key = `objective:${String(question.questionNumber)}`;
    if (!byKey.has(key) || !sameStoredScore(byKey.get(key), question.score)) return true;
    byKey.delete(key);
  }
  for (const question of result.subjectiveQuestions) {
    const key = `subjective:${String(question.questionNumber)}`;
    if (!byKey.has(key) || !sameStoredScore(byKey.get(key), question.score)) return true;
    byKey.delete(key);
  }
  return false;
}

/**
 * 分数未变时也要刷新逐题元数据（满分、选项、题目标识），避免改分上限与分析沿用旧值。
 * 这里只写元数据，不触发公布撤回或改分审计。
 */
async function refreshScannerQuestionMetadata(tx: DbAdapter, examId: number, studentId: number,
  result: CombinedStudentResult): Promise<void> {
  for (const question of result.objectiveQuestions) {
    await tx.run(
      "UPDATE question_scores SET max_score=?, selected_options=? WHERE exam_id=? AND student_id=? AND question_number=? AND score_type='objective'",
      question.maxScore, JSON.stringify(question.selectedOptions), examId, studentId, question.questionNumber,
    );
  }
  for (const question of result.subjectiveQuestions) {
    await tx.run(
      "UPDATE question_scores SET max_score=?, question_id=? WHERE exam_id=? AND student_id=? AND question_number=? AND score_type='subjective'",
      question.maxScore, question.questionId, examId, studentId, String(question.questionNumber),
    );
  }
}

/**
 * Regrade selected complete papers from their stored OMR. This never invokes OCR.
 * Saved receipts are updated atomically with scores, audit, publication policy,
 * rankings and assigned scores; a repeated identical request performs no score write.
 */
export async function regradeScannerGroups(card: AnswerCard, sessionId: string, groupIds: readonly string[],
  actorId: number | null = null, mode: "local" | "cache" | { recordId: string; studentNumber: string } = "local"): Promise<{ ok: boolean; results: ScannerRegradeItemResult[] }> {
  return enqueueScannerSubmission(async () => {
    const db = getMysqlDb();
    const session = await db.get<{ card_id: string; status: string }>(
      "SELECT card_id,status FROM twain_scan_sessions WHERE id=?", sessionId);
    if (!session || session.card_id !== card.id) throw new Error("原扫描会话与答题卡不匹配");
    if (session.status === "scanning") throw new Error("扫描会话仍在进行，请完成后再重判");
    const records = (await listScanRecordsGroupedByStudent(sessionId, undefined, db)).flatMap(group => group.records);
    const { groups, pageCount } = groupSessionPages(card, records);
    const legacyBlock = legacySessionBlockReason({ pageCount, sided: card.sided, records, groups });
    const studentGroups = new Map<string, number>();
    for (const [, rows] of groups) {
      const numbers = new Set(rows.map(row => row.record.student_id).filter((id): id is string => Boolean(id)));
      for (const number of numbers) studentGroups.set(number, (studentGroups.get(number) ?? 0) + 1);
    }
    const results: ScannerRegradeItemResult[] = [];
    const succeededGroupIds = new Set<string>();
    for (const groupId of [...new Set(groupIds)]) {
      try {
        const rows = groups.get(groupId);
        if (!rows) throw new Error("答题卡分组不存在");
        if (legacyBlock) throw new Error(legacyBlock);
        validateSessionGroupStructure(card, rows, pageCount);
        const numbers = [...new Set(rows.map(row => row.record.student_id).filter((id): id is string => Boolean(id)))];
        if (numbers.length !== 1 || !numbers[0]) throw new Error("未识别到唯一学号，请先订正后重判");
        if ((studentGroups.get(numbers[0]) ?? 0) > 1) throw new Error("同一学号出现多份答题卡，请先处理重复卷");
        const studentNumber = numbers[0];
        const resolved = await resolveScannerExam(card.id, sessionId, db);
        const outcome = await db.transaction(async tx => {
          if (resolved.exam) await lockExam(tx, resolved.exam.id);
          await lockAnswerCard(tx, card.id);
          const txSession = await tx.get<{ card_id: string; status: string }>(
            "SELECT card_id,status FROM twain_scan_sessions WHERE id=?", sessionId);
          if (!txSession || txSession.card_id !== card.id) throw new Error("原扫描会话与答题卡不匹配");
          if (txSession.status === "scanning") throw new Error("扫描会话仍在进行，请完成后再重判");
          const txResolved = await resolveScannerExam(card.id, sessionId, tx);
          if ((txResolved.exam?.id ?? null) !== (resolved.exam?.id ?? null)) {
            throw new Error("扫描会话关联考试已变化，请刷新后重判");
          }
          const current = await new CardRepository(tx).findById(card.id);
          if (!current || gradingVersion(current) !== gradingVersion(card) || layoutFingerprint(current) !== layoutFingerprint(card)) {
            throw new Error("答题卡版式或判分规则已变化，请刷新后重判");
          }
          const txRecords = (await listScanRecordsGroupedByStudent(sessionId, undefined, tx)).flatMap(group => group.records);
          const { groups: txGroups, pageCount: txPageCount } = groupSessionPages(current, txRecords);
          const txLegacyBlock = legacySessionBlockReason({ pageCount: txPageCount, sided: current.sided, records: txRecords, groups: txGroups });
          if (txLegacyBlock) throw new Error(txLegacyBlock);
          const txRows = txGroups.get(groupId);
          if (!txRows) throw new Error("答题卡分组已变化，请刷新后重判");
          validateSessionGroupStructure(current, txRows, txPageCount);
          const txNumbers = [...new Set(txRows.map(row => row.record.student_id).filter((id): id is string => Boolean(id)))];
          if (txNumbers.length !== 1 || txNumbers[0] !== studentNumber) {
            throw new Error("原卷学号已变化，请刷新后重判");
          }
          const txStudentGroupCount = [...txGroups.values()].filter(g => g.some(row => row.record.student_id === studentNumber)).length;
          if (txStudentGroupCount > 1) throw new Error("同一学号出现多份答题卡，请先处理重复卷");
          await upgradeSessionLayoutVersions(tx, current, sessionId, { updateGradingVersion: false });
          const sessionVersion = await tx.get<{ card_version: string | null; layout_fingerprint: string | null; grading_version: string | null; version_source: string }>(
            "SELECT card_version,layout_fingerprint,grading_version,version_source FROM twain_scan_sessions WHERE id=?", sessionId);
          const provenanceRequired = sessionVersion
            ? needsCorrectionProvenance({ card_id: card.id, ...sessionVersion }) : false;
          for (const { record } of txRows) {
            const fingerprint = await assertCorrectionPageProvenance(tx, current, record.id);
            if (!fingerprint && provenanceRequired) throw new Error("此旧卷尚未完成原图与答题卡版本核验，请打开整卡改分，重新识别并保存");
            await tx.run("UPDATE scan_correction_pages SET grading_version=? WHERE source_type='twain_scan_record' AND source_id=?",
              gradingVersion(current), record.id);
          }
          const computed = gradeSessionGroup(current, txRows, studentNumber);
          let result = computed, saved = false, changed = true;
          const receipt = mode !== "cache" && txResolved.exam ? await tx.get<Receipt>(
            "SELECT * FROM scanner_submissions WHERE exam_id=? AND session_id=? AND group_id=? AND state='saved'",
            txResolved.exam.id, sessionId, groupId) : undefined;
          if (typeof mode === "object" && (!receipt || studentNumber !== mode.studentNumber ||
              !txRows.some(({ record }) => record.id === mode.recordId) ||
              !(JSON.parse(receipt.pages_json) as ScanBatchPage[]).some(page => page.recordId === mode.recordId))) {
            throw new Error("原卷与入库回执已变化，请重新核对");
          }
          if (receipt) {
            // 学号可以被改给另一名学生复用；重判必须按首次入库时绑定的账号 ID 写分，
            // 并与原卷当前学号交叉核对。旧回执没有这个绑定时只接受切图物理归属证据；
            // 分数/逐题作答一致不再作为身份证据，证据不足则要求教师走人工归属核验。
            if (receipt.student_id == null) {
              const resolved = await resolveLegacyReceiptStudentId(tx, receipt);
              if (resolved == null) throw new Error("扫描成绩回执缺少可核验的学生归属，无法自动绑定，请人工核对原卷与成绩后处理");
              // 切图归属是持久化账号证据，但仍要求它与当前学号持有者一致；学号已复用时
              // 转入人工核验，不在自动事务里替老师决定归属。
              const holder = await tx.get<{ id: number }>("SELECT id FROM users WHERE student_number=?", studentNumber);
              if (!holder) {
                throw new Error("扫描成绩回执所涉学号当前无人持有，请通过异常卷订正学号后处理");
              }
              if (Number(holder.id) !== resolved) {
                throw new Error("扫描成绩回执的证据指向与当前学号持有者不一致，请人工核对原卷与成绩后处理");
              }
              const bound = await tx.run("UPDATE scanner_submissions SET student_id=? WHERE exam_id=? AND session_id=? AND group_id=? AND student_id IS NULL",
                resolved, txResolved.exam!.id, sessionId, groupId);
              if (Number(bound.changes ?? 0) !== 1) throw new Error("扫描成绩回执归属已变化，请刷新后重试");
              receipt.student_id = resolved;
            }
            if (!sameStudentNumberText(receipt.student_number, studentNumber)) throw new Error("原卷学号与成绩回执不一致，请人工核对后处理");
            const related = await tx.all<{ group_id: string }>(
              `SELECT group_id FROM scanner_submissions
               WHERE exam_id=? AND (student_id=? OR (student_id IS NULL AND student_number=?))
                 AND state NOT IN ('superseded','discarded')`,
              txResolved.exam!.id, receipt.student_id, studentNumber);
            if (related.length !== 1) throw new Error("重复学号：所有相关答题卡需订正后重新保存");
            const user = await tx.get<{ id: number }>("SELECT id FROM users WHERE id=? AND role_id=3", receipt.student_id);
            const numberOwner = await tx.get<{ id: number }>("SELECT id FROM users WHERE student_number=?", studentNumber);
            const manuallyVerified = await hasManualReceiptBindingAudit(tx, receipt);
            if (!user || (!manuallyVerified && (!numberOwner || Number(numberOwner.id) !== Number(user.id)))) {
              throw new Error("原卷学号与成绩回执归属不一致，请人工核对后处理");
            }
            const priorScore = await tx.get<Record<string, unknown>>(
              "SELECT * FROM student_scores WHERE exam_id=? AND student_id=?", txResolved.exam!.id, user.id);
            if (!priorScore) throw new Error("扫描成绩回执缺少正式成绩，无法重判");
            result = await preserveReviewedScannerScores(tx, txResolved.exam!.id, user.id, computed, current);
            changed = await scannerResultScoresChanged(tx, txResolved.exam!.id, user.id, priorScore, result);
            if (changed) {
              await persistScannerResultToMainDb(card.id, result, true, {
                db: tx, examId: txResolved.exam!.id, actorId, studentId: user.id,
                // 关场后对已有正式成绩的卷显式重判要能落分；新卷入库仍受关场限制（见 persist 内过滤）。
                allowClosedWithExistingScore: true,
              });
              await tx.run(
                "INSERT INTO answer_overrides (exam_id,card_id,question_number,score_type,override_type,old_value,new_value,created_by,created_at) VALUES (?,?,NULL,'objective','regrade',?,?,?,?)",
                txResolved.exam!.id, card.id,
                JSON.stringify({ sessionId, groupId, studentNumber, totalScore: priorScore.total_score,
                  objectiveScore: priorScore.objective_score, subjectiveScore: priorScore.subjective_score }),
                JSON.stringify({ sessionId, groupId, studentNumber, totalScore: result.totalScore,
                  objectiveScore: result.objectiveScore, subjectiveScore: result.subjectiveScore,
                  gradingVersion: gradingVersion(current) }), actorId, databaseTimestamp(),
              );
              const recalc = await recomputeExamRankings(tx, txResolved.exam!.id);
              if (!recalc.assignedScoresRecalculated) throw new Error(`赋分重算失败，重判未保存：${recalc.assignedScoreError}`);
            } else {
              await refreshScannerQuestionMetadata(tx, txResolved.exam!.id, user.id, result);
            }
            await tx.run("UPDATE scanner_submissions SET result_json=? WHERE exam_id=? AND session_id=? AND group_id=?",
              JSON.stringify({ ...result, gradingVersion: gradingVersion(current) }), txResolved.exam!.id, sessionId, groupId);
            saved = true;
          } else {
            const cached = await tx.get<StudentGradingResultRow>(
              "SELECT * FROM twain_student_grading_results WHERE session_id=? AND student_id=?", sessionId, studentNumber);
            changed = !cached || cached.objective_json !== JSON.stringify(result.objectiveQuestions)
              || cached.subjective_json !== JSON.stringify(result.subjectiveQuestions)
              || Number(cached.total_score) !== result.totalScore || Number(cached.max_score) !== result.totalMaxScore
              || Number(cached.page_count) !== result.pageCount;
          }
          // Refresh per-page consumers without touching the recognized answers or invoking OMR.
          for (const page of computed.pages) {
            await tx.run("UPDATE twain_recognition_results SET total_score=?,max_score=?,grade_status='done' WHERE scan_record_id=?",
              page.totalScore, page.totalMaxScore, page.recordId);
          }
          if (changed || receipt) await upsertStudentGradingResult({
            sessionId, studentId: studentNumber,
            objectiveJson: JSON.stringify(result.objectiveQuestions),
            subjectiveJson: JSON.stringify(result.subjectiveQuestions),
            totalScore: result.totalScore, maxScore: result.totalMaxScore, pageCount: result.pageCount,
          }, tx);
          return { changed, saved, result };
        });
        if (outcome.saved) analysisCache.invalidateExam(resolved.exam!.id);
        succeededGroupIds.add(groupId);
        results.push({ groupId, ok: true, status: outcome.changed ? "regraded" : "unchanged",
          saved: outcome.saved, totalScore: outcome.result.totalScore });
      } catch (error) {
        results.push({ groupId, ok: false, message: error instanceof Error ? error.message : "重判失败" });
      }
    }
    if (groups.size > 0 && succeededGroupIds.size === groups.size) {
      const resolvedEnd = await resolveScannerExam(card.id, sessionId, db);
      await db.transaction(async tx => {
        if (resolvedEnd.exam) await lockExam(tx, resolvedEnd.exam.id);
        const current = await new CardRepository(tx).findById(card.id);
        if (current && gradingVersion(current) === gradingVersion(card) && layoutFingerprint(current) === layoutFingerprint(card)) {
          await tx.run("UPDATE twain_scan_sessions SET grading_version=? WHERE id=?", gradingVersion(current), sessionId);
        }
      });
    }
    return { ok: results.every(result => result.ok), results };
  });
}

/** Read one session at a time. Group IDs are only unique within that session. */
export async function readSavedGroupScores(db: DbAdapter, examId: number,
  savedRows: readonly Pick<Receipt, "group_id" | "student_number" | "student_id">[]) {
  const savedGroups = new Map<string, Pick<CombinedStudentResult, "objectiveScore" | "subjectiveScore" | "totalScore">>();
  // 正式成绩只按回执绑定的稳定学生 ID 回读；未绑定旧回执不跟随可能被复用的当前学号。
  const boundRows = savedRows.filter((row): row is typeof row & { student_id: number } => row.student_id != null);
  for (let start = 0; start < boundRows.length; start += 100) {
    const chunk = boundRows.slice(start, start + 100);
    const found = await db.all<{ group_id: string; total_score: number; objective_score: number; subjective_score: number }>(chunk.map(() =>
      `SELECT ? AS group_id, ss.total_score, ss.objective_score, ss.subjective_score
        FROM student_scores ss
        WHERE ss.exam_id = ? AND ss.student_id = ?`
    ).join(" UNION ALL "), ...chunk.flatMap(row => [row.group_id, examId, Number(row.student_id)]));
    for (const row of found) savedGroups.set(row.group_id, {
      totalScore: Number(row.total_score),
      objectiveScore: Number(row.objective_score),
      subjectiveScore: Number(row.subjective_score),
    });
  }
  return savedGroups;
}

function cardMaxScores(card: AnswerCard): Pick<CombinedStudentResult, "objectiveMaxScore" | "subjectiveMaxScore" | "totalMaxScore"> {
  let objectiveMaxScore = 0;
  let subjectiveMaxScore = 0;
  for (const block of card.bodyBlocks) {
    if (block.type === "objective") {
      objectiveMaxScore += objectiveQuestionDefinitions(block).reduce(
        (sum, question) => sum + (Number.isFinite(question.score) ? Math.max(0, question.score) : 0), 0);
    } else {
      subjectiveMaxScore += block.questions.reduce(
        (sum, question) => sum + (Number.isFinite(question.score) ? Math.max(0, question.score) : 0), 0);
    }
  }
  objectiveMaxScore = roundScore(objectiveMaxScore);
  subjectiveMaxScore = roundScore(subjectiveMaxScore);
  return {
    objectiveMaxScore,
    subjectiveMaxScore,
    totalMaxScore: roundScore(objectiveMaxScore + subjectiveMaxScore),
  };
}

/** Both paths consume Windows recognition records; this service never runs OMR. */
export async function processScannerSession(card: AnswerCard, sessionId: string,
  mode: "preview" | "batch_preview" | "validate" | "save" = "preview", saveGroupId?: string, saveGroupIds?: ReadonlySet<string>,
  blockUnreviewed = false): Promise<ScanBatchResponse> {
  return enqueueScannerSubmission(() => processScannerSessionInQueue(getMysqlDb(), card, sessionId, mode, saveGroupId, saveGroupIds, blockUnreviewed));
}

/** Caller retains scanner queue ownership through correction and admission. */
export async function processScannerSessionInQueue(db: DbAdapter, card: AnswerCard, sessionId: string,
  mode: "preview" | "batch_preview" | "validate" | "save" = "preview", saveGroupId?: string, saveGroupIds?: ReadonlySet<string>,
  blockUnreviewed = false): Promise<ScanBatchResponse> {
    const sessionMeta = await db.get<{
      layout_fingerprint?: string | null;
      exam_origin?: string | null;
    }>("SELECT * FROM twain_scan_sessions WHERE id = ?", sessionId);
    if (mode === "save" && sessionMeta?.layout_fingerprint
      && sessionMeta.layout_fingerprint !== layoutFingerprint(card)) {
      throw Object.assign(new Error("答题卡版式已变化，请重新识别，无需重新扫描"), { status: 409 });
    }
    const isRemoteStaging = sessionMeta?.exam_origin === "remote";
    const records = (await listScanRecordsGroupedByStudent(sessionId, undefined, db)).flatMap(g => g.records);
    const { groups, pageCount } = groupSessionPages(card, records);
    const invalidGroups = new Set<string>();
    const repeatedGroups = new Set<string>();
    for (const [groupId, rows] of groups) {
      try {
        validateSessionGroupStructure(card, rows, pageCount);
        gradeSessionGroup(card, rows, rows.find(row => row.record.student_id)?.record.student_id ?? "");
      }
      catch (error) {
        invalidGroups.add(groupId);
        // A corrupted already-saved original must still be withdrawn through
        // its own receipt; a new invalid paper cannot claim someone else's grade.
        if (error instanceof Error && error.message.includes("缺页或重复页")
          && new Set(rows.map(row => row.page.layoutPage)).size < rows.length) repeatedGroups.add(groupId);
      }
    }
    const legacyBlock = legacySessionBlockReason({ pageCount, sided: card.sided, records, groups });
    // Keep every raw page for stable group IDs. Discarded retries stay archived,
    // and cannot recreate an active receipt when an old upload queue retries.
    const discarded = new Set((await db.all<{ group_id: string }>(
      "SELECT group_id FROM scanner_submissions WHERE session_id = ? AND state = 'discarded'", sessionId)).map(r => r.group_id));
    const visible = (response: ScanBatchResponse) => {
      response.discardedGroups = discarded.size;
      response.results = response.results.filter(r => !discarded.has(r.groupId));
      response.failures = response.failures.filter(r => !discarded.has(r.groupId));
      // A group-scoped save reports only the selected paper. Other groups stay
      // queued and must not turn the selected paper's successful save into a 409.
      if (saveGroupId !== undefined) {
        response.results = response.results.filter(r => r.groupId === saveGroupId);
        response.failures = response.failures.filter(r => r.groupId === saveGroupId);
      }
      return response;
    };
    const candidates = [...groups].filter(([groupId]) => !discarded.has(groupId) && !invalidGroups.has(groupId) && !legacyBlock).flatMap(([groupId, rows]) => {
      const ids = [...new Set(rows.map(r => r.record.student_id).filter((id): id is string => Boolean(id)))];
      return ids.length === 1 ? [{ groupId, studentNumber: ids[0], pages: rows.map(r => r.page) }] : [];
    });
    // 审查 P1-1 / P1-2 / P1-3：远端考试在本机暂存的会话（exam_origin='remote'）在服务端业务层彻底与本机考试隔离：
    // 禁止写入本机正式成绩、禁止推断本机考试、禁止读写本机 scanner_submissions 或触发撤分、不混入本机 reviewCards，
    // 仅基于当前会话自身原卷演算并检测本批次内重复学号。
    if (isRemoteStaging || mode === "batch_preview") {
      if (isRemoteStaging && mode === "save") {
        throw new Error("当前会话归属远端考试，不能写入本机考试成绩；请切换为上传服务器");
      }
      const activeRecords = [...groups].filter(([groupId]) => !discarded.has(groupId)).flatMap(([, rows]) => rows.map(row => row.record));
      const response = await collectSessionResults(card, activeRecords, [], undefined);
      for (const candidate of candidates) {
        if (discarded.has(candidate.groupId)) continue;
        const localDuplicates = candidates.filter(c => c.studentNumber === candidate.studentNumber);
        if (localDuplicates.length < 2) continue;
        response.results = response.results.filter(r => r.groupId !== candidate.groupId);
        response.failures = response.failures.filter(r => r.groupId !== candidate.groupId);
        const related = localDuplicates.map(local => localConflictCard(card, groups, sessionId, local.groupId, candidate.studentNumber, local.pages));
        response.failures.push({
          groupId: candidate.groupId,
          studentId: candidate.studentNumber,
          stage: "recognition",
          pages: candidate.pages,
          message: "重复学号：当前批次内存在相同学号答题卡，请核对订正后再上传",
          conflicts: related,
        });
      }
      response.reviewCards = [];
      return visible(response);
    }
    const { exams, exam } = await resolveScannerExam(card.id, sessionId, db);
    if (!exam) {
      return visible(await collectSessionResults(card, records, [], mode === "save" ? async () => {
        throw new Error(exams.length === 0 ? "答题卡未关联可阅卷的考试，成绩未入库" : "答题卡关联多个考试，无法确定成绩归属");
      } : undefined));
    }
    let receiptMutated = false;
    if (mode !== "preview" && (candidates.length > 0 || repeatedGroups.size > 0)) {
      await db.transaction(async tx => {
        await lockExam(tx, exam.id);
        // 预处理即写回执/撤分：先锁答题卡行并重读核对版式，避免按旧版式分组提交后才在落分时发现变化。
        await lockAnswerCard(tx, card.id);
        const currentCardForPreflight = await new CardRepository(tx).findById(card.id);
        if (!currentCardForPreflight || layoutFingerprint(currentCardForPreflight) !== layoutFingerprint(card)) {
          throw new Error("答题卡版式已变化，请重新识别，无需重新扫描");
        }
        const old = await receipts(tx, exam.id);
        // A single-card correction must scope every write, not just final grading.
        // Include the target's old ID so changing its ID can resolve that conflict,
        // and include matching local papers so a real duplicate cannot slip through.
        const targetNumbers = new Set<string>();
        if (saveGroupId !== undefined) {
          const target = candidates.find(c => c.groupId === saveGroupId);
          const prior = old.find(r => r.session_id === sessionId && r.group_id === saveGroupId);
          if (target) targetNumbers.add(target.studentNumber);
          if (prior) targetNumbers.add(prior.student_number);
        }
        // 点名保存只碰这些组。未点名的组连回执都不重写，避免「只入库正常卷」时把待复核组卷进冲突处理。
        const namedCandidates = saveGroupIds
          ? candidates.filter(candidate => saveGroupIds.has(candidate.groupId))
          : candidates;
        const scopedCandidates = saveGroupId === undefined ? namedCandidates : namedCandidates.filter(c =>
          c.groupId === saveGroupId || targetNumbers.has(c.studentNumber));
        for (const groupId of repeatedGroups) {
          if (discarded.has(groupId)) continue;
          if (saveGroupIds && !saveGroupIds.has(groupId)) continue;
          const owner = old.find(row => row.session_id === sessionId && row.group_id === groupId && row.state === "saved");
          if (saveGroupId !== undefined && groupId !== saveGroupId && (!owner || !targetNumbers.has(owner.student_number))) continue;
          if (owner) {
            await withdraw(tx, exam.id, owner.student_id, "scanner_retry");
            receiptMutated = true;
          }
        }
        const affectedStudents = new Set(scopedCandidates.map(c => c.studentNumber));
        for (const candidate of scopedCandidates) {
          receiptMutated = true;
          const prior = old.find(r => r.session_id === sessionId && r.group_id === candidate.groupId);
          if (prior && prior.student_number !== candidate.studentNumber) {
            if (prior.state === "saved") throw new Error("已入库卷不能通过上传修改归属，请由老师处理");
            affectedStudents.add(prior.student_number);
            // Corrections invalidate a previous receipt, never silently move a saved grade.
            await withdraw(tx, exam.id, prior.student_id);
            await tx.run("UPDATE scanner_submissions SET state = 'superseded', group_id = ? WHERE exam_id = ? AND session_id = ? AND group_id = ?",
              `${candidate.groupId}:old:${Date.now()}`, exam.id, sessionId, candidate.groupId);
          }
          const cols = ["exam_id", "session_id", "group_id", "student_number", "pages_json"];
          await tx.run(buildUpsertSQL(tx.dialect, "scanner_submissions", cols, ["exam_id", "session_id", "group_id"], ["pages_json"]),
            exam.id, sessionId, candidate.groupId, candidate.studentNumber, JSON.stringify(candidate.pages));
          const student = await tx.get<{id:number}>("SELECT id FROM users WHERE student_number=? AND role_id=3",candidate.studentNumber);
          const roster = await ensureExamParticipants(tx,exam.id);
          const outside = !student || (roster.rosterKnown && !await isExamParticipant(tx,exam.id,student.id));
          if (outside || (prior && ["held","roster","conflict","correction"].includes(prior.state))) {
            await tx.run("UPDATE scanner_submissions SET state=? WHERE exam_id=? AND session_id=? AND group_id=? AND state<>'saved'",
              outside ? "roster" : prior?.previously_saved ? "pending" : "correction",exam.id,sessionId,candidate.groupId);
          }
          if (prior && prior.student_number !== candidate.studentNumber && prior.previously_saved) {
            await tx.run("UPDATE scanner_submissions SET previously_saved = 1 WHERE exam_id = ? AND session_id = ? AND group_id = ?", exam.id, sessionId, candidate.groupId);
          }
        }
        // Legacy scores have no reliable receipt. Keep their full score snapshot and any
        // matching old scanner pages as evidence instead of treating a cache as proof of saving.
        for (const studentNumber of new Set(scopedCandidates.map(c => c.studentNumber))) {
          const all = await receipts(tx, exam.id);
          if (all.some(r => r.student_number === studentNumber && (r.result_json || r.score_snapshot))) continue;
          const score = await tx.get<{ student_id: number; total_score: number; objective_score: number; subjective_score: number }>("SELECT ss.* FROM student_scores ss JOIN users u ON u.id = ss.student_id WHERE ss.exam_id = ? AND u.student_number = ?", exam.id, studentNumber);
          if (!score) continue;
          const questions = await tx.all<{ question_number: number; question_id: string; score_type: string; score: number; max_score: number; selected_options: string | null }>("SELECT * FROM question_scores WHERE exam_id = ? AND student_id = ?", exam.id, score.student_id);
          const oldCaches = await tx.all<StudentGradingResultRow & { session_id: string }>(
            "SELECT g.* FROM twain_student_grading_results g JOIN twain_scan_sessions s ON s.id = g.session_id WHERE s.card_id = ? AND g.student_id = ?", card.id, studentNumber);
          // Upgrade an unambiguous, fully matching old receipt in place. A retry of that
          // original is not a second attempt; a bare/misleading cache still proves nothing.
          if (oldCaches.length === 1) {
            const oldCache = oldCaches[0];
            const oldRecords = (await listScanRecordsGroupedByStudent(oldCache.session_id)).flatMap(g => g.records);
            let verified: CombinedStudentResult | undefined;
            await collectSessionResults(card, oldRecords, [], async result => {
              if (result.studentId !== studentNumber || oldCache.objective_json !== JSON.stringify(result.objectiveQuestions)
                || oldCache.subjective_json !== JSON.stringify(result.subjectiveQuestions) || Number(oldCache.page_count) !== result.pageCount
                || Number(score.total_score) !== result.totalScore || Number(score.objective_score) !== result.objectiveScore || Number(score.subjective_score) !== result.subjectiveScore) return;
              const expected = [...result.objectiveQuestions.map(q => ({ number: q.questionNumber, type: "objective", score: q.score, max: q.maxScore, options: q.selectedOptions })),
                ...result.subjectiveQuestions.map(q => ({ number: q.questionNumber, type: "subjective", score: q.score, max: q.maxScore, options: undefined }))];
              if (questions.length === expected.length && expected.every(q => questions.some(actual => String(actual.question_number) === String(q.number)
                && actual.score_type === q.type && Number(actual.score) === q.score && Number(actual.max_score) === q.max
                && (!q.options || actual.selected_options === JSON.stringify(q.options))))) verified = result;
            });
            if (verified) {
              const originalGroup = [...groupSessionPages(card, oldRecords).groups].find(([, rows]) => rows.some(r => r.record.id === verified!.pages[0].recordId))!;
              await tx.run(buildUpsertSQL(tx.dialect, "scanner_submissions",
                ["exam_id", "session_id", "group_id", "student_number", "student_id", "state", "previously_saved", "pages_json", "result_json"], ["exam_id", "session_id", "group_id"]),
                // 历史缓存只证明“这张卷曾按该学号判过”，同分/同作答不能证明当前学号持有者就是原主；
                // 先保留为未绑定旧回执，待切图物理证据或教师人工核验后再写 student_id。
                exam.id, oldCache.session_id, originalGroup[0], studentNumber, null, "saved", 1,
                JSON.stringify(originalGroup[1].map(r => r.page)), JSON.stringify(verified));
              continue;
            }
          }
          const priorPages = await tx.all<{ id: string; page_num: number; side: "front" | "back" }>(
            "SELECT r.id, r.page_num, r.side FROM twain_scan_records r JOIN twain_student_grading_results g ON g.session_id = r.session_id AND g.student_id = r.student_id WHERE r.card_id = ? AND r.student_id = ?", card.id, studentNumber);
          const legacyPages = priorPages.map(r => ({ recordId: r.id, pageNum: r.page_num, side: r.side, layoutPage: 1 }));
          await tx.run(buildUpsertSQL(tx.dialect, "scanner_submissions",
            ["exam_id", "session_id", "group_id", "student_number", "student_id", "state", "previously_saved", "pages_json", "score_snapshot"], ["exam_id", "session_id", "group_id"]),
          exam.id, `legacy:${exam.id}`, String(score.student_id), studentNumber, null, "saved", 1, JSON.stringify(legacyPages), JSON.stringify({ score, questions }));
        }
        const all = await receipts(tx, exam.id);
        for (const studentNumber of affectedStudents) {
          const { peers: related } = await peersForStudentNumber(tx, all, studentNumber);
          let remaining = related;
          const local = scopedCandidates.filter(c => c.studentNumber === studentNumber);
          // Re-upload proof requires the original image and recognition evidence.
          // Multiple papers in one batch and legacy snapshots still need a teacher.
          if (related.length > 1 && local.length === 1) {
            const candidate = local[0];
            const copy = related.find(r => r.session_id === sessionId && r.group_id === candidate.groupId);
            const original = related.find(r => r.state === "saved" && r.result_json
              && !(r.session_id === sessionId && r.group_id === candidate.groupId));
            if (original && copy && copy.state !== "held" && copy.state !== "roster" && copy.state !== "correction" && !copy.previously_saved && !copy.score_snapshot && copy.state !== "saved") {
              const oldEvidence = await scannerDuplicateEvidence(tx, original.session_id, studentNumber, JSON.parse(original.pages_json));
              const newEvidence = await scannerDuplicateEvidence(tx, sessionId, studentNumber, candidate.pages);
              if (oldEvidence && newEvidence && JSON.stringify(oldEvidence) === JSON.stringify(newEvidence)) {
                await tx.run("UPDATE scanner_submissions SET state = 'discarded' WHERE exam_id = ? AND session_id = ? AND group_id = ?", exam.id, sessionId, candidate.groupId);
                discarded.add(candidate.groupId);
                remaining = related.filter(r => r !== copy);
              }
            }
          }
          const boundOwnerId = remaining.find(r => r.student_id != null)?.student_id ?? null;
          const syntheticLegacy = remaining.find(r => r.student_id == null && r.session_id.startsWith("legacy:"));
          if (remaining.length > 1) {
            if (boundOwnerId != null) {
              await withdraw(tx, exam.id, boundOwnerId);
              // 与本场已入库原卷撞号的新上传副本同样进入冲突队列；旧号遗留的未绑定历史回执保持原状。
              for (const candidate of local) {
                await tx.run(
                  "UPDATE scanner_submissions SET state = 'conflict' WHERE exam_id = ? AND session_id = ? AND group_id = ?",
                  exam.id, sessionId, candidate.groupId);
              }
            }
            else if (syntheticLegacy) {
              // 刚合成的 legacy 快照代表当前学号持有者现有的正式分。与它的新上传副本冲突时，
              // 只撤当前账号自己的成绩并把这两张冲突卷交老师处理，不触碰其他同号的旧回执。
              const holder = await tx.get<{ id: number }>(
                "SELECT id FROM users WHERE student_number = ? AND role_id = 3", studentNumber);
              if (holder) await withdraw(tx, exam.id, holder.id);
            }
            if (syntheticLegacy) {
              const candidate = local[0];
              await tx.run(
                "UPDATE scanner_submissions SET state = 'conflict' WHERE exam_id = ? AND session_id = ?",
                exam.id, syntheticLegacy.session_id);
              if (candidate) await tx.run(
                "UPDATE scanner_submissions SET state = 'conflict' WHERE exam_id = ? AND session_id = ? AND group_id = ?",
                exam.id, sessionId, candidate.groupId);
            }
            if (boundOwnerId == null && !syntheticLegacy) {
              // 同一批新上传里出现同号多卷：只把这些新副本标为冲突，不触碰历史同号旧回执。
              for (const candidate of local) {
                await tx.run(
                  "UPDATE scanner_submissions SET state = 'conflict' WHERE exam_id = ? AND session_id = ? AND group_id = ?",
                  exam.id, sessionId, candidate.groupId);
              }
            }
          } else if (boundOwnerId != null) {
            // Resolved attempts stay in the review queue until the teacher explicitly saves them.
            await tx.run(
              "UPDATE scanner_submissions SET state = CASE WHEN previously_saved=1 THEN 'pending' ELSE 'correction' END WHERE exam_id = ? AND student_id = ? AND state = 'conflict'",
              exam.id, boundOwnerId);
          } else {
            await tx.run(
              "UPDATE scanner_submissions SET state = CASE WHEN previously_saved=1 THEN 'pending' ELSE 'correction' END WHERE exam_id = ? AND student_id IS NULL AND student_number = ? AND state = 'conflict'",
              exam.id, studentNumber);
          }
        }
      });
      if (receiptMutated) {
        analysisCache.invalidateExam(exam.id);
        await recomputeExamRankings(db, exam.id);
      }
    }
    let all = await receipts(db, exam.id);
    const cached: SavedSessionGrade[] = [];
    const savedRows = all.filter(r => r.session_id === sessionId && r.state === "saved" && r.result_json
      && candidates.some(candidate => candidate.groupId === r.group_id));
    const savedGroups = await readSavedGroupScores(db, exam.id, savedRows);
    const maxScores = cardMaxScores(card);
    for (const row of savedRows) {
      const scores = savedGroups.get(row.group_id);
      if (!scores) continue;
      // Historical partial saves can have grades and receipts but unbound crops.
      // Replay repairs their ownership without rewriting scores or publication.
      if (mode === "save" && (saveGroupId === undefined || row.group_id === saveGroupId) && (!saveGroupIds || saveGroupIds.has(row.group_id))) await db.transaction(async tx => {
        await lockExam(tx, exam.id);
        await linkSavedScannerCrops(tx, card.id, row);
      });
      const result = JSON.parse(row.result_json!) as SavedSessionGrade["result"];
      if (result.studentId === row.student_number) cached.push({ groupId: row.group_id, result, scores: { ...scores, ...maxScores } });
    }
    const activeRecords = [...groups].filter(([groupId]) => !discarded.has(groupId)).flatMap(([, rows]) => rows.map(row => row.record));
    const response = await collectSessionResults(card, activeRecords, cached, mode === "save" ? async result => {
      const candidate = candidates.find(c => c.pages.some(p => p.recordId === result.pages[0]?.recordId));
      if (!candidate || discarded.has(candidate.groupId) || (saveGroupId !== undefined && candidate.groupId !== saveGroupId)) return false;
      if (saveGroupIds && !saveGroupIds.has(candidate.groupId)) return false;
      // 存疑题不拦入库（issue #352 维护者口径）：带低置信度标记的成绩照常写正式成绩，
      // 复核在异常卷队列与 Web 成绩修改里继续做。只有调用方显式打开 blockUnreviewed
      // 时才拦住入库，作为可选的保守入口保留。
      if (blockUnreviewed && result.needsReviewCount > 0) return false;
      let gradedResult = result;
      let savedPages = candidate.pages;
      let savedSourceCard: AnswerCard | null = null;
      await db.transaction(async tx => {
        await lockExam(tx, exam.id);
        // 上传完成与改答案并发时，锁外读到的卡和锁外算出的 result 都可能已过期：
        // 拿到考试锁后在同一事务内重读卡。版式变了必须重新识别；判分规则变了按最新
        // 答案/分值对本组原卷重算，正式分、逐题分与回执版本以重算结果为准。
        // 普通设计保存（CardRepository.updateCard）不拿考试锁，MariaDB 下再锁答题卡行
        // 把并发写答题卡的路径一并串行化；SQLite 单连接写入事务本身互斥，不加方言语法。
        await lockAnswerCard(tx, card.id);
        const currentCard = await new CardRepository(tx).findById(card.id);
        if (!currentCard) throw new Error("答题卡不存在，成绩未入库");
        savedSourceCard = currentCard;
        if (layoutFingerprint(currentCard) !== layoutFingerprint(card)) {
          throw new Error("答题卡版式已变化，请重新识别，无需重新扫描");
        }
        if (gradingVersion(currentCard) !== gradingVersion(card)) {
          const txRecords = (await listScanRecordsGroupedByStudent(sessionId, undefined, tx)).flatMap(group => group.records);
          const txGrouped = groupSessionPages(currentCard, txRecords);
          const txRows = txGrouped.groups.get(candidate.groupId);
          if (!txRows) throw new Error("答题卡分组已变化，请刷新后重试");
          validateSessionGroupStructure(currentCard, txRows, txGrouped.pageCount);
          const txNumbers = [...new Set(txRows.map(row => row.record.student_id).filter((id): id is string => Boolean(id)))];
          if (txNumbers.length !== 1 || !sameStudentNumberText(txNumbers[0], result.studentId)) throw new Error("原卷学号已变化，请刷新后重试");
          const lockedPageIds = txRows.map(row => row.record.id).sort();
          const candidatePageIds = candidate.pages.map(page => page.recordId).sort();
          if (lockedPageIds.length !== candidatePageIds.length || lockedPageIds.some((id, i) => id !== candidatePageIds[i])) {
            throw new Error("答题卡页面集合已变化，请刷新后重试");
          }
          savedPages = txRows.map(row => row.page);
          gradedResult = gradeSessionGroup(currentCard, txRows, result.studentId);
          if (blockUnreviewed && gradedResult.needsReviewCount > 0) throw new Error("此卷仍有存疑题未复核，成绩未入库");
        }
        const current = await receipts(tx, exam.id);
        const receipt = current.find(r => r.session_id === sessionId && r.group_id === candidate.groupId);
        if (!receipt) throw new Error("扫描成绩回执缺失，无法保存");
        // Completion retries are automatic; resolved duplicates still require a named teacher save.
        const explicitlySelected = saveGroupId === candidate.groupId || saveGroupIds?.has(candidate.groupId);
        if (receipt.state === "correction" && !explicitlySelected) throw new Error("此卷待核对，请在整卡改分或异常卷列表中显式保存此卷");
        if (receipt.state === "held" || receipt.state === "roster") throw new Error("此卷待老师确认，已有正式成绩保持不变，请在考试或成绩分析页面处理");
        const sessionVersion = await tx.get<{ card_version: string | null; layout_fingerprint: string | null; grading_version: string | null; version_source: string }>(
          "SELECT card_version,layout_fingerprint,grading_version,version_source FROM twain_scan_sessions WHERE id=?", sessionId);
        const provenanceRequired = sessionVersion
          ? needsCorrectionProvenance({ card_id: card.id, ...sessionVersion }) : false;
        for (const page of candidate.pages) {
          const fingerprint = await assertCorrectionPageProvenance(tx, currentCard, page.recordId);
          if (!fingerprint && provenanceRequired) throw new Error("此旧卷尚未完成原图与答题卡版本核验，请打开整卡改分，重新识别并保存");
        }
        const numberOwner = await tx.get<{ id: number }>(
          "SELECT id FROM users WHERE student_number = ? AND role_id = 3", result.studentId);
        let ownerId: number;
        if (receipt.student_id != null) {
          const boundOwner = await tx.get<{ id: number }>(
            "SELECT id FROM users WHERE id = ? AND role_id = 3 AND is_active = 1", receipt.student_id);
          if (!boundOwner) throw new Error("原卷回执绑定的学生账号不存在或已停用");
          const manuallyVerified = await hasManualReceiptBindingAudit(tx, receipt);
          // 回执已绑定原学生时不能把原卷改写给复用了该学号的另一名学生；
          // 只有教师显式核验绑定过、且留有审计的旧回执才允许原主改号后继续使用。
          if (!manuallyVerified && (!numberOwner || Number(numberOwner.id) !== Number(boundOwner.id))) {
            throw new Error("原卷成绩回执归属与当前学号不一致，请人工核对后再保存");
          }
          ownerId = Number(boundOwner.id);
        } else if (receipt.state === "saved" || receipt.score_snapshot) {
          if (!numberOwner) throw new Error(`学号 ${result.studentId} 不在学生名单中，成绩未入库`);
          const resolved = await resolveLegacyReceiptStudentId(tx, receipt);
          if (resolved == null || resolved !== Number(numberOwner.id)) {
            throw new Error("扫描成绩回执缺少可核验的学生归属或学号已复用，请先人工核验归属后处理");
          }
          ownerId = resolved;
        } else {
          if (!numberOwner) throw new Error(`学号 ${result.studentId} 不在学生名单中，成绩未入库`);
          ownerId = Number(numberOwner.id);
        }
        const duplicates = current.filter(r =>
          Number(r.student_id) === ownerId
          || (r.student_id == null && sameStudentNumberText(r.student_number, result.studentId)));
        if (duplicates.length > 1) throw new Error("重复学号：所有相关答题卡需订正后重新保存");
        if (receipt.state === "saved" && await tx.get("SELECT 1 FROM student_scores WHERE exam_id=? AND student_id=?", exam.id, ownerId)) {
          throw new Error("该卷已有正式成绩，原卷或判分规则已变化，请核对后显式重判");
        }
        // 快照是旧规则下的正式分抄本：无论是在撤分后改了答案（非并发，拍快照时版本
        // 与当前卡版本不同）、还是保存期间并发改了答案（锁外卡与锁内卡不同），或者旧快照
        // 缺失 gradingVersion 无法确认版本一致，都不能直接原样恢复旧分再标成新版回执。
        // 改为按最新规则重算并合并快照里的人工/网阅分，同时写回 manually_modified 等审计标记。
        const snapshotGradingVersion = (() => {
          try {
            const parsed = receipt.result_json ? JSON.parse(receipt.result_json) as { gradingVersion?: unknown } : null;
            return typeof parsed?.gradingVersion === "string" ? parsed.gradingVersion : null;
          } catch { return null; }
        })();
        const currentGradingVersion = gradingVersion(currentCard);
        const sameGradingRule = currentGradingVersion === gradingVersion(card)
          && snapshotGradingVersion !== null
          && snapshotGradingVersion === currentGradingVersion;
        if (receipt.score_snapshot && receipt.previously_saved && receipt.state !== "saved" && sameGradingRule) {
          await restoreScoreSnapshot(tx, receipt);
        } else {
          let preservedManualRows: Array<Record<string, unknown>> = [];
          let preservedScoreMeta: Record<string, unknown> | null = null;
          if (receipt.score_snapshot && receipt.previously_saved && receipt.state !== "saved") {
            const snapshot = JSON.parse(receipt.score_snapshot) as {
              score?: Record<string, unknown>;
              questions?: Array<Record<string, unknown>>;
            };
            preservedScoreMeta = snapshot.score ?? null;
            const manualRows = (snapshot.questions ?? []).filter(row => Number(row.manually_modified ?? 0) === 1);
            preservedManualRows = manualRows;
            if (manualRows.length) {
              const rules = new Map(currentCard.bodyBlocks.flatMap(block => block.type === "objective" ? objectiveQuestionDefinitions(block) : [])
                .map(q => [q.questionNumber, q.scoringRule]));
              const objectiveQuestions = gradedResult.objectiveQuestions.map(question => {
                const prior = manualRows.find(row => row.score_type === "objective" && String(row.question_number) === String(question.questionNumber));
                if (!prior) return question;
                let selectedOptions = question.selectedOptions;
                try {
                  const parsed = prior.selected_options ? JSON.parse(String(prior.selected_options)) : null;
                  if (Array.isArray(parsed) && parsed.every(value => typeof value === "string")) selectedOptions = parsed as string[];
                } catch { /* 快照选项损坏时保留重算识别结果 */ }
                return {
                  ...question,
                  score: clampPreservedScore(Number(prior.score ?? 0), question.maxScore,
                    objectiveMinimumScore(question.maxScore, rules.get(question.questionNumber))),
                  selectedOptions,
                };
              });
              // 网上阅卷写入的 question_id 为 null：标识匹配不到时按题号兜底，与 preserveReviewedScannerScores 同口径。
              const subjectivePriorFor = (questionId: string, questionNumber: unknown) => manualRows.find(row => row.score_type === "subjective"
                && (String(row.question_number) === String(questionNumber)
                  || (row.question_id ? String(row.question_id) === String(questionId) : false)));
              const subjectiveQuestions = gradedResult.subjectiveQuestions.map(question => {
                const prior = subjectivePriorFor(question.questionId, question.questionNumber);
                if (!prior) return question;
                return { ...question, score: clampPreservedScore(Number(prior.score ?? 0), question.maxScore) };
              });
              // 禁用分数格的主观题不出现在识别结果中：快照人工行按定义合成条目补回（与显式重判同一合成口径）。
              const subjectiveDefinitions = currentCard.bodyBlocks.flatMap(block => block.type === "subjective"
                ? block.questions.map(q => ({ id: q.id, number: q.number, score: q.score })) : []);
              for (const prior of manualRows.filter(row => row.score_type === "subjective")) {
                const represented = subjectiveQuestions.some(question => subjectivePriorFor(question.questionId, question.questionNumber) === prior);
                if (represented) continue;
                const definition = subjectiveDefinitions.find(d => String(prior.question_number) === String(d.number)
                  || (prior.question_id ? String(prior.question_id) === String(d.id) : false));
                if (!definition) continue;
                const maxScore = Number.isFinite(definition.score) ? Math.max(0, definition.score) : 0;
                subjectiveQuestions.push({
                  questionId: definition.id,
                  questionNumber: definition.number,
                  score: clampPreservedScore(Number(prior.score ?? 0), maxScore),
                  maxScore,
                  status: "ok",
                  needsReview: false,
                  confidence: 1,
                  validCells: [],
                  invalidCells: [],
                  message: "保留已保存的人工/网阅成绩",
                });
              }
              const objectiveScore = roundScore(objectiveQuestions.reduce((sum, q) => sum + q.score, 0));
              const subjectiveScore = roundScore(subjectiveQuestions.reduce((sum, q) => sum + q.score, 0));
              const objectiveMaxScore = roundScore(objectiveQuestions.reduce((sum, q) => sum + q.maxScore, 0));
              const subjectiveMaxScore = roundScore(subjectiveQuestions.reduce((sum, q) => sum + q.maxScore, 0));
              gradedResult = {
                ...gradedResult, objectiveQuestions, subjectiveQuestions,
                objectiveScore, subjectiveScore, totalScore: roundScore(objectiveScore + subjectiveScore),
                objectiveMaxScore, subjectiveMaxScore, totalMaxScore: roundScore(objectiveMaxScore + subjectiveMaxScore),
              };
            }
          }
          await persistScannerResultToMainDb(card.id, gradedResult, true, { db: tx, examId: exam.id, studentId: ownerId });
          // persistScannerResultToMainDb 不会写入 manually_modified / modified_by / block_id；
          // 撤分后新插回的人工客观分与网阅主观分必须在同事务补回这些标记，避免后续重判覆盖。
          if (preservedManualRows.length) {
            const formatTs = (raw: unknown) => typeof raw === "string" ? databaseTimestamp(raw, tx.dialect) : (raw ?? null);
            for (const prior of preservedManualRows) {
              const scoreType = String(prior.score_type ?? "");
              const qNum = String(prior.question_number ?? "");
              if (!scoreType || !qNum) continue;
              await tx.run(
                `UPDATE question_scores
                 SET manually_modified = 1,
                     modified_by = COALESCE(?, modified_by),
                     modified_at = COALESCE(?, modified_at),
                     block_id = COALESCE(?, block_id)
                 WHERE exam_id = ? AND student_id = ? AND question_number = ? AND score_type = ?`,
                prior.modified_by ?? null,
                formatTs(prior.modified_at),
                prior.block_id ?? null,
                exam.id, ownerId, qNum, scoreType,
              );
            }
            if (Number(preservedScoreMeta?.manually_modified ?? 0) === 1) {
              await tx.run(
                `UPDATE student_scores
                 SET manually_modified = 1,
                     modified_by = COALESCE(?, modified_by),
                     modified_at = COALESCE(?, modified_at)
                 WHERE exam_id = ? AND student_id = ?`,
                preservedScoreMeta?.modified_by ?? null,
                formatTs(preservedScoreMeta?.modified_at),
                exam.id, ownerId,
              );
            }
          }
        }
        const savedGradingVersion = currentGradingVersion;
        await tx.run("UPDATE scanner_submissions SET state = 'saved', previously_saved = 1, result_json = ?, student_id = ? WHERE exam_id = ? AND session_id = ? AND group_id = ?",
          JSON.stringify({ ...gradedResult, gradingVersion: savedGradingVersion }), ownerId, exam.id, sessionId, candidate.groupId);
        // 会话级判分版本只在整场会话全部非作废分组都已保存、且每份回执都已处于当前判分版本时推进，
        // 避免点名单组保存或混合新旧版本回执的会话被错误标记为「整批已是最新判分版本」。
        const sessionAllRecords = (await listScanRecordsGroupedByStudent(sessionId, undefined, tx)).flatMap(group => group.records);
        const sessionGroupIds = [...groupSessionPages(currentCard, sessionAllRecords).groups.keys()];
        const sessionReceiptRows = await tx.all<{ group_id: string; state: string; result_json: string | null }>(
          "SELECT group_id, state, result_json FROM scanner_submissions WHERE session_id = ? AND state NOT IN ('discarded', 'superseded')",
          sessionId);
        const receiptByGroup = new Map(sessionReceiptRows.map(row => [row.group_id, row]));
        const allGroupsSavedAtCurrentVersion = sessionGroupIds.length > 0 && sessionGroupIds.every(gId => {
          const row = receiptByGroup.get(gId);
          if (!row) {
            // 若该组已作废（discarded/superseded），不阻挡推进；否则说明尚未入库。
            return false;
          }
          if (row.state !== "saved" || !row.result_json) return false;
          try {
            const parsed = JSON.parse(row.result_json) as { gradingVersion?: unknown };
            return parsed.gradingVersion === savedGradingVersion;
          } catch { return false; }
        });
        if (!allGroupsSavedAtCurrentVersion) {
          // 若存在已被显式 discarded/superseded 的组，再检查「非作废组集合」是否全部以当前版本保存。
          const discardedRows = await tx.all<{ group_id: string }>(
            "SELECT group_id FROM scanner_submissions WHERE session_id = ? AND state IN ('discarded', 'superseded')",
            sessionId);
          const discardedGroupIds = new Set(discardedRows.map(r => r.group_id));
          const activeGroupIds = sessionGroupIds.filter(gId => !discardedGroupIds.has(gId));
          const allActiveAtCurrentVersion = activeGroupIds.length > 0 && activeGroupIds.every(gId => {
            const row = receiptByGroup.get(gId);
            if (!row || row.state !== "saved" || !row.result_json) return false;
            try {
              const parsed = JSON.parse(row.result_json) as { gradingVersion?: unknown };
              return parsed.gradingVersion === savedGradingVersion;
            } catch { return false; }
          });
          if (allActiveAtCurrentVersion) {
            await tx.run("UPDATE twain_scan_sessions SET grading_version = ? WHERE id = ?", savedGradingVersion, sessionId);
          }
        } else {
          await tx.run("UPDATE twain_scan_sessions SET grading_version = ? WHERE id = ?", savedGradingVersion, sessionId);
        }
        await linkSavedScannerCrops(tx, card.id, {
          ...receipt, state: "saved", student_id: ownerId, pages_json: JSON.stringify(savedPages)
        });
        await tx.run(buildUpsertSQL(tx.dialect, "twain_student_grading_results",
          ["session_id", "student_id", "objective_json", "subjective_json", "total_score", "max_score", "page_count"], ["session_id", "student_id"]),
          sessionId, result.studentId, JSON.stringify(gradedResult.objectiveQuestions), JSON.stringify(gradedResult.subjectiveQuestions), gradedResult.totalScore, gradedResult.totalMaxScore, gradedResult.pageCount);
      });
      return { ...gradedResult, sourceCard: savedSourceCard ?? card };
    } : undefined);
    all = await receipts(db, exam.id);
    for (const candidate of candidates) {
      if (discarded.has(candidate.groupId)) continue;
      const own = all.find(r => r.session_id===sessionId && r.group_id===candidate.groupId);
      const { peers } = await peersForStudentNumber(db, all, candidate.studentNumber);
      if (own?.state === "saved" && peers.some(r => ["held", "roster"].includes(r.state))) continue;
      const others = peers.filter(r => !(r.session_id === sessionId && r.group_id === candidate.groupId));
      const localDuplicates = candidates.filter(c => c.studentNumber === candidate.studentNumber);
      if (others.length === 0 && localDuplicates.length < 2) continue;
      response.results = response.results.filter(r => r.groupId !== candidate.groupId);
      response.failures = response.failures.filter(r => r.groupId !== candidate.groupId);
      const related = peers.map(conflictCard);
      for (const local of localDuplicates) if (!related.some(r => r.sessionId === sessionId && r.groupId === local.groupId)) {
        related.push(localConflictCard(card, groups, sessionId, local.groupId, candidate.studentNumber, local.pages));
      }
      response.failures.push({ groupId: candidate.groupId, studentId: candidate.studentNumber, stage: "recognition", pages: candidate.pages,
        message: peers.some(r => ["held", "roster"].includes(r.state)) ? "重复上传待老师确认，已有正式成绩保持不变，请在考试或成绩分析页面处理" : "重复学号：新旧答题卡均需核对订正，已保存成绩撤出后才可重新保存", conflicts: related });
    }
    if (mode === "save" && receiptMutated) {
      analysisCache.invalidateExam(exam.id);
      await recomputeExamRankings(db, exam.id);
    }
    response.reviewCards = all.filter(r => r.state === "correction" || (r.state === "pending" && r.previously_saved)).map(conflictCard);
    return visible(response);
}

/**
 * 删除护栏数据源：这些组里哪些回执已经「定论或待老师确认」。
 * saved/held/conflict/roster/correction 均需确认；validate 阶段给每份卷写的 pending 回执
 * 是本机判分常态，把它也算进来会让每次本地删除都弹「已上传」的假警告。
 * 参数走 DbAdapter 的 varargs；整体绑数组在 MariaDB 上是占位符与实参数量不匹配。
 */
export async function listActiveReceiptGroups(db: DbAdapter, sessionId: string, groupIds: readonly string[]): Promise<string[]> {
  if (!groupIds.length) return [];
  const placeholders = groupIds.map(() => "?").join(",");
  const rows = await db.all<{ group_id: string }>(
    `SELECT DISTINCT group_id FROM scanner_submissions WHERE session_id = ? AND group_id IN (${placeholders}) AND state IN ('saved','held','conflict','roster','correction')`,
    sessionId, ...groupIds,
  );
  return rows.map(row => row.group_id);
}
