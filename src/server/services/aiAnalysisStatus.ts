import type { AiAnalysisStatus } from "../../shared/types";
import { fetchLlmClient } from "../../apps/answer-card/server/llm-client";
import { listSystemAiProviders, toSystemAiProviderConfig } from "./systemAiProviders";

/** Shared authenticated status for teachers and students, without grade-data permissions. */
export async function getAiAnalysisStatus(): Promise<AiAnalysisStatus> {
  const providers = (await listSystemAiProviders()).map(toSystemAiProviderConfig);
  try {
    const response = await fetchLlmClient("/health", { method: "GET" }, 2_500);
    if (!response.ok) {
      return { available: false, reason: `AI 服务返回 ${response.status}`, defaultModel: null, models: [], providers };
    }
    const health = await response.json() as {
      dbExists?: boolean;
      internalAuthConfigured?: boolean;
      defaultModel?: string;
      models?: AiAnalysisStatus["models"];
    };
    const models = health.models ?? [];
    const reason = !health.dbExists
      ? "AI 服务尚未连接项目数据库"
      : health.internalAuthConfigured === false
        ? "AI 服务内部鉴权尚未配置，请联系管理员"
        : !models.some(model => model.available) && providers.length === 0
          ? "暂无可用 AI 服务，请联系管理员在全局设置中配置"
          : undefined;
    return { available: !reason, reason, defaultModel: health.defaultModel ?? null, models, providers };
  } catch {
    return { available: false, reason: "暂时无法连接 AI 服务", defaultModel: null, models: [], providers };
  }
}
