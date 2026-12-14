export const MAX_EXTERNAL_URL_LENGTH = 8192;

export const EXTERNAL_LINK_POLICIES = ["agent-confirm", "always-confirm"] as const;
export type ExternalLinkPolicy = (typeof EXTERNAL_LINK_POLICIES)[number];
export const DEFAULT_EXTERNAL_LINK_POLICY: ExternalLinkPolicy = "agent-confirm";

export const MAX_ALLOWED_LINK_DOMAINS = 50;
export const MAX_DOMAIN_LENGTH = 253;
export const LONG_URL_WARNING_CHARS = 120;
export const MAX_LINK_PREVIEW_HOST_CHARS = 64;

const BIDI_CONTROL_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/**
 * Strips Unicode bidirectional control characters (overrides, isolates, and directional marks)
 * so hostile URLs or text cannot spoof displayed hostnames or paths.
 */
export function stripBidiControlChars(text: string): string {
  return text.replace(BIDI_CONTROL_RE, "");
}

/**
 * Formats a host (with optional port) for the compact hover preview pill,
 * stripping bidi control characters and truncating long hosts from the left
 * so the trailing domain always stays visible.
 */
export function formatLinkPreviewHost(
  rawHost: string,
  maxChars = MAX_LINK_PREVIEW_HOST_CHARS,
): string {
  const clean = stripBidiControlChars(rawHost);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(-Math.max(0, maxChars));
  return `…${clean.slice(-(maxChars - 1))}`;
}

export type AppExternalLinksConfig = {
  readonly policy?: ExternalLinkPolicy;
  readonly allowedDomains?: readonly string[];
};

export type EffectiveExternalLinksConfig = {
  readonly policy: ExternalLinkPolicy;
  readonly allowedDomains: readonly string[];
};

export type ExternalLinkConfirmationReason = "active-run" | "always-confirm" | "outside-allowlist";

export type ExternalLinkPolicyDecision = {
  readonly requiresConfirmation: boolean;
  readonly reason: ExternalLinkConfirmationReason | null;
  readonly outsideAllowlist: boolean;
  readonly policy: ExternalLinkPolicy;
};

export type ParsedExternalLinkDisplay = {
  readonly href: string;
  readonly scheme: string;
  readonly origin: string;
  readonly host: string;
  readonly pathAndQuery: string;
  readonly hasQuery: boolean;
  readonly isLongUrl: boolean;
};

const ASCII_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * Validates that a link is an HTTP or HTTPS URL without embedded credentials
 * and within the length bound.
 */
export function validateExternalUrl(rawUrl: string, errorMessage?: string): URL {
  const fallback =
    errorMessage ?? "External links must use HTTP or HTTPS without embedded credentials.";
  if (
    typeof rawUrl !== "string" ||
    rawUrl.length === 0 ||
    rawUrl.length > MAX_EXTERNAL_URL_LENGTH
  ) {
    throw new Error(fallback);
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(fallback);
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error(fallback);
  }
  return url;
}

/**
 * Validates and normalizes one allowed domain entry (exact host or base domain for subdomain matching).
 */
export function normalizeAllowedDomain(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error('Allowed domains must be hostnames like "github.com" or "docs.python.org".');
  }
  const trimmed = raw.trim().replace(/\.+$/, "");
  if (!trimmed) {
    throw new Error("Allowed domain cannot be empty.");
  }
  if (
    trimmed.length > MAX_DOMAIN_LENGTH ||
    /[\s/:?#@*]/.test(trimmed) ||
    trimmed.includes("..") ||
    trimmed.startsWith(".")
  ) {
    throw new Error(
      `Invalid domain "${trimmed.slice(0, 64)}". Enter a hostname like "github.com" without schemes, wildcards, or paths.`,
    );
  }
  let hostname: string;
  try {
    const parsed = new URL(`https://${trimmed}`);
    if (parsed.port || parsed.username || parsed.password || parsed.pathname !== "/") {
      throw new Error("invalid");
    }
    hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    throw new Error(
      `Invalid domain "${trimmed.slice(0, 64)}". Enter a hostname like "github.com".`,
    );
  }
  if (!hostname || hostname.length > MAX_DOMAIN_LENGTH) {
    throw new Error(`Invalid domain "${trimmed.slice(0, 64)}".`);
  }
  const labels = hostname.split(".");
  if (labels.length === 1 && hostname !== "localhost") {
    throw new Error(
      `Invalid domain "${trimmed.slice(0, 64)}". Enter a full domain like "github.com".`,
    );
  }
  for (const label of labels) {
    if (!ASCII_LABEL_RE.test(label)) {
      throw new Error(
        `Invalid domain "${trimmed.slice(0, 64)}". Enter a valid hostname like "github.com".`,
      );
    }
  }
  return hostname;
}

/**
 * Splits a comma-, whitespace-, or newline-separated domain list from host UI input,
 * validating and deduplicating each hostname.
 */
export function parseAllowedDomainsText(rawText: string): string[] {
  const parts = rawText
    .split(/[\s,]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (parts.length > MAX_ALLOWED_LINK_DOMAINS) {
    throw new Error(`Allowed domains cannot exceed ${MAX_ALLOWED_LINK_DOMAINS} entries.`);
  }
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const part of parts) {
    const normalized = normalizeAllowedDomain(part);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  return unique;
}

/**
 * Validates and normalizes host-owned `app_capabilities.config` for the `external-links` capability.
 */
export function parseExternalLinksConfig(raw: unknown): AppExternalLinksConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("External links configuration must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  const out: { policy?: ExternalLinkPolicy; allowedDomains?: string[] } = {};

  if (obj.policy !== undefined && obj.policy !== null) {
    if (
      typeof obj.policy !== "string" ||
      !EXTERNAL_LINK_POLICIES.includes(obj.policy as ExternalLinkPolicy)
    ) {
      throw new Error('External links policy must be "agent-confirm" or "always-confirm".');
    }
    if (obj.policy !== DEFAULT_EXTERNAL_LINK_POLICY) {
      out.policy = obj.policy as ExternalLinkPolicy;
    }
  }

  if (obj.allowedDomains !== undefined && obj.allowedDomains !== null) {
    if (!Array.isArray(obj.allowedDomains)) {
      throw new Error("Allowed domains must be an array of hostnames.");
    }
    if (obj.allowedDomains.length > MAX_ALLOWED_LINK_DOMAINS) {
      throw new Error(`Allowed domains cannot exceed ${MAX_ALLOWED_LINK_DOMAINS} entries.`);
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of obj.allowedDomains) {
      const normalized = normalizeAllowedDomain(item);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      unique.push(normalized);
    }
    if (unique.length > 0) {
      out.allowedDomains = unique;
    }
  }

  return out;
}

/**
 * Safely reads persisted host `external-links` capability config. Unset config uses the
 * default policy; malformed stored config fails closed to `"always-confirm"`.
 */
export function readExternalLinksConfig(
  raw: Record<string, unknown> | undefined | null,
): EffectiveExternalLinksConfig {
  if (raw === undefined || raw === null) {
    return { policy: DEFAULT_EXTERNAL_LINK_POLICY, allowedDomains: [] };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { policy: "always-confirm", allowedDomains: [] };
  }
  try {
    const parsed = parseExternalLinksConfig(raw);
    return {
      policy: parsed.policy ?? DEFAULT_EXTERNAL_LINK_POLICY,
      allowedDomains: parsed.allowedDomains ?? [],
    };
  } catch {
    return { policy: "always-confirm", allowedDomains: [] };
  }
}

/**
 * Checks whether `hostname` matches an exact domain or subdomain in `allowedDomains`.
 */
export function matchesAllowedDomain(hostname: string, allowedDomains: readonly string[]): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalized) return false;
  for (const domain of allowedDomains) {
    if (normalized === domain || normalized.endsWith(`.${domain}`)) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates whether opening an external link requires person confirmation and why.
 */
export function evaluateExternalLinkPolicy({
  hostname,
  config,
  activeRun,
}: {
  readonly hostname: string;
  readonly config: EffectiveExternalLinksConfig;
  readonly activeRun: boolean;
}): ExternalLinkPolicyDecision {
  const outsideAllowlist =
    config.allowedDomains.length > 0 && !matchesAllowedDomain(hostname, config.allowedDomains);

  if (activeRun) {
    return {
      requiresConfirmation: true,
      reason: "active-run",
      outsideAllowlist,
      policy: config.policy,
    };
  }
  if (outsideAllowlist) {
    return {
      requiresConfirmation: true,
      reason: "outside-allowlist",
      outsideAllowlist: true,
      policy: config.policy,
    };
  }
  if (config.policy === "always-confirm") {
    return {
      requiresConfirmation: true,
      reason: "always-confirm",
      outsideAllowlist: false,
      policy: config.policy,
    };
  }
  return {
    requiresConfirmation: false,
    reason: null,
    outsideAllowlist: false,
    policy: config.policy,
  };
}

/**
 * Splits a validated HTTP(S) external URL into origin/host and path/query/hash parts
 * so host UI surfaces the destination host prominently and flags long or query-bearing URLs.
 */
export function inspectExternalLinkUrl(rawUrl: string): ParsedExternalLinkDisplay | null {
  let parsed: URL;
  try {
    parsed = validateExternalUrl(rawUrl);
  } catch {
    return null;
  }
  const href = stripBidiControlChars(parsed.href);
  const scheme = `${parsed.protocol}//`;
  const origin = stripBidiControlChars(parsed.origin);
  const host = stripBidiControlChars(parsed.host);
  const pathAndQuery = stripBidiControlChars(`${parsed.pathname}${parsed.search}${parsed.hash}`);
  const hasQuery = parsed.search.length > 0;
  const isLongUrl = href.length > LONG_URL_WARNING_CHARS || parsed.search.length > 60;
  return {
    href,
    scheme,
    origin,
    host,
    pathAndQuery,
    hasQuery,
    isLongUrl,
  };
}
