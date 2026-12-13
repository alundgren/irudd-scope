export const MAX_WEBMCP_CUSTOM_TOOLS = 32;
export const MAX_WEBMCP_DESCRIPTION_CHARS = 512;
export const MAX_WEBMCP_SCHEMA_BYTES = 8 * 1024;
export const MAX_WEBMCP_LIST_BYTES = 64 * 1024;
export const MAX_WEBMCP_SCHEMA_DEPTH = 12;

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

function sanitizeJsonValue(value: unknown, depth: number): unknown {
  if (depth > MAX_WEBMCP_SCHEMA_DEPTH) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = sanitizeJsonValue(item, depth + 1);
      if (cleaned !== undefined) out.push(cleaned);
    }
    return out;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const cleaned = sanitizeJsonValue(entry, depth + 1);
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
  const cleaned = sanitizeJsonValue(raw, 0);
  if (!cleaned || typeof cleaned !== "object" || Array.isArray(cleaned)) return null;
  const record = cleaned as Record<string, unknown>;
  if ("type" in record && record.type !== "object") return null;
  const normalized: Record<string, unknown> =
    "type" in record ? record : { type: "object", ...record };
  try {
    if (utf8Bytes(JSON.stringify(normalized)) > MAX_WEBMCP_SCHEMA_BYTES) return null;
  } catch {
    return null;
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

  if (Array.isArray(input.uiTools)) {
    for (const candidate of input.uiTools) {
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
    for (const candidate of input.appTools) {
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
      const rec = candidate as Record<string, unknown>;
      const rawName = rec.name;
      if (!isValidCustomWebMcpName(rawName)) {
        rejected.push(typeof rawName === "string" ? rawName.slice(0, 64) : "<non-string>");
        continue;
      }
      if (seenApp.has(rawName)) continue;
      if (appTools.length >= MAX_WEBMCP_CUSTOM_TOOLS) {
        rejected.push(rawName);
        continue;
      }
      const schema = sanitizeWebMcpInputSchema(rec.inputSchema);
      if (!schema) {
        rejected.push(rawName);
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
        rejected.push(rawName);
        continue;
      }
      totalBytes += bytes;
      seenApp.add(rawName);
      appTools.push(tool);
    }
  }

  return { uiTools, appTools, rejected };
}
