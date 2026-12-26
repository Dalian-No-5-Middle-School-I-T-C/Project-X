import { databaseTimestamp } from "../db/timestamp";
/**
 * 系统级全局设置 API（仅管理员）
 * 挂载点: /api/system-settings
 * 表: system_settings(key TEXT PRIMARY KEY, value TEXT)
 */
import { Router } from "express";
import { authMiddleware } from "../middleware/auth";
import { requirePermissionCompat } from "../../apps/answer-card/server/middleware";
import { PERMISSIONS } from "../auth/permissions";
import { getMysqlDb, buildUpsertSQL } from "../db";
import { analysisCache } from "../services/analysisCache";
import { ANALYSIS_SETTING_KEYS, invalidateAnalysisThresholdsCache } from "../services/analysisConfig";
import { UPDATE_CHECK_ENABLED_KEY, UPDATE_CHECK_RESULT_KEY } from "../services/updateCheck";

const router = Router();

/**
 * 必须取 0/1 的开关键与它的界面叫法。
 * 校验放在后端：`system_settings.key` 是自由文本，任何键都能被 PUT 写进去，
 * 少了这一条，一个写坏的 `update_check_enabled` 会让检查逻辑把非法值当成开关状态读。
 */
const TOGGLE_SETTINGS: Array<{ key: string; label: string }> = [
  { key: "auto_unpublish_on_score_change", label: "成绩变动自动撤回" },
  { key: "update_check_enabled", label: "自动检查新版本" },
];

// GET /api/system-settings/public — 认证用户可读的全局标志（原卷相关 UI 用）
// 原卷两开关已提升为纯全局：管理员在全局设置页统一控制，所有教师遵从。
router.get(
  "/public",
  authMiddleware,
  async (_req, res) => {
    try {
      const rows = (await getMysqlDb().all(
        "SELECT `key`, value FROM system_settings WHERE `key` IN (?, ?)",
        "require_original_paper",
        "highlight_missing_paper"
      )) as Array<{ key: string; value: string }>;
      const map: Record<string, string> = {};
      for (const r of rows) map[r.key] = r.value;
      res.json({
        ok: true,
        data: {
          requireOriginalPaper: map.require_original_paper !== "0" ? 1 : 0,
          highlightMissingPaper: map.highlight_missing_paper !== "0" ? 1 : 0,
        },
      });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// GET /api/system-settings — 读取全部全局设置（管理员）
router.get(
  "/",
  requirePermissionCompat(PERMISSIONS.SYSTEM_MANAGE),
  async (req, res) => {
    try {
      const rows = (await getMysqlDb().all(
        "SELECT `key`, value FROM system_settings"
      )) as Array<{ key: string; value: string }>;
      // 更新检查的开关与结论由 /api/app/update 专用入口维护：全局设置页保存时会把整个
      // draft 回写，混进这两个页面并不渲染的键，就会把别处刚改的开关与结论按旧快照盖回去。
      const settings: Record<string, string> = { auto_unpublish_on_score_change: "0" };
      for (const r of rows) {
        if (r.key === UPDATE_CHECK_ENABLED_KEY || r.key === UPDATE_CHECK_RESULT_KEY) continue;
        settings[r.key] = r.value;
      }
      // 免登录单机模式没有登录身份；清退学生背景需要管理员本人，前端据此隐藏入口。
      res.json({ ok: true, data: settings, authenticated: Boolean(req.user?.id) });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

// PUT /api/system-settings — 批量更新全局设置（管理员）
// body: { settings: Record<string, string> } 或 { key, value }
router.put(
  "/",
  requirePermissionCompat(PERMISSIONS.SYSTEM_MANAGE),
  async (req, res) => {
    try {
      const body = req.body ?? {};
      const updates: Record<string, string> = body.settings ?? {};
      if (typeof body.key === "string" && body.value !== undefined) {
        updates[body.key] = String(body.value);
      }
      const entries = Object.entries(updates);
      if (entries.length === 0) {
        return res.status(400).json({ ok: false, error: "无有效更新项" });
      }

      const invalidToggle = TOGGLE_SETTINGS.find((item) =>
        entries.some(([key, value]) => key === item.key && value !== "0" && value !== "1")
      );
      if (invalidToggle) {
        return res.status(400).json({ ok: false, message: `${invalidToggle.label}设置必须为 0 或 1` });
      }

      const db = getMysqlDb();
      const upsertSQL = buildUpsertSQL(
        db.dialect,
        "system_settings",
        ["key", "value", "updated_at"],
        ["key"],
        ["value", "updated_at"]
      );
      await db.transaction(async (tx) => {
        for (const [key, value] of entries) {
          await tx.run(upsertSQL, key, String(value), databaseTimestamp());
        }
      });
      if (Object.values(ANALYSIS_SETTING_KEYS).some(key => Object.hasOwn(updates, key))) {
        invalidateAnalysisThresholdsCache();
        analysisCache.clear();
      }

      res.json({ ok: true, message: `已更新 ${entries.length} 项全局设置` });
    } catch (err: any) {
      res.status(500).json({ ok: false, error: err.message });
    }
  }
);

export default router;
