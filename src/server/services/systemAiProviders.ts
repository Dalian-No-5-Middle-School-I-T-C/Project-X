import type { DbAdapter } from "../db/mysql";
import { getMysqlDb } from "../db";
import { decryptField } from "../lib/field-crypto";
import { maskApiKey } from "../utils/maskApiKey";
import { ApiError } from "../api-error";

export type SystemAiProviderRow = {
  id: number;
  name: string;
  provider_type: string;
  base_url: string | null;
  api_key: string;
  models: string | null;
  is_active: number | boolean;
  sort_order?: number | null;
};

export type SystemAiProviderConfig = {
  id: number;
  name: string;
  providerType: string;
  baseUrl: string;
  apiKey: string;
  models: string[] | null;
  isActive: boolean;
};

export type SystemAiProviderOverride = {
  provider_type: string;
  base_url: string;
  api_key: string;
};

export function parseSystemAiProviderModels(value: string | null): string[] | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const models = parsed.flatMap((item: unknown) => {
      const model = typeof item === "string" ? item : (
        item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"
          ? (item as { id: string }).id
          : ""
      );
      const normalized = model.trim();
      return normalized ? [normalized] : [];
    });
    return models.length > 0 ? models : null;
  } catch {
    // A malformed model list must not make the provider status endpoint fail.
    return null;
  }
}

export function toSystemAiProviderConfig(row: SystemAiProviderRow): SystemAiProviderConfig {
  return {
    id: Number(row.id),
    name: row.name,
    providerType: row.provider_type,
    baseUrl: row.base_url ?? "",
    apiKey: maskApiKey(decryptField(row.api_key) ?? ""),
    models: parseSystemAiProviderModels(row.models),
    isActive: Boolean(row.is_active),
  };
}

export function toSystemAiProviderOverride(row: SystemAiProviderRow): SystemAiProviderOverride {
  return {
    provider_type: row.provider_type,
    base_url: row.base_url ?? "",
    api_key: decryptField(row.api_key) ?? "",
  };
}

export async function listSystemAiProviders(
  db: DbAdapter = getMysqlDb(),
  { activeOnly = true }: { activeOnly?: boolean } = {},
): Promise<SystemAiProviderRow[]> {
  const activeClause = activeOnly ? " AND is_active = 1" : "";
  return db.all<SystemAiProviderRow>(
    `SELECT id, name, provider_type, base_url, api_key, models, is_active, sort_order
       FROM ai_providers
      WHERE is_system = 1${activeClause}
      ORDER BY sort_order, id`,
  );
}

export async function getSystemAiProvider(
  providerId?: number,
  db: DbAdapter = getMysqlDb(),
): Promise<SystemAiProviderRow | null> {
  if (providerId !== undefined) {
    if (!Number.isInteger(providerId) || providerId <= 0) return null;
    return (await db.get<SystemAiProviderRow>(
      `SELECT id, name, provider_type, base_url, api_key, models, is_active, sort_order
         FROM ai_providers
        WHERE id = ? AND is_system = 1 AND is_active = 1`,
      providerId,
    )) ?? null;
  }
  return (await listSystemAiProviders(db))[0] ?? null;
}

export class AiProviderSelectionError extends Error {
  readonly status = 409;
  readonly code = ApiError.INVALID_VALUE;
}

/** Resolve credentials and model together, before reserving quota or creating a job. */
export async function resolveAnalysisProvider(
  input: { providerId?: unknown; model?: unknown } | null | undefined,
  db: DbAdapter = getMysqlDb(),
): Promise<{ model?: string; providerOverride?: SystemAiProviderOverride }> {
  const requestedModel = typeof input?.model === "string" ? input.model.trim() : "";
  const hasSelection = input != null && Object.prototype.hasOwnProperty.call(input, "providerId");
  const rawId = input?.providerId;
  const providerId = hasSelection && (typeof rawId === "number" || (typeof rawId === "string" && rawId.trim()))
    ? Number(rawId)
    : undefined;
  if (hasSelection && (providerId === undefined || !Number.isSafeInteger(providerId) || providerId < 0)) {
    throw new AiProviderSelectionError("AI 服务商无效，请重新选择");
  }
  // Zero explicitly selects the built-in sidecar and must never use system credentials.
  if (providerId === 0) return { model: requestedModel || undefined };
  const provider = await getSystemAiProvider(providerId, db);
  if (!provider) {
    if (hasSelection) throw new AiProviderSelectionError("AI 服务商不存在或已停用，请重新选择");
    return { model: requestedModel || undefined };
  }
  const model = requestedModel || parseSystemAiProviderModels(provider.models)?.[0];
  if (!model) {
    throw new AiProviderSelectionError("该 AI 服务商未配置模型，请输入模型名称或联系管理员配置");
  }
  return { model, providerOverride: toSystemAiProviderOverride(provider) };
}

