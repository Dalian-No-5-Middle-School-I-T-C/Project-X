/**
 * 版本更新检查接口（Issue #321）。
 *
 * 挂载点：/api/app/update
 *
 * 为什么单开一条而不是放进 /api/admin/console：扫描端是免登录单机跑的，
 * 控制台那套 `requirePermission` 在没有登录身份时直接 401，扫描端读不到自己该不该升级。
 * 这里的读取口用 `authMiddleware`（与 `/api/system-settings/public` 同一口径：
 * 强制鉴权时必须有令牌，未强制时放行），触发检查仍然只给管理员。
 *
 * 返回内容只有版本号、发布时刻、发布页链接和失败原因，不含路径、主机与任何个人信息。
 */
import { Router } from "express";
import { authMiddleware } from "../middleware/auth";
import { PERMISSIONS } from "../auth/permissions";
import { requirePermissionCompat } from "../../apps/answer-card/server/middleware";
import { getUpdateCheckView, runUpdateCheck } from "../services/updateCheck";

const router = Router();

// GET /api/app/update/status — 当前检查结论与开关状态（不触发联网）
router.get("/status", authMiddleware, async (_req, res) => {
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
    res.json({ ok: true, ...view, checkedNow: true });
  } catch (error: any) {
    res.status(502).json({ ok: false, error: error?.message ?? "检查新版本失败" });
  }
});

export default router;
