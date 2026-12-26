import express from "express";
import type { Request, Response } from "express";
import { authMiddleware, requirePermission } from "../middleware/auth";
import { PERMISSIONS } from "../auth/permissions";
import { getMysqlDb } from "../db";
import { isMaskedApiKey } from "../utils/maskApiKey";
import { encryptField } from "../lib/field-crypto";
import { getAiAnalysisStatus } from "../services/aiAnalysisStatus";
import {
  listSystemAiProviders,
  toSystemAiProviderConfig,
} from "../services/systemAiProviders";

const router = express.Router();

router.use(authMiddleware);

const requireSystemManage = requirePermission(PERMISSIONS.SYSTEM_MANAGE);

router.get("/status", async (_req, res, next) => {
  try {
    res.json(await getAiAnalysisStatus());
  } catch (error) { next(error); }
});

// 管理员在全局设置中维护系统级服务商；此接口保留停用项，便于管理员恢复或编辑。
router.get("/system", requireSystemManage, async (_req, res) => {
  const providers = await listSystemAiProviders(undefined, { activeOnly: false });
  res.json(providers.map(toSystemAiProviderConfig));
});

router.post("/system", requireSystemManage, async (req, res) => {
  const { name, providerType, baseUrl, apiKey, models } = req.body ?? {};
  const needsBaseUrl = providerType !== "gemini";
  if (!name || !providerType || !apiKey || (needsBaseUrl && !baseUrl)) {
    res.status(400).json({
      message: needsBaseUrl
        ? "缺少必要参数: name, providerType, baseUrl, apiKey"
        : "缺少必要参数: name, providerType, apiKey (Gemini 无需 Base URL)",
    });
    return;
  }
  const normalizedUrl = needsBaseUrl ? normalizeBaseUrl(String(baseUrl), providerType) : "";
  const db = getMysqlDb();
  const result = await db.run(
    `INSERT INTO ai_providers (user_id, name, provider_type, base_url, api_key, models, is_system)
     VALUES (?, ?, ?, ?, ?, ?, 1)`,
    req.user!.id,
    String(name).trim(),
    providerType,
    normalizedUrl,
    encryptField(String(apiKey)),
    models ? JSON.stringify(models) : null,
  );
  res.status(201).json({ id: result.lastInsertRowid, baseUrl: normalizedUrl });
});

router.put("/system/:id", requireSystemManage, async (req, res) => {
  const { name, providerType, baseUrl, apiKey, models, isActive } = req.body ?? {};
  const db = getMysqlDb();
  const provider = await db.get(
    "SELECT * FROM ai_providers WHERE id = ? AND is_system = 1",
    Number(req.params.id),
  ) as { provider_type: string; api_key: string } | undefined;
  if (!provider) {
    res.status(404).json({ message: "系统服务商不存在" });
    return;
  }

  const effectiveType = providerType ?? provider.provider_type;
  const normalizedUrl = baseUrl
    ? normalizeBaseUrl(String(baseUrl), effectiveType)
    : null;
  const effectiveApiKey = apiKey && !isMaskedApiKey(String(apiKey))
    ? encryptField(String(apiKey))
    : null;

  await db.run(
    `UPDATE ai_providers SET
       name = COALESCE(?, name),
       provider_type = COALESCE(?, provider_type),
       base_url = COALESCE(?, base_url),
       api_key = COALESCE(?, api_key),
       models = COALESCE(?, models),
       is_active = COALESCE(?, is_active),
       updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND is_system = 1`,
    name ?? null,
    providerType ?? null,
    normalizedUrl,
    effectiveApiKey,
    models ? JSON.stringify(models) : null,
    isActive !== undefined ? (isActive ? 1 : 0) : null,
    Number(req.params.id),
  );
  res.json({ ok: true, baseUrl: normalizedUrl });
});

router.delete("/system/:id", requireSystemManage, async (req, res) => {
  const result = await getMysqlDb().run(
    "DELETE FROM ai_providers WHERE id = ? AND is_system = 1",
    Number(req.params.id),
  );
  if (result.changes === 0) {
    res.status(404).json({ message: "系统服务商不存在" });
    return;
  }
  res.json({ ok: true });
});

// 所有账号只读取管理员启用的系统服务商，不再允许创建或修改个人服务商。
router.get("/", async (_req: Request, res: Response) => {
  const providers = await listSystemAiProviders();
  res.json(providers.map(toSystemAiProviderConfig));
});

router.post("/", (_req: Request, res: Response) => {
  res.status(403).json({ message: "AI 服务商由管理员在全局设置中统一维护" });
});

router.put("/:id", (_req: Request, res: Response) => {
  res.status(403).json({ message: "AI 服务商由管理员在全局设置中统一维护" });
});

router.delete("/:id", (_req: Request, res: Response) => {
  res.status(403).json({ message: "AI 服务商由管理员在全局设置中统一维护" });
});

function normalizeBaseUrl(url: string, providerType: string): string {
  if (!url) return url;
  let normalized = url.trim().replace(/\/+$/, "");
  if (providerType === "gemini") return normalized;
  if (!normalized.endsWith("/v1") && !normalized.includes("/openai/deployments")) {
    normalized += "/v1";
  }
  return normalized;
}

export default router;
