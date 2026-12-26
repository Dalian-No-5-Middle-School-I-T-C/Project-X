/**
 * LLM client helpers — thin wrappers around the Python llmclient sidecar.
 *
 * Extracted from index.ts so the analysis router can import them.
 */
import { ensureLlmClient } from "./llm-launcher";
import { addAiRunUsage, recordProviderCall, finalizeAiRun } from "../../../server/services/aiTelemetry";
import { getLlmEnv } from "./llm-env";
import { parseUsagePayload } from "./llm-usage";

export interface LlmCallTelemetry {
  runId?: number | null;
  provider?: string;
  model?: string | null;
  stage?: string | null;
  /** Each batch adds its usage to the same reservation and must fit before this deadline. */
  batch?: { deadline: number };
}

export function llmClientUrl(pathname = ""): string {
  const base = (getLlmEnv("LLMCLIENT_URL") || "http://127.0.0.1:8766").replace(/\/+$/, "");
  return `${base}${pathname.startsWith("/") ? pathname : `/${pathname}`}`;
}

export function llmClientHeaders(extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra ?? {}) };
  // 安全审计（P1）：与 Python 侧同源读取内部密钥 —— 既认 shell 环境变量，
  // 也认 llmclient/.env（config.py 的 load_dotenv 同款），避免配置后 Node 不发送鉴权。
  const internalKey = getLlmEnv("LLMCLIENT_INTERNAL_API_KEY");
  if (internalKey && !headers.Authorization) {
    headers.Authorization = `Bearer ${internalKey}`;
  }
  return headers;
}

/**
 * 转发给调用方的响应头剔除实体长度/编码头：响应体已被消费并以文本重建，
 * 原 content-length/content-encoding 与重建后的 body 不再匹配（可能截断/二次解码）。
 */
export function sanitizeForwardHeaders(headers: Headers): Headers {
  const out = new Headers();
  for (const [name, value] of headers.entries()) {
    const lower = name.toLowerCase();
    if (lower === "content-length" || lower === "content-encoding") continue;
    out.set(name, value);
  }
  return out;
}

/**
 * 发送一次 AI 请求到 Python llmclient 边车。
 * @param telemetry 可选埋点上下文：传入时在本函数内自动记录一次 ai_provider_calls
 *                  （实际模型调用层）。/health 探测不计入。埋点失败不影响业务返回。
 */
export async function fetchLlmClient(
  pathname: string,
  init?: RequestInit,
  timeoutMs = 5_000,
  telemetry?: LlmCallTelemetry
): Promise<Response> {
  // Best-effort: make sure the Python sidecar is up (auto-starts it on first need).
  const autostart = (process.env.LLMCLIENT_AUTOSTART ?? "true").toLowerCase();
  if (autostart !== "false" && autostart !== "0") {
    try {
      await ensureLlmClient();
    } catch {
      /* fall through; the fetch below will surface the connection error */
    }
  }
  if (telemetry?.batch) {
    const remainingMs = telemetry.batch.deadline - Date.now();
    if (remainingMs < 5_000) throw new DOMException("Insufficient time for another AI batch", "AbortError");
    // The Python side receives the same remaining budget and applies it to its provider client.
    timeoutMs = Math.min(timeoutMs, remainingMs - 2_000);
  }
  let requestInit = init;
  if (telemetry?.batch && pathname === "/analysis/knowledge-points" && typeof init?.body === "string") {
    const remainingSeconds = Math.floor((telemetry.batch.deadline - Date.now()) / 1000);
    if (remainingSeconds < 5) throw new DOMException("Insufficient time for another AI batch", "AbortError");
    try {
      const payload = JSON.parse(init.body) as Record<string, unknown>;
      requestInit = { ...init, body: JSON.stringify({ ...payload, providerTimeoutSeconds: Math.min(105, remainingSeconds - 2) }) };
    } catch {
      throw new Error("Invalid knowledge-point request payload");
    }
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  let success = false;
  let errorCode: string | null = null;
  let tokens: number | null = null;
  try {
    const response = await fetch(llmClientUrl(pathname), {
      ...requestInit,
      headers: llmClientHeaders(requestInit?.headers ? Object.fromEntries(new Headers(requestInit.headers).entries()) : undefined),
      signal: controller.signal
    });
    success = response.ok;
    if (!success) errorCode = `HTTP_${response.status}`;

    // 观测：成功响应中提取 usage 落库（逻辑任务层 tokens_in/tokens_out + 实际模型调用层 tokens）。
    // 需要消费一次响应体，因此重包 Response 返回，保证调用方仍可 json()/text()。
    if (telemetry && pathname !== "/health") {
      const bodyText = await response.text();
      let usage = null;
      try {
        usage = parseUsagePayload(bodyText ? JSON.parse(bodyText) : null);
      } catch {
        // 非 JSON 仍交给调用方处理。
      }
      if (usage) {
        tokens = usage.tokensIn + usage.tokensOut;
        if (telemetry.batch && telemetry.runId != null) {
          await addAiRunUsage(telemetry.runId, usage.tokensIn, usage.tokensOut);
        } else {
          await finalizeAiRun(telemetry.runId ?? null, usage);
        }
      }
      return new Response(bodyText, {
        status: response.status,
        statusText: response.statusText,
        headers: sanitizeForwardHeaders(response.headers),
      });
    }
    return response;
  } catch (err) {
    success = false;
    errorCode = err instanceof Error && err.name === "AbortError" ? "TIMEOUT" : "EXCEPTION";
    throw err;
  } finally {
    clearTimeout(timer);
    // 实际模型调用层观测：仅当显式传入 telemetry 且非健康检查。
    if (telemetry && pathname !== "/health") {
      const latency = Date.now() - startedAt;
      recordProviderCall({
        runId: telemetry.runId ?? null,
        provider: telemetry.provider ?? "llmclient",
        model: telemetry.model ?? null,
        stage: telemetry.stage ?? null,
        success,
        latencyMs: latency,
        errorCode,
        tokens
      }).catch(() => {});
    }
  }
}
