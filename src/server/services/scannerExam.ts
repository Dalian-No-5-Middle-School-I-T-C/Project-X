import { getMysqlDb } from "../db";

/**
 * Authorization and persistence must resolve exactly the same exam, including closed retries.
 *
 * `exams` 只含未归档的考试（既有语义），但中间件还需要知道「这张卡到底绑过考试没有」：
 * 只看 `exams` 会把「绑定的考试全部被软删除」当成「本机扫描、尚未绑定」而放行，
 * 于是软删除反而绕开了范围校验（PR #312 复核 CR4）。这里一次性查出带归档标记的集合。
 */
export async function resolveScannerExam(cardId: string, sessionId: string, db = getMysqlDb()) {
  const rows = await db.all<{ id: number; status: string; archived: number | string }>(
    `SELECT e.id, e.status,
            CASE WHEN EXISTS (SELECT 1 FROM exam_archives ea WHERE ea.exam_id = e.id AND ea.is_deleted = 1)
                 THEN 1 ELSE 0 END AS archived
       FROM exams e WHERE e.card_id = ?`, cardId);
  const exams = rows.filter(e => !Number(e.archived)).map(e => ({ id: Number(e.id), status: e.status }));
  const bound = sessionId
    ? await db.all<{ exam_id: number }>("SELECT DISTINCT exam_id FROM scanner_submissions WHERE session_id = ?", sessionId)
    : [];
  const boundSet = new Set<number>(bound.map(row => Number(row.exam_id)));

  // #392: 会话创建时若显式指定了 exam_id（扫描端按考试发起），将其纳入会话绑定集合，
  // 从而在一张答题卡复用到多场活跃考试时精确指向目标考试，无需事后猜。
  let remoteStaging = false;
  if (sessionId) {
    try {
      const sessionRow = await db.get<{ exam_id: number | null; exam_origin: string | null }>(
        "SELECT exam_id, exam_origin FROM twain_scan_sessions WHERE id = ?",
        sessionId
      );
      remoteStaging = sessionRow?.exam_origin === "remote";
      const explicitExamId = Number(sessionRow?.exam_id ?? 0);
      if (Number.isSafeInteger(explicitExamId) && explicitExamId > 0) {
        boundSet.add(explicitExamId);
      }
    } catch (err: any) {
      // 审查 P1-4：仅在极早期未跑 v73 迁移的缺列夹具上兼容忽略；
      // 任何真实数据库错误（断连、锁超时等）必须原样抛出，绝不能静默退回猜测另一场考试。
      const msg = String(err?.message ?? "");
      const code = String(err?.code ?? "");
      const missingColumn = code === "ER_BAD_FIELD_ERROR"
        || /no such column:\s*exam_id/i.test(msg)
        || /Unknown column 'exam_id'/i.test(msg);
      if (!missingColumn) throw err;
    }
  }

  const boundExamIds = Array.from(boundSet);
  const active = exams.filter(e => e.status !== "closed");
  const exam = remoteStaging ? undefined : boundExamIds.length > 0
    ? boundExamIds.length === 1 ? exams.find(e => e.id === boundExamIds[0]) : undefined
    : active.length === 1 ? active[0] : active.length === 0 && exams.length === 1 ? exams[0] : undefined;
  return { exams, exam, allExamIds: rows.map(e => Number(e.id)), boundExamIds };
}

export type ScannerExamResolution = Awaited<ReturnType<typeof resolveScannerExam>>;

/**
 * 「这场扫描真正可能属于谁」：会话已经绑定过仍在用的考试时只认这些绑定；从未提交过才退回
 * 同卡的全部在用考试。订正文档、原图与结果读取必须共用同一份候选，否则订正能打开、
 * 文档里的原图却因另一场无关复用考试被拒（issue #352 评审 P2）。
 */
export function scannerAuthorizationCandidates(resolved: ScannerExamResolution): number[] {
  const active = new Set(resolved.exams.map(exam => Number(exam.id)));
  const boundActive = resolved.boundExamIds.map(Number).filter(examId => active.has(examId));
  return boundActive.length > 0 ? boundActive : Array.from(active);
}
