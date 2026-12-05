/**
 * 版本更新检查接口（Issue #321）。
 *
 * 挂载点：/api/app/update
 *
 * 访问门：
 *  - 管理员始终可用（管理控制台）。
 *  - 扫描端本机内嵌服务（`PROJECTX_ENABLE_SCANNER=1`）里，已登录的教师也可用：
 *    扫描端需要登录，普通操作账号是教师而不是管理员；这块卡片就挂在「扫描设置」里，
 *    按管理员权限拦会把开关和「立即检查」变成永远点不动的摆设。内嵌服务只监听
 *    127.0.0.1（electron/main.cjs 启动的本机服务），不存在把入口暴露到网络的路径。
 *  - 学生账号一律拒绝。
 *  - 未登录沿用兼容口径：未强制鉴权时放行（单机设计器/测试环境）。
 *
 * 返回内容只有版本号、发布时刻、发布页链接和失败原因，不含路径、主机与任何个人信息。
 */
import { Router, type NextFunction, type Request, type Response } from "express";
import { PERMISSIONS, ROLE_NAMES, roleHasPermission } from "../auth/permissions";
import { requirePermissionCompat } from "../../apps/answer-card/server/middleware";
import { getUpdateCheckView, runUpdateCheck, setUpdateCheckEnabled } from "../services/updateCheck";

const router = Router();

/** 本进程是否是扫描端内嵌服务；每次请求实时读取，避免模块加载时快照。 */
function scannerMode(): boolean {
  const value = process.env.PROJECTX_ENABLE_SCANNER;
  return value === "1" || value === "true";
}

/**
 * 更新检查的统一访问门：管理员、扫描端登录教师、未强制鉴权时的匿名调用。
 * 与 `requirePermissionCompat(SYSTEM_MANAGE)` 的区别只在多放行扫描端教师这一种身份，
 * 其余拒绝路径（401/403）保持一致。
 */
function requireUpdateCheckAccess(req: Request, res: Response, next: NextFunction): void {
  if (!req.user) {
    // 复用兼容版的匿名口径：它读取的是可被测试/运行期切换的同一份 authEnforced。
    requirePermissionCompat(PERMISSIONS.SYSTEM_MANAGE)(req, res, next);
    return;
  }
  if (roleHasPermission(req.user.role_id, PERMISSIONS.SYSTEM_MANAGE)) {
    next();
    return;
  }
  if (scannerMode() && req.user.role_name === ROLE_NAMES.TEACHER) {
    next();
    return;
  }
  res.status(403).json({ message: "权限不足：当前账号没有执行此操作的权限。" });
}

// GET /api/app/update/status — 当前检查结论与开关状态（不触发联网）
// 本机版本与依据属于部署信息，学生账号不该从这里读到；但扫描端的普通操作账号是教师，
// 因此扫描端本机服务额外放行已登录教师（见 requireUpdateCheckAccess）。
router.get("/status", requireUpdateCheckAccess, async (_req, res) => {
  try {
    const view = await getUpdateCheckView();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...view });
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message ?? "读取更新状态失败" });
  }
});

// POST /api/app/update/check — 手动触发一次检查
// 只接受「现在查一次」这个意图，不接受目标地址；60 秒内的重复点击回 429 并给出等待秒数。
router.post("/check", requireUpdateCheckAccess, async (_req, res) => {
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

// PUT /api/app/update/enabled — 写入自动检查开关
// 更新检查自有的两个键由本路由维护：全局设置页保存时会把整份草稿回写，
// 不再让更新检查的开关与结论混进通用编辑入口。
router.put("/enabled", requireUpdateCheckAccess, async (req, res) => {
  const enabled = req.body?.enabled;
  if (enabled !== true && enabled !== false) {
    res.status(400).json({ ok: false, error: "enabled 必须是布尔值" });
    return;
  }
  try {
    await setUpdateCheckEnabled(enabled);
    const view = await getUpdateCheckView();
    res.setHeader("Cache-Control", "no-store");
    res.json({ ok: true, ...view });
  } catch (error: any) {
    res.status(500).json({ ok: false, error: error?.message ?? "保存自动检查开关失败" });
  }
});

export default router;
