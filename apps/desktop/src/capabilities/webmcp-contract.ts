export const MAX_WEBMCP_CUSTOM_TOOLS = 32;
export const MAX_WEBMCP_REPORTED_TOOLS = 64;
export const MAX_WEBMCP_REJECTED_TOOLS = 32;
export const MAX_WEBMCP_DESCRIPTION_CHARS = 512;
export const MAX_WEBMCP_SCHEMA_BYTES = 8 * 1024;
export const MAX_WEBMCP_LIST_BYTES = 64 * 1024;
export const MAX_WEBMCP_SCHEMA_DEPTH = 12;
export const MAX_WEBMCP_SCHEMA_NODES = 1024;
export const MAX_DRIVE_RESULT_BYTES = 64 * 1024;

export const WEBMCP_CUSTOM_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/;
export const UI_SDK_TOOL_NAMES = ["snapshot", "query", "act"] as const;
export type UiSdkToolName = (typeof UI_SDK_TOOL_NAMES)[number];

const UI_SDK_TOOL_SET: ReadonlySet<string> = new Set(UI_SDK_TOOL_NAMES);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const textEncoder = new TextEncoder();

export type RawReportedWebMcpTool = {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema?: unknown;
};

export type NormalizedWebMcpTool = {
  /** Public namespaced tool name (`ui_*` or `app_*`). */
  readonly name: string;
  /** Unprefixed name as registered inside the frame (`snapshot`, `create_note`, etc.). */
  readonly rawName: string;
  readonly namespace: "ui" | "app";
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
};

export const UI_NAVIGATE_TOOL: NormalizedWebMcpTool = {
  name: "ui_navigate",
  rawName: "navigate",
  namespace: "ui",
  description: "Switch the active screen of the mounted app by saved screen name.",
  inputSchema: {
    type: "object",
    properties: {
      screen: { type: "string", description: "Saved screen name to display." },
    },
    required: ["screen"],
    additionalProperties: false,
  },
};

export function isValidCustomWebMcpName(value: unknown): value is string {
  return (
    typeof value === "string" && WEBMCP_CUSTOM_NAME_RE.test(value) && !FORBIDDEN_KEYS.has(value)
  );
}

export function isUiSdkToolName(value: unknown): value is UiSdkToolName {
  return typeof value === "string" && UI_SDK_TOOL_SET.has(value);
}

export function toExposedAppToolName(rawName: string): string {
  return `app_${rawName}`;
}

export function toExposedUiToolName(rawName: UiSdkToolName | "navigate"): string {
  return `ui_${rawName}`;
}

function utf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

/**
 * Computes the largest prefix index of `text` whose JSON-stringified content fits
 * within `maxJsonUtf8Bytes` without splitting a UTF-16 surrogate pair or re-stringifying.
 */
function prefixEndForJsonUtf8Budget(text: string, maxJsonUtf8Bytes: number): number {
  let used = 0;
  let i = 0;
  const limit = Math.min(text.length, maxJsonUtf8Bytes);
  while (i < limit) {
    const code = text.charCodeAt(i);
    let step = 1;
    let bytes: number;
    if (
      code === 0x22 ||
      code === 0x5c ||
      code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
    ) {
      bytes = 2;
    } else if (code < 0x20) {
      bytes = 6;
    } else if (code < 0x80) {
      bytes = 1;
    } else if (code < 0x800) {
      bytes = 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        step = 2;
        bytes = 4;
      } else {
        bytes = 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes = 6;
    } else {
      bytes = 3;
    }
    if (used + bytes > maxJsonUtf8Bytes) break;
    used += bytes;
    i += step;
  }
  return i;
}

/**
 * Bounds any JSON-serializable live-drive result to `maxBytes` UTF-8 bytes without
 * parsing oversized payloads or repeatedly re-stringifying large slices.
 */
export function boundDriveResultValue(value: unknown, maxBytes = MAX_DRIVE_RESULT_BYTES): unknown {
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

  const envelopeOverhead = utf8Bytes(
    JSON.stringify({ truncated: true, byteLength, maxBytes, preview: "…" }),
  );
  const previewBudget = Math.max(0, maxBytes - envelopeOverhead);
  const end = prefixEndForJsonUtf8Budget(serialized, previewBudget);
  return {
    truncated: true,
    byteLength,
    maxBytes,
    preview: `${serialized.slice(0, end)}…`,
  };
}

function sanitizeJsonValue(value: unknown, depth: number, budget: { remaining: number }): unknown {
  if (depth > MAX_WEBMCP_SCHEMA_DEPTH || budget.remaining <= 0) {
    budget.remaining = -1;
    return undefined;
  }
  budget.remaining -= 1;
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (budget.remaining < 0) return undefined;
      const cleaned = sanitizeJsonValue(item, depth + 1, budget);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (budget.remaining < 0) return undefined;
      if (FORBIDDEN_KEYS.has(key)) continue;
      const cleaned = sanitizeJsonValue(entry, depth + 1, budget);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return undefined;
}

/**
 * Validates and bounds an untrusted tool JSON Schema reported by a sandboxed app frame.
 * Returns null if the schema is malformed or exceeds depth/byte caps.
 */
export function sanitizeWebMcpInputSchema(raw: unknown): Record<string, unknown> | null {
  if (raw === undefined || raw === null) {
    return { type: "object", properties: {} };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) return null;
  let rawSerialized: string;
  try {
    rawSerialized = JSON.stringify(raw);
  } catch {
    return null;
  }
  if (
    typeof rawSerialized !== "string" ||
    rawSerialized.length > MAX_WEBMCP_SCHEMA_BYTES ||
    utf8Bytes(rawSerialized) > MAX_WEBMCP_SCHEMA_BYTES
  ) {
    return null;
  }
  const budget = { remaining: MAX_WEBMCP_SCHEMA_NODES };
  const cleaned = sanitizeJsonValue(raw, 0, budget);
  if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned) || budget.remaining < 0) {
    return null;
  }
  const record = cleaned as Record<string, unknown>;
  if ("type" in record && record.type !== "object") return null;
  const normalized: Record<string, unknown> =
    "type" in record ? record : { type: "object", ...record };
  if (!("type" in record)) {
    try {
      const finalSerialized = JSON.stringify(normalized);
      if (
        finalSerialized.length > MAX_WEBMCP_SCHEMA_BYTES ||
        utf8Bytes(finalSerialized) > MAX_WEBMCP_SCHEMA_BYTES
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return normalized;
}

function normalizeDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed.length <= MAX_WEBMCP_DESCRIPTION_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_WEBMCP_DESCRIPTION_CHARS - 1)}…`;
}

/**
 * Validates untrusted WebMCP tool lists reported by a sandboxed app frame, enforcing
 * strict `ui_*` / `app_*` namespacing, rejecting invalid custom tool names, and capping
 * count and serialized size.
 */
export function normalizeReportedWebMcpTools(input: {
  readonly uiTools?: readonly unknown[];
  readonly appTools?: readonly unknown[];
}): {
  readonly uiTools: NormalizedWebMcpTool[];
  readonly appTools: NormalizedWebMcpTool[];
  readonly rejected: string[];
} {
  const uiTools: NormalizedWebMcpTool[] = [];
  const appTools: NormalizedWebMcpTool[] = [];
  const rejected: string[] = [];
  const seenUi = new Set<string>();
  const seenApp = new Set<string>();
  let totalBytes = 0;

  const pushRejected = (name: string) => {
    if (rejected.length < MAX_WEBMCP_REJECTED_TOOLS) {
      rejected.push(name);
    }
  };

  if (Array.isArray(input.uiTools)) {
    for (const candidate of input.uiTools.slice(0, MAX_WEBMCP_REPORTED_TOOLS)) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const rec = candidate as Record<string, unknown>;
      if (!isUiSdkToolName(rec.name) || seenUi.has(rec.name)) continue;
      const schema = sanitizeWebMcpInputSchema(rec.inputSchema);
      if (!schema) continue;
      const tool: NormalizedWebMcpTool = {
        name: toExposedUiToolName(rec.name),
        rawName: rec.name,
        namespace: "ui",
        description: normalizeDescription(rec.description),
        inputSchema: schema,
      };
      const bytes = utf8Bytes(JSON.stringify(tool));
      if (totalBytes + bytes > MAX_WEBMCP_LIST_BYTES) break;
      totalBytes += bytes;
      seenUi.add(rec.name);
      uiTools.push(tool);
    }
  }

  if (Array.isArray(input.appTools)) {
    for (const candidate of input.appTools.slice(0, MAX_WEBMCP_REPORTED_TOOLS)) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const rec = candidate as Record<string, unknown>;
      const rawName = rec.name;
      if (!isValidCustomWebMcpName(rawName)) {
        pushRejected(typeof rawName === "string" ? rawName.slice(0, 64) : "<non-string>");
        continue;
      }
      if (seenApp.has(rawName)) continue;
      if (appTools.length >= MAX_WEBMCP_CUSTOM_TOOLS) {
        pushRejected(rawName);
        continue;
      }
      const schema = sanitizeWebMcpInputSchema(rec.inputSchema);
      if (!schema) {
        pushRejected(rawName);
        continue;
      }
      const tool: NormalizedWebMcpTool = {
        name: toExposedAppToolName(rawName),
        rawName,
        namespace: "app",
        description: normalizeDescription(rec.description),
        inputSchema: schema,
      };
      const bytes = utf8Bytes(JSON.stringify(tool));
      if (totalBytes + bytes > MAX_WEBMCP_LIST_BYTES) {
        pushRejected(rawName);
        continue;
      }
      totalBytes += bytes;
      seenApp.add(rawName);
      appTools.push(tool);
    }
  }

  return { uiTools, appTools, rejected };
}
