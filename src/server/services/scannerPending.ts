import { createHash } from "node:crypto";
import { getMysqlDb, buildInsertIgnore, type DbAdapter } from "../db";
import { CardRepository } from "../repositories/CardRepository";
import {
  enqueueScannerSubmission,
  linkSavedScannerCrops,
} from "./scannerSubmissions";
import {
  groupSessionPages,
  validateSessionGroupStructure,
  gradeSessionGroup,
  legacySessionBlockReason,
} from "../../apps/answer-card/server/scanner/session-results";
import type { ScanRecordWithResult } from "../../apps/answer-card/server/database/scan-store";
import { gradingVersion, layoutFingerprint } from "../../shared/cardVersion";
import {
  ensureExamParticipants,
  isExamParticipant,
  findStudentsOutsideParticipantScope,
} from "./examParticipants";
import { persistScannerResultToMainDb } from "./scannerResultPersistence";
import { recomputeExamRankings } from "./rankingUpdate";
import { analysisCache } from "./analysisCache";
import { assertCorrectionGroupVersion } from "./scanCorrectionProvenance";
import type { AnswerCard } from "../../shared/types";

type PendingRow = {
  exam_id: number;
  session_id: string;
  group_id: string;
  student_number: string;
  state: string;
  pages_json: string;
  previously_saved: number;
  result_json: string | null;
  score_snapshot: string | null;
};
type SessionEvidence = {
  exam: { card_id: string; class_id: number | null; grade_id: number | null } | null;
  card: AnswerCard | null;
  session: { card_id: string; card_version: string | null; layout_fingerprint: string | null; version_source: string } | null;
  raw: Array<ScanRecordWithResult & { objective_json: string | null; subjective_json: string | null }>;
  grouped?: ReturnType<typeof groupSessionPages>;
};
/** Cache the in-flight read so concurrent receipts share one session snapshot. */
type EvidenceCache = Map<string, Promise<SessionEvidence>>;
async function loadSessionEvidence(db: DbAdapter, row: PendingRow): Promise<SessionEvidence> {
  const exam = await db.get<{
    card_id: string;
    class_id: number | null;
    grade_id: number | null;
  }>("SELECT card_id,class_id,grade_id FROM exams WHERE id=?", row.exam_id);
  const card = exam && (await new CardRepository(db).findById(exam.card_id));
  const session = await db.get<{
    card_id: string;
    card_version: string | null;
    layout_fingerprint: string | null;
    version_source: string;
  }>(
    "SELECT card_id,card_version,layout_fingerprint,version_source FROM twain_scan_sessions WHERE id=?",
    row.session_id,
  );
  const raw = await db.all<
    ScanRecordWithResult & {
      objective_json: string | null;
      subjective_json: string | null;
    }
  >(
    `SELECT r.*,s.identity_mode,g.objective_json,g.subjective_json
    FROM twain_scan_records r JOIN twain_scan_sessions s ON s.id=r.session_id
    LEFT JOIN twain_recognition_results g ON g.scan_record_id=r.id WHERE r.session_id=? ORDER BY r.page_num,r.side,r.id`,
    row.session_id,
  );
  return { exam, card, session, raw };
}

async function evidence(db: DbAdapter, row: PendingRow, cache?: EvidenceCache) {
  const cacheKey = `${row.exam_id}:${row.session_id}`;
  let loading = cache?.get(cacheKey);
  if (!loading) {
    loading = loadSessionEvidence(db, row);
    cache?.set(cacheKey, loading);
  }
  const cached = await loading;
  const { exam, card, session, raw } = cached;
  if (!exam || !card) throw new Error("考试或答题卡不存在");
  const records = raw.map((r) => ({
    ...r,
    recognition: r.objective_json
      ? { objective_json: r.objective_json, subjective_json: r.subjective_json }
      : null,
  })) as ScanRecordWithResult[];
  const grouped = cached.grouped ?? (cached.grouped = groupSessionPages(card, records)),
    group = grouped.groups.get(row.group_id);
  let result: ReturnType<typeof gradeSessionGroup> | undefined,
    issue: string | undefined;
  let recoveryFingerprints: string[] = [];
  try {
    recoveryFingerprints = await assertCorrectionGroupVersion(db, card, session, group?.map(p => p.record.id) ?? []);
    if (!group) throw new Error("原卷已变更，请重新上传");
    if (
      legacySessionBlockReason({
        pageCount: grouped.pageCount,
        sided: card.sided,
        records,
        groups: grouped.groups,
      })
    )
      throw new Error("原卷分组尚未验证");
    validateSessionGroupStructure(card, group, grouped.pageCount);
    const numbers = [
      ...new Set(group.map((r) => r.record.student_id).filter(Boolean)),
    ];
    if (numbers.length !== 1 || numbers[0] !== row.student_number)
      throw new Error("学号已变化，请先保存订正并刷新");
    result = gradeSessionGroup(card, group, row.student_number);
  } catch (error) {
    issue = error instanceof Error ? error.message : "原卷校验失败";
  }
  const user = await db.get<{ id: number }>(
    "SELECT id FROM users WHERE student_number=? AND role_id=3 AND is_active=1",
    row.student_number,
  );
  const score = user
    ? await db.get<Record<string, unknown>>(
        "SELECT * FROM student_scores WHERE exam_id=? AND student_id=?",
        row.exam_id,
        user.id,
      )
    : null;
  const questions = user
    ? await db.all(
        "SELECT * FROM question_scores WHERE exam_id=? AND student_id=? ORDER BY question_number,score_type",
        row.exam_id,
        user.id,
      )
    : [];
  const related = await db.all(
    "SELECT * FROM scanner_submissions WHERE exam_id=? AND student_number=? ORDER BY session_id,group_id",
    row.exam_id,
    row.student_number,
  );
  const token = createHash("sha256")
    .update(
      JSON.stringify({
        row,
        raw,
        score,
        questions,
        related,
        version: { layoutFingerprint: layoutFingerprint(card), gradingVersion: gradingVersion(card) },
        session,
        recoveryFingerprints,
      }),
    )
    .digest("hex");
  return { exam, card, result, issue, user, score, token };
}
export async function listPendingScans(examId: number) {
  const db = getMysqlDb();
  const rows = await db.all<PendingRow>(
    "SELECT * FROM scanner_submissions WHERE exam_id=? AND (state IN ('held','roster','conflict','correction') OR (state='pending' AND previously_saved=1)) ORDER BY session_id,group_id",
    examId,
  );
  const cache: EvidenceCache = new Map();
  return Promise.all(
    rows.map(async (row) => {
      const e = await evidence(db, row, cache);
      return {
        sessionId: row.session_id,
        groupId: row.group_id,
        studentNumber: row.student_number,
        reason: row.state === "roster" ? "roster" : ["pending","correction"].includes(row.state) ? "correction" : "duplicate",
        existingScore: e.score?.total_score ?? null,
        proposedScore: e.result?.totalScore ?? null,
        token: e.token,
        issue: e.issue,
        pages: JSON.parse(row.pages_json),
      };
    }),
  );
}
export async function confirmPendingScans(
  examId: number,
  items: Array<{ sessionId: string; groupId: string; action: "accept" | "discard"; token: string }>,
  userId: number,
  accessibleClassIds: number[] | null,
) {
  const results: Array<{ sessionId: string; groupId: string; ok: boolean; message?: string }> = [];
  for (const item of items) {
    try {
      await confirmPendingScan(examId, item.sessionId, item.groupId, item.action, item.token, userId, accessibleClassIds);
      results.push({ sessionId: item.sessionId, groupId: item.groupId, ok: true });
    } catch (error) {
      results.push({ sessionId: item.sessionId, groupId: item.groupId, ok: false,
        message: error instanceof Error ? error.message : "确认失败" });
    }
  }
  return { ok: results.every((result) => result.ok), results };
}
export async function confirmPendingScan(
  examId: number,
  sessionId: string,
  groupId: string,
  action: "accept" | "discard",
  token: string,
  userId: number,
  accessibleClassIds: number[] | null,
) {
  return enqueueScannerSubmission(async () => {
    const db = getMysqlDb();
    await db.transaction(async (tx) => {
      await tx.run("UPDATE exams SET id=id WHERE id=?", examId);
      const row = await tx.get<PendingRow>(
        "SELECT * FROM scanner_submissions WHERE exam_id=? AND session_id=? AND group_id=? AND state IN ('held','roster')",
        examId,
        sessionId,
        groupId,
      );
      if (!row) throw new Error("此卷已处理，请刷新");
      if (row.state !== "roster") throw new Error("重复学号卷须通过填涂订正消除冲突后保存，不能直接采用或忽略");
      const related = await tx.all("SELECT group_id FROM scanner_submissions WHERE exam_id=? AND student_number=? AND state NOT IN ('superseded','discarded')", examId, row.student_number);
      if (action === "accept" && related.length > 1) throw new Error("重复学号：所有相关答题卡需订正后重新保存");
      const e = await evidence(tx, row);
      if (token !== e.token)
        throw new Error("原卷或正式成绩已更新，请刷新后重新核对");
      if (action === "discard") {
        await tx.run(
          "UPDATE scanner_submissions SET state='discarded' WHERE exam_id=? AND session_id=? AND group_id=?",
          examId,
          sessionId,
          groupId,
        );
      } else {
        if (e.issue || !e.result) throw new Error(e.issue ?? "原卷无有效成绩");
        if (!e.user)
          throw new Error("该学号没有有效学生账号，请先订正学号或建立学生档案");
        await ensureExamParticipants(tx, examId);
        if (!(await isExamParticipant(tx, examId, e.user.id))) {
          if (
            (
              await findStudentsOutsideParticipantScope(
                tx,
                examId,
                e.exam,
                [e.user.id],
                accessibleClassIds,
              )
            ).length
          )
            throw new Error("该学生超出考试或你的班级权限范围，不能加入名单");
          await tx.run(
            buildInsertIgnore(tx.dialect, "exam_participants", [
              "exam_id",
              "student_id",
              "source",
            ]),
            examId,
            e.user.id,
            "explicit",
          );
        }
        await persistScannerResultToMainDb(e.card.id, e.result, true, {
          db: tx,
          examId,
          rosterApproval: true,
        });
        // The teacher explicitly selects this attempt; archive other attempts without deleting their evidence.
        await tx.run(
          "UPDATE scanner_submissions SET state='discarded' WHERE exam_id=? AND student_number=? AND NOT (session_id=? AND group_id=?) AND state<>'discarded'",
          examId,
          row.student_number,
          sessionId,
          groupId,
        );
        await tx.run(
          "UPDATE answer_block_crops SET exam_id=NULL,student_id=NULL WHERE exam_id=? AND student_id=?",
          examId,
          e.user.id,
        );
        await tx.run(
          "UPDATE scanner_submissions SET state='saved',previously_saved=1,result_json=?,student_id=? WHERE exam_id=? AND session_id=? AND group_id=?",
          JSON.stringify(e.result),
          e.user.id,
          examId,
          sessionId,
          groupId,
        );
        await linkSavedScannerCrops(tx, e.card.id, { ...row, state: "saved", student_id: e.user.id });
        const recalc = await recomputeExamRankings(tx, examId);
        if (!recalc.assignedScoresRecalculated)
          throw new Error(
            `赋分重算失败，确认未保存：${recalc.assignedScoreError}`,
          );
      }
      await tx.run(
        "INSERT INTO answer_overrides (exam_id,card_id,question_number,score_type,override_type,old_value,new_value,created_by,created_at) VALUES (?,?,NULL,'objective','score',?,?,?,CURRENT_TIMESTAMP)",
        examId,
        e.card.id,
        JSON.stringify({ totalScore: e.score?.total_score ?? null }),
        JSON.stringify({
          action,
          sessionId,
          groupId,
          studentNumber: row.student_number,
          totalScore: e.result?.totalScore,
        }),
        userId,
      );
    });
    analysisCache.invalidateExam(examId);
  });
}
