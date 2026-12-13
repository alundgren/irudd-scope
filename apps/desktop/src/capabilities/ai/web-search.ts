import { randomUUID } from "node:crypto";
import { MAX_AI_TOOL_RESULT_BYTES } from "./config.ts";
import type { OpenRouterToolDefinition, OpenRouterUrlCitation } from "./openrouter.ts";

export const WEB_SEARCH_TOOL_NAME = "web_search";

export const DEFAULT_WEB_SEARCH_PAGE_SIZE = 5;
export const MIN_WEB_SEARCH_PAGE_SIZE = 1;
export const MAX_WEB_SEARCH_PAGE_SIZE = 10;
export const DEFAULT_WEB_SEARCH_MAX_RESULTS = 10;
export const MAX_WEB_SEARCH_CACHED_RESULTS = 20;
export const MAX_WEB_SEARCH_QUERY_CHARS = 500;
export const MAX_WEB_SEARCH_TITLE_CHARS = 160;
export const MAX_WEB_SEARCH_URL_CHARS = 1024;
export const MAX_WEB_SEARCH_SNIPPET_CHARS = 400;
export const MAX_WEB_SEARCH_DETAIL_CHARS = 4000;
export const MAX_WEB_SEARCH_SUMMARY_CHARS = 1200;
export const MAX_CACHED_SEARCHES_PER_TAB = 16;
export const WEB_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;

const textEncoder = new TextEncoder();

function utf8Bytes(text: string): number {
  return textEncoder.encode(text).byteLength;
}

function safeSliceEnd(text: string, end: number): number {
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      return end - 1;
    }
  }
  return end;
}

function isBidiControlCode(code: number): boolean {
  return (
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function stripControlChars(text: string, preserveNewlines: boolean): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (isBidiControlCode(code)) {
      continue;
    }
    if (code === 0x09 || (code >= 0x20 && code !== 0x7f)) {
      out += text[i]!;
    } else if (preserveNewlines && (code === 0x0a || code === 0x0d)) {
      out += "\n";
    } else if (code < 0x20) {
      out += " ";
    }
  }
  return out;
}

function normalizeInlineText(text: string): string {
  return stripControlChars(text, false).replace(/\s+/g, " ").trim();
}

function normalizeMultilineText(text: string): string {
  return stripControlChars(text, true)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function clampText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  if (maxChars <= 1) return { text: text.slice(0, maxChars), truncated: true };
  const target = safeSliceEnd(text, maxChars - 1);
  let cut = target;
  const lastSpace = text.lastIndexOf(" ", target);
  if (lastSpace > Math.floor(maxChars * 0.6)) {
    cut = lastSpace;
  }
  return { text: `${text.slice(0, cut).trimEnd()}…`, truncated: true };
}

function extractQueryTerms(query: string): string[] {
  const raw = query
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .filter((word) => word.length >= 3);
  return [...new Set(raw)].slice(0, 12);
}

/**
 * Distills long passage text into a bounded excerpt by prioritizing sentences or paragraphs
 * that overlap with query terms while preserving readable order.
 */
function distillText(
  rawText: string,
  queryTerms: readonly string[],
  maxChars: number,
  multiline: boolean,
): { text: string; truncated: boolean } {
  const cleaned = multiline ? normalizeMultilineText(rawText) : normalizeInlineText(rawText);
  if (cleaned.length <= maxChars) {
    return { text: cleaned, truncated: false };
  }
  const units = multiline
    ? cleaned.split(/\n{2,}|(?<=[.!?])\s+/).filter((s) => s.trim().length > 0)
    : cleaned.split(/(?<=[.!?])\s+/).filter((s) => s.trim().length > 0);
  if (units.length <= 1 || queryTerms.length === 0) {
    return clampText(cleaned, maxChars);
  }

  const scored = units.map((unit, index) => {
    const lower = unit.toLowerCase();
    let score = index === 0 ? 1 : 0;
    for (const term of queryTerms) {
      if (lower.includes(term)) score += 3;
    }
    return { unit, index, score };
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  const chosen: Array<{ unit: string; index: number }> = [];
  const separator = multiline ? "\n\n" : " ";
  let usedChars = 0;
  for (const item of scored) {
    const sepLen = chosen.length > 0 ? separator.length : 0;
    const remaining = maxChars - usedChars - sepLen;
    if (remaining <= 0) break;
    if (item.unit.length <= remaining) {
      chosen.push({ unit: item.unit, index: item.index });
      usedChars += sepLen + item.unit.length;
    } else if (remaining >= 60 || chosen.length === 0) {
      chosen.push({ unit: clampText(item.unit, remaining).text, index: item.index });
      usedChars = maxChars;
      break;
    }
  }
  if (chosen.length === 0) {
    return clampText(cleaned, maxChars);
  }
  chosen.sort((a, b) => a.index - b.index);
  const joined = chosen.map((item) => item.unit).join(separator);
  const clamped = clampText(joined, maxChars);
  return { text: clamped.text, truncated: true };
}

export type CanonicalSearchUrl =
  | {
      readonly ok: true;
      readonly url: string;
      readonly host: string;
      readonly truncated: boolean;
      readonly credentialsStripped: boolean;
    }
  | { readonly ok: false };

/**
 * Validates and canonicalizes a search result URL:
 * - Accepts HTTP and HTTPS schemes only.
 * - Strips any embedded credentials (username/password) and fragment.
 * - Enforces MAX_WEB_SEARCH_URL_CHARS (dropping query string if needed to fit).
 */
export function canonicalizeSearchUrl(rawUrl: string): CanonicalSearchUrl {
  if (typeof rawUrl !== "string") return { ok: false };
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false };
  }
  const credentialsStripped = Boolean(parsed.username || parsed.password);
  parsed.username = "";
  parsed.password = "";
  parsed.hash = "";

  let truncated = false;
  if (parsed.href.length > MAX_WEB_SEARCH_URL_CHARS) {
    parsed.search = "";
    truncated = true;
  }
  if (parsed.href.length > MAX_WEB_SEARCH_URL_CHARS) {
    return { ok: false };
  }
  return {
    ok: true,
    url: stripControlChars(parsed.href, false),
    host: stripControlChars(parsed.hostname.toLowerCase(), false),
    truncated,
    credentialsStripped,
  };
}

export type WebSearchResultItem = {
  readonly resultId: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly snippet: string;
  readonly hasDetail: boolean;
};

export type WebSearchDetailItem = {
  readonly resultId: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly excerpt: string;
  readonly originalChars: number;
};

export type CachedWebSearchItem = {
  readonly resultId: string;
  readonly title: string;
  readonly url: string;
  readonly host: string;
  readonly snippet: string;
  readonly snippetTruncated: boolean;
  readonly detailExcerpt: string;
  readonly detailTruncated: boolean;
  readonly originalChars: number;
};

export type CachedWebSearch = {
  readonly searchId: string;
  readonly query: string;
  readonly summary: string;
  readonly summaryTruncated: boolean;
  readonly results: readonly CachedWebSearchItem[];
  readonly resultsTruncated: boolean;
  readonly createdAt: number;
  lastAccessedAt: number;
};

export type WebSearchToolReply = {
  readonly mode: "search" | "page" | "detail";
  readonly searchId: string;
  readonly query: string;
  readonly summary?: string;
  readonly results?: readonly WebSearchResultItem[];
  readonly detail?: WebSearchDetailItem;
  readonly totalResults: number;
  readonly offset: number;
  readonly page: number;
  readonly pageSize: number;
  readonly returnedCount: number;
  readonly hasMore: boolean;
  readonly nextCursor: string | null;
  readonly truncated: boolean;
  readonly costUsd: number;
};

export type ParsedWebSearchInput =
  | {
      readonly mode: "search";
      readonly query: string;
      readonly maxResults: number;
      readonly pageSize: number;
    }
  | {
      readonly mode: "page";
      readonly cursor: string;
      readonly searchId: string;
      readonly offset: number;
      readonly pageSize: number;
    }
  | {
      readonly mode: "detail";
      readonly searchId: string;
      readonly resultId: string;
      readonly cursor?: string;
    };

export function encodeWebSearchCursor(searchId: string, offset: number): string {
  return `${searchId}:${Math.max(0, Math.floor(offset))}`;
}

export function decodeWebSearchCursor(cursor: string): { searchId: string; offset: number } | null {
  const trimmed = cursor.trim();
  const colon = trimmed.lastIndexOf(":");
  if (colon <= 0 || colon === trimmed.length - 1) return null;
  const searchId = trimmed.slice(0, colon);
  const offsetRaw = trimmed.slice(colon + 1);
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(searchId)) return null;
  if (!/^\d+$/.test(offsetRaw)) return null;
  const offset = Number(offsetRaw);
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1000) return null;
  return { searchId, offset };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

export function parseWebSearchInput(
  rawArgs: Record<string, unknown>,
): { ok: true; value: ParsedWebSearchInput } | { ok: false; error: string } {
  const rawResultId = typeof rawArgs.resultId === "string" ? rawArgs.resultId.trim() : "";
  const rawCursor = typeof rawArgs.cursor === "string" ? rawArgs.cursor.trim() : "";
  const rawSearchId = typeof rawArgs.searchId === "string" ? rawArgs.searchId.trim() : "";
  const rawQuery = typeof rawArgs.query === "string" ? rawArgs.query.trim() : "";

  if (rawResultId) {
    let searchId = rawSearchId;
    if (!searchId && rawCursor) {
      const decoded = decodeWebSearchCursor(rawCursor);
      if (decoded) searchId = decoded.searchId;
    }
    if (!searchId || !/^[A-Za-z0-9_-]{4,64}$/.test(searchId)) {
      return {
        ok: false,
        error: "Detail lookup requires a valid searchId or cursor alongside resultId.",
      };
    }
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(rawResultId)) {
      return { ok: false, error: "resultId must be a valid result identifier like r1." };
    }
    return {
      ok: true,
      value: {
        mode: "detail",
        searchId,
        resultId: rawResultId,
        ...(rawCursor ? { cursor: rawCursor } : {}),
      },
    };
  }

  if (rawCursor) {
    const decoded = decodeWebSearchCursor(rawCursor);
    if (!decoded) {
      return {
        ok: false,
        error: "Invalid web_search cursor. Pass the nextCursor returned by a previous search.",
      };
    }
    const pageSize = clampInt(
      rawArgs.pageSize,
      DEFAULT_WEB_SEARCH_PAGE_SIZE,
      MIN_WEB_SEARCH_PAGE_SIZE,
      MAX_WEB_SEARCH_PAGE_SIZE,
    );
    return {
      ok: true,
      value: {
        mode: "page",
        cursor: rawCursor,
        searchId: decoded.searchId,
        offset: decoded.offset,
        pageSize,
      },
    };
  }

  if (!rawQuery) {
    return {
      ok: false,
      error:
        "web_search requires either `query` (new search), `cursor` (next page), or `searchId`/`cursor` with `resultId` (single-result detail).",
    };
  }
  if (rawQuery.length > MAX_WEB_SEARCH_QUERY_CHARS) {
    return {
      ok: false,
      error: `web_search query exceeds maximum length of ${MAX_WEB_SEARCH_QUERY_CHARS} characters.`,
    };
  }

  const pageSize = clampInt(
    rawArgs.pageSize,
    DEFAULT_WEB_SEARCH_PAGE_SIZE,
    MIN_WEB_SEARCH_PAGE_SIZE,
    MAX_WEB_SEARCH_PAGE_SIZE,
  );
  const maxResults = clampInt(
    rawArgs.maxResults,
    Math.max(DEFAULT_WEB_SEARCH_MAX_RESULTS, pageSize),
    1,
    MAX_WEB_SEARCH_CACHED_RESULTS,
  );

  return {
    ok: true,
    value: {
      mode: "search",
      query: rawQuery,
      maxResults,
      pageSize,
    },
  };
}

function extractMarkdownLinks(text: string): OpenRouterUrlCitation[] {
  const out: OpenRouterUrlCitation[] = [];
  const re = /\[([^\]]{1,200})\]\((https?:\/\/[^\s)]+)\)/gi;
  for (const match of text.matchAll(re)) {
    const title = match[1]?.trim();
    const url = match[2]?.trim();
    if (url) out.push({ url, ...(title ? { title } : {}) });
  }
  return out;
}

/**
 * Normalizes, validates, deduplicates, and distills OpenRouter web-plugin search results
 * into a bounded cache entry.
 */
export function buildCachedWebSearch({
  query,
  summaryText,
  citations,
  nowMs,
  searchId = `ws_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
}: {
  query: string;
  summaryText: string;
  citations: readonly OpenRouterUrlCitation[];
  nowMs: number;
  searchId?: string;
}): CachedWebSearch {
  const queryTerms = extractQueryTerms(query);
  const summaryDistilled = distillText(summaryText, queryTerms, MAX_WEB_SEARCH_SUMMARY_CHARS, true);

  const rawCitations = citations.length > 0 ? citations : extractMarkdownLinks(summaryText);
  const deduped = new Map<
    string,
    {
      url: string;
      host: string;
      title: string;
      rawContent: string;
      urlTruncated: boolean;
    }
  >();

  let resultsTruncated = false;

  for (const citation of rawCitations) {
    const canonical = canonicalizeSearchUrl(citation.url);
    if (!canonical.ok) {
      resultsTruncated = true;
      continue;
    }
    if (canonical.truncated) resultsTruncated = true;
    const rawTitle = normalizeInlineText(citation.title ?? "");
    const rawContent = citation.content ?? "";
    const existing = deduped.get(canonical.url);
    if (existing) {
      if (rawTitle.length > existing.title.length) existing.title = rawTitle;
      if (rawContent.length > existing.rawContent.length) existing.rawContent = rawContent;
      continue;
    }
    if (deduped.size >= MAX_WEB_SEARCH_CACHED_RESULTS) {
      resultsTruncated = true;
      continue;
    }
    deduped.set(canonical.url, {
      url: canonical.url,
      host: canonical.host,
      title: rawTitle || canonical.host,
      rawContent,
      urlTruncated: canonical.truncated,
    });
  }

  const results: CachedWebSearchItem[] = [];
  let index = 0;
  for (const entry of deduped.values()) {
    index += 1;
    const clampedTitle = clampText(entry.title || entry.host, MAX_WEB_SEARCH_TITLE_CHARS);
    const snippetDistilled = distillText(
      entry.rawContent,
      queryTerms,
      MAX_WEB_SEARCH_SNIPPET_CHARS,
      false,
    );
    const detailDistilled = distillText(
      entry.rawContent,
      queryTerms,
      MAX_WEB_SEARCH_DETAIL_CHARS,
      true,
    );
    if (clampedTitle.truncated || snippetDistilled.truncated || entry.urlTruncated) {
      resultsTruncated = true;
    }
    results.push({
      resultId: `r${index}`,
      title: clampedTitle.text,
      url: entry.url,
      host: entry.host,
      snippet: snippetDistilled.text,
      snippetTruncated: snippetDistilled.truncated,
      detailExcerpt: detailDistilled.text,
      detailTruncated: detailDistilled.truncated,
      originalChars: entry.rawContent.length,
    });
  }

  return {
    searchId,
    query,
    summary: summaryDistilled.text,
    summaryTruncated: summaryDistilled.truncated,
    results,
    resultsTruncated,
    createdAt: nowMs,
    lastAccessedAt: nowMs,
  };
}

function toCompactResultItem(item: CachedWebSearchItem): WebSearchResultItem {
  return {
    resultId: item.resultId,
    title: item.title,
    url: item.url,
    host: item.host,
    snippet: item.snippet,
    hasDetail: item.detailExcerpt.length > item.snippet.length,
  };
}

/**
 * Formats a bounded page reply (for initial search or cached paging).
 */
export function formatWebSearchPageReply(
  cached: CachedWebSearch,
  options: {
    mode: "search" | "page";
    offset: number;
    pageSize: number;
    costUsd: number;
  },
): WebSearchToolReply {
  const totalResults = cached.results.length;
  const offset = Math.max(0, Math.floor(options.offset));
  const slice = cached.results.slice(offset, offset + options.pageSize);
  const nextOffset = offset + slice.length;
  const hasMore = nextOffset < totalResults;
  const nextCursor = hasMore ? encodeWebSearchCursor(cached.searchId, nextOffset) : null;
  const page = Math.floor(offset / options.pageSize) + 1;
  const anyPageItemTruncated = slice.some((item) => item.snippetTruncated);
  const truncated =
    cached.resultsTruncated ||
    anyPageItemTruncated ||
    (options.mode === "search" && cached.summaryTruncated);

  return {
    mode: options.mode,
    searchId: cached.searchId,
    query: cached.query,
    ...(options.mode === "search" && cached.summary ? { summary: cached.summary } : {}),
    results: slice.map(toCompactResultItem),
    totalResults,
    offset,
    page,
    pageSize: options.pageSize,
    returnedCount: slice.length,
    hasMore,
    nextCursor,
    truncated,
    costUsd: options.costUsd,
  };
}

/**
 * Formats a bounded single-result detail lookup reply from cache (zero spend).
 */
export function formatWebSearchDetailReply(
  cached: CachedWebSearch,
  resultId: string,
): WebSearchToolReply | null {
  const idx = cached.results.findIndex((item) => item.resultId === resultId);
  if (idx === -1) return null;
  const item = cached.results[idx]!;
  const pageSize = DEFAULT_WEB_SEARCH_PAGE_SIZE;
  const page = Math.floor(idx / pageSize) + 1;
  const nextOffset = idx + 1;
  const hasMore = nextOffset < cached.results.length;
  const nextCursor = hasMore ? encodeWebSearchCursor(cached.searchId, nextOffset) : null;

  return {
    mode: "detail",
    searchId: cached.searchId,
    query: cached.query,
    detail: {
      resultId: item.resultId,
      title: item.title,
      url: item.url,
      host: item.host,
      excerpt: item.detailExcerpt,
      originalChars: item.originalChars,
    },
    totalResults: cached.results.length,
    offset: idx,
    page,
    pageSize,
    returnedCount: 1,
    hasMore,
    nextCursor,
    truncated: item.detailTruncated,
    costUsd: 0,
  };
}

/**
 * Serializes a `WebSearchToolReply` to JSON while strictly guaranteeing that its
 * JSON-escaped UTF-8 byte length stays within `maxJsonBytes` (default 64 KiB).
 */
export function serializeBoundedWebSearchReply(
  reply: WebSearchToolReply,
  maxJsonBytes = MAX_AI_TOOL_RESULT_BYTES,
): string {
  const fits = (candidate: WebSearchToolReply): string | null => {
    const text = JSON.stringify(candidate);
    return utf8Bytes(JSON.stringify(text)) <= maxJsonBytes ? text : null;
  };

  let current: WebSearchToolReply = reply;
  const initial = fits(current);
  if (initial !== null) return initial;

  if (current.summary && current.summary.length > 200) {
    current = {
      ...current,
      summary: clampText(current.summary, 200).text,
      truncated: true,
    };
    const next = fits(current);
    if (next !== null) return next;
  }

  if (current.detail) {
    const baseDetail = current.detail;
    let limit = Math.min(baseDetail.excerpt.length, 2000);
    while (limit >= 64) {
      current = {
        ...current,
        detail: {
          ...baseDetail,
          excerpt: clampText(baseDetail.excerpt, limit).text,
        },
        truncated: true,
      };
      const next = fits(current);
      if (next !== null) return next;
      limit = Math.floor(limit / 2);
    }
    current = {
      ...current,
      detail: {
        ...baseDetail,
        excerpt: "",
      },
      truncated: true,
    };
    const next = fits(current);
    if (next !== null) return next;
  }

  if (current.results && current.results.length > 0) {
    const trimmedItems = [...current.results];
    while (trimmedItems.length > 0) {
      trimmedItems.pop();
      const nextOffset = current.offset + trimmedItems.length;
      const hasMore = nextOffset < current.totalResults;
      current = {
        ...current,
        results: trimmedItems,
        returnedCount: trimmedItems.length,
        hasMore,
        nextCursor: hasMore ? encodeWebSearchCursor(current.searchId, nextOffset) : null,
        truncated: true,
      };
      const next = fits(current);
      if (next !== null) return next;
    }
  }

  return JSON.stringify({
    mode: current.mode,
    searchId: current.searchId,
    query: clampText(current.query, 80).text,
    totalResults: current.totalResults,
    offset: current.offset,
    page: current.page,
    pageSize: current.pageSize,
    returnedCount: 0,
    hasMore: current.hasMore,
    nextCursor: current.nextCursor,
    truncated: true,
    costUsd: current.costUsd,
  });
}

/**
 * Per-tab bounded LRU cache for normalized web search results in main-process memory.
 */
export class WebSearchCache {
  private readonly byTab = new Map<string, Map<string, CachedWebSearch>>();
  private readonly maxPerTab: number;
  private readonly ttlMs: number;

  constructor(options?: { maxPerTab?: number; ttlMs?: number }) {
    this.maxPerTab = options?.maxPerTab ?? MAX_CACHED_SEARCHES_PER_TAB;
    this.ttlMs = options?.ttlMs ?? WEB_SEARCH_CACHE_TTL_MS;
  }

  private pruneTab(tabCache: Map<string, CachedWebSearch>, nowMs: number): void {
    const cutoff = nowMs - this.ttlMs;
    for (const [id, entry] of tabCache) {
      if (entry.createdAt <= cutoff) tabCache.delete(id);
    }
  }

  put(tabId: string, entry: CachedWebSearch, nowMs: number): void {
    let tabCache = this.byTab.get(tabId);
    if (!tabCache) {
      tabCache = new Map();
      this.byTab.set(tabId, tabCache);
    }
    this.pruneTab(tabCache, nowMs);
    tabCache.delete(entry.searchId);
    while (tabCache.size >= this.maxPerTab) {
      const oldestKey = tabCache.keys().next().value;
      if (oldestKey === undefined) break;
      tabCache.delete(oldestKey);
    }
    entry.lastAccessedAt = nowMs;
    tabCache.set(entry.searchId, entry);
  }

  get(tabId: string, searchId: string, nowMs: number): CachedWebSearch | null {
    const tabCache = this.byTab.get(tabId);
    if (!tabCache) return null;
    this.pruneTab(tabCache, nowMs);
    const found = tabCache.get(searchId);
    if (!found) return null;
    // Refresh LRU order.
    tabCache.delete(searchId);
    found.lastAccessedAt = nowMs;
    tabCache.set(searchId, found);
    return found;
  }

  clearTab(tabId: string): void {
    this.byTab.delete(tabId);
  }

  clearAll(): void {
    this.byTab.clear();
  }
}

export const WEB_SEARCH_TOOL_DEFINITION: OpenRouterToolDefinition = {
  type: "function",
  function: {
    name: WEB_SEARCH_TOOL_NAME,
    description:
      "Search the web via OpenRouter with bounded, paged results. Pass `query` for a new search (returns page 1 with compact snippets, summary, totalResults, hasMore, and nextCursor). Pass `cursor` (no `query`) to read the next cached page at zero extra cost. Pass `searchId` (or `cursor`) and `resultId` (such as `r1`) to fetch an expanded excerpt for one cached result at zero extra cost.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search query for a new web search (omit when paging with cursor or reading detail).",
        },
        maxResults: {
          type: "integer",
          minimum: 1,
          maximum: MAX_WEB_SEARCH_CACHED_RESULTS,
          description: `Maximum results to request and cache for a new search (default ${DEFAULT_WEB_SEARCH_MAX_RESULTS}, max ${MAX_WEB_SEARCH_CACHED_RESULTS}).`,
        },
        pageSize: {
          type: "integer",
          minimum: MIN_WEB_SEARCH_PAGE_SIZE,
          maximum: MAX_WEB_SEARCH_PAGE_SIZE,
          description: `Results per page (default ${DEFAULT_WEB_SEARCH_PAGE_SIZE}, range ${MIN_WEB_SEARCH_PAGE_SIZE}..${MAX_WEB_SEARCH_PAGE_SIZE}).`,
        },
        cursor: {
          type: "string",
          description:
            "Opaque nextCursor from a previous web_search reply to read the next cached page at zero extra spend.",
        },
        searchId: {
          type: "string",
          description:
            "Cached searchId returned by a previous web_search reply (used with resultId for single-result detail lookup).",
        },
        resultId: {
          type: "string",
          description:
            "Single result identifier (for example `r1`) to inspect an expanded bounded excerpt from a cached search at zero extra spend.",
        },
      },
      additionalProperties: false,
    },
  },
};
