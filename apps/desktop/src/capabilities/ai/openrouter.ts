import { app } from "electron";
import { fetchOpenRouterGeneration, OPENROUTER_DEFAULT_BASE_URL } from "../../voice/openrouter.ts";

const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const MAX_ERROR_BYTES = 4096;

export type OpenRouterToolDefinition = {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
};

export type OpenRouterToolCall = {
  readonly id: string;
  readonly name: string;
  readonly argumentsText: string;
};

export type OpenRouterMessage =
  | { readonly role: "system" | "user"; readonly content: string }
  | {
      readonly role: "assistant";
      readonly content: string | null;
      readonly tool_calls?: readonly {
        readonly id: string;
        readonly type: "function";
        readonly function: { readonly name: string; readonly arguments: string };
      }[];
    }
  | { readonly role: "tool"; readonly tool_call_id: string; readonly content: string };

export type OpenRouterStepRequest = {
  readonly apiKey: string;
  readonly model: string;
  readonly messages: readonly OpenRouterMessage[];
  readonly tools?: readonly OpenRouterToolDefinition[];
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly signal: AbortSignal;
  readonly onDelta?: (text: string) => void;
};

export type OpenRouterStepResponse = {
  readonly generationId: string | null;
  readonly text: string;
  readonly toolCalls: readonly OpenRouterToolCall[];
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly costUsd: number | null;
  readonly finishReason: string | null;
};

export type OpenRouterAiClientOptions = {
  readonly baseUrl?: string;
  readonly fetcher?: typeof fetch;
};

/**
 * Resolves the OpenRouter base URL. Only allows a loopback override via
 * `SCOPE_TEST_OPENROUTER_BASE_URL` when running unpackaged for automated tests.
 */
export function resolveOpenRouterBaseUrl(explicitBaseUrl?: string): string {
  if (explicitBaseUrl) return explicitBaseUrl.replace(/\/+$/, "");
  const envOverride = process.env.SCOPE_TEST_OPENROUTER_BASE_URL;
  if (envOverride && !app?.isPackaged) {
    try {
      const parsed = new URL(envOverride);
      if (
        parsed.protocol === "http:" &&
        (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost")
      ) {
        return parsed.href.replace(/\/+$/, "");
      }
    } catch {
      // Ignore invalid test URL and fall back to production OpenRouter.
    }
  }
  return OPENROUTER_DEFAULT_BASE_URL;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (total < maxBytes) {
        const take = Math.min(value.byteLength, maxBytes - total);
        chunks.push(Buffer.from(value.buffer, value.byteOffset, take));
        total += take;
      }
      if (total >= maxBytes) break;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractApiErrorMessage(status: number, bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as {
      error?: { message?: unknown } | string;
    };
    const msg =
      typeof parsed.error === "string"
        ? parsed.error
        : typeof parsed.error?.message === "string"
          ? parsed.error.message
          : null;
    if (msg && msg.trim().length > 0) {
      return `OpenRouter returned HTTP ${status}: ${msg.trim().slice(0, 300)}`;
    }
  } catch {
    // Non-JSON error body.
  }
  return `OpenRouter returned HTTP ${status}. No retry was made.`;
}

type MutableToolCall = {
  id: string;
  name: string;
  argumentsText: string;
};

function parseJsonCompletion(
  payload: Record<string, unknown>,
  headerGenId: string | null,
  onDelta?: (text: string) => void,
): Omit<OpenRouterStepResponse, "costUsd"> & { rawCost: number | null } {
  if (payload.error) {
    const errRec = payload.error as { message?: unknown } | string;
    const msg =
      typeof errRec === "string"
        ? errRec
        : typeof errRec?.message === "string"
          ? errRec.message
          : "OpenRouter returned an error response.";
    throw new Error(msg.slice(0, 300));
  }
  const generationId =
    typeof payload.id === "string" && payload.id.trim().length > 0
      ? payload.id.trim()
      : headerGenId;
  const choices = Array.isArray(payload.choices) ? payload.choices : [];
  const first = (choices[0] ?? {}) as Record<string, unknown>;
  const message = (first.message ?? {}) as Record<string, unknown>;
  const text = typeof message.content === "string" ? message.content : "";
  if (text && onDelta) onDelta(text);

  const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const toolCalls: OpenRouterToolCall[] = [];
  for (let i = 0; i < rawToolCalls.length; i++) {
    const tc = rawToolCalls[i] as Record<string, unknown> | null;
    if (!tc || typeof tc !== "object") continue;
    const fn = (tc.function ?? {}) as Record<string, unknown>;
    const name = typeof fn.name === "string" ? fn.name : "";
    if (!name) continue;
    toolCalls.push({
      id: typeof tc.id === "string" && tc.id.length > 0 ? tc.id : `call_${i}`,
      name,
      argumentsText: typeof fn.arguments === "string" ? fn.arguments : "{}",
    });
  }

  const usage = (payload.usage ?? {}) as Record<string, unknown>;
  const promptTokens = finiteNonNegative(usage.prompt_tokens) ?? 0;
  const completionTokens = finiteNonNegative(usage.completion_tokens) ?? 0;
  const totalTokens = finiteNonNegative(usage.total_tokens) ?? promptTokens + completionTokens;
  const rawCost = finiteNonNegative(usage.cost);
  const finishReason = typeof first.finish_reason === "string" ? first.finish_reason : null;

  return {
    generationId,
    text,
    toolCalls,
    promptTokens,
    completionTokens,
    totalTokens,
    rawCost,
    finishReason,
  };
}

export function createOpenRouterAiClient(options: OpenRouterAiClientOptions = {}) {
  const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));

  return {
    async streamStep(request: OpenRouterStepRequest): Promise<OpenRouterStepResponse> {
      const baseUrl = resolveOpenRouterBaseUrl(options.baseUrl);
      const body: Record<string, unknown> = {
        model: request.model,
        messages: request.messages,
        stream: true,
        stream_options: { include_usage: true },
        usage: { include: true },
      };
      if (request.tools && request.tools.length > 0) {
        body.tools = request.tools;
      }
      if (request.temperature !== undefined) {
        body.temperature = request.temperature;
      }
      if (request.maxTokens !== undefined) {
        body.max_tokens = request.maxTokens;
      }

      const response = await fetcher(`${baseUrl}/chat/completions`, {
        method: "POST",
        redirect: "error",
        signal: request.signal,
        headers: {
          Authorization: `Bearer ${request.apiKey}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream, application/json",
        },
        body: JSON.stringify(body),
      });

      const headerGenIdRaw = response.headers.get("x-generation-id");
      const headerGenId =
        headerGenIdRaw && headerGenIdRaw.trim().length > 0 ? headerGenIdRaw.trim() : null;

      if (!response.ok) {
        const errorBody = await readBoundedText(response, MAX_ERROR_BYTES);
        throw new Error(extractApiErrorMessage(response.status, errorBody));
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      let parsed: Omit<OpenRouterStepResponse, "costUsd"> & { rawCost: number | null };

      if (contentType.includes("application/json")) {
        const rawText = await readBoundedText(response, MAX_STREAM_BYTES);
        const json = JSON.parse(rawText) as Record<string, unknown>;
        parsed = parseJsonCompletion(json, headerGenId, request.onDelta);
      } else {
        const reader = response.body?.getReader();
        if (!reader) {
          throw new Error("OpenRouter returned an empty response stream.");
        }
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        let totalBytes = 0;
        let generationId: string | null = headerGenId;
        let text = "";
        let promptTokens = 0;
        let completionTokens = 0;
        let totalTokens = 0;
        let rawCost: number | null = null;
        let finishReason: string | null = null;
        const toolCallMap = new Map<number, MutableToolCall>();

        const handleSseLine = (line: string) => {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith(":")) return;
          if (!trimmed.startsWith("data:")) return;
          const dataStr = trimmed.slice("data:".length).trim();
          if (!dataStr || dataStr === "[DONE]") return;
          const chunk = JSON.parse(dataStr) as Record<string, unknown>;
          if (chunk.error) {
            const errRec = chunk.error as { message?: unknown } | string;
            const msg =
              typeof errRec === "string"
                ? errRec
                : typeof errRec?.message === "string"
                  ? errRec.message
                  : "OpenRouter stream returned an error.";
            throw new Error(msg.slice(0, 300));
          }
          if (typeof chunk.id === "string" && chunk.id.trim().length > 0) {
            generationId = chunk.id.trim();
          }
          if (chunk.usage && typeof chunk.usage === "object") {
            const usage = chunk.usage as Record<string, unknown>;
            const pt = finiteNonNegative(usage.prompt_tokens);
            const ct = finiteNonNegative(usage.completion_tokens);
            const tt = finiteNonNegative(usage.total_tokens);
            const cost = finiteNonNegative(usage.cost);
            if (pt !== null) promptTokens = pt;
            if (ct !== null) completionTokens = ct;
            if (tt !== null) totalTokens = tt;
            if (cost !== null) rawCost = cost;
          }
          const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
          const first = choices[0] as Record<string, unknown> | undefined;
          if (!first) return;
          if (typeof first.finish_reason === "string") {
            finishReason = first.finish_reason;
          }
          const delta = first.delta as Record<string, unknown> | undefined;
          if (!delta || typeof delta !== "object") return;
          if (typeof delta.content === "string" && delta.content.length > 0) {
            text += delta.content;
            request.onDelta?.(delta.content);
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const rawTc of delta.tool_calls) {
              if (!rawTc || typeof rawTc !== "object") continue;
              const tc = rawTc as Record<string, unknown>;
              const index = typeof tc.index === "number" ? tc.index : toolCallMap.size;
              let acc = toolCallMap.get(index);
              if (!acc) {
                acc = { id: `call_${index}`, name: "", argumentsText: "" };
                toolCallMap.set(index, acc);
              }
              if (typeof tc.id === "string" && tc.id.length > 0) acc.id = tc.id;
              const fn = tc.function as Record<string, unknown> | undefined;
              if (fn && typeof fn === "object") {
                if (typeof fn.name === "string" && fn.name.length > 0) acc.name += fn.name;
                if (typeof fn.arguments === "string") acc.argumentsText += fn.arguments;
              }
            }
          }
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            totalBytes += value.byteLength;
            if (totalBytes > MAX_STREAM_BYTES) {
              throw new Error("OpenRouter stream exceeded the transfer limit.");
            }
            buffer += decoder.decode(value, { stream: true });
            let nlIndex = buffer.indexOf("\n");
            while (nlIndex !== -1) {
              const line = buffer.slice(0, nlIndex);
              buffer = buffer.slice(nlIndex + 1);
              handleSseLine(line);
              nlIndex = buffer.indexOf("\n");
            }
          }
          buffer += decoder.decode();
          if (buffer.trim().length > 0) {
            for (const line of buffer.split(/\r?\n/)) {
              handleSseLine(line);
            }
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }

        const toolCalls: OpenRouterToolCall[] = [...toolCallMap.entries()]
          .sort((a, b) => a[0] - b[0])
          .map(([, tc]) => ({
            id: tc.id,
            name: tc.name,
            argumentsText: tc.argumentsText || "{}",
          }))
          .filter((tc) => tc.name.length > 0);

        parsed = {
          generationId,
          text,
          toolCalls,
          promptTokens,
          completionTokens,
          totalTokens: totalTokens || promptTokens + completionTokens,
          rawCost,
          finishReason,
        };
      }

      let costUsd: number | null = parsed.rawCost;
      if (costUsd === null && parsed.generationId) {
        const generation = await fetchOpenRouterGeneration(
          request.apiKey,
          parsed.generationId,
          request.signal,
          { baseUrl, fetcher },
        );
        costUsd = finiteNonNegative(generation?.total_cost);
      }

      return {
        generationId: parsed.generationId,
        text: parsed.text,
        toolCalls: parsed.toolCalls,
        promptTokens: parsed.promptTokens,
        completionTokens: parsed.completionTokens,
        totalTokens: parsed.totalTokens,
        costUsd,
        finishReason: parsed.finishReason,
      };
    },
  };
}

export type OpenRouterAiClient = ReturnType<typeof createOpenRouterAiClient>;
