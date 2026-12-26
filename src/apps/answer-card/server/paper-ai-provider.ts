import type { DbAdapter } from "../../../server/db/mysql";
import { isVisionProvider } from "./llm-capabilities";
import { llmClientHeaders, llmClientUrl } from "./llm-client";
import { listSystemAiProviders, parseSystemAiProviderModels, toSystemAiProviderOverride } from "../../../server/services/systemAiProviders";

export async function getKnowledgePointProvider(
  db: DbAdapter,
  _userId?: number,
  { visionOnly = false }: { visionOnly?: boolean } = {},
): Promise<{
  providerId: number;
  providerType: string;
  supportsVision: boolean;
  model: string;
  providerOverride?: Record<string, string>;
} | null> {
  const providers = await listSystemAiProviders(db);

  for (const provider of providers) {
    const model = parseSystemAiProviderModels(provider.models)?.[0];
    if (!model) continue;
    // The sidecar treats an empty key as a request to use its built-in account.
    const providerOverride = toSystemAiProviderOverride(provider);
    if (!providerOverride.api_key.trim()) continue;
    return {
      providerId: provider.id,
      providerType: provider.provider_type,
      // Administrator-configured models are trusted for image input, including custom model IDs.
      supportsVision: true,
      model,
      providerOverride,
    };
  }

  let status: {
    internalAuthConfigured?: boolean;
    defaultModel?: string;
    models?: Array<{ id: string; provider: string; available: boolean; vision?: boolean }>;
  };
  try {
    const response = await fetch(llmClientUrl("/health"), {
      headers: llmClientHeaders(),
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return null;
    status = await response.json();
  } catch {
    return null;
  }
  if (status.internalAuthConfigured === false) return null;
  const available = status.models?.filter(item => item.available &&
    (!visionOnly || (item.vision ?? isVisionProvider(item.provider, item.id))));
  const model = available?.find(item => item.id === status.defaultModel) ?? available?.[0];
  return model ? {
    providerId: 0,
    providerType: model.provider,
    supportsVision: model.vision ?? isVisionProvider(model.provider, model.id),
    model: model.id,
  } : null;
}
