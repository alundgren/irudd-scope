export const MAX_TOOL_OUTPUT_BYTES = 64 * 1024;

const textEncoder = new TextEncoder();

export function utf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

export function jsonUtf8Bytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value));
}

/**
 * Adjusts `end` backward by one code unit when slicing `text.slice(0, end)` would split a
 * UTF-16 surrogate pair.
 */
export function safeSliceEnd(text: string, end: number): number {
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      return end - 1;
    }
  }
  return end;
}

function jsonEscapedCodeUnitSize(text: string, index: number): { step: number; bytes: number } {
  const code = text.charCodeAt(index);
  if (
    code === 0x22 ||
    code === 0x5c ||
    code === 0x08 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  ) {
    return { step: 1, bytes: 2 };
  }
  if (code < 0x20) return { step: 1, bytes: 6 };
  if (code < 0x80) return { step: 1, bytes: 1 };
  if (code < 0x800) return { step: 1, bytes: 2 };
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
    return next >= 0xdc00 && next <= 0xdfff ? { step: 2, bytes: 4 } : { step: 1, bytes: 6 };
  }
  if (code >= 0xdc00 && code <= 0xdfff) return { step: 1, bytes: 6 };
  return { step: 1, bytes: 3 };
}

/**
 * Computes the largest prefix index of `text` whose JSON-stringified content fits
 * within `maxJsonUtf8Bytes` without splitting a UTF-16 surrogate pair or re-stringifying.
 */
export function prefixEndForJsonUtf8Budget(text: string, maxJsonUtf8Bytes: number): number {
  let used = 0;
  let i = 0;
  const limit = Math.min(text.length, maxJsonUtf8Bytes);
  while (i < limit) {
    const { step, bytes } = jsonEscapedCodeUnitSize(text, i);
    if (used + bytes > maxJsonUtf8Bytes) break;
    used += bytes;
    i += step;
  }
  return i;
}

/**
 * Truncates `text` so that its JSON-encoded representation (including surrounding quotes
 * and escape sequences such as `\u0001`) fits within `maxJsonBytes` UTF-8 bytes.
 */
export function truncateJsonUtf8(
  text: string,
  maxJsonBytes: number,
): { value: string; truncated: boolean } {
  if (maxJsonBytes < 2) return { value: "", truncated: text.length > 0 };
  if (jsonUtf8Bytes(text) <= maxJsonBytes) return { value: text, truncated: false };
  const suffix = "…";
  if (jsonUtf8Bytes(suffix) > maxJsonBytes) return { value: "", truncated: text.length > 0 };
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const end = safeSliceEnd(text, mid);
    if (jsonUtf8Bytes(`${text.slice(0, end)}${suffix}`) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  return { value: `${text.slice(0, safeSliceEnd(text, lo))}${suffix}`, truncated: true };
}

/**
 * Bounds any JSON-serializable result value to `maxBytes` UTF-8 bytes without
 * parsing oversized payloads or repeatedly re-stringifying large slices.
 */
export function boundJsonResultValue(value: unknown, maxBytes = MAX_TOOL_OUTPUT_BYTES): unknown {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value ?? null);
  } catch {
    return null;
  }
  if (typeof serialized !== "string") return null;
  const byteLength = utf8Bytes(serialized);
  if (byteLength <= maxBytes) {
    try {
      return JSON.parse(serialized) as unknown;
    } catch {
      return null;
    }
  }

  const envelopeOverhead = jsonUtf8Bytes({
    truncated: true,
    byteLength,
    maxBytes,
    preview: "…",
  });
  const previewBudget = Math.max(0, maxBytes - envelopeOverhead);
  const end = prefixEndForJsonUtf8Budget(serialized, previewBudget);
  return {
    truncated: true,
    byteLength,
    maxBytes,
    preview: `${serialized.slice(0, end)}…`,
  };
}

/**
 * Caps a tool result string so its JSON-escaped UTF-8 byte length stays strictly
 * within `maxJsonBytes` (default 64 KiB).
 */
export function capJsonEscapedText(raw: unknown, maxJsonBytes = MAX_TOOL_OUTPUT_BYTES): string {
  const initial = typeof raw === "string" ? raw : (JSON.stringify(raw ?? null) ?? "null");
  if (jsonUtf8Bytes(initial) <= maxJsonBytes) {
    return initial;
  }
  const bounded = boundJsonResultValue(raw, maxJsonBytes);
  const candidate = typeof bounded === "string" ? bounded : JSON.stringify(bounded);
  if (jsonUtf8Bytes(candidate) <= maxJsonBytes) {
    return candidate;
  }
  const byteLength = utf8Bytes(initial);
  const makeEnvelope = (preview: string) =>
    JSON.stringify({ truncated: true, byteLength, maxBytes: maxJsonBytes, preview });
  if (jsonUtf8Bytes(makeEnvelope("…")) > maxJsonBytes) {
    return JSON.stringify({ truncated: true, byteLength, maxBytes: maxJsonBytes });
  }
  let lo = 0;
  let hi = initial.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const end = safeSliceEnd(initial, mid);
    const env = makeEnvelope(`${initial.slice(0, end)}…`);
    if (jsonUtf8Bytes(env) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  return makeEnvelope(`${initial.slice(0, safeSliceEnd(initial, lo))}…`);
}
