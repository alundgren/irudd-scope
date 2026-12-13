import { Schema } from "effect";

export const MAX_APPS_REQUEST_BYTES = 256 * 1024;
export const MAX_APPS_REPLY_BYTES = 32 * 1024 * 1024;
export const MAX_APP_DRIVE_RESULT_BYTES = 64 * 1024;

export const AppTabId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i),
);
export type AppTabId = typeof AppTabId.Type;

export const AppMode = Schema.Literals(["edit", "use"]);
export type AppMode = typeof AppMode.Type;

export const AppWindowId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));
export type AppWindowId = typeof AppWindowId.Type;

export const AppCapabilityFlags = Schema.Record(Schema.String, Schema.Boolean);
export type AppCapabilityFlags = typeof AppCapabilityFlags.Type;

export const AppSummary = Schema.Struct({
  tabId: AppTabId,
  title: Schema.String,
  mode: AppMode,
  hidden: Schema.Boolean,
  mounted: Schema.Boolean,
  capabilities: AppCapabilityFlags,
  windows: Schema.Array(AppWindowId),
});
export type AppSummary = typeof AppSummary.Type;

export const AppWebMcpTool = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  namespace: Schema.Literals(["ui", "app"]),
  description: Schema.String.check(Schema.isMaxLength(512)),
  inputSchema: Schema.Record(Schema.String, Schema.Json),
});
export type AppWebMcpTool = typeof AppWebMcpTool.Type;

export const AppWindowTools = Schema.Struct({
  windowId: AppWindowId,
  tools: Schema.Array(AppWebMcpTool),
});
export type AppWindowTools = typeof AppWindowTools.Type;

export const AppDriveStep = Schema.Struct({
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  action: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
  args: Schema.optionalKey(Schema.Array(Schema.Json)),
});
export type AppDriveStep = typeof AppDriveStep.Type;

export const AppDriveQuery = Schema.Struct({
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  within: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  kind: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(100))),
  closed: Schema.optionalKey(Schema.Boolean),
  from: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type AppDriveQuery = typeof AppDriveQuery.Type;

export const AppDriveKind = Schema.Literals(["snapshot", "query", "act", "navigate", "call_tool"]);
export type AppDriveKind = typeof AppDriveKind.Type;

export const AppVfsCommand = Schema.Union([
  Schema.Struct({
    op: Schema.Literal("list"),
    path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  }),
  Schema.Struct({
    op: Schema.Literal("stat"),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  }),
  Schema.Struct({
    op: Schema.Literal("read"),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 2000 }))),
  }),
  Schema.Struct({
    op: Schema.Literal("write"),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    content: Schema.String,
    ifVersion: Schema.optionalKey(
      Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    ),
    parents: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("patch"),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    old_string: Schema.String.check(Schema.isMinLength(1)),
    new_string: Schema.String,
    replace_all: Schema.optionalKey(Schema.Boolean),
    ifVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  }),
  Schema.Struct({
    op: Schema.Literal("mkdir"),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    parents: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("move"),
    from: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    to: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    overwrite: Schema.optionalKey(Schema.Boolean),
    parents: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    op: Schema.Literal("delete"),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
    recursive: Schema.optionalKey(Schema.Boolean),
    ifVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  Schema.Struct({
    op: Schema.Literal("glob"),
    pattern: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
  }),
  Schema.Struct({
    op: Schema.Literal("grep"),
    pattern: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
    path: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(1024))),
    glob: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
    caseSensitive: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type AppVfsCommand = typeof AppVfsCommand.Type;

export const AppsCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("list"),
  }),
  Schema.Struct({
    action: Schema.Literal("tools"),
    tabId: AppTabId,
  }),
  Schema.Struct({
    action: Schema.Literal("drive"),
    tabId: AppTabId,
    drive: AppDriveKind,
    windowId: Schema.optionalKey(AppWindowId),
    screen: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
    steps: Schema.optionalKey(
      Schema.Array(AppDriveStep).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
    ),
    query: Schema.optionalKey(AppDriveQuery),
    tool: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
    args: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
  }),
  Schema.Struct({
    action: Schema.Literal("vfs"),
    tabId: AppTabId,
    vfs: AppVfsCommand,
  }),
]);
export type AppsCommand = typeof AppsCommand.Type;

export const AppsReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("list"),
    apps: Schema.Array(AppSummary),
  }),
  Schema.Struct({
    type: Schema.Literal("tools"),
    tabId: AppTabId,
    title: Schema.String,
    mounted: Schema.Boolean,
    capabilities: AppCapabilityFlags,
    hostTools: Schema.Array(Schema.String),
    windows: Schema.Array(AppWindowTools),
  }),
  Schema.Struct({
    type: Schema.Literal("drive"),
    tabId: AppTabId,
    windowId: AppWindowId,
    drive: AppDriveKind,
    tool: Schema.String,
    causeId: Schema.String,
    result: Schema.Json,
  }),
  Schema.Struct({
    type: Schema.Literal("vfs"),
    tabId: AppTabId,
    op: Schema.String,
    result: Schema.Json,
  }),
]);
export type AppsReply = typeof AppsReply.Type;
