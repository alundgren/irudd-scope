import type { CapabilityId } from "../capabilities/registry.ts";
import type { WindowContext } from "../capabilities/window-content.ts";
import type { CardContent } from "../canvas-records/contract.ts";
import { byOrder } from "../canvas-records/order.ts";
import {
  DEFAULT_API,
  DEFAULT_DATA_VERSION,
  SUPPORTED_API_MODULES,
  SUPPORTED_PREVIEW_API_MODULES,
  resolveAppApiModule,
  type DataRecord,
  type MetaRecord,
  type MigrationRecord,
  type PrototypeRecord,
  type ScreenRecord,
  type ScriptRecord,
  type StyleRecord,
} from "./contract.ts";

export type PrototypeParts = {
  meta: Required<
    Omit<MetaRecord, "type" | "defaultScreen" | "api" | "dataVersion" | "capabilities">
  > & {
    defaultScreen?: string;
    /** Effective API major version (defaults to 1 when omitted). May be outside supported range for legacy/future cards. */
    api: number;
    /** Explicitly declared `meta.api`, if present on the record. */
    apiDeclared?: number;
    dataVersion: number;
    capabilities: readonly CapabilityId[];
  };
  screens: ScreenRecord[];
  styles: StyleRecord[];
  scripts: ScriptRecord[];
  data: DataRecord[];
  migrations: MigrationRecord[];
};

const ordered = <T extends { order: string }>(records: T[]) =>
  records.toSorted((a, b) => byOrder(a.order, b.order));

/** A prototype card's records by kind, ordered, with the meta defaults filled in. */
export function prototypeParts(content: CardContent): PrototypeParts {
  const records = Object.values(content) as PrototypeRecord[];
  const of = <K extends PrototypeRecord["type"]>(type: K) =>
    records.filter(
      (record): record is Extract<PrototypeRecord, { type: K }> => record.type === type,
    );
  const meta = of("meta")[0];
  const rawApi = (meta as { api?: unknown } | undefined)?.api;
  const apiDeclared = typeof rawApi === "number" && Number.isInteger(rawApi) ? rawApi : undefined;
  const rawDataVersion = (meta as { dataVersion?: unknown } | undefined)?.dataVersion;
  const dataVersion =
    typeof rawDataVersion === "number" && Number.isInteger(rawDataVersion) && rawDataVersion >= 1
      ? rawDataVersion
      : DEFAULT_DATA_VERSION;
  return {
    meta: {
      defaultScreen: meta?.defaultScreen,
      viewport: meta?.viewport ?? "fit",
      colorScheme: meta?.colorScheme ?? "system",
      useDefaultStyles: meta?.useDefaultStyles ?? true,
      api: apiDeclared ?? DEFAULT_API,
      ...(apiDeclared !== undefined ? { apiDeclared } : {}),
      dataVersion,
      capabilities: meta?.capabilities ? [...new Set(meta.capabilities)] : [],
    },
    screens: ordered(of("screen")),
    styles: ordered(of("style")),
    scripts: ordered(of("script")),
    data: of("data").toSorted((a, b) => byOrder(a.name, b.name)),
    migrations: of("migration").toSorted((a, b) => a.targetVersion - b.targetVersion),
  };
}

/** The screen that shows first: the asked one, else the default, else the first. */
export function startScreen(parts: PrototypeParts, asked?: string): string | undefined {
  const names = parts.screens.map((screen) => screen.name);
  return [asked, parts.meta.defaultScreen].find((name) => name && names.includes(name)) ?? names[0];
}

export function escapeHtmlAttribute(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
}

// Raw text ends at the first `</style` or `</script`, and `<!--` changes how a script is parsed.
export function escapeStyleText(css: string): string {
  return css.replace(/<\/(style)/gi, "<\\/$1");
}

export function escapeScriptText(js: string): string {
  return js.replace(/<\/(script)/gi, "<\\/$1").replaceAll("<!--", "<\\x21--");
}

export function escapeJsonText(value: unknown): string {
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

const SCHEMES = { system: "light dark", light: "light", dark: "dark" } as const;

/**
 * The whole prototype or app as one HTML document. Scripts import `@ui-sdk/core`, `@ui-sdk/web`
 * and `@scope/prototype` through an import map, so the saved records name no Scope URLs and the
 * same document works wherever `assetBaseUrl` serves the ui-sdk bundle. The runtime stamps
 * outgoing messages with `channel` and ignores host commands without it. Pass `camera: true`
 * only for frames hosted inside a pannable/zoomable Canvas editor.
 */
export function assemblePrototypeHtml(
  content: CardContent,
  {
    assetBaseUrl,
    activeScreen,
    channel,
    camera = false,
    preview = false,
    windowContext = { id: "main", openerId: null, context: null },
    capabilities = {},
  }: {
    assetBaseUrl: string;
    activeScreen?: string;
    channel: string;
    camera?: boolean;
    preview?: boolean;
    windowContext?: WindowContext;
    capabilities?: Record<string, boolean>;
  },
): string {
  const parts = prototypeParts(content);
  const shown = startScreen(parts, activeScreen);
  const appModule =
    resolveAppApiModule(parts.meta.api, { preview }) ??
    (preview ? SUPPORTED_PREVIEW_API_MODULES[DEFAULT_API]! : SUPPORTED_API_MODULES[DEFAULT_API]!);
  const imports = {
    "@ui-sdk/core": `${assetBaseUrl}core.js`,
    "@ui-sdk/web": `${assetBaseUrl}core.js`,
    "@scope/prototype": `${assetBaseUrl}runtime.js`,
    "@scope/app": `${assetBaseUrl}${appModule}`,
  };
  const head = [
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<meta name="scope-channel" content="${escapeHtmlAttribute(channel)}" />`,
    ...(camera ? ['<meta name="scope-camera" content="1" />'] : []),
    ...(preview ? ['<meta name="scope-preview" content="1" />'] : []),
    `<script type="importmap">${escapeJsonText({ imports })}</script>`,
    `<script type="application/json" id="scope-window-context">${escapeJsonText(windowContext)}</script>`,
    `<script type="application/json" id="scope-capabilities-init">${escapeJsonText(capabilities)}</script>`,
    "<style>[data-prototype-screen][hidden] { display: none !important; }</style>",
    ...(parts.meta.useDefaultStyles
      ? [`<link rel="stylesheet" href="${escapeHtmlAttribute(`${assetBaseUrl}web.css`)}" />`]
      : []),
    ...parts.styles.map(
      (style) =>
        `<style data-record="${escapeHtmlAttribute(style.name)}">${escapeStyleText(style.css)}</style>`,
    ),
    `<script type="module" src="${escapeHtmlAttribute(`${assetBaseUrl}web.js`)}"></script>`,
    `<script type="module" src="${escapeHtmlAttribute(`${assetBaseUrl}runtime.js`)}"></script>`,
    `<script type="module" src="${escapeHtmlAttribute(`${assetBaseUrl}${appModule}`)}"></script>`,
  ];
  const body = [
    ...parts.screens.map(
      (screen) =>
        `<div data-prototype-screen="${escapeHtmlAttribute(screen.name)}"${
          screen.name === shown ? "" : " hidden"
        }>${screen.html}</div>`,
    ),
    ...parts.data.map(
      (data) =>
        `<script type="application/json" data-prototype-data="${escapeHtmlAttribute(data.name)}">${escapeJsonText(
          data.json,
        )}</script>`,
    ),
    ...parts.scripts.map(
      (script) =>
        `<script type="module" data-record="${escapeHtmlAttribute(script.name)}">${escapeScriptText(script.js)}</script>`,
    ),
  ];
  return [
    "<!doctype html>",
    `<html style="color-scheme: ${SCHEMES[parts.meta.colorScheme]}">`,
    "<head>",
    ...head,
    "</head>",
    "<body>",
    ...body,
    "</body>",
    "</html>",
  ].join("\n");
}
