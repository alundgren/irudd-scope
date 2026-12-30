import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import {
  CanvasCardId,
  CanvasCardType,
  CanvasTabId,
  CanvasesCommand,
  MAX_CANVASES_REQUEST_BYTES,
} from "@irudd-scope/protocol/canvases";
import type { ScopeClient } from "@irudd-scope/protocol/client";

export const CanvasGuide = {
  list: "List open/hidden canvas tabs and their cards: `irudd-scope canvas list`.",
  create: "Create a new permanent Canvas tab: `irudd-scope canvas create [--title TITLE]`.",
  addCard:
    "Add a card to a canvas: `irudd-scope canvas add-card TAB_ID --type boxes|notebook|prototype [--title TITLE] [--x N --y N --w N --h N] [--open] [--turn-id ID]`.",
  openCard:
    "Open a card in the canvas editor (or omit CARD_ID / pass `board` to return to the board): `irudd-scope canvas open-card TAB_ID [CARD_ID]`.",
  arrange:
    "Arrange cards on a canvas neatly without overlap: `irudd-scope canvas arrange TAB_ID [--turn-id ID]`.",
  read: "Read a card with its registered read tool (and optionally save its rendered PNG): `irudd-scope canvas read TAB_ID CARD_ID [INPUT_JSON_OR_FILE] [--output-png FILE]`.",
  edit: "Apply edits to a card (Boxes, Notebook, or Prototype): `irudd-scope canvas edit TAB_ID CARD_ID CHANGES_JSON_OR_FILE [--version N] [--request-id ID] [--turn-id ID]`.",
  setPrototype:
    "Load plain unescaped HTML/CSS/JS files into a prototype card in one step (no JSON escaping). Pass `--file mockup.html` (auto-splits `<style>`, `<script>`, and `<body>`) and/or `--html FILE --css FILE --js FILE`, plus optional `--screen NAME --title TITLE --color-scheme dark|light|system --viewport fit|desktop|mobile --output-png FILE`: `irudd-scope canvas set-prototype TAB_ID CARD_ID --file mockup.html --output-png preview.png`.",
  extra:
    'Call an extra card tool such as `inspect_prototype` (`{}` or `{"steps":[{"click":"#id"}]}`; omit `steps` rather than passing `[]`) or `read_ui_sdk_docs`: `irudd-scope canvas extra TAB_ID CARD_ID TOOL_NAME [INPUT_JSON_OR_FILE] [--output-png FILE]`.',
  apply:
    "Send a validated `CanvasesCommand` JSON request file: `irudd-scope canvas apply REQUEST.json`.",
  boxesChanges: {
    summary:
      "JSON array of changes for `canvas edit` on a `boxes` card. Coordinates snap to a 20-unit grid; y grows downward. Oxide tones: `teal`, `blue`, `brass`, `rust`, `chalk`. Use `ref` on added items and reference them as `$ref` in later changes of the same call.",
    actions: {
      add_section:
        '{ "action": "add_section", "ref": "s1", "text": "T3 CODE", "x": 0, "y": 0, "w": 460, "h": 280, "title": 0.08, "tone": "blue" }',
      add: '{ "action": "add", "ref": "b1", "text": "Title\\nSubtitle", "kind": "box|database|queue|circle|diamond|note", "tone": "teal|blue|brass|rust|chalk", "align": "top|center", "layer": "front|back", "x": 20, "y": 60, "w": 180, "h": 120 }',
      connect:
        '{ "action": "connect", "from": "$b1", "to": "$b2", "label": "calls", "tone": "blue", "dashed": false, "arrowStart": false, "arrowEnd": true, "fromAnchor": { "rx": 1, "ry": 0.3 }, "toAnchor": { "rx": 0, "ry": 0.3 } } (omitting anchors auto-separates parallel connectors between the same two boxes)',
      update:
        '{ "action": "update", "id": "<id>", "text": "...", "tone": "brass|null", "align": "top|center", "x": 40, "y": 80, "w": 200, "h": 120 }',
      remove: '{ "action": "remove", "id": "<id>" }',
    },
  },
  prototypeChanges: {
    summary:
      "Prefer `canvas set-prototype --file mockup.html --output-png preview.png` for fast authoring from plain files. For granular `canvas edit` calls, pass a JSON array of `upsert|add|update|patch|remove` records (`kind`: `meta`, `screen`, `style`, `script`, `data`, `migration`).",
    example: [
      {
        action: "upsert",
        kind: "meta",
        defaultScreen: "main",
        colorScheme: "dark",
        viewport: "desktop",
      },
      { action: "upsert", kind: "style", name: "main", css: "body { margin: 0; }" },
      { action: "upsert", kind: "screen", name: "main", title: "Main", html: "<main>Hello</main>" },
      { action: "upsert", kind: "script", name: "main", js: "console.log('ready');" },
    ],
  },
  inspectPrototype:
    'Pass `{}` to inspect without clicks (never `{"steps":[]}`), or `{"screen":"main","viewport":"desktop","steps":[{"click":"#toggle"}]}`.',
  schema: Schema.toJsonSchemaDocument(CanvasesCommand, { onExcessProperty: "error" }).schema,
};

export type CanvasCliOptions = {
  readonly title?: string;
  readonly type?: string;
  readonly x?: string;
  readonly y?: string;
  readonly w?: string;
  readonly h?: string;
  readonly open?: boolean;
  readonly version?: string;
  readonly "request-id"?: string;
  readonly "turn-id"?: string;
  readonly "output-png"?: string;
  readonly file?: string;
  readonly html?: string;
  readonly css?: string;
  readonly js?: string;
  readonly screen?: string;
  readonly "color-scheme"?: string;
  readonly viewport?: string;
};

/** Splits a standalone HTML document into screen markup, extracted `<style>`, and inline `<script>`. */
export function splitPrototypeHtmlFile(source: string): {
  html: string;
  css: string;
  js: string;
  title?: string;
} {
  const styles: string[] = [];
  const scripts: string[] = [];
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(source);
  const title = titleMatch?.[1]?.trim() || undefined;
  let cleaned = source.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (_m, css: string) => {
    const trimmed = css.trim();
    if (trimmed) styles.push(trimmed);
    return "";
  });
  cleaned = cleaned.replace(
    /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
    (full, attrs: string, js: string) => {
      if (/\bsrc\s*=|\btype\s*=\s*["']application\/json["']/i.test(attrs)) return full;
      const trimmed = js.trim();
      if (trimmed) scripts.push(trimmed);
      return "";
    },
  );
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);
  const html = (bodyMatch ? bodyMatch[1] : cleaned).trim();
  return {
    html,
    css: styles.join("\n\n"),
    js: scripts.join("\n\n"),
    ...(title ? { title } : {}),
  };
}

async function parseJsonOrFile(raw: string, signal: AbortSignal): Promise<unknown> {
  if (raw.startsWith("@")) {
    const filePath = raw.slice(1);
    if ((await stat(filePath)).size > MAX_CANVASES_REQUEST_BYTES) {
      throw new Error("Canvas JSON file exceeds 1 MiB.");
    }
    return JSON.parse(await readFile(filePath, { encoding: "utf8", signal })) as unknown;
  }
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    const info = await stat(raw).catch(() => null);
    if (info?.isFile()) {
      if (info.size > MAX_CANVASES_REQUEST_BYTES) {
        throw new Error("Canvas JSON file exceeds 1 MiB.");
      }
      return JSON.parse(await readFile(raw, { encoding: "utf8", signal })) as unknown;
    }
    throw new Error("Expected valid JSON or a path to a JSON file.");
  }
}

function parseOptionalNumber(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`${flag} must be a finite number.`);
  return value;
}

function parseOptionalInt(raw: string | undefined, flag: string, min = 0): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${flag} must be a whole number >= ${min}.`);
  }
  return value;
}

async function formatCardToolReply(
  reply: {
    readonly type: "card-tool";
    readonly ok: boolean;
    readonly text: string;
    readonly png?: string;
    readonly version?: number;
    readonly changes?: readonly string[];
  },
  outputPng: string | undefined,
) {
  if (reply.png && outputPng) {
    await mkdir(dirname(outputPng), { recursive: true });
    await writeFile(outputPng, Buffer.from(reply.png, "base64"));
    const { png: _omitted, ...rest } = reply;
    return { ...rest, pngFile: outputPng };
  }
  return reply;
}

export async function canvasCommand(
  client: ScopeClient,
  positionals: string[],
  values: CanvasCliOptions,
  signal: AbortSignal,
) {
  const [, subcommand, arg1, arg2, arg3, arg4] = positionals;

  if (subcommand === "list") {
    return client.canvases({ action: "list" });
  }

  if (subcommand === "apply") {
    if (!arg1) throw new Error("Provide a request JSON file. Use `irudd-scope canvas guide`.");
    if ((await stat(arg1)).size > MAX_CANVASES_REQUEST_BYTES) {
      throw new Error("Canvas command exceeds 1 MiB.");
    }
    const raw = JSON.parse(await readFile(arg1, { encoding: "utf8", signal })) as unknown;
    return client.canvases(decode(CanvasesCommand, raw));
  }

  if (subcommand === "create") {
    return client.canvases({
      action: "create",
      ...(values.title ? { title: values.title } : {}),
    });
  }

  if (subcommand === "add-card") {
    if (!arg1) throw new Error("Provide a canvas tab ID. Use `irudd-scope canvas list`.");
    const typeRaw = values.type ?? arg2;
    if (!typeRaw) throw new Error("Provide `--type boxes|notebook|prototype`.");
    const x = parseOptionalNumber(values.x, "--x");
    const y = parseOptionalNumber(values.y, "--y");
    const w = parseOptionalNumber(values.w, "--w");
    const h = parseOptionalNumber(values.h, "--h");
    return client.canvases({
      action: "add-card",
      tabId: decode(CanvasTabId, arg1),
      type: decode(CanvasCardType, typeRaw),
      ...(values.title ? { title: values.title } : {}),
      ...(x !== undefined ? { x } : {}),
      ...(y !== undefined ? { y } : {}),
      ...(w !== undefined ? { w } : {}),
      ...(h !== undefined ? { h } : {}),
      ...(values.open ? { open: true } : {}),
      ...(values["turn-id"] ? { turnId: values["turn-id"] } : {}),
    });
  }

  if (subcommand === "open-card") {
    if (!arg1) throw new Error("Provide a canvas tab ID.");
    const cardId = !arg2 || arg2 === "board" ? null : decode(CanvasCardId, arg2);
    return client.canvases({
      action: "open-card",
      tabId: decode(CanvasTabId, arg1),
      cardId,
    });
  }

  if (subcommand === "arrange") {
    if (!arg1) throw new Error("Provide a canvas tab ID.");
    return client.canvases({
      action: "arrange",
      tabId: decode(CanvasTabId, arg1),
      ...(values["turn-id"] ? { turnId: values["turn-id"] } : {}),
    });
  }

  if (subcommand === "read") {
    if (!arg1 || !arg2) {
      throw new Error("Use `irudd-scope canvas read TAB_ID CARD_ID [INPUT_JSON_OR_FILE]`.");
    }
    let input: Record<string, Schema.Json> | undefined;
    if (arg3) {
      const parsed = await parseJsonOrFile(arg3, signal);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Read input must be a JSON object.");
      }
      input = parsed as Record<string, Schema.Json>;
    }
    const reply = await client.canvases({
      action: "card-read",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(CanvasCardId, arg2),
      ...(input ? { input } : {}),
    });
    return reply.type === "card-tool" ? formatCardToolReply(reply, values["output-png"]) : reply;
  }

  if (subcommand === "edit") {
    if (!arg1 || !arg2 || !arg3) {
      throw new Error("Use `irudd-scope canvas edit TAB_ID CARD_ID CHANGES_JSON_OR_FILE`.");
    }
    const parsed = await parseJsonOrFile(arg3, signal);
    const changes = Array.isArray(parsed)
      ? parsed
      : parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { changes?: unknown }).changes)
        ? (parsed as { changes: unknown[] }).changes
        : null;
    if (!changes || changes.length === 0) {
      throw new Error("`canvas edit` requires a non-empty JSON array of changes.");
    }
    const version = parseOptionalInt(values.version, "--version", 0);
    return client.canvases({
      action: "card-edit",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(CanvasCardId, arg2),
      changes: changes as Record<string, Schema.Json>[],
      ...(version !== undefined ? { version } : {}),
      ...(values["request-id"] ? { requestId: values["request-id"] } : {}),
      ...(values["turn-id"] ? { turnId: values["turn-id"] } : {}),
    });
  }

  if (subcommand === "set-prototype") {
    if (!arg1 || !arg2) {
      throw new Error(
        "Use `irudd-scope canvas set-prototype TAB_ID CARD_ID --file mockup.html [--output-png FILE]`.",
      );
    }
    const tabId = decode(CanvasTabId, arg1);
    const cardId = decode(CanvasCardId, arg2);
    const screenName = values.screen?.trim() || "main";
    let html = "";
    let css = "";
    let js = "";
    let detectedTitle: string | undefined;
    if (values.file) {
      if ((await stat(values.file)).size > MAX_CANVASES_REQUEST_BYTES) {
        throw new Error("Prototype HTML file exceeds 1 MiB.");
      }
      const split = splitPrototypeHtmlFile(
        await readFile(values.file, { encoding: "utf8", signal }),
      );
      html = split.html;
      css = split.css;
      js = split.js;
      detectedTitle = split.title;
    }
    if (values.html) {
      html = await readFile(values.html, { encoding: "utf8", signal });
    }
    if (values.css) {
      css = await readFile(values.css, { encoding: "utf8", signal });
    }
    if (values.js) {
      js = await readFile(values.js, { encoding: "utf8", signal });
    }
    if (!html.trim()) {
      throw new Error("`set-prototype` requires `--file FILE` or `--html FILE` with HTML markup.");
    }
    const colorScheme = values["color-scheme"] ?? "dark";
    if (!["dark", "light", "system"].includes(colorScheme)) {
      throw new Error("`--color-scheme` must be `dark`, `light`, or `system`.");
    }
    const viewport = values.viewport ?? "desktop";
    if (!["fit", "desktop", "mobile"].includes(viewport)) {
      throw new Error("`--viewport` must be `fit`, `desktop`, or `mobile`.");
    }
    const changes: Record<string, Schema.Json>[] = [
      {
        action: "upsert",
        kind: "meta",
        defaultScreen: screenName,
        colorScheme,
        viewport,
      },
      {
        action: "upsert",
        kind: "screen",
        name: screenName,
        title: values.title?.trim() || detectedTitle || screenName,
        html,
      },
    ];
    if (css.trim()) {
      changes.push({ action: "upsert", kind: "style", name: screenName, css });
    }
    if (js.trim()) {
      changes.push({ action: "upsert", kind: "script", name: screenName, js });
    }
    const version = parseOptionalInt(values.version, "--version", 0);
    const edited = await client.canvases({
      action: "card-edit",
      tabId,
      cardId,
      changes,
      ...(version !== undefined ? { version } : {}),
      ...(values["request-id"] ? { requestId: values["request-id"] } : {}),
      ...(values["turn-id"] ? { turnId: values["turn-id"] } : {}),
    });
    if (edited.type !== "card-tool" || !edited.ok || !values["output-png"]) {
      return edited;
    }
    const readBack = await client.canvases({ action: "card-read", tabId, cardId });
    if (readBack.type === "card-tool") {
      const formatted = await formatCardToolReply(readBack, values["output-png"]);
      return {
        ...edited,
        ...("pngFile" in formatted ? { pngFile: formatted.pngFile } : {}),
      };
    }
    return edited;
  }

  if (subcommand === "extra") {
    if (!arg1 || !arg2 || !arg3) {
      throw new Error(
        "Use `irudd-scope canvas extra TAB_ID CARD_ID TOOL_NAME [INPUT_JSON_OR_FILE]`.",
      );
    }
    let input: Record<string, Schema.Json> | undefined;
    if (arg4) {
      const parsed = await parseJsonOrFile(arg4, signal);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Tool input must be a JSON object.");
      }
      input = parsed as Record<string, Schema.Json>;
    }
    const reply = await client.canvases({
      action: "card-extra",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(CanvasCardId, arg2),
      tool: arg3,
      ...(input ? { input } : {}),
    });
    return reply.type === "card-tool" ? formatCardToolReply(reply, values["output-png"]) : reply;
  }

  throw new Error(
    "Use `irudd-scope canvas guide|list|create|add-card|open-card|arrange|read|edit|set-prototype|extra|apply`.",
  );
}
