import { formatUsd } from "../../capabilities/ai/config.ts";
import type { AppCapabilityLogEntry, AppLiveDriveTraceEntry } from "../../capabilities/contract.ts";
import {
  compareVfsEntries,
  type VfsChangeEvent,
  type VfsEntry,
} from "../../capabilities/vfs/types.ts";

export type ActivityKindFilter = "all" | "writes" | "issues";
export type ActivityActorFilter = "all" | "person" | "agent" | "model" | "app";

export type ActivityFilters = {
  readonly kind: ActivityKindFilter;
  readonly actor: ActivityActorFilter;
  readonly capability: string; // "all" or capability id
  readonly showReads: boolean;
};

export type ActivityDisplayRow = {
  readonly key: string;
  readonly entry: AppCapabilityLogEntry;
  readonly count: number;
  readonly earliestAt: number;
  readonly routineRead: boolean;
};

export type AppRuntimeError = {
  readonly id: string;
  readonly timestamp: number;
  readonly source: string;
  readonly message: string;
};

export type AppUiSnapshotItem = {
  readonly ref: string;
  readonly component: string;
  readonly label?: string;
  readonly row?: string;
  readonly section?: string;
  readonly confirm?: string;
  readonly offPage?: boolean;
  readonly pending?: boolean;
  readonly error?: string;
  readonly actions: readonly string[];
  readonly [key: string]: unknown;
};

export const MAX_RUNTIME_ERROR_MESSAGE_CHARS = 2_000;
const MAX_UI_SNAPSHOT_ITEMS = 1_000;
const MAX_SNAPSHOT_ACTIONS = 50;
const MAX_SNAPSHOT_EXTRA_KEYS = 20;
const MAX_SNAPSHOT_TEXT_CHARS = 500;
const MAX_SNAPSHOT_VALUE_CHARS = 200;
const MAX_COMPONENT_STATE_CHARS = 400;
const FORBIDDEN_SNAPSHOT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const META_SNAPSHOT_KEYS = new Set([
  "ref",
  "component",
  "label",
  "row",
  "section",
  "confirm",
  "offPage",
  "pending",
  "error",
  "actions",
  "items",
  "more",
  "text",
  "buttons",
  "source",
]);

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(1, maxChars - 1))}…`;
}

/** Formats and bounds an untrusted frame error payload for display in the console. */
export function formatRuntimeErrorMessage(raw: unknown): string {
  let text: string;
  if (typeof raw === "string") {
    text = raw;
  } else if (raw === undefined) {
    text = "Unknown error";
  } else if (typeof raw === "number" || typeof raw === "boolean" || typeof raw === "bigint") {
    text = String(raw);
  } else if (raw === null) {
    text = "null";
  } else {
    try {
      text = JSON.stringify(raw) ?? Object.prototype.toString.call(raw);
    } catch {
      text = Object.prototype.toString.call(raw);
    }
  }
  return truncateText(text, MAX_RUNTIME_ERROR_MESSAGE_CHARS);
}

function sanitizeSnapshotValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "bigint") return truncateText(value.toString(), MAX_SNAPSHOT_VALUE_CHARS);
  if (typeof value === "string") return truncateText(value, MAX_SNAPSHOT_VALUE_CHARS);
  if (typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    if (depth >= 2) return "[…]";
    const items: unknown[] = [];
    const limit = Math.min(value.length, 10);
    for (let i = 0; i < limit; i++) {
      const cleaned = sanitizeSnapshotValue(value[i], depth + 1);
      if (cleaned !== undefined) items.push(cleaned);
    }
    return items;
  }
  if (depth >= 2) return "{…}";
  const record: Record<string, unknown> = {};
  let count = 0;
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_SNAPSHOT_KEYS.has(key)) continue;
    const cleaned = sanitizeSnapshotValue(entry, depth + 1);
    if (cleaned === undefined) continue;
    record[truncateText(key, 64)] = cleaned;
    count += 1;
    if (count >= 10) break;
  }
  return record;
}

/**
 * Runtime-validates untrusted `prototype:snapshot` payloads from an app frame,
 * dropping malformed entries and bounding strings/nested values before rendering.
 */
export function parseUiSnapshotItems(raw: unknown): AppUiSnapshotItem[] {
  if (!Array.isArray(raw)) return [];
  const items: AppUiSnapshotItem[] = [];
  const limit = Math.min(raw.length, MAX_UI_SNAPSHOT_ITEMS);
  for (let i = 0; i < limit; i++) {
    const candidate = raw[i];
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const rec = candidate as Record<string, unknown>;
    if (typeof rec.ref !== "string" || rec.ref.trim().length === 0) continue;
    if (typeof rec.component !== "string" || rec.component.trim().length === 0) continue;

    const actions: string[] = [];
    if (Array.isArray(rec.actions)) {
      for (const action of rec.actions) {
        if (typeof action !== "string") continue;
        actions.push(truncateText(action, 100));
        if (actions.length >= MAX_SNAPSHOT_ACTIONS) break;
      }
    }

    const item: Record<string, unknown> = {
      ref: truncateText(rec.ref, 200),
      component: truncateText(rec.component, 120),
      actions,
    };
    if (typeof rec.label === "string")
      item.label = truncateText(rec.label, MAX_SNAPSHOT_TEXT_CHARS);
    if (typeof rec.row === "string") item.row = truncateText(rec.row, MAX_SNAPSHOT_TEXT_CHARS);
    if (typeof rec.section === "string") {
      item.section = truncateText(rec.section, MAX_SNAPSHOT_TEXT_CHARS);
    }
    if (typeof rec.confirm === "string") {
      item.confirm = truncateText(rec.confirm, MAX_SNAPSHOT_TEXT_CHARS);
    }
    if (typeof rec.error === "string")
      item.error = truncateText(rec.error, MAX_SNAPSHOT_TEXT_CHARS);
    if (typeof rec.offPage === "boolean") item.offPage = rec.offPage;
    if (typeof rec.pending === "boolean") item.pending = rec.pending;

    let extraKeys = 0;
    for (const [key, value] of Object.entries(rec)) {
      if (META_SNAPSHOT_KEYS.has(key) || FORBIDDEN_SNAPSHOT_KEYS.has(key)) continue;
      if (value === undefined) continue;
      const cleaned = sanitizeSnapshotValue(value, 0);
      if (cleaned === undefined) continue;
      item[truncateText(key, 64)] = cleaned;
      extraKeys += 1;
      if (extraKeys >= MAX_SNAPSHOT_EXTRA_KEYS) break;
    }

    items.push(item as AppUiSnapshotItem);
  }
  return items;
}

export const ROUTINE_READ_METHODS: ReadonlySet<string> = new Set([
  "stat",
  "list",
  "walk",
  "read",
  "readRange",
  "history",
  "snapshot",
  "ui_snapshot",
  "ui_query",
  "vfs_list",
  "vfs_stat",
  "vfs_read",
  "vfs_glob",
  "vfs_grep",
]);

const WRITE_METHODS: ReadonlySet<string> = new Set([
  "grant",
  "revoke",
  "open",
  "close",
  "broadcast",
  "navigate",
  "ui_act",
  "ui_navigate",
  "mkdir",
  "write",
  "rename",
  "move",
  "copy",
  "remove",
  "apply",
  "restore",
  "export",
  "vfs_write",
  "vfs_patch",
  "vfs_mkdir",
  "vfs_move",
  "vfs_delete",
  "migrate",
  "dry_run",
  "rollback",
  "staging_start",
  "staging_apply",
  "staging_discard",
]);

/** Routine read calls are hidden by default unless they failed or were denied. */
export function isRoutineRead(entry: AppCapabilityLogEntry): boolean {
  return entry.status === "ok" && ROUTINE_READ_METHODS.has(entry.method);
}

/** Identifies mutating or side-effecting capability calls for the Writes filter. */
export function isWriteEntry(entry: AppCapabilityLogEntry): boolean {
  if (ROUTINE_READ_METHODS.has(entry.method)) return false;
  return WRITE_METHODS.has(entry.method) || !entry.method.startsWith("read");
}

export function matchesActorFilter(actor: string, filter: ActivityActorFilter): boolean {
  if (filter === "all") return true;
  if (filter === "person") return actor === "person";
  if (filter === "app") return actor === "app";
  if (filter === "agent") return actor.startsWith("agent:") || actor === "cli";
  if (filter === "model") return actor.startsWith("model:");
  return true;
}

export function formatActorLabel(actor: string): string {
  if (actor === "person") return "You";
  if (actor === "app") return "App";
  if (actor === "cli") return "CLI agent";
  if (actor.startsWith("agent:")) return `Agent (${actor.slice("agent:".length)})`;
  if (actor.startsWith("model:")) return `Model (${actor.slice("model:".length)})`;
  return actor;
}

export function formatTimestamp(ms: number): string {
  const date = new Date(ms);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const ss = String(date.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

export function summarizeLogArgs(args: unknown): string {
  if (args === null || args === undefined) return "";
  if (typeof args === "string") return args;
  if (typeof args !== "object" || Array.isArray(args)) return JSON.stringify(args);
  const obj = args as Record<string, unknown>;
  if (obj.mode === "search" || obj.mode === "page" || obj.mode === "detail") {
    const parts: string[] = [];
    if (obj.mode === "search" && typeof obj.query === "string") {
      parts.push(`"${obj.query.slice(0, 48)}${obj.query.length > 48 ? "…" : ""}"`);
    } else if (obj.mode === "page") {
      parts.push(`page ${typeof obj.page === "number" ? obj.page : "?"}`);
    } else if (obj.mode === "detail" && typeof obj.resultId === "string") {
      parts.push(`detail ${obj.resultId}`);
    }
    if (typeof obj.returnedCount === "number" && typeof obj.totalResults === "number") {
      parts.push(`${obj.returnedCount}/${obj.totalResults} results`);
    }
    if (typeof obj.costUsd === "number" && obj.costUsd > 0) {
      parts.push(formatUsd(obj.costUsd));
    }
    return parts.join(" · ");
  }
  if (typeof obj.model === "string") {
    const parts = [obj.model];
    if (typeof obj.steps === "number") {
      parts.push(`${obj.steps} ${obj.steps === 1 ? "step" : "steps"}`);
    }
    if (typeof obj.toolCallCount === "number" && obj.toolCallCount > 0) {
      parts.push(`${obj.toolCallCount} ${obj.toolCallCount === 1 ? "tool" : "tools"}`);
    }
    if (typeof obj.costUsd === "number") {
      parts.push(formatUsd(obj.costUsd));
    }
    return parts.join(" · ");
  }
  if (typeof obj.path === "string") return obj.path;
  if (typeof obj.ref === "string") return obj.ref;
  if (obj.ref && typeof obj.ref === "object") {
    const refObj = obj.ref as Record<string, unknown>;
    if (typeof refObj.path === "string") return refObj.path;
    if (typeof refObj.id === "number") return `#${refObj.id}`;
  }
  if (typeof obj.url === "string") return obj.url;
  if (typeof obj.screen === "string") return `screen: ${obj.screen}`;
  if (typeof obj.tool === "string") return obj.tool;
  if (Array.isArray(obj.steps) && obj.steps.length > 0) {
    return obj.steps.filter((item): item is string => typeof item === "string").join(" → ");
  }
  if (typeof obj.id === "number") return `#${obj.id}`;
  if (typeof obj.id === "string") return obj.id;
  if (typeof obj.enabled === "boolean") return obj.enabled ? "enabled" : "disabled";
  if (typeof obj.opCount === "number") return `${obj.opCount} ops`;
  const compact = JSON.stringify(obj);
  return compact.length > 80 ? `${compact.slice(0, 77)}…` : compact;
}

function readCollapseSignature(entry: AppCapabilityLogEntry): string {
  return JSON.stringify([
    entry.actor,
    entry.capability,
    entry.method,
    entry.args ?? null,
    entry.causeId ?? null,
  ]);
}

/**
 * Filters capability log entries (ordered newest-first) and collapses consecutive
 * identical routine read rows into one entry with a repeat count badge.
 */
export function buildActivityRows(
  entries: readonly AppCapabilityLogEntry[],
  filters: ActivityFilters,
): { rows: ActivityDisplayRow[]; hiddenReadCount: number } {
  let hiddenReadCount = 0;
  const rows: ActivityDisplayRow[] = [];
  let lastSignature: string | null = null;

  for (const entry of entries) {
    if (!matchesActorFilter(entry.actor, filters.actor)) continue;
    if (filters.capability !== "all" && entry.capability !== filters.capability) continue;
    if (filters.kind === "issues" && entry.status === "ok") continue;
    if (filters.kind === "writes" && !isWriteEntry(entry)) continue;

    const routine = isRoutineRead(entry);
    if (routine && !filters.showReads && filters.kind === "all") {
      hiddenReadCount += 1;
      continue;
    }

    if (routine) {
      const signature = readCollapseSignature(entry);
      const prev = rows.at(-1);
      if (prev && prev.routineRead && lastSignature === signature) {
        rows[rows.length - 1] = {
          ...prev,
          // Keep the oldest entry ID in the run as the row key so expanding stays stable as new repeats arrive.
          key: String(entry.id),
          count: prev.count + 1,
          earliestAt: Math.min(prev.earliestAt, entry.createdAt),
        };
        continue;
      }
      lastSignature = signature;
      rows.push({
        key: String(entry.id),
        entry,
        count: 1,
        earliestAt: entry.createdAt,
        routineRead: true,
      });
      continue;
    }

    lastSignature = null;
    rows.push({
      key: String(entry.id),
      entry,
      count: 1,
      earliestAt: entry.createdAt,
      routineRead: false,
    });
  }

  return { rows, hiddenReadCount };
}

export function mergeLogEntries(
  existing: readonly AppCapabilityLogEntry[],
  incoming: readonly AppCapabilityLogEntry[],
  maxEntries = 1000,
): AppCapabilityLogEntry[] {
  const byId = new Map<number, AppCapabilityLogEntry>();
  for (const entry of existing) byId.set(entry.id, entry);
  for (const entry of incoming) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => b.id - a.id).slice(0, maxEntries);
}

/** Merges live UI drive trace entries in newest-first order, updating running entries in place. */
export function mergeDriveTraceEntries(
  existing: readonly AppLiveDriveTraceEntry[],
  incoming: readonly AppLiveDriveTraceEntry[],
  maxEntries = 100,
): AppLiveDriveTraceEntry[] {
  const byId = new Map<string, AppLiveDriveTraceEntry>();
  for (const entry of existing) byId.set(entry.driveId, entry);
  for (const entry of incoming) byId.set(entry.driveId, entry);
  return [...byId.values()].sort((a, b) => b.timestamp - a.timestamp).slice(0, maxEntries);
}

/**
 * Applies a live `VfsChangeEvent` to an existing sorted flat entry list.
 * Returns `needsReload: true` when a sequence gap or folder move/delete occurs so
 * the caller fetches a fresh snapshot for guaranteed consistency.
 */
export function applyVfsChangeEvent(
  current: { seq: number; entries: readonly VfsEntry[] },
  event: VfsChangeEvent,
): { seq: number; entries: VfsEntry[]; needsReload: boolean } {
  if (event.seq <= current.seq) {
    return { seq: current.seq, entries: [...current.entries], needsReload: false };
  }
  if (event.seq > current.seq + 1) {
    return { seq: current.seq, entries: [...current.entries], needsReload: true };
  }
  const { change } = event;
  if (change.kind === "moved" && change.entry.folder) {
    return { seq: current.seq, entries: [...current.entries], needsReload: true };
  }
  if (change.kind === "deleted" && change.folder) {
    const prefix = `${change.path}/`;
    const next = current.entries.filter(
      (item) => item.id !== change.id && !item.path.startsWith(prefix),
    );
    return { seq: event.seq, entries: next, needsReload: false };
  }
  if (change.kind === "deleted") {
    return {
      seq: event.seq,
      entries: current.entries.filter((item) => item.id !== change.id),
      needsReload: false,
    };
  }
  const next = current.entries.filter((item) => item.id !== change.entry.id);
  next.push(change.entry);
  return { seq: event.seq, entries: sortVfsTreeEntries(next), needsReload: false };
}

/** Sorts a flat list of VFS entries in pre-order tree traversal (folders before files). */
export function sortVfsTreeEntries(entries: readonly VfsEntry[]): VfsEntry[] {
  const byParent = new Map<number | null, VfsEntry[]>();
  for (const entry of entries) {
    let list = byParent.get(entry.parent);
    if (!list) {
      list = [];
      byParent.set(entry.parent, list);
    }
    list.push(entry);
  }
  for (const list of byParent.values()) list.sort(compareVfsEntries);
  const out: VfsEntry[] = [];
  const visit = (parentId: number | null) => {
    const children = byParent.get(parentId);
    if (!children) return;
    for (const child of children) {
      out.push(child);
      if (child.folder) visit(child.id);
    }
  };
  visit(null);
  return out;
}

export type VfsTreeRow = {
  readonly entry: VfsEntry;
  readonly depth: number;
};

/** Builds visible tree rows respecting collapsed folder paths. */
export function buildVisibleVfsRows(
  entries: readonly VfsEntry[],
  collapsed: ReadonlySet<string>,
): VfsTreeRow[] {
  const rows: VfsTreeRow[] = [];
  for (const entry of entries) {
    const segments = entry.path.split("/").filter(Boolean);
    let hidden = false;
    for (let i = 1; i < segments.length; i++) {
      const ancestor = `/${segments.slice(0, i).join("/")}`;
      if (collapsed.has(ancestor)) {
        hidden = true;
        break;
      }
    }
    if (hidden) continue;
    rows.push({ entry, depth: Math.max(0, segments.length - 1) });
  }
  return rows;
}

export const MAX_PREVIEW_TEXT_BYTES = 2 * 1024 * 1024;
export const MAX_PREVIEW_IMAGE_BYTES = 8 * 1024 * 1024;

const SAFE_IMAGE_MEDIA: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
};

function pathExtension(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

/** Returns the maximum byte size the Files tab will fetch over IPC for previewing a path. */
export function vfsPreviewReadLimit(path: string): { limit: number; isImage: boolean } {
  const isImage = pathExtension(path) in SAFE_IMAGE_MEDIA;
  return {
    limit: isImage ? MAX_PREVIEW_IMAGE_BYTES : MAX_PREVIEW_TEXT_BYTES,
    isImage,
  };
}

export function looksLikeUtf8Text(bytes: Uint8Array): boolean {
  const sampleLen = Math.min(bytes.byteLength, 8000);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/**
 * Picks a safe preview kind for `FileViews` inside the Debug Console.
 * HTML and SVG files are always mapped to `"text"` so untrusted app files never run
 * unsandboxed inside the Debug Console.
 */
export function vfsPreviewKind(
  path: string,
  bytes: Uint8Array,
): { kind: "markdown" | "image" | "text" | "binary"; mediaType: string; editable: boolean } {
  const ext = pathExtension(path);

  const imageMedia = SAFE_IMAGE_MEDIA[ext];
  if (imageMedia && bytes.byteLength <= MAX_PREVIEW_IMAGE_BYTES) {
    return { kind: "image", mediaType: imageMedia, editable: false };
  }
  if (bytes.byteLength <= MAX_PREVIEW_TEXT_BYTES && looksLikeUtf8Text(bytes)) {
    if (ext === "md" || ext === "markdown") {
      return { kind: "markdown", mediaType: "text/markdown", editable: true };
    }
    // HTML, SVG, JSON, JS, CSS, and plain text all preview as source text.
    return { kind: "text", mediaType: "text/plain", editable: true };
  }
  return { kind: "binary", mediaType: "application/octet-stream", editable: false };
}

export function formatByteSize(size: number): string {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / 1024 / 1024).toFixed(1)} MiB`;
}

function safeBoundedJson(value: unknown, maxChars: number): string {
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return truncateText(String(value), maxChars);
  }
  if (value === null) return "null";
  try {
    const serialized = JSON.stringify(value);
    return truncateText(serialized ?? Object.prototype.toString.call(value), maxChars);
  } catch {
    return truncateText(Object.prototype.toString.call(value), maxChars);
  }
}

/** Summarizes the live value/state fields on a ui-sdk `AgentComponent`. */
export function formatComponentState(item: AppUiSnapshotItem): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(item)) {
    if (META_SNAPSHOT_KEYS.has(key) || value === undefined) continue;
    if (key === "value") {
      parts.push(safeBoundedJson(value, MAX_SNAPSHOT_VALUE_CHARS));
    } else if (typeof value === "boolean") {
      parts.push(`${key}=${value ? "true" : "false"}`);
    } else if (typeof value === "number" || typeof value === "string") {
      parts.push(`${key}=${truncateText(String(value), MAX_SNAPSHOT_VALUE_CHARS)}`);
    } else if (value !== null) {
      parts.push(`${key}=${safeBoundedJson(value, MAX_SNAPSHOT_VALUE_CHARS)}`);
    }
  }
  return truncateText(parts.join(" · "), MAX_COMPONENT_STATE_CHARS);
}
