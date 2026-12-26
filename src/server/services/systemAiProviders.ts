import type { DbAdapter } from "../db/mysql";
import { getMysqlDb } from "../db";
import { decryptField } from "../lib/field-crypto";
import { maskApiKey } from "../utils/maskApiKey";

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

function parseModels(value: string | null): string[] | null {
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
    models: parseModels(row.models),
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

