import { Schema } from "effect";
import { MAX_TOOL_OUTPUT_BYTES } from "../text-bounds.ts";
import type { VfsAuthor } from "../vfs/types.ts";

export const AI_MODEL_ROLES = ["fast", "smart"] as const;
export type AiModelRole = (typeof AI_MODEL_ROLES)[number];
export const AiModelRoleSchema = Schema.Literals(AI_MODEL_ROLES);

export const DEFAULT_APP_MODEL_ROLES: Readonly<Record<AiModelRole, string>> = {
  fast: "google/gemini-2.5-flash",
  smart: "anthropic/claude-sonnet-4",
};

export const DEFAULT_GLOBAL_DAILY_CAP_USD = 5;
export const DEFAULT_APP_DAILY_CAP_USD = 1;
export const DEFAULT_RUN_CAP_USD = 0.25;
export const MAX_SPEND_CAP_USD = 1000;

export const DEFAULT_AI_MAX_STEPS = 8;
export const MAX_AI_STEPS = 16;
export const DEFAULT_AI_MAX_TOKENS = 4096;
export const MAX_AI_TOOL_CALLS_PER_STEP = 16;
export const AI_TOOL_TIMEOUT_MS = 30_000;
export const MAX_AI_TOOLS = 48;
export const MAX_AI_MESSAGES = 64;
export const MAX_AI_SYSTEM_BYTES = 32 * 1024;
export const MAX_AI_INPUT_BYTES = 128 * 1024;
export const MAX_AI_TOOL_RESULT_BYTES = MAX_TOOL_OUTPUT_BYTES;
export const MAX_CONSECUTIVE_IDENTICAL_TOOL_CALLS = 3;

const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

export function isValidOpenRouterModelId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed.length >= 3 && trimmed.length <= 160 && MODEL_ID_RE.test(trimmed);
}

export function normalizeOpenRouterModelId(value: unknown, label = "Model ID"): string {
  if (typeof value !== "string") {
    throw new Error(`${label} must be an OpenRouter model ID like "provider/model".`);
  }
  const trimmed = value.trim();
  if (!isValidOpenRouterModelId(trimmed)) {
    throw new Error(`${label} must be a valid OpenRouter model ID like "provider/model".`);
  }
  return trimmed;
}

export function normalizeSpendCapUsd(value: unknown, label = "Spend cap"): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_SPEND_CAP_USD
  ) {
    throw new Error(`${label} must be a dollar amount between 0 and ${MAX_SPEND_CAP_USD}.`);
  }
  return Math.round(value * 1_000_000) / 1_000_000;
}

export const OpenRouterModelIdSchema = Schema.String.check(
  Schema.makeFilter((value) => isValidOpenRouterModelId(value)),
);

export const SpendCapUsdSchema = Schema.Number.check(
  Schema.isFinite(),
  Schema.isBetween({ minimum: 0, maximum: MAX_SPEND_CAP_USD }),
);

export const AppModelRolesSchema = Schema.Struct({
  fast: OpenRouterModelIdSchema,
  smart: OpenRouterModelIdSchema,
});
export type AppModelRoles = typeof AppModelRolesSchema.Type;

export type AppAiRoleOverrides = {
  readonly fast?: string;
  readonly smart?: string;
};

export type AppAiCapabilityConfig = {
  readonly runCapUsd?: number;
  readonly dailyCapUsd?: number;
  readonly roleOverrides?: AppAiRoleOverrides;
};

/**
 * Validates and normalizes host-owned `app_capabilities.config` for the `ai` capability.
 */
export function parseAppAiCapabilityConfig(raw: unknown): AppAiCapabilityConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("AI capability configuration must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  const out: {
    runCapUsd?: number;
    dailyCapUsd?: number;
    roleOverrides?: { fast?: string; smart?: string };
  } = {};

  if (obj.runCapUsd !== undefined && obj.runCapUsd !== null) {
    out.runCapUsd = normalizeSpendCapUsd(obj.runCapUsd, "Per-run spend cap");
  }
  if (obj.dailyCapUsd !== undefined && obj.dailyCapUsd !== null) {
    out.dailyCapUsd = normalizeSpendCapUsd(obj.dailyCapUsd, "Per-app daily spend cap");
  }
  if (obj.roleOverrides !== undefined && obj.roleOverrides !== null) {
    if (typeof obj.roleOverrides !== "object" || Array.isArray(obj.roleOverrides)) {
      throw new Error("Role overrides must be an object mapping fast/smart to model IDs.");
    }
    const overridesObj = obj.roleOverrides as Record<string, unknown>;
    const normalizedOverrides: { fast?: string; smart?: string } = {};
    for (const role of AI_MODEL_ROLES) {
      const candidate = overridesObj[role];
      if (candidate === undefined || candidate === null || candidate === "") continue;
      normalizedOverrides[role] = normalizeOpenRouterModelId(
        candidate,
        `${role[0]!.toUpperCase()}${role.slice(1)} model override`,
      );
    }
    if (normalizedOverrides.fast || normalizedOverrides.smart) {
      out.roleOverrides = normalizedOverrides;
    }
  }

  return out;
}

/**
 * Safely reads persisted host `ai` capability config, falling back to defaults if malformed.
 */
export function readAppAiCapabilityConfig(
  raw: Record<string, unknown> | undefined | null,
): AppAiCapabilityConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  try {
    return parseAppAiCapabilityConfig(raw);
  } catch {
    return {};
  }
}

export function resolveModelForRole(
  role: AiModelRole,
  globalRoles: AppModelRoles,
  appConfig: AppAiCapabilityConfig,
): string {
  return appConfig.roleOverrides?.[role] ?? globalRoles[role];
}

export function effectiveSpendCaps(
  globalDailyCapUsd: number,
  appConfig: AppAiCapabilityConfig,
): {
  readonly runCapUsd: number;
  readonly appDailyCapUsd: number;
  readonly globalDailyCapUsd: number;
} {
  return {
    runCapUsd: appConfig.runCapUsd ?? DEFAULT_RUN_CAP_USD,
    appDailyCapUsd: appConfig.dailyCapUsd ?? DEFAULT_APP_DAILY_CAP_USD,
    globalDailyCapUsd,
  };
}

/**
 * Formats an OpenRouter model ID into a valid `CapabilityActor` / `VfsAuthor` (`model:<id>`).
 */
export function toModelActor(modelId: string): Extract<VfsAuthor, `model:${string}`> {
  const sanitized = modelId
    .replace(/[^A-Za-z0-9._-]+/g, ".")
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 40);
  return `model:${sanitized || "openrouter"}`;
}

/**
 * Formats a UTC calendar day key (`YYYY-MM-DD`) for daily spend cap accounting.
 */
export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}

/**
 * Produces deterministic canonical JSON with sorted object keys for loop detection.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(entry)}`);
  }
  return `{${parts.join(",")}}`;
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount) || amount <= 0) return "$0.00";
  if (amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}
