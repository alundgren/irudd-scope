import type { CapabilityId } from "../capabilities/registry.ts";
import type { VfsSeedRecord } from "../capabilities/vfs/types.ts";
import type { WindowContext } from "../capabilities/window-content.ts";
import type { CardContent } from "../canvas-records/contract.ts";
import { byOrder } from "../canvas-records/order.ts";
import type {
  DataRecord,
  MetaRecord,
  PrototypeRecord,
  ScreenRecord,
  ScriptRecord,
  StyleRecord,
} from "./contract.ts";

export type PrototypeParts = {
  meta: Required<Omit<MetaRecord, "type" | "defaultScreen" | "api" | "capabilities">> & {
    defaultScreen?: string;
    api?: 1;
    capabilities: readonly CapabilityId[];
  };
  screens: ScreenRecord[];
  styles: StyleRecord[];
  scripts: ScriptRecord[];
  data: DataRecord[];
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
  return {
    meta: {
      defaultScreen: meta?.defaultScreen,
      viewport: meta?.viewport ?? "fit",
      colorScheme: meta?.colorScheme ?? "system",
      useDefaultStyles: meta?.useDefaultStyles ?? true,
      api: meta?.api,
      capabilities: meta?.capabilities ? [...new Set(meta.capabilities)] : [],
    },
    screens: ordered(of("screen")),
    styles: ordered(of("style")),
    scripts: ordered(of("script")),
    data: of("data").toSorted((a, b) => byOrder(a.name, b.name)),
  };
}

/** The screen that shows first: the asked one, else the default, else the first. */
export function startScreen(parts: PrototypeParts, asked?: string): string | undefined {
  const names = parts.screens.map((screen) => screen.name);
  return [asked, parts.meta.defaultScreen].find((name) => name && names.includes(name)) ?? names[0];
}

const attribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
// Raw text ends at the first `</style` or `</script`, and `<!--` changes how a script is parsed.
const styleText = (css: string) => css.replace(/<\/(style)/gi, "<\\/$1");
const scriptText = (js: string) =>
  js.replace(/<\/(script)/gi, "<\\/$1").replaceAll("<!--", "<\\x21--");
const jsonText = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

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
    vfsSeed,
  }: {
    assetBaseUrl: string;
    activeScreen?: string;
    channel: string;
    camera?: boolean;
    preview?: boolean;
    windowContext?: WindowContext;
    capabilities?: Record<string, boolean>;
    vfsSeed?: VfsSeedRecord;
  },
): string {
  const parts = prototypeParts(content);
  const shown = startScreen(parts, activeScreen);
  const imports = {
    "@ui-sdk/core": `${assetBaseUrl}core.js`,
    "@ui-sdk/web": `${assetBaseUrl}core.js`,
    "@scope/prototype": `${assetBaseUrl}runtime.js`,
    "@scope/app": `${assetBaseUrl}app.js`,
  };
  const head = [
    '<meta charset="utf-8" />',
    '<meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<meta name="scope-channel" content="${attribute(channel)}" />`,
    ...(camera ? ['<meta name="scope-camera" content="1" />'] : []),
    ...(preview ? ['<meta name="scope-preview" content="1" />'] : []),
    `<script type="importmap">${jsonText({ imports })}</script>`,
    `<script type="application/json" id="scope-window-context">${jsonText(windowContext)}</script>`,
    `<script type="application/json" id="scope-capabilities-init">${jsonText(capabilities)}</script>`,
    ...(vfsSeed
      ? [`<script type="application/json" id="scope-vfs-seed">${jsonText(vfsSeed)}</script>`]
      : []),
    "<style>[data-prototype-screen][hidden] { display: none !important; }</style>",
    ...(parts.meta.useDefaultStyles
      ? [`<link rel="stylesheet" href="${attribute(`${assetBaseUrl}web.css`)}" />`]
      : []),
    ...parts.styles.map(
      (style) => `<style data-record="${attribute(style.name)}">${styleText(style.css)}</style>`,
    ),
    `<script type="module" src="${attribute(`${assetBaseUrl}web.js`)}"></script>`,
    `<script type="module" src="${attribute(`${assetBaseUrl}runtime.js`)}"></script>`,
    `<script type="module" src="${attribute(`${assetBaseUrl}app.js`)}"></script>`,
  ];
  const body = [
    ...parts.screens.map(
      (screen) =>
        `<div data-prototype-screen="${attribute(screen.name)}"${
          screen.name === shown ? "" : " hidden"
        }>${screen.html}</div>`,
    ),
    ...parts.data.map(
      (data) =>
        `<script type="application/json" data-prototype-data="${attribute(data.name)}">${jsonText(
          data.json,
        )}</script>`,
    ),
    ...parts.scripts.map(
      (script) =>
        `<script type="module" data-record="${attribute(script.name)}">${scriptText(script.js)}</script>`,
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
