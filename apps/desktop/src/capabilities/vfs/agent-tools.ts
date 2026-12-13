import { z } from "zod";
import { APP_TAB_TYPE } from "../../canvas-records/contract.ts";
import type { ArtifactStore } from "../../library/store.ts";
import type { Workspace } from "../../workspace/contract.ts";
import { FileError, normalizePath } from "./paths.ts";
import type { VfsAuthor } from "./types.ts";

const MAX_READ_CHARS = 64 * 1024;
const DEFAULT_READ_LINES = 200;
const MAX_READ_LINES = 2000;
const MAX_GLOB_MATCHES = 500;
const MAX_GREP_MATCHES = 200;
const MAX_GREP_FILE_BYTES = 2 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8192;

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

/** Converts a Unix-style glob pattern (`*`, `**`, `?`, `{a,b}`, `[abc]`) into a RegExp. */
export function globToRegExp(pattern: string): RegExp {
  let out = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 3;
        } else {
          out += ".*";
          i += 2;
        }
      } else {
        out += "[^/]*";
        i += 1;
      }
      continue;
    }
    if (ch === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      const close = pattern.indexOf("]", i + 1);
      if (close > i + 1) {
        const inner = pattern.slice(i + 1, close).replace(/\\/g, "\\\\");
        out += `[${inner.startsWith("!") ? `^${inner.slice(1)}` : inner}]`;
        i = close + 1;
        continue;
      }
    }
    if (ch === "{") {
      const close = pattern.indexOf("}", i + 1);
      if (close > i + 1) {
        const options = pattern
          .slice(i + 1, close)
          .split(",")
          .map((part) => part.replace(/[.+^$()|[\]\\]/g, "\\$&"));
        out += `(?:${options.join("|")})`;
        i = close + 1;
        continue;
      }
    }
    out += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
    i += 1;
  }
  out += "$";
  return new RegExp(out);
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
  const numbered: string[] = [];
  let charCount = 0;
  let truncatedByChars = false;
  let shownEnd = startIndex;
  for (let idx = startIndex; idx < endIndex; idx++) {
    const lineNo = String(idx + 1).padStart(4, " ");
    const formatted = `${lineNo}\t${lines[idx]}`;
    if (numbered.length > 0 && charCount + formatted.length + 1 > MAX_READ_CHARS) {
      truncatedByChars = true;
      break;
    }
    numbered.push(formatted);
    charCount += formatted.length + 1;
    shownEnd = idx + 1;
  }
  const header = `${path} (v${version}, ${size} bytes, lines ${startIndex + 1}-${shownEnd} of ${totalLines}${
    truncatedByChars || shownEnd < totalLines ? ", truncated" : ""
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

/**
 * Builds the 10 standard `vfs_*` agent file tools scoped strictly to one app tab's VFS.
 * Every call checks the `vfs` capability grant dynamically at execution time, records
 * `author: "agent:<harness>"` on VFS writes, and logs to `app_capability_log`.
 */
export function buildAppVfsAgentTools({
  artifacts,
  tabId,
  harness,
  getTurnId,
}: {
  artifacts: ArtifactStore;
  tabId: string;
  harness: string;
  getTurnId: () => string | undefined;
}): VfsAgentTool[] {
  const actor: VfsAuthor = `agent:${harness}`;
  const vfs = artifacts.appVfs;

  function makeTool<T extends z.ZodRawShape>({
    name,
    label,
    description,
    input,
    run,
  }: {
    name: string;
    label: string;
    description: string;
    input: T;
    run: (args: z.infer<z.ZodObject<T>>) => Promise<VfsToolAnswer>;
  }): VfsAgentTool {
    return {
      name,
      label,
      description,
      input,
      async call(rawInput) {
        const started = Date.now();
        const causeId = getTurnId() ?? null;
        const loggedArgs = summarizeArgs(name, rawInput);
        const enabled = await artifacts.appCapabilities.isEnabled(tabId, "vfs");
        if (!enabled) {
          const detail = 'Capability "vfs" is turned off for this app.';
          await artifacts.appCapabilities.recordLog({
            tabId,
            actor,
            capability: "vfs",
            method: name,
            args: loggedArgs,
            durationMs: Date.now() - started,
            status: "denied",
            detail,
            causeId,
          });
          return { ok: false, text: detail };
        }
        const parsed = parseInput(input, rawInput);
        if (typeof parsed === "string") {
          await artifacts.appCapabilities.recordLog({
            tabId,
            actor,
            capability: "vfs",
            method: name,
            args: loggedArgs,
            durationMs: Date.now() - started,
            status: "error",
            detail: parsed,
            causeId,
          });
          return { ok: false, text: parsed };
        }
        try {
          const answer = await run(parsed);
          await artifacts.appCapabilities.recordLog({
            tabId,
            actor,
            capability: "vfs",
            method: name,
            args: loggedArgs,
            durationMs: Date.now() - started,
            status: answer.ok ? "ok" : "error",
            detail: answer.ok ? null : answer.text,
            causeId,
          });
          return answer;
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
            method: name,
            args: loggedArgs,
            durationMs: Date.now() - started,
            status: "error",
            detail,
            causeId,
          });
          return { ok: false, text: detail };
        }
      },
    };
  }

  return [
    makeTool({
      name: "vfs_list",
      label: "List app files",
      description:
        'List direct entries in a directory of this app\'s private virtual filesystem (default "/"). Folders appear before files. Only accesses app VFS data, never prototype code records.',
      input: {
        path: z.string().max(1024).optional(),
      },
      async run({ path }) {
        const target = path ?? "/";
        const entries = await vfs.list(tabId, target);
        return {
          ok: true,
          text: JSON.stringify({
            path: normalizePath(target),
            entries: entries.map((entry) => ({
              path: entry.path,
              name: entry.name,
              folder: entry.folder,
              size: entry.size,
              version: entry.version,
              modified: entry.modified,
            })),
          }),
        };
      },
    }),

    makeTool({
      name: "vfs_stat",
      label: "Stat app file",
      description:
        "Inspect metadata (id, path, name, folder, size, version, modified) for one entry in this app's virtual filesystem.",
      input: {
        path: z.string().min(1).max(1024),
      },
      async run({ path }) {
        const entry = await vfs.stat(tabId, path);
        return { ok: true, text: JSON.stringify(entry) };
      },
    }),

    makeTool({
      name: "vfs_read",
      label: "Read app file",
      description:
        "Read a UTF-8 text file from this app's virtual filesystem with 1-based line numbers. Supports optional 1-based `offset` and line `limit` (default 200). Refuses binary files with their byte size.",
      input: {
        path: z.string().min(1).max(1024),
        offset: z.number().int().min(1).optional(),
        limit: z.number().int().min(1).max(MAX_READ_LINES).optional(),
      },
      async run({ path, offset, limit }) {
        const { entry, bytes } = await vfs.read(tabId, path);
        const text = decodeUtf8Text(bytes);
        if (text === null) {
          return {
            ok: false,
            text: `Cannot read binary file "${entry.path}" (${entry.size} bytes) as text.`,
          };
        }
        return {
          ok: true,
          text: formatLineNumbered(
            entry.path,
            entry.version,
            entry.size,
            text,
            offset ?? 1,
            limit ?? DEFAULT_READ_LINES,
          ),
        };
      },
    }),

    makeTool({
      name: "vfs_write",
      label: "Write app file",
      description:
        "Create or overwrite a UTF-8 text file in this app's virtual filesystem. Pass `ifVersion: null` to require creation only, or `ifVersion: N` for optimistic concurrency. `parents` defaults to true.",
      input: {
        path: z.string().min(1).max(1024),
        content: z.string(),
        ifVersion: z.number().int().min(0).nullable().optional(),
        parents: z.boolean().optional(),
      },
      async run({ path, content, ifVersion, parents }) {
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
          text: JSON.stringify({
            path: entry.path,
            version: entry.version,
            size: entry.size,
            modified: entry.modified,
          }),
        };
      },
    }),

    makeTool({
      name: "vfs_patch",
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
      async run({ path, old_string, new_string, replace_all, ifVersion }) {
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
            text: `Cannot patch binary file "${entry.path}" (${entry.size} bytes).`,
          };
        }
        const first = text.indexOf(old_string);
        if (first < 0) {
          return {
            ok: false,
            text: `old_string was not found in "${entry.path}".`,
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
              text: `old_string matched multiple times in "${entry.path}". Include more surrounding context or pass replace_all: true.`,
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
          text: JSON.stringify({
            path: updated.path,
            version: updated.version,
            size: updated.size,
            replacements,
          }),
        };
      },
    }),

    makeTool({
      name: "vfs_mkdir",
      label: "Create app folder",
      description:
        "Create a directory in this app's virtual filesystem (`parents` defaults to true).",
      input: {
        path: z.string().min(1).max(1024),
        parents: z.boolean().optional(),
      },
      async run({ path, parents }) {
        const applied = await vfs.apply(
          tabId,
          [{ op: "mkdir", path, parents: parents ?? true }],
          actor,
        );
        return { ok: true, text: JSON.stringify(applied.results[0]) };
      },
    }),

    makeTool({
      name: "vfs_move",
      label: "Move app file",
      description:
        "Move or rename a file or folder in this app's virtual filesystem. Set `overwrite: true` to replace an existing file.",
      input: {
        from: z.string().min(1).max(1024),
        to: z.string().min(1).max(1024),
        overwrite: z.boolean().optional(),
        parents: z.boolean().optional(),
      },
      async run({ from, to, overwrite, parents }) {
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
        return { ok: true, text: JSON.stringify(applied.results[0]) };
      },
    }),

    makeTool({
      name: "vfs_delete",
      label: "Delete app file",
      description:
        "Soft-delete a file or folder in this app's virtual filesystem. Pass `recursive: true` for non-empty folders and optional `ifVersion` for optimistic concurrency.",
      input: {
        path: z.string().min(1).max(1024),
        recursive: z.boolean().optional(),
        ifVersion: z.number().int().min(0).optional(),
      },
      async run({ path, recursive, ifVersion }) {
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
        return { ok: true, text: JSON.stringify({ deleted: normalizePath(path) }) };
      },
    }),

    makeTool({
      name: "vfs_glob",
      label: "Find app files",
      description:
        'Find entries in this app\'s virtual filesystem matching a glob pattern such as "**/*.md" or "data/*.json". Optional `path` narrows the starting folder.',
      input: {
        pattern: z.string().min(1).max(256),
        path: z.string().max(1024).optional(),
      },
      async run({ pattern, path }) {
        const basePath = normalizePath(path ?? "/");
        const entries = await vfs.walk(tabId, basePath);
        const anchored = pattern.startsWith("/");
        const matcher = globToRegExp(anchored ? pattern.slice(1) : pattern);
        const matches: { path: string; folder: boolean; size: number; version: number }[] = [];
        let truncated = false;
        for (const entry of entries) {
          const candidate = anchored ? entry.path.slice(1) : relativeToBase(entry.path, basePath);
          if (!matcher.test(candidate)) continue;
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
        return { ok: true, text: JSON.stringify({ matches, truncated }) };
      },
    }),

    makeTool({
      name: "vfs_grep",
      label: "Search app files",
      description:
        "Search UTF-8 text files in this app's virtual filesystem with a regular expression. Optional `path` narrows the folder, `glob` filters file names/paths, and `caseSensitive` defaults to true.",
      input: {
        pattern: z.string().min(1).max(512),
        path: z.string().max(1024).optional(),
        glob: z.string().max(256).optional(),
        caseSensitive: z.boolean().optional(),
      },
      async run({ pattern, path, glob, caseSensitive }) {
        let regex: RegExp;
        try {
          regex = new RegExp(pattern, caseSensitive === false ? "i" : "");
        } catch (error) {
          return {
            ok: false,
            text: `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
          };
        }
        const basePath = normalizePath(path ?? "/");
        const entries = await vfs.walk(tabId, basePath);
        const globHasSlash = Boolean(glob?.includes("/"));
        const globAnchored = Boolean(glob?.startsWith("/"));
        const globMatcher = glob ? globToRegExp(globAnchored ? glob.slice(1) : glob) : null;
        const matches: { path: string; line: number; text: string }[] = [];
        let truncated = false;

        for (const entry of entries) {
          if (entry.folder) continue;
          if (entry.size > MAX_GREP_FILE_BYTES) continue;
          if (globMatcher) {
            const candidate = globHasSlash
              ? globAnchored
                ? entry.path.slice(1)
                : relativeToBase(entry.path, basePath)
              : entry.name;
            if (!globMatcher.test(candidate)) continue;
          }
          const { bytes } = await vfs.read(tabId, entry.path);
          const text = decodeUtf8Text(bytes);
          if (text === null) continue;
          const lines = text.split(/\r?\n/);
          for (let i = 0; i < lines.length; i++) {
            const lineText = lines[i]!;
            if (!regex.test(lineText)) continue;
            if (matches.length >= MAX_GREP_MATCHES) {
              truncated = true;
              break;
            }
            matches.push({
              path: entry.path,
              line: i + 1,
              text: lineText.length > 400 ? `${lineText.slice(0, 400)}…` : lineText,
            });
          }
          if (truncated) break;
        }
        return { ok: true, text: JSON.stringify({ matches, truncated }) };
      },
    }),
  ];
}

/**
 * Creates a generic extra-tools provider for CardChats that offers `vfs_*` tools
 * whenever the target belongs to an `app` tab with the `vfs` capability granted.
 */
export function createAppVfsToolsProvider({
  artifacts,
  workspace,
}: {
  artifacts: ArtifactStore;
  workspace: () => Promise<Workspace>;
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
    });
  };
}
