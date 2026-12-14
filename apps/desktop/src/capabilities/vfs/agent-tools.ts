import { Worker } from "node:worker_threads";
import { z } from "zod";
import { APP_TAB_TYPE } from "../../canvas-records/contract.ts";
import type { ArtifactStore } from "../../library/store.ts";
import type { Workspace } from "../../workspace/contract.ts";
import { checkAppVfsPauseReason } from "../app-state.ts";
import { FileError, normalizePath } from "./paths.ts";
import type { AppVfsBackend, VfsAuthor } from "./types.ts";

const MAX_READ_CHARS = 64 * 1024;
const MAX_LINE_CHARS = 2000;
const DEFAULT_READ_LINES = 200;
const MAX_READ_LINES = 2000;
const MAX_LIST_ENTRIES = 500;
const MAX_GLOB_MATCHES = 500;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const MAX_GREP_LINE_CHARS = 400;
const GREP_TIMEOUT_MS = 2000;
const BINARY_SAMPLE_BYTES = 8192;
const REGEX_META_RE = /[\\^$.*+?()[\]{}|]/;

const textEncoder = new TextEncoder();

export type VfsToolAnswer = {
  readonly ok: boolean;
  readonly text: string;
};

export type VfsAgentTool = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly input: z.ZodRawShape;
  readonly call: (input: Record<string, unknown>) => Promise<VfsToolAnswer>;
};

export type VfsToolsProviderContext = {
  readonly target: { readonly tabId: string; readonly cardId: string };
  readonly harness: string;
  readonly getTurnId: () => string | undefined;
};

/** Decodes UTF-8 text or returns null when the payload appears binary. */
export function decodeUtf8Text(bytes: Uint8Array): string | null {
  const sampleLen = Math.min(bytes.byteLength, BINARY_SAMPLE_BYTES);
  for (let i = 0; i < sampleLen; i++) {
    if (bytes[i] === 0) return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

type CharMatcher = (ch: string) => boolean;

type NfaState = {
  readonly eps: number[];
  readonly edges: { readonly match: CharMatcher; readonly to: number }[];
};

const matchAnyChar: CharMatcher = () => true;
const matchNotSlash: CharMatcher = (ch) => ch !== "/";
const matchSlash: CharMatcher = (ch) => ch === "/";

function parseGlobCharClass(inner: string): CharMatcher {
  const negated = inner.startsWith("!") || inner.startsWith("^");
  const body = negated ? inner.slice(1) : inner;
  const chars = new Set<string>();
  const ranges: [number, number][] = [];
  let i = 0;
  while (i < body.length) {
    if (i + 2 < body.length && body[i + 1] === "-") {
      const lo = body.charCodeAt(i);
      const hi = body.charCodeAt(i + 2);
      ranges.push(lo <= hi ? [lo, hi] : [hi, lo]);
      i += 3;
      continue;
    }
    chars.add(body[i]!);
    i += 1;
  }
  return (ch) => {
    let matched = chars.has(ch);
    if (!matched && ranges.length > 0) {
      const code = ch.charCodeAt(0);
      for (const [lo, hi] of ranges) {
        if (code >= lo && code <= hi) {
          matched = true;
          break;
        }
      }
    }
    return negated ? !matched && ch !== "/" : matched;
  };
}

function findMatchingBrace(pattern: string, openIndex: number, end: number): number {
  let depth = 0;
  for (let i = openIndex; i < end; i++) {
    const ch = pattern[i]!;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelOptions(pattern: string, start: number, end: number): [number, number][] {
  const options: [number, number][] = [];
  let depth = 0;
  let segStart = start;
  for (let i = start; i < end; i++) {
    const ch = pattern[i]!;
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    else if (ch === "," && depth === 0) {
      options.push([segStart, i]);
      segStart = i + 1;
    }
  }
  options.push([segStart, end]);
  return options;
}

function compileGlobRange(
  states: NfaState[],
  pattern: string,
  start: number,
  end: number,
  fromState: number,
  toState: number,
): void {
  const addState = (): number => {
    const id = states.length;
    states.push({ eps: [], edges: [] });
    return id;
  };
  let curr = fromState;
  let i = start;
  while (i < end) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (i + 1 < end && pattern[i + 1] === "*") {
        if (i + 2 < end && pattern[i + 2] === "/") {
          const loop = addState();
          const next = addState();
          states[curr]!.eps.push(loop, next);
          states[loop]!.edges.push(
            { match: matchAnyChar, to: loop },
            { match: matchSlash, to: next },
          );
          curr = next;
          i += 3;
          continue;
        }
        const loop = addState();
        const next = addState();
        states[curr]!.eps.push(loop);
        states[loop]!.edges.push({ match: matchAnyChar, to: loop });
        states[loop]!.eps.push(next);
        curr = next;
        i += 2;
        continue;
      }
      const loop = addState();
      const next = addState();
      states[curr]!.eps.push(loop);
      states[loop]!.edges.push({ match: matchNotSlash, to: loop });
      states[loop]!.eps.push(next);
      curr = next;
      i += 1;
      continue;
    }
    if (ch === "?") {
      const next = addState();
      states[curr]!.edges.push({ match: matchNotSlash, to: next });
      curr = next;
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1 && close < end) {
        const matcher = parseGlobCharClass(pattern.slice(i + 1, close));
        const next = addState();
        states[curr]!.edges.push({ match: matcher, to: next });
        curr = next;
        i = close + 1;
        continue;
      }
    }
    if (ch === "{") {
      const close = findMatchingBrace(pattern, i, end);
      if (close > i + 1) {
        const join = addState();
        for (const [optStart, optEnd] of splitTopLevelOptions(pattern, i + 1, close)) {
          const branch = addState();
          states[curr]!.eps.push(branch);
          compileGlobRange(states, pattern, optStart, optEnd, branch, join);
        }
        curr = join;
        i = close + 1;
        continue;
      }
    }
    const literal = ch;
    const next = addState();
    states[curr]!.edges.push({ match: (c) => c === literal, to: next });
    curr = next;
    i += 1;
  }
  states[curr]!.eps.push(toState);
}

/**
 * Compiles a Unix-style glob pattern (`*`, `**`, `?`, `{a,b}`, `[abc]`) into a
 * linear-time Thompson NFA matcher with zero exponential backtracking.
 */
export function compileGlobMatcher(pattern: string): (candidate: string) => boolean {
  const states: NfaState[] = [
    { eps: [], edges: [] },
    { eps: [], edges: [] },
  ];
  const startState = 0;
  const acceptState = 1;
  compileGlobRange(states, pattern, 0, pattern.length, startState, acceptState);

  const seen = new Uint32Array(states.length);
  const stack: number[] = [];
  let stamp = 0;

  const addEpsilonClosure = (target: number[], root: number) => {
    if (seen[root] === stamp) return;
    seen[root] = stamp;
    stack.length = 0;
    stack.push(root);
    while (stack.length > 0) {
      const s = stack.pop()!;
      target.push(s);
      const eps = states[s]!.eps;
      for (let i = 0; i < eps.length; i++) {
        const next = eps[i]!;
        if (seen[next] !== stamp) {
          seen[next] = stamp;
          stack.push(next);
        }
      }
    }
  };

  return (candidate: string): boolean => {
    let current: number[] = [];
    let next: number[] = [];
    stamp += 1;
    if (stamp === 0xffffffff) {
      seen.fill(0);
      stamp = 1;
    }
    addEpsilonClosure(current, startState);
    for (let i = 0; i < candidate.length; i++) {
      if (current.length === 0) return false;
      const ch = candidate[i]!;
      next.length = 0;
      stamp += 1;
      if (stamp === 0xffffffff) {
        seen.fill(0);
        stamp = 1;
      }
      for (let j = 0; j < current.length; j++) {
        const edges = states[current[j]!]!.edges;
        for (let k = 0; k < edges.length; k++) {
          const edge = edges[k]!;
          if (edge.match(ch)) addEpsilonClosure(next, edge.to);
        }
      }
      const swap = current;
      current = next;
      next = swap;
    }
    return current.includes(acceptState);
  };
}

type GrepMatch = { path: string; line: number; text: string };

const GREP_WORKER_CODE = `
const { parentPort, workerData } = require("node:worker_threads");
const regex = new RegExp(workerData.pattern, workerData.flags);
const maxLineLen = workerData.maxLineLen;
parentPort.on("message", ({ path, text, remaining }) => {
  const lines = text.split(/\\r?\\n/);
  const matches = [];
  let truncated = false;
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    if (!regex.test(lineText)) continue;
    if (matches.length >= remaining) {
      truncated = true;
      break;
    }
    matches.push({
      path,
      line: i + 1,
      text: lineText.length > maxLineLen ? lineText.slice(0, maxLineLen) + "\\u2026" : lineText,
    });
  }
  parentPort.postMessage({ matches, truncated });
});
`;

class GrepWorkerSession {
  private readonly worker: Worker;
  private readonly deadline: number;
  private readonly timeoutMs: number;
  private dead = false;

  constructor(pattern: string, flags: string, timeoutMs: number) {
    this.timeoutMs = timeoutMs;
    this.deadline = Date.now() + timeoutMs;
    this.worker = new Worker(GREP_WORKER_CODE, {
      eval: true,
      workerData: { pattern, flags, maxLineLen: MAX_GREP_LINE_CHARS },
    });
  }

  searchFile(
    path: string,
    text: string,
    remaining: number,
  ): Promise<
    { ok: true; matches: GrepMatch[]; truncated: boolean } | { ok: false; error: string }
  > {
    if (this.dead) {
      return Promise.resolve({
        ok: false,
        error: `Regular expression search timed out after ${this.timeoutMs}ms (pattern may cause catastrophic backtracking). Simplify the pattern or narrow the search path.`,
      });
    }
    const remainingMs = this.deadline - Date.now();
    if (remainingMs <= 0) {
      this.close();
      return Promise.resolve({
        ok: false,
        error: `Regular expression search timed out after ${this.timeoutMs}ms (pattern may cause catastrophic backtracking). Simplify the pattern or narrow the search path.`,
      });
    }
    return new Promise((resolve) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.worker.off("message", onMessage);
        this.worker.off("error", onError);
        this.worker.off("exit", onExit);
      };
      const finish = (
        result:
          | { ok: true; matches: GrepMatch[]; truncated: boolean }
          | { ok: false; error: string },
      ) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const onMessage = (msg: { matches: GrepMatch[]; truncated: boolean }) => {
        finish({ ok: true, matches: msg.matches, truncated: msg.truncated });
      };
      const onError = (err: Error) => {
        this.close();
        finish({ ok: false, error: err.message });
      };
      const onExit = (code: number) => {
        this.dead = true;
        finish({ ok: false, error: `Search worker exited unexpectedly (code ${code}).` });
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this.close();
        resolve({
          ok: false,
          error: `Regular expression search timed out after ${this.timeoutMs}ms (pattern may cause catastrophic backtracking). Simplify the pattern or narrow the search path.`,
        });
      }, remainingMs);

      this.worker.once("message", onMessage);
      this.worker.once("error", onError);
      this.worker.once("exit", onExit);
      this.worker.postMessage({ path, text, remaining });
    });
  }

  close(): void {
    if (this.dead) return;
    this.dead = true;
    void this.worker.terminate().catch(() => {});
  }
}

function summarizeArgs(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  if (toolName === "vfs_write") {
    return {
      path: input.path,
      contentLength: typeof input.content === "string" ? input.content.length : 0,
      ...(input.ifVersion !== undefined ? { ifVersion: input.ifVersion } : {}),
      ...(input.parents !== undefined ? { parents: input.parents } : {}),
    };
  }
  if (toolName === "vfs_patch") {
    return {
      path: input.path,
      oldLength: typeof input.old_string === "string" ? input.old_string.length : 0,
      newLength: typeof input.new_string === "string" ? input.new_string.length : 0,
      ...(input.replace_all ? { replace_all: true } : {}),
      ...(input.ifVersion !== undefined ? { ifVersion: input.ifVersion } : {}),
    };
  }
  return input;
}

function relativeToBase(fullPath: string, basePath: string): string {
  if (basePath === "/") return fullPath.startsWith("/") ? fullPath.slice(1) : fullPath;
  const prefix = `${basePath}/`;
  return fullPath.startsWith(prefix) ? fullPath.slice(prefix.length) : fullPath;
}

function formatLineNumbered(
  path: string,
  version: number,
  size: number,
  text: string,
  offset: number,
  limit: number,
): string {
  const lines = text.length === 0 ? [] : text.split(/\r?\n/);
  const totalLines = lines.length;
  const startIndex = Math.max(0, offset - 1);
  if (totalLines === 0) {
    return `${path} (v${version}, ${size} bytes, empty file)`;
  }
  if (startIndex >= totalLines) {
    return `${path} (v${version}, ${size} bytes, ${totalLines} lines; offset ${offset} is past end of file)`;
  }
  const endIndex = Math.min(totalLines, startIndex + limit);
  const maxHeaderLen =
    `${path} (v${version}, ${size} bytes, lines ${totalLines}-${totalLines} of ${totalLines}, truncated)`
      .length + 1;
  const bodyBudget = Math.max(0, MAX_READ_CHARS - maxHeaderLen);
  const numbered: string[] = [];
  let charCount = 0;
  let truncatedByChars = false;
  let truncatedLine = false;
  let shownEnd = startIndex;
  for (let idx = startIndex; idx < endIndex; idx++) {
    const rawLine = lines[idx]!;
    let lineText = rawLine;
    if (rawLine.length > MAX_LINE_CHARS) {
      const omitted = rawLine.length - MAX_LINE_CHARS;
      lineText = `${rawLine.slice(0, MAX_LINE_CHARS)}… [line truncated, ${omitted} more chars]`;
      truncatedLine = true;
    }
    const lineNo = String(idx + 1).padStart(4, " ");
    const formatted = `${lineNo}\t${lineText}`;
    const separator = numbered.length > 0 ? 1 : 0;
    if (charCount + separator + formatted.length > bodyBudget) {
      truncatedByChars = true;
      if (numbered.length === 0 && bodyBudget > 0) {
        const marker = "… [output truncated]";
        const clipped =
          bodyBudget > marker.length
            ? `${formatted.slice(0, bodyBudget - marker.length)}${marker}`
            : formatted.slice(0, bodyBudget);
        numbered.push(clipped);
        shownEnd = idx + 1;
      }
      break;
    }
    numbered.push(formatted);
    charCount += separator + formatted.length;
    shownEnd = idx + 1;
  }
  const truncated = truncatedByChars || truncatedLine || shownEnd < totalLines;
  const header = `${path} (v${version}, ${size} bytes, lines ${startIndex + 1}-${shownEnd} of ${totalLines}${
    truncated ? ", truncated" : ""
  })`;
  return `${header}\n${numbered.join("\n")}`;
}

function parseInput<T extends z.ZodRawShape>(
  params: T,
  raw: Record<string, unknown>,
): z.infer<z.ZodObject<T>> | string {
  const parsed = z.object(params).safeParse(raw);
  return parsed.success
    ? parsed.data
    : `Invalid input: ${z.prettifyError(parsed.error).slice(0, 600)}`;
}

export type VfsPausePolicy = "block-all" | "block-live-writes";

export type VfsToolOp =
  | "list"
  | "stat"
  | "read"
  | "write"
  | "patch"
  | "mkdir"
  | "move"
  | "delete"
  | "glob"
  | "grep";

export type VfsToolErrorCode = "denied" | "app-paused" | "invalid" | "error";

export type VfsToolExecutionResult =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly code: VfsToolErrorCode; readonly error: string };

export type VfsBackendResolution =
  | {
      readonly backend: AppVfsBackend;
      readonly staging: boolean;
      readonly sessionId?: string;
    }
  | {
      readonly error: string;
    };

export type VfsBackendResolver = (
  tabId: string,
  turnId?: string | null,
) => VfsBackendResolution | null | Promise<VfsBackendResolution | null>;

export type ResolvedVfsBackend =
  | { readonly ok: true; readonly backend: AppVfsBackend; readonly staging: boolean }
  | { readonly ok: false; readonly error: string; readonly staging: boolean };

type VfsToolRunContext = {
  readonly tabId: string;
  readonly actor: VfsAuthor;
  readonly vfs: AppVfsBackend;
};

type VfsToolRunOutcome =
  | { readonly ok: true; readonly data: unknown }
  | { readonly ok: false; readonly code?: "invalid" | "error"; readonly error: string };

export type VfsToolSpec = {
  readonly op: VfsToolOp;
  readonly name: `vfs_${VfsToolOp}`;
  readonly write: boolean;
  readonly label: string;
  readonly description: string;
  readonly input: z.ZodRawShape;
  readonly parseAndRun: (
    rawInput: Record<string, unknown>,
    ctx: VfsToolRunContext,
  ) => Promise<VfsToolRunOutcome>;
};

function defineVfsToolSpec<T extends z.ZodRawShape>({
  op,
  write,
  label,
  description,
  input,
  run,
}: {
  op: VfsToolOp;
  write: boolean;
  label: string;
  description: string;
  input: T;
  run: (args: z.infer<z.ZodObject<T>>, ctx: VfsToolRunContext) => Promise<VfsToolRunOutcome>;
}): VfsToolSpec {
  return {
    op,
    name: `vfs_${op}`,
    write,
    label,
    description,
    input,
    async parseAndRun(rawInput, ctx) {
      const parsed = parseInput(input, rawInput);
      if (typeof parsed === "string") {
        return { ok: false, code: "invalid", error: parsed };
      }
      return run(parsed, ctx);
    },
  };
}

export const VFS_TOOL_SPECS: readonly VfsToolSpec[] = [
  defineVfsToolSpec({
    op: "list",
    write: false,
    label: "List app files",
    description:
      'List direct entries in a directory of this app\'s private virtual filesystem (default "/"). Folders appear before files. Only accesses app VFS data, never prototype code records.',
    input: {
      path: z.string().max(1024).optional(),
    },
    async run({ path }, { tabId, vfs }) {
      const target = path ?? "/";
      const entries = await vfs.list(tabId, target);
      const total = entries.length;
      const truncated = total > MAX_LIST_ENTRIES;
      const shown = truncated ? entries.slice(0, MAX_LIST_ENTRIES) : entries;
      return {
        ok: true,
        data: {
          path: normalizePath(target),
          total,
          truncated,
          ...(truncated
            ? {
                note: `Showing first ${MAX_LIST_ENTRIES} of ${total} entries. Narrow the path or use vfs_glob to filter.`,
              }
            : {}),
          entries: shown.map((entry) => ({
            path: entry.path,
            name: entry.name,
            folder: entry.folder,
            size: entry.size,
            version: entry.version,
            modified: entry.modified,
          })),
        },
      };
    },
  }),

  defineVfsToolSpec({
    op: "stat",
    write: false,
    label: "Stat app file",
    description:
      "Inspect metadata (id, path, name, folder, size, version, modified) for one entry in this app's virtual filesystem.",
    input: {
      path: z.string().min(1).max(1024),
    },
    async run({ path }, { tabId, vfs }) {
      const entry = await vfs.stat(tabId, path);
      return { ok: true, data: entry };
    },
  }),

  defineVfsToolSpec({
    op: "read",
    write: false,
    label: "Read app file",
    description:
      "Read a UTF-8 text file from this app's virtual filesystem with 1-based line numbers. Supports optional 1-based `offset` and line `limit` (default 200). Refuses binary files with their byte size.",
    input: {
      path: z.string().min(1).max(1024),
      offset: z.number().int().min(1).optional(),
      limit: z.number().int().min(1).max(MAX_READ_LINES).optional(),
    },
    async run({ path, offset, limit }, { tabId, vfs }) {
      const { entry, bytes } = await vfs.read(tabId, path);
      const text = decodeUtf8Text(bytes);
      if (text === null) {
        return {
          ok: false,
          code: "error",
          error: `Cannot read binary file "${entry.path}" (${entry.size} bytes) as text.`,
        };
      }
      return {
        ok: true,
        data: {
          text: formatLineNumbered(
            entry.path,
            entry.version,
            entry.size,
            text,
            offset ?? 1,
            limit ?? DEFAULT_READ_LINES,
          ),
        },
      };
    },
  }),

  defineVfsToolSpec({
    op: "write",
    write: true,
    label: "Write app file",
    description:
      "Create or overwrite a UTF-8 text file in this app's virtual filesystem. Pass `ifVersion: null` to require creation only, or `ifVersion: N` for optimistic concurrency. `parents` defaults to true.",
    input: {
      path: z.string().min(1).max(1024),
      content: z.string(),
      ifVersion: z.number().int().min(0).nullable().optional(),
      parents: z.boolean().optional(),
    },
    async run({ path, content, ifVersion, parents }, { tabId, actor, vfs }) {
      const applied = await vfs.apply(
        tabId,
        [
          {
            op: "write",
            ref: path,
            bytes: textEncoder.encode(content),
            ...(ifVersion !== undefined ? { ifVersion } : {}),
            parents: parents ?? true,
          },
        ],
        actor,
      );
      const entry = applied.results[0]!;
      return {
        ok: true,
        data: {
          path: entry.path,
          version: entry.version,
          size: entry.size,
          modified: entry.modified,
        },
      };
    },
  }),

  defineVfsToolSpec({
    op: "patch",
    write: true,
    label: "Patch app file",
    description:
      "Replace exact text (`old_string` -> `new_string`) inside an existing UTF-8 file in this app's virtual filesystem. Fails if `old_string` is missing, or matches more than once unless `replace_all: true`.",
    input: {
      path: z.string().min(1).max(1024),
      old_string: z.string().min(1),
      new_string: z.string(),
      replace_all: z.boolean().optional(),
      ifVersion: z.number().int().min(1).optional(),
    },
    async run({ path, old_string, new_string, replace_all, ifVersion }, { tabId, actor, vfs }) {
      const { entry, bytes } = await vfs.read(tabId, path);
      if (ifVersion !== undefined && entry.version !== ifVersion) {
        throw new FileError(
          "VersionConflict",
          entry.path,
          `Version conflict for "${entry.path}": expected ${ifVersion}, found ${entry.version}.`,
        );
      }
      const text = decodeUtf8Text(bytes);
      if (text === null) {
        return {
          ok: false,
          code: "error",
          error: `Cannot patch binary file "${entry.path}" (${entry.size} bytes).`,
        };
      }
      const first = text.indexOf(old_string);
      if (first < 0) {
        return {
          ok: false,
          code: "error",
          error: `old_string was not found in "${entry.path}".`,
        };
      }
      let nextText: string;
      let replacements: number;
      if (replace_all) {
        const parts = text.split(old_string);
        replacements = parts.length - 1;
        nextText = parts.join(new_string);
      } else {
        const second = text.indexOf(old_string, first + 1);
        if (second >= 0) {
          return {
            ok: false,
            code: "error",
            error: `old_string matched multiple times in "${entry.path}". Include more surrounding context or pass replace_all: true.`,
          };
        }
        replacements = 1;
        nextText = text.slice(0, first) + new_string + text.slice(first + old_string.length);
      }
      const applied = await vfs.apply(
        tabId,
        [
          {
            op: "write",
            ref: entry.path,
            bytes: textEncoder.encode(nextText),
            ifVersion: entry.version,
            parents: false,
          },
        ],
        actor,
      );
      const updated = applied.results[0]!;
      return {
        ok: true,
        data: {
          path: updated.path,
          version: updated.version,
          size: updated.size,
          replacements,
        },
      };
    },
  }),

  defineVfsToolSpec({
    op: "mkdir",
    write: true,
    label: "Create app folder",
    description:
      "Create a directory in this app's virtual filesystem (`parents` defaults to true).",
    input: {
      path: z.string().min(1).max(1024),
      parents: z.boolean().optional(),
    },
    async run({ path, parents }, { tabId, actor, vfs }) {
      const applied = await vfs.apply(
        tabId,
        [{ op: "mkdir", path, parents: parents ?? true }],
        actor,
      );
      return { ok: true, data: applied.results[0] };
    },
  }),

  defineVfsToolSpec({
    op: "move",
    write: true,
    label: "Move app file",
    description:
      "Move or rename a file or folder in this app's virtual filesystem. Set `overwrite: true` to replace an existing file.",
    input: {
      from: z.string().min(1).max(1024),
      to: z.string().min(1).max(1024),
      overwrite: z.boolean().optional(),
      parents: z.boolean().optional(),
    },
    async run({ from, to, overwrite, parents }, { tabId, actor, vfs }) {
      const applied = await vfs.apply(
        tabId,
        [
          {
            op: "move",
            ref: from,
            to,
            overwrite: Boolean(overwrite),
            parents: parents ?? true,
          },
        ],
        actor,
      );
      return { ok: true, data: applied.results[0] };
    },
  }),

  defineVfsToolSpec({
    op: "delete",
    write: true,
    label: "Delete app file",
    description:
      "Soft-delete a file or folder in this app's virtual filesystem. Pass `recursive: true` for non-empty folders and optional `ifVersion` for optimistic concurrency.",
    input: {
      path: z.string().min(1).max(1024),
      recursive: z.boolean().optional(),
      ifVersion: z.number().int().min(0).optional(),
    },
    async run({ path, recursive, ifVersion }, { tabId, actor, vfs }) {
      await vfs.apply(
        tabId,
        [
          {
            op: "remove",
            ref: path,
            recursive: Boolean(recursive),
            ...(ifVersion !== undefined ? { ifVersion } : {}),
          },
        ],
        actor,
      );
      return { ok: true, data: { deleted: normalizePath(path) } };
    },
  }),

  defineVfsToolSpec({
    op: "glob",
    write: false,
    label: "Find app files",
    description:
      'Find entries in this app\'s virtual filesystem matching a glob pattern such as "**/*.md" or "data/*.json". Optional `path` narrows the starting folder.',
    input: {
      pattern: z.string().min(1).max(256),
      path: z.string().max(1024).optional(),
    },
    async run({ pattern, path }, { tabId, vfs }) {
      const basePath = normalizePath(path ?? "/");
      const entries = await vfs.walk(tabId, basePath);
      const anchored = pattern.startsWith("/");
      const matcher = compileGlobMatcher(anchored ? pattern.slice(1) : pattern);
      const matches: { path: string; folder: boolean; size: number; version: number }[] = [];
      let truncated = false;
      for (const entry of entries) {
        const candidate = anchored ? entry.path.slice(1) : relativeToBase(entry.path, basePath);
        if (!matcher(candidate)) continue;
        if (matches.length >= MAX_GLOB_MATCHES) {
          truncated = true;
          break;
        }
        matches.push({
          path: entry.path,
          folder: entry.folder,
          size: entry.size,
          version: entry.version,
        });
      }
      return { ok: true, data: { matches, truncated } };
    },
  }),

  defineVfsToolSpec({
    op: "grep",
    write: false,
    label: "Search app files",
    description:
      "Search UTF-8 text files in this app's virtual filesystem with a regular expression. Optional `path` narrows the folder, `glob` filters file names/paths, and `caseSensitive` defaults to true.",
    input: {
      pattern: z.string().min(1).max(512),
      path: z.string().max(1024).optional(),
      glob: z.string().max(256).optional(),
      caseSensitive: z.boolean().optional(),
    },
    async run({ pattern, path, glob, caseSensitive }, { tabId, vfs }) {
      const flags = caseSensitive === false ? "i" : "";
      const isLiteral = !REGEX_META_RE.test(pattern);
      if (!isLiteral) {
        try {
          const validated = new RegExp(pattern, flags);
          if (!validated)
            return { ok: false, code: "invalid", error: "Invalid regular expression." };
        } catch (error) {
          return {
            ok: false,
            code: "invalid",
            error: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
      }
      const basePath = normalizePath(path ?? "/");
      const entries = await vfs.walk(tabId, basePath);
      const globHasSlash = Boolean(glob?.includes("/"));
      const globAnchored = Boolean(glob?.startsWith("/"));
      const globMatcher = glob ? compileGlobMatcher(globAnchored ? glob.slice(1) : glob) : null;
      const matches: GrepMatch[] = [];
      let truncated = false;
      const literalNeedle = caseSensitive === false ? pattern.toLowerCase() : pattern;
      let workerSession: GrepWorkerSession | null = null;

      try {
        for (const entry of entries) {
          if (entry.folder) continue;
          if (entry.size > MAX_GREP_FILE_BYTES) continue;
          if (globMatcher) {
            const candidate = globHasSlash
              ? globAnchored
                ? entry.path.slice(1)
                : relativeToBase(entry.path, basePath)
              : entry.name;
            if (!globMatcher(candidate)) continue;
          }
          const { bytes } = await vfs.read(tabId, entry.path);
          const text = decodeUtf8Text(bytes);
          if (text === null) continue;

          if (isLiteral) {
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              const lineText = lines[i]!;
              const haystack = caseSensitive === false ? lineText.toLowerCase() : lineText;
              if (!haystack.includes(literalNeedle)) continue;
              if (matches.length >= MAX_GREP_MATCHES) {
                truncated = true;
                break;
              }
              matches.push({
                path: entry.path,
                line: i + 1,
                text:
                  lineText.length > MAX_GREP_LINE_CHARS
                    ? `${lineText.slice(0, MAX_GREP_LINE_CHARS)}…`
                    : lineText,
              });
            }
          } else {
            if (!workerSession) {
              workerSession = new GrepWorkerSession(pattern, flags, GREP_TIMEOUT_MS);
            }
            const res = await workerSession.searchFile(
              entry.path,
              text,
              MAX_GREP_MATCHES - matches.length,
            );
            if (!res.ok) {
              return { ok: false, code: "error", error: res.error };
            }
            matches.push(...res.matches);
            if (res.truncated) {
              truncated = true;
              break;
            }
          }
          if (truncated) break;
        }
      } finally {
        workerSession?.close();
      }
      return { ok: true, data: { matches, truncated } };
    },
  }),
];

export const VFS_TOOL_NAMES: readonly `vfs_${VfsToolOp}`[] = VFS_TOOL_SPECS.map(
  (spec) => spec.name,
);

const VFS_SPEC_BY_KEY = new Map<string, VfsToolSpec>();
for (const spec of VFS_TOOL_SPECS) {
  VFS_SPEC_BY_KEY.set(spec.op, spec);
  VFS_SPEC_BY_KEY.set(spec.name, spec);
}

export function findVfsToolSpec(opOrName: string): VfsToolSpec | undefined {
  return VFS_SPEC_BY_KEY.get(opOrName);
}

export function isVfsWriteOp(opOrName: string): boolean {
  return Boolean(findVfsToolSpec(opOrName)?.write);
}

export function formatVfsToolData(op: VfsToolOp, data: unknown): string {
  if (op === "read") {
    return (data as { readonly text: string }).text;
  }
  return JSON.stringify(data);
}

export function formatVfsToolResult(op: VfsToolOp, result: VfsToolExecutionResult): VfsToolAnswer {
  if (!result.ok) {
    return { ok: false, text: result.error };
  }
  return { ok: true, text: formatVfsToolData(op, result.data) };
}

/**
 * Single host execution path for validated `vfs_*` tool operations (`list`, `stat`,
 * `read`, `write`, `patch`, `mkdir`, `move`, `delete`, `glob`, `grep`). Handles
 * backend resolution (including staging), dynamic `vfs` grant checks, paused-app
 * compatibility enforcement according to `pausePolicy`, input validation, and
 * `app_capability_log` auditing without JSON round-trips.
 */
export async function executeAppVfsOperation({
  artifacts,
  tabId,
  actor,
  op,
  input,
  causeId = null,
  pausePolicy = "block-live-writes",
  checkPaused,
  resolveBackend,
}: {
  artifacts: ArtifactStore;
  tabId: string;
  actor: VfsAuthor;
  op: string;
  input: Record<string, unknown>;
  causeId?: string | null;
  pausePolicy?: VfsPausePolicy;
  checkPaused?: () => Promise<string | null>;
  resolveBackend?: (turnId: string | null) => ResolvedVfsBackend | Promise<ResolvedVfsBackend>;
}): Promise<VfsToolExecutionResult> {
  const spec = findVfsToolSpec(op);
  if (!spec) {
    return { ok: false, code: "invalid", error: `Unknown VFS operation: ${op}` };
  }
  const started = Date.now();
  const toolName = spec.name;
  const resolved: ResolvedVfsBackend = resolveBackend
    ? await resolveBackend(causeId)
    : { ok: true, backend: artifacts.appVfs, staging: false };
  const loggedArgs = resolved.staging
    ? { ...summarizeArgs(toolName, input), staging: true }
    : summarizeArgs(toolName, input);

  if (!resolved.ok) {
    await artifacts.appCapabilities.recordLog({
      tabId,
      actor,
      capability: "vfs",
      method: toolName,
      args: loggedArgs,
      durationMs: Date.now() - started,
      status: "error",
      detail: resolved.error,
      causeId,
    });
    return { ok: false, code: "error", error: resolved.error };
  }

  const enabled = await artifacts.appCapabilities.isEnabled(tabId, "vfs");
  if (!enabled) {
    const detail = 'Capability "vfs" is turned off for this app.';
    await artifacts.appCapabilities.recordLog({
      tabId,
      actor,
      capability: "vfs",
      method: toolName,
      args: loggedArgs,
      durationMs: Date.now() - started,
      status: "denied",
      detail,
      causeId,
    });
    return { ok: false, code: "denied", error: detail };
  }

  const shouldCheckPause =
    checkPaused !== undefined &&
    (pausePolicy === "block-all" ||
      (pausePolicy === "block-live-writes" && spec.write && !resolved.staging));
  if (shouldCheckPause) {
    const pauseReason = await checkPaused();
    if (pauseReason) {
      await artifacts.appCapabilities.recordLog({
        tabId,
        actor,
        capability: "vfs",
        method: toolName,
        args: loggedArgs,
        durationMs: Date.now() - started,
        status: "denied",
        detail: pauseReason,
        causeId,
      });
      return { ok: false, code: "app-paused", error: pauseReason };
    }
  }

  try {
    const outcome = await spec.parseAndRun(input, { tabId, actor, vfs: resolved.backend });
    if (!outcome.ok) {
      await artifacts.appCapabilities.recordLog({
        tabId,
        actor,
        capability: "vfs",
        method: toolName,
        args: loggedArgs,
        durationMs: Date.now() - started,
        status: "error",
        detail: outcome.error,
        causeId,
      });
      return { ok: false, code: outcome.code ?? "error", error: outcome.error };
    }
    await artifacts.appCapabilities.recordLog({
      tabId,
      actor,
      capability: "vfs",
      method: toolName,
      args: loggedArgs,
      durationMs: Date.now() - started,
      status: "ok",
      detail: null,
      causeId,
    });
    return { ok: true, data: outcome.data };
  } catch (error) {
    const detail =
      error instanceof FileError
        ? `${error.reason}: ${error.detail}`
        : error instanceof Error
          ? error.message
          : String(error);
    await artifacts.appCapabilities.recordLog({
      tabId,
      actor,
      capability: "vfs",
      method: toolName,
      args: loggedArgs,
      durationMs: Date.now() - started,
      status: "error",
      detail,
      causeId,
    });
    return { ok: false, code: "error", error: detail };
  }
}

/**
 * Builds the 10 standard `vfs_*` agent file tools scoped strictly to one app tab's VFS.
 * Every call delegates to `executeAppVfsOperation`, preserving dynamic grant checks,
 * paused-app enforcement, per-turn staging binding (no silent fallback to live VFS),
 * and `app_capability_log` auditing.
 */
export function buildAppVfsAgentTools({
  artifacts,
  tabId,
  harness,
  actor: explicitActor,
  getTurnId,
  resolveVfsBackend,
  checkPaused,
  pausePolicy = "block-live-writes",
}: {
  artifacts: ArtifactStore;
  tabId: string;
  harness: string;
  actor?: VfsAuthor;
  getTurnId: () => string | undefined;
  resolveVfsBackend?: VfsBackendResolver;
  checkPaused?: () => Promise<string | null>;
  pausePolicy?: VfsPausePolicy;
}): VfsAgentTool[] {
  const actor: VfsAuthor = explicitActor ?? `agent:${harness}`;
  // Remember per-turn staging session binding so a turn that began on staging never silently
  // falls back to live VFS if the staging session disappears mid-turn.
  const turnStagingBindings = new Map<string, string | null>();
  const initialTurnId = getTurnId();
  const initialBindingPromise =
    initialTurnId !== undefined && resolveVfsBackend
      ? Promise.resolve(resolveVfsBackend(tabId, initialTurnId)).then(
          (initial) => {
            if (turnStagingBindings.has(initialTurnId)) return;
            if (initial && !("error" in initial) && initial.staging) {
              turnStagingBindings.set(initialTurnId, initial.sessionId ?? "staging");
            } else if (!initial || (!("error" in initial) && !initial.staging)) {
              turnStagingBindings.set(initialTurnId, null);
            }
          },
          () => {},
        )
      : Promise.resolve();

  const resolveBackend = async (turnId: string | null): Promise<ResolvedVfsBackend> => {
    await initialBindingPromise;
    const turnKey = turnId ?? "__untracked__";
    const resolved = (await resolveVfsBackend?.(tabId, turnId)) ?? null;
    if (resolved && "error" in resolved) {
      return { ok: false, error: resolved.error, staging: true };
    }
    const currentSessionId =
      resolved && resolved.staging ? (resolved.sessionId ?? "staging") : null;
    if (!turnStagingBindings.has(turnKey)) {
      turnStagingBindings.set(turnKey, currentSessionId);
    } else {
      const boundSessionId = turnStagingBindings.get(turnKey) ?? null;
      if (boundSessionId !== null && currentSessionId !== boundSessionId) {
        return {
          ok: false,
          error:
            "The staging migration copy for this turn is no longer active. Refusing to fall back to live app files.",
          staging: true,
        };
      }
      if (boundSessionId === null && currentSessionId !== null) {
        return {
          ok: false,
          error:
            "A staging migration copy started mid-turn. Refusing to switch between live and staged app files during an active turn.",
          staging: true,
        };
      }
    }
    return resolved
      ? { ok: true, backend: resolved.backend, staging: resolved.staging }
      : { ok: true, backend: artifacts.appVfs, staging: false };
  };

  return VFS_TOOL_SPECS.map((spec) => ({
    name: spec.name,
    label: spec.label,
    description: spec.description,
    input: spec.input,
    async call(rawInput) {
      const result = await executeAppVfsOperation({
        artifacts,
        tabId,
        actor,
        op: spec.op,
        input: rawInput,
        causeId: getTurnId() ?? null,
        pausePolicy,
        checkPaused,
        resolveBackend,
      });
      return formatVfsToolResult(spec.op, result);
    },
  }));
}

/**
 * Creates a generic extra-tools provider for CardChats that offers `vfs_*` tools
 * whenever the target belongs to an `app` tab with the `vfs` capability granted.
 */
export function createAppVfsToolsProvider({
  artifacts,
  workspace,
  resolveVfsBackend,
}: {
  artifacts: ArtifactStore;
  workspace: () => Promise<Workspace>;
  resolveVfsBackend?: VfsBackendResolver;
}): (context: VfsToolsProviderContext) => Promise<VfsAgentTool[]> {
  return async ({ target, harness, getTurnId }) => {
    const ws = await workspace();
    const tab = ws.tabs.find((entry) => entry.id === target.tabId);
    if (!tab || tab.type !== APP_TAB_TYPE) return [];
    const enabled = await artifacts.appCapabilities.isEnabled(target.tabId, "vfs");
    if (!enabled) return [];
    return buildAppVfsAgentTools({
      artifacts,
      tabId: target.tabId,
      harness,
      getTurnId,
      resolveVfsBackend,
      pausePolicy: "block-live-writes",
      checkPaused: () => checkAppVfsPauseReason(workspace, artifacts, target.tabId),
    });
  };
}
