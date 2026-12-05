/**
 * 版本更新检查接口（Issue #321）。
 *
 * 挂载点：/api/app/update
 *
 * 为什么单开一条而不是放进 /api/admin/console：扫描端是免登录单机跑的，
 * 控制台那套 `requirePermission` 在没有登录身份时直接 401，扫描端读不到自己该不该升级。
 * 这里两条端点都用 `requirePermissionCompat(SYSTEM_MANAGE)`：有登录身份时按权限判，
 * 没有登录身份且未强制鉴权时放行——与 `/api/system-settings` 的读写同一口径。
 *
 * 返回内容只有版本号、发布时刻、发布页链接和失败原因，不含路径、主机与任何个人信息。
 */
import { Router } from "express";
import { PERMISSIONS } from "../auth/permissions";
import { requirePermissionCompat } from "../../apps/answer-card/server/middleware";
import { getUpdateCheckView, runUpdateCheck } from "../services/updateCheck";

const router = Router();

// GET /api/app/update/status — 当前检查结论与开关状态（不触发联网）
// 用 requirePermissionCompat(SYSTEM_MANAGE) 而不是裸 authMiddleware：本机版本与依据属于部署信息，
// 同等内容的 /api/admin/console/build 就是只给管理员的，学生账号不该从这里读到。
// compat 版在免登录单机模式（扫描端）下依旧放行，所以扫描端不受影响。
router.get("/status", requirePermissionCompat(PERMISSIONS.SYSTEM_MANAGE), async (_req, res) => {
  try {
    const view = await getUpdateCheckView();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...view });
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message ?? "读取更新状态失败" });
  }
});

// POST /api/app/update/check — 管理员手动触发一次检查
// 只接受「现在查一次」这个意图，不接受目标地址；60 秒内的重复点击回 429 并给出等待秒数。
router.post("/check", requirePermissionCompat(PERMISSIONS.SYSTEM_MANAGE), async (_req, res) => {
  try {
    const result = await runUpdateCheck();
    if (result.throttled) {
      res.status(429).json({
        ok: false,
        throttled: true,
        retryAfterSeconds: result.retryAfterSeconds,
        message: "刚刚已经检查过，请稍后再试",
        status: result.status,
      });
      return;
    }
    const view = await getUpdateCheckView();
    res.setHeader("Cache-Control", "no-store");
    // 结论落库失败时 service 仍把本次结果返回：这里用返回的 status 覆盖读库快照，
    // 否则 checkedNow=true 却展示上一次（或「尚未检查」）的旧结论。
    res.json({ ok: true, ...view, status: result.status, checkedNow: true });
  } catch (error: any) {
    res.status(502).json({ ok: false, error: error?.message ?? "检查新版本失败" });
  }
});

export default router;
