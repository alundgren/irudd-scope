import { Schema } from "effect";
import { readRemoteJson } from "@irudd-scope/protocol/remote";

export const OpenRouterIdentifier = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
);

const Generation = Schema.Struct({
  data: Schema.Struct({
    id: OpenRouterIdentifier,
    model: Schema.optionalKey(OpenRouterIdentifier),
    provider_name: Schema.optionalKey(Schema.NullOr(OpenRouterIdentifier)),
    total_cost: Schema.optionalKey(
      Schema.NullOr(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0))),
    ),
  }),
});

export type OpenRouterGeneration = (typeof Generation.Type)["data"];

export const OPENROUTER_DEFAULT_BASE_URL = "https://openrouter.ai/api/v1";

/**
 * Reads OpenRouter generation metadata (`/generation?id=`) using the shared billing schema.
 */
export async function fetchOpenRouterGeneration(
  key: string,
  generationId: string,
  signal: AbortSignal,
  options: {
    readonly baseUrl?: string;
    readonly fetcher?: typeof fetch;
  } = {},
): Promise<OpenRouterGeneration | null> {
  const fetcher = options.fetcher ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  const baseUrl = (options.baseUrl ?? OPENROUTER_DEFAULT_BASE_URL).replace(/\/+$/, "");
  const response = await fetcher(`${baseUrl}/generation?id=${encodeURIComponent(generationId)}`, {
    redirect: "error",
    signal,
    headers: { Authorization: `Bearer ${key}` },
  });
  if (!response.ok) {
    await response.body?.cancel();
    return null;
  }
  // Generation metadata includes unrelated usage fields; retain only receipt fields.
  const value = Schema.decodeUnknownSync(Generation)(await readRemoteJson(response));
  if (value.data.id !== generationId)
    throw new Error("OpenRouter returned a different generation.");
  return value.data;
}
