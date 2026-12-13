import { readFile, stat } from "node:fs/promises";
import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import {
  AppTabId,
  AppsCommand,
  MAX_APPS_REQUEST_BYTES,
  type AppDriveQuery,
  type AppDriveStep,
  type AppVfsCommand,
} from "@irudd-scope/protocol/apps";
import type { ScopeClient } from "@irudd-scope/protocol/client";

export const AppsGuide = {
  list: "List open standalone app tabs with their tabId, title, mode, mounted state, open windows, and granted capabilities: `irudd-scope app list`.",
  tools:
    "Discover live WebMCP tools (`ui_*`, `app_*`) per mounted window and granted host tools for an app tab: `irudd-scope app tools TAB_ID`.",
  drive: [
    "Drive a currently mounted live app frame (respecting single-driver lock, Stop button, data-agent-confirm approval, Option A external-link confirmation, 30s timeout, and 64 KiB output cap):",
    "- `irudd-scope app drive TAB_ID snapshot [--window ID]`",
    "- `irudd-scope app drive TAB_ID query [--window ID] [--text TEXT] [--within LABEL] [--kind KIND] [--closed] [--from N]`",
    "- `irudd-scope app drive TAB_ID navigate SCREEN [--window ID]`",
    '- `irudd-scope app drive TAB_ID act \'[{"ref":"Save","action":"press"}]\' [--window ID]`',
    '- `irudd-scope app drive TAB_ID call app_TOOL_NAME \'{"key":"value"}\' [--window ID]`',
  ].join("\n"),
  vfs: [
    'Inspect or modify an app tab\'s virtual filesystem when `vfs` is granted (recorded with `author: "cli"`):',
    "- `irudd-scope app vfs TAB_ID list [PATH]`",
    "- `irudd-scope app vfs TAB_ID stat PATH`",
    "- `irudd-scope app vfs TAB_ID read PATH [--offset N] [--limit N]`",
    "- `irudd-scope app vfs TAB_ID write PATH [TEXT] [--from-file FILE] [--if-version N] [--no-parents]`",
    "- `irudd-scope app vfs TAB_ID patch PATH --old TEXT --new TEXT [--replace-all] [--if-version N]`",
    "- `irudd-scope app vfs TAB_ID mkdir PATH [--no-parents]`",
    "- `irudd-scope app vfs TAB_ID move FROM TO [--overwrite] [--no-parents]`",
    "- `irudd-scope app vfs TAB_ID delete PATH [--recursive] [--if-version N]`",
    "- `irudd-scope app vfs TAB_ID glob PATTERN [PATH]`",
    "- `irudd-scope app vfs TAB_ID grep PATTERN [PATH] [--glob PATTERN] [--ignore-case]`",
  ].join("\n"),
  apply: "Send a validated `AppsCommand` JSON request file: `irudd-scope app apply REQUEST.json`.",
  schema: Schema.toJsonSchemaDocument(AppsCommand, { onExcessProperty: "error" }).schema,
};

export type AppCliOptions = {
  readonly window?: string;
  readonly text?: string;
  readonly within?: string;
  readonly kind?: string;
  readonly closed?: boolean;
  readonly from?: string;
  readonly offset?: string;
  readonly limit?: string;
  readonly "from-file"?: string;
  readonly "if-version"?: string;
  readonly "no-parents"?: boolean;
  readonly old?: string;
  readonly new?: string;
  readonly "replace-all"?: boolean;
  readonly overwrite?: boolean;
  readonly recursive?: boolean;
  readonly glob?: string;
  readonly "ignore-case"?: boolean;
};

async function parseJsonOrFile(raw: string, signal: AbortSignal): Promise<unknown> {
  if (raw.startsWith("@")) {
    const filePath = raw.slice(1);
    if ((await stat(filePath)).size > MAX_APPS_REQUEST_BYTES) {
      throw new Error("App JSON file exceeds 256 KiB.");
    }
    return JSON.parse(await readFile(filePath, { encoding: "utf8", signal })) as unknown;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    const info = await stat(raw).catch(() => null);
    if (info?.isFile()) {
      if (info.size > MAX_APPS_REQUEST_BYTES) {
        throw new Error("App JSON file exceeds 256 KiB.");
      }
      return JSON.parse(await readFile(raw, { encoding: "utf8", signal })) as unknown;
    }
    throw new Error("Expected valid JSON or a path to a JSON file.");
  }
}

function parseOptionalInt(raw: string | undefined, flag: string, min = 0): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${flag} must be a whole number >= ${min}.`);
  }
  return value;
}

function parseOptionalIfVersion(raw: string | undefined): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === "null") return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error("--if-version must be null or a non-negative integer.");
  }
  return value;
}

export async function appCommand(
  client: ScopeClient,
  positionals: string[],
  values: AppCliOptions,
  signal: AbortSignal,
) {
  const [, subcommand, arg1, arg2, arg3, arg4] = positionals;

  if (subcommand === "list") {
    return client.apps({ action: "list" });
  }

  if (subcommand === "apply") {
    if (!arg1) throw new Error("Provide a request JSON file. Use `irudd-scope app guide`.");
    if ((await stat(arg1)).size > MAX_APPS_REQUEST_BYTES) {
      throw new Error("App command exceeds 256 KiB.");
    }
    const raw = JSON.parse(await readFile(arg1, { encoding: "utf8", signal })) as unknown;
    return client.apps(decode(AppsCommand, raw));
  }

  if (subcommand === "tools") {
    if (!arg1) throw new Error("Provide an app tab ID. Use `irudd-scope app list` to find one.");
    return client.apps({ action: "tools", tabId: decode(AppTabId, arg1) });
  }

  if (subcommand === "drive") {
    if (!arg1 || !arg2) {
      throw new Error(
        "Use `irudd-scope app drive TAB_ID snapshot|query|navigate|act|call ...`. See `irudd-scope app guide`.",
      );
    }
    const tabId = decode(AppTabId, arg1);
    const windowId = values.window;
    if (arg2 === "snapshot") {
      return client.apps({
        action: "drive",
        tabId,
        drive: "snapshot",
        ...(windowId ? { windowId } : {}),
      });
    }
    if (arg2 === "navigate") {
      if (!arg3) throw new Error("Provide the target screen name to navigate to.");
      return client.apps({
        action: "drive",
        tabId,
        drive: "navigate",
        screen: arg3,
        ...(windowId ? { windowId } : {}),
      });
    }
    if (arg2 === "query") {
      let query: AppDriveQuery;
      if (arg3) {
        const parsed = await parseJsonOrFile(arg3, signal);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Query JSON must be an object.");
        }
        query = parsed as AppDriveQuery;
      } else {
        const from = parseOptionalInt(values.from, "--from", 0);
        query = {
          ...(values.text !== undefined ? { text: values.text } : {}),
          ...(values.within !== undefined ? { within: values.within } : {}),
          ...(values.kind !== undefined ? { kind: values.kind } : {}),
          ...(values.closed !== undefined ? { closed: values.closed } : {}),
          ...(from !== undefined ? { from } : {}),
        };
      }
      return client.apps({
        action: "drive",
        tabId,
        drive: "query",
        query,
        ...(windowId ? { windowId } : {}),
      });
    }
    if (arg2 === "act") {
      if (!arg3) throw new Error("Provide a JSON array of act steps (or a JSON file path).");
      const parsed = await parseJsonOrFile(arg3, signal);
      const steps = Array.isArray(parsed)
        ? (parsed as AppDriveStep[])
        : parsed &&
            typeof parsed === "object" &&
            Array.isArray((parsed as { steps?: unknown }).steps)
          ? (parsed as { steps: AppDriveStep[] }).steps
          : null;
      if (!steps || steps.length === 0) {
        throw new Error("`act` requires a non-empty JSON array of steps.");
      }
      return client.apps({
        action: "drive",
        tabId,
        drive: "act",
        steps,
        ...(windowId ? { windowId } : {}),
      });
    }
    if (arg2 === "call" || arg2 === "call_tool") {
      if (!arg3) throw new Error("Provide the custom tool name (for example `app_create_note`).");
      let args: Record<string, Schema.Json> | undefined;
      if (arg4) {
        const parsed = await parseJsonOrFile(arg4, signal);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("Tool args must be a JSON object.");
        }
        args = parsed as Record<string, Schema.Json>;
      }
      return client.apps({
        action: "drive",
        tabId,
        drive: "call_tool",
        tool: arg3,
        ...(args ? { args } : {}),
        ...(windowId ? { windowId } : {}),
      });
    }
    throw new Error("Use `irudd-scope app drive TAB_ID snapshot|query|navigate|act|call ...`.");
  }

  if (subcommand === "vfs") {
    if (!arg1 || !arg2) {
      throw new Error(
        "Use `irudd-scope app vfs TAB_ID list|stat|read|write|patch|mkdir|move|delete|glob|grep ...`.",
      );
    }
    const tabId = decode(AppTabId, arg1);
    const vfs = await buildVfsCommand(arg2, arg3, arg4, values, signal);
    return client.apps({ action: "vfs", tabId, vfs });
  }

  throw new Error("Use `irudd-scope app guide|list|tools|drive|vfs|apply`.");
}

async function buildVfsCommand(
  op: string,
  arg1: string | undefined,
  arg2: string | undefined,
  values: AppCliOptions,
  signal: AbortSignal,
): Promise<AppVfsCommand> {
  switch (op) {
    case "list":
      return { op: "list", ...(arg1 !== undefined ? { path: arg1 } : {}) };
    case "stat":
      if (!arg1) throw new Error("Provide a VFS path for `vfs stat`.");
      return { op: "stat", path: arg1 };
    case "read": {
      if (!arg1) throw new Error("Provide a VFS path for `vfs read`.");
      const offset = parseOptionalInt(values.offset, "--offset", 1);
      const limit = parseOptionalInt(values.limit, "--limit", 1);
      return {
        op: "read",
        path: arg1,
        ...(offset !== undefined ? { offset } : {}),
        ...(limit !== undefined ? { limit } : {}),
      };
    }
    case "write": {
      if (!arg1) throw new Error("Provide a VFS path for `vfs write`.");
      let content: string;
      if (values["from-file"]) {
        if ((await stat(values["from-file"])).size > MAX_APPS_REQUEST_BYTES) {
          throw new Error("File content exceeds 256 KiB.");
        }
        content = await readFile(values["from-file"], { encoding: "utf8", signal });
      } else if (arg2 !== undefined) {
        content = arg2;
      } else {
        throw new Error("Provide file content as an argument or with `--from-file PATH`.");
      }
      const ifVersion = parseOptionalIfVersion(values["if-version"]);
      return {
        op: "write",
        path: arg1,
        content,
        ...(ifVersion !== undefined ? { ifVersion } : {}),
        ...(values["no-parents"] ? { parents: false } : {}),
      };
    }
    case "patch": {
      if (!arg1) throw new Error("Provide a VFS path for `vfs patch`.");
      if (values.old === undefined || values.new === undefined) {
        throw new Error("`vfs patch` requires `--old TEXT` and `--new TEXT`.");
      }
      const ifVersion = parseOptionalInt(values["if-version"], "--if-version", 1);
      return {
        op: "patch",
        path: arg1,
        old_string: values.old,
        new_string: values.new,
        ...(values["replace-all"] ? { replace_all: true } : {}),
        ...(ifVersion !== undefined ? { ifVersion } : {}),
      };
    }
    case "mkdir":
      if (!arg1) throw new Error("Provide a directory path for `vfs mkdir`.");
      return {
        op: "mkdir",
        path: arg1,
        ...(values["no-parents"] ? { parents: false } : {}),
      };
    case "move":
      if (!arg1 || !arg2) throw new Error("`vfs move` requires FROM and TO paths.");
      return {
        op: "move",
        from: arg1,
        to: arg2,
        ...(values.overwrite ? { overwrite: true } : {}),
        ...(values["no-parents"] ? { parents: false } : {}),
      };
    case "delete": {
      if (!arg1) throw new Error("Provide a VFS path for `vfs delete`.");
      const ifVersion = parseOptionalInt(values["if-version"], "--if-version", 0);
      return {
        op: "delete",
        path: arg1,
        ...(values.recursive ? { recursive: true } : {}),
        ...(ifVersion !== undefined ? { ifVersion } : {}),
      };
    }
    case "glob":
      if (!arg1) throw new Error("Provide a glob pattern for `vfs glob`.");
      return {
        op: "glob",
        pattern: arg1,
        ...(arg2 !== undefined ? { path: arg2 } : {}),
      };
    case "grep":
      if (!arg1) throw new Error("Provide a search pattern for `vfs grep`.");
      return {
        op: "grep",
        pattern: arg1,
        ...(arg2 !== undefined ? { path: arg2 } : {}),
        ...(values.glob !== undefined ? { glob: values.glob } : {}),
        ...(values["ignore-case"] ? { caseSensitive: false } : {}),
      };
    default:
      throw new Error(
        `Unknown vfs operation "${op}". Use list, stat, read, write, patch, mkdir, move, delete, glob, or grep.`,
      );
  }
}
