import { decode } from "@irudd-scope/protocol";
import {
  MAX_VOICE_AUDIO_BYTES,
  VOICE_MODEL,
  VOICE,
  VOICE_SOLO_INSTRUCTIONS,
  type VoiceRequest,
} from "@irudd-scope/protocol/voice";
import { fetchOpenRouterGeneration, OpenRouterIdentifier } from "../openrouter.ts";
import { speechWav } from "./audio.ts";

export function voiceProvider(fetcher: typeof fetch = (...args) => fetch(...args)) {
  return {
    async generate(
      key: string,
      request: VoiceRequest,
      signal: AbortSignal,
      received: (id: string | null) => Promise<void>,
    ) {
      const response = await fetcher("https://openrouter.ai/api/v1/audio/speech", {
        method: "POST",
        redirect: "error",
        signal,
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: VOICE_MODEL,
          input: request.text,
          voice: request.voice ?? VOICE,
          response_format: "pcm",
          provider: {
            order: ["google-ai-studio"],
            allow_fallbacks: false,
            options: {
              "google-ai-studio": {
                speech_metadata: {
                  style: request.instructions?.trim()
                    ? request.instructions
                    : VOICE_SOLO_INSTRUCTIONS,
                },
              },
            },
          },
        }),
      });
      const id = response.headers.get("x-generation-id");
      await received(id ? decode(OpenRouterIdentifier, id) : null);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`OpenRouter speech returned HTTP ${response.status}. No retry was made.`);
      }
      const mediaType = response.headers.get("content-type") ?? "";
      if (!["audio/pcm", "audio/wav"].includes(mediaType.split(";")[0].trim())) {
        await response.body?.cancel();
        throw new Error("OpenRouter returned an unsupported audio media type.");
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error("OpenRouter returned no audio.");
      const parts: Buffer[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size + 44 > MAX_VOICE_AUDIO_BYTES)
            throw new Error("OpenRouter audio exceeds the transfer limit.");
          parts.push(Buffer.from(part.value));
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      return speechWav(Buffer.concat(parts), mediaType);
    },
    billing(key: string, generationId: string, signal: AbortSignal) {
      return fetchOpenRouterGeneration(key, generationId, signal, { fetcher });
    },
  };
}
export type VoiceProvider = ReturnType<typeof voiceProvider>;
