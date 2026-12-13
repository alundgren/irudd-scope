import { Schema } from "effect";
import { decode, MAX_CONTENT_BYTES } from "@irudd-scope/protocol";
import { PrototypeName } from "../prototype/contract.ts";

export const MAX_FLOATING_WINDOWS = 8;
export const MAX_WINDOW_CONTEXT_BYTES = 64 * 1024;
const MAX_WINDOW_JSON_DEPTH = 32;

export type WindowContext = {
  id: string;
  openerId: string | null;
  context: unknown;
};

const HtmlWindowInput = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  html: Schema.String.check(Schema.isMinLength(1)),
  context: Schema.optional(Schema.Unknown),
});

const AppWindowInput = Schema.Struct({
  screen: PrototypeName,
  title: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  context: Schema.optionalKey(Schema.Unknown),
});

const decodeAppWindow = Schema.decodeUnknownSync(AppWindowInput, { onExcessProperty: "error" });

function validateJsonValue(item: unknown, depth: number): void {
  if (depth > MAX_WINDOW_JSON_DEPTH) throw new Error("Window context is nested too deeply.");
  if (item === null || typeof item === "string" || typeof item === "boolean") return;
  if (typeof item === "number" && Number.isFinite(item)) return;
  if (
    typeof item !== "object" ||
    !item ||
    (!Array.isArray(item) && Object.getPrototypeOf(item) !== Object.prototype)
  ) {
    throw new Error("Window context and messages must contain JSON values.");
  }
  for (const entry of Object.values(item)) validateJsonValue(entry, depth + 1);
}

/**
 * Validates that a floating-window context or broadcast payload is plain JSON
 * nested at most 32 levels deep and at most 64 KiB serialized.
 */
export function windowJSON(value: unknown): unknown {
  validateJsonValue(value, 0);
  const json = JSON.stringify(value);
  if (new TextEncoder().encode(json).byteLength > MAX_WINDOW_CONTEXT_BYTES) {
    throw new Error("Window context and messages must fit within 64 KiB.");
  }
  return JSON.parse(json);
}

/** Validates an authored HTML floating window (used by pull-requests and github-workspace). */
export function windowContent(value: unknown) {
  const content = decode(HtmlWindowInput, value);
  if (new TextEncoder().encode(content.html).byteLength > MAX_CONTENT_BYTES) {
    throw new Error("Window HTML exceeds the content limit.");
  }
  return { title: content.title, html: content.html, context: windowJSON(content.context ?? null) };
}

export type AppWindowOpenParams = {
  readonly screen: string;
  readonly title?: string;
  readonly context: unknown;
};

/**
 * Validates a sandboxed app floating window request. App windows render one of the
 * app's saved screens by name and strictly reject raw HTML strings.
 */
export function appWindowRequest(value: unknown): AppWindowOpenParams {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Window open options must be an object naming a saved screen.");
  }
  if ("html" in value) {
    throw new Error("App windows open saved screens by name and do not accept raw HTML.");
  }
  const parsed = decodeAppWindow(value);
  return {
    screen: parsed.screen,
    ...(parsed.title !== undefined ? { title: parsed.title } : {}),
    context: windowJSON(parsed.context ?? null),
  };
}
