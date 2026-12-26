import type { DbAdapter } from "../db";
import { getBlockConfig } from "./BlockGradingConfigService";

export type PoolReviewHistory = { status: string | null; score_breakdown: string | null };

/**
 * 评分历史（`score_breakdown`）解析：脏数据按「无历史」处理，
 * 与既有口径一致——无法解析的历史不应把卷子永久锁死在池中，也不应被当成已完成。
 */
export function parseBreakdownHistory(raw: string | null | undefined): Array<{ reviewerId?: number }> {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as Array<{ reviewerId?: number }> : [];
  } catch {
    return [];
  }
}

// 选题页和实际领卷共用。只在当前题块、当前请求内按需读取一次改派配置和教师名单。
export function createReviewHistoryCheck(examId: number, blockId: string, teacherId: number, db: DbAdapter) {
  let config: Awaited<ReturnType<typeof getBlockConfig>> | undefined;
  let assigned: Array<{ teacher_id: number }> | undefined;
  return async (row: PoolReviewHistory): Promise<boolean> => {
    const votes = parseBreakdownHistory(row.score_breakdown);
    if (!votes.some(vote => vote?.reviewerId === teacherId)) return true;
    if (row.status !== "disputed" || votes[0]?.reviewerId !== teacherId) return false;
    config ??= await getBlockConfig(examId, blockId, "answer", 0, db);
    if (!config.autoReassignNoArb || config.arbitratorId != null || votes.length >= config.reviewMode + 2) return false;
    assigned ??= await db.all<{ teacher_id: number }>(
      "SELECT teacher_id FROM review_assignments WHERE exam_id=? AND block_id=?", examId, blockId
    );
    const reviewers = new Set(votes.map(vote => vote?.reviewerId));
    return assigned.some(row => row.teacher_id === teacherId) && assigned.every(row => reviewers.has(row.teacher_id));
  };
}
