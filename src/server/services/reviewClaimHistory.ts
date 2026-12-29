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

// 选题页和实际领卷共用。只在当前题块、当前请求内按需读取一次改派配置和教师名单；
// 领卷事务在 MariaDB 下已对 block_grading_config 锁定读时可直接传入 preloadedConfig。
export function createReviewHistoryCheck(
  examId: number,
  blockId: string,
  teacherId: number,
  db: DbAdapter,
  preloadedConfig?: Awaited<ReturnType<typeof getBlockConfig>>,
) {
  let config: Awaited<ReturnType<typeof getBlockConfig>> | undefined = preloadedConfig;
  let assigned: Array<{ teacher_id: number }> | undefined;
  return async (row: PoolReviewHistory): Promise<boolean> => {
    const votes = parseBreakdownHistory(row.score_breakdown);
    const alreadyVoted = votes.some(vote => vote?.reviewerId === teacherId);
    const isDisputed = row.status === "disputed";
    // 仲裁人只处理已争议的卷（走仲裁接口），任何状态都不经领卷池领初评卷；
    // 已指定仲裁人的争议卷同样不放行普通教师追加定分——提交事务会复核同一口径。
    config ??= await getBlockConfig(examId, blockId, "answer", 0, db);
    if (config.arbitratorId != null) {
      if (teacherId === config.arbitratorId) return false;
      if (isDisputed) return false;
    }
    if (!alreadyVoted) {
      // 未评过的人领争议卷追加复评：仅无仲裁人且开启自动改派时成立，且不能超过复评轮次上限。
      if (isDisputed) {
        return config.arbitratorId == null && Number(config.autoReassignNoArb) === 1
          && votes.length < config.reviewMode + 2;
      }
      return true;
    }
    if (!isDisputed || votes[0]?.reviewerId !== teacherId) return false;
    if (!config.autoReassignNoArb || config.arbitratorId != null || votes.length >= config.reviewMode + 2) return false;
    assigned ??= await db.all<{ teacher_id: number }>(
      "SELECT teacher_id FROM review_assignments WHERE exam_id=? AND block_id=?", examId, blockId
    );
    const reviewers = new Set(votes.map(vote => vote?.reviewerId));
    return assigned.some(row => row.teacher_id === teacherId) && assigned.every(row => reviewers.has(row.teacher_id));
  };
}
