import { getMysqlDb } from "../db";
import { decryptField } from "../lib/field-crypto";
import { maskApiKey } from "../utils/maskApiKey";

export interface SystemAiProviderRow {
  id: number;
  name: string;
  provider_type: string;
  base_url: string;
  api_key: string;
  models: string | null;
  is_active: number | boolean;
  sort_order?: number;
}

export interface PublicSystemAiProvider {
  id: number;
  name: string;
  providerType: string;
  baseUrl: string;
  apiKey: string;
  models: string[] | null;
  isActive: boolean;
}

export function mapSystemAiProvider(provider: SystemAiProviderRow): PublicSystemAiProvider {
  return {
    id: provider.id,
    name: provider.name,
    providerType: provider.provider_type,
    baseUrl: provider.base_url,
    apiKey: maskApiKey(decryptField(provider.api_key) ?? ""),
    models: provider.models ? JSON.parse(provider.models) : null,
    isActive: Boolean(provider.is_active),
  };
}

export async function listActiveSystemAiProviders(): Promise<PublicSystemAiProvider[]> {
  const db = getMysqlDb();
  const rows = await db.all<SystemAiProviderRow>(`
    SELECT id, name, provider_type, base_url, api_key, models, is_active
    FROM ai_providers
    WHERE is_system = 1 AND is_active = 1
    ORDER BY sort_order, id
  `);
  return rows.map(mapSystemAiProvider);
}

/** Resolve only an enabled administrator-managed provider. With no ID, use the first configured provider. */
export async function getActiveSystemAiProvider(providerId?: number): Promise<SystemAiProviderRow | null> {
  const db = getMysqlDb();
  if (providerId !== undefined) {
    if (!Number.isInteger(providerId) || providerId <= 0) return null;
    return (await db.get<SystemAiProviderRow>(
      "SELECT * FROM ai_providers WHERE id = ? AND is_system = 1 AND is_active = 1",
      providerId,
    )) ?? null;
  }
  return (await db.get<SystemAiProviderRow>(
    "SELECT * FROM ai_providers WHERE is_system = 1 AND is_active = 1 ORDER BY sort_order, id LIMIT 1",
  )) ?? null;
}

export function systemAiProviderOverride(provider: SystemAiProviderRow): Record<string, string> {
  return {
    provider_type: provider.provider_type,
    base_url: provider.base_url || "",
    api_key: decryptField(provider.api_key) ?? "",
  };
}
