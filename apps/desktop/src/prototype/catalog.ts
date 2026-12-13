// The ui-sdk docs an agent looks up while it builds a prototype. The desktop build copies them
// from the installed packages to dist/ui-sdk-docs/, so they match the bundle the frames load
// and need no network.

/** Reads a file Scope ships in its build folder, by its path inside that folder. */
export type BundledReader = (path: string) => Promise<string>;

/** One lookup's answer. `text` stays within CATALOG_LIMIT characters. */
export type CatalogEntry = { topic: string; text: string };

/** What a lookup tool reads from. Other behavior packs can offer the same two calls. */
export type Catalog = {
  listCatalog: () => Promise<CatalogEntry>;
  /** Fails with a CatalogError for the agent when the topic is unknown. */
  readCatalogEntry: (topic?: string) => Promise<CatalogEntry>;
};

/** The most text one lookup returns, so a single call stays a small part of the context. */
export const CATALOG_LIMIT = 16_000;

const DOCS = "ui-sdk-docs";
const COMPONENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TAG = /^ui-[a-z0-9]+(?:-[a-z0-9]+)*$/;

export class CatalogError extends Error {}

type Field = { name: string; type?: { text?: string }; description?: string; default?: string };
type Element = {
  tagName: string;
  description?: string;
  attributes?: (Field & { fieldName?: string })[];
  members?: (Field & { kind: string; static?: boolean })[];
  events?: Field[];
  cssProperties?: Field[];
};
type Manifest = { modules: { declarations?: { tagName?: unknown }[] }[] };
type Heading = { level: number; text: string; start: number };

const TOPICS = [
  "Topics: index (this list); a component name such as checkbox or alert-dialog for its page;",
  '"<component>#<heading>" for one section of a long page; "tag:<ui-tag>" for one element\'s',
  "exact attributes, properties, .api methods, events, data-slot and state attributes;",
  '"elements:<prefix>" for every element whose tag starts with the prefix; "styles" for the',
  'web.css tokens, sizes and mask icons; "web.css" for the stylesheet source.',
].join(" ");

/** Cuts text at a line break before the limit and says how to read the rest. */
function capped(text: string, more: string): string {
  if (text.length <= CATALOG_LIMIT) return text;
  const note = more.slice(0, 3000);
  const room = CATALOG_LIMIT - note.length - 40;
  const cut = text.lastIndexOf("\n", room);
  return `${text.slice(0, cut > room / 2 ? cut : room)}\n\n[Truncated. ${note}]`;
}

/** Markdown headings outside fenced code, with where each starts. */
function headings(markdown: string): Heading[] {
  const found: Heading[] = [];
  let fenced = false;
  let start = 0;
  for (const line of markdown.split("\n")) {
    if (line.startsWith("```")) fenced = !fenced;
    const heading = !fenced && /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) found.push({ level: heading[1].length, text: heading[2].trim(), start });
    start += line.length + 1;
  }
  return found;
}

/** The components llms.txt links to, by page name, with each one's title and summary. */
function componentIndex(llms: string) {
  const pages = new Map<string, { title: string; summary: string }>();
  for (const match of llms.matchAll(
    /^- \[([^\]]+)\]\(\.\/components\/([a-z0-9-]+)\.md\):\s*(.*)$/gm,
  ))
    pages.set(match[2], {
      title: match[1],
      summary: match[3].replace(/\s*Defined by `[^`]*`\.?$/, "").trim(),
    });
  return pages;
}

/** One section of a component page, from its heading to the next heading at its level. */
function pageSection(name: string, page: string, wanted: string): CatalogEntry {
  const marks = headings(page);
  const asked = wanted.trim().toLowerCase();
  const exact = marks.findIndex((mark) => mark.text.toLowerCase() === asked);
  const at =
    exact >= 0 ? exact : marks.findIndex((mark) => mark.text.toLowerCase().includes(asked));
  if (at < 0)
    throw new CatalogError(
      `The ${name} page has no section ${wanted}. Its sections: ${marks.map((mark) => mark.text).join("; ")}.`,
    );
  const end = marks.slice(at + 1).find((mark) => mark.level <= marks[at].level);
  return {
    topic: `${name}#${marks[at].text}`,
    text: capped(
      page.slice(marks[at].start, end?.start).trim(),
      `Read a smaller section with "${name}#<heading>".`,
    ),
  };
}

const typed = (item: Field) =>
  `${item.name}${item.type?.text ? `: ${item.type.text}` : ""}${item.default ? ` = ${item.default}` : ""}`;
const described = (item: Field) =>
  `- ${typed(item)}${item.description ? ` — ${item.description}` : ""}`;
const listed = (title: string, items: readonly Field[]) =>
  items.length ? [`${title}:`, ...items.map(described)] : [];

/** An element's script interface: properties attributes don't mirror, and its `.api`. */
function scripting(entry: Element) {
  const mirrored = new Set((entry.attributes ?? []).flatMap((item) => item.fieldName ?? []));
  const members = (entry.members ?? []).filter((member) => !member.static);
  return {
    fields: members.filter(
      (member) => member.kind === "field" && member.name !== "api" && !mirrored.has(member.name),
    ),
    api: members.find((member) => member.name === "api"),
    methods: members.filter((member) => member.kind === "method"),
  };
}

/** Everything the manifest says about one element. */
function elementDetails(entry: Element): string {
  const { fields, api, methods } = scripting(entry);
  return [
    `<${entry.tagName}>`,
    entry.description ?? "",
    `data-slot: "${entry.tagName.slice(3)}" (styles and testing helpers find the part by it; it keeps its own).`,
    ...listed("Attributes", entry.attributes ?? []),
    ...listed("Properties (script only)", fields),
    ...(api ? [`.api (on the element once connected): ${api.type?.text ?? ""}`] : []),
    ...(api?.description ? [api.description] : []),
    ...listed("Methods", methods),
    ...listed("Events (lowercase, they do not bubble)", entry.events ?? []),
    ...listed("CSS properties", entry.cssProperties ?? []),
  ]
    .filter(Boolean)
    .join("\n");
}

/** One element's attribute and event names and its `.api`, for listings of many elements. */
function elementSummary(entry: Element): string {
  const { api } = scripting(entry);
  const names = (items: readonly Field[] = []) => items.map((item) => item.name).join(", ");
  return [
    `<${entry.tagName}>`,
    entry.attributes?.length ? `  attributes: ${names(entry.attributes)}` : "",
    api ? `  .api: ${api.type?.text ?? ""}` : "",
    entry.events?.length ? `  events: ${names(entry.events)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

/** The web.css tokens, the common control heights and the mask icons. */
function stylesSummary(css: string): string {
  const root = /:where\(:root, :host\)\s*\{([\s\S]*?)\n {2}\}/.exec(css)?.[1] ?? "";
  const tokens = [...root.matchAll(/(--ui-[a-z0-9-]+):\s*([\s\S]*?);/g)].map(
    ([, name, value]) =>
      `- ${name}: ${value.startsWith("url(") ? "(mask icon)" : value.replace(/\s+/g, " ").trim()}`,
  );
  const icons = [...new Set(css.match(/--ui-icon-[a-z-]+(?=\s*:)/g) ?? [])];
  const heights = new Map<string, number>();
  for (const [, steps] of css.matchAll(/\bheight:\s*calc\(var\(--ui-spacing\) \* ([\d.]+)\)/g))
    heights.set(steps, (heights.get(steps) ?? 0) + 1);
  const sizes = [...heights]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([steps, count]) => `calc(var(--ui-spacing) * ${steps}) in ${count} rules`);
  return [
    "web.css keeps every rule in `@layer ui-sdk`, so any unlayered rule of yours wins. Theme by",
    'setting these tokens on :root or any ancestor. Parts are styled by [data-slot="<tag without ui->"]',
    "and state attributes such as [data-checked], [data-open] and [data-disabled].",
    "",
    "Tokens:",
    ...tokens,
    "",
    `Control heights: ${sizes.join(", ")}. --ui-spacing is the unit for padding and gaps.`,
    "",
    `Mask icons: ${icons.join(", ")}. An icon part draws currentColor through \`mask: var(--ui-icon)\`;`,
    "set --ui-icon (or one of these) to another url(...) to change it, and --ui-icon-size to size it.",
    "",
    'Read "web.css" for the source.',
  ].join("\n");
}

/**
 * The ui-sdk docs Scope bundles, read through `read`. Files are kept after the first read, so
 * the large element manifest is parsed once.
 */
class UiSdkDocs implements Catalog {
  readonly #files = new Map<string, Promise<string>>();
  #elements: Promise<Element[]> | undefined;
  readonly read: BundledReader;

  constructor(read: BundledReader) {
    this.read = read;
  }

  file(name: string) {
    let text = this.#files.get(name);
    if (!text) {
      text = this.read(`${DOCS}/${name}`);
      // A failed read is tried again next time instead of being remembered.
      text.catch(() => this.#files.delete(name));
      this.#files.set(name, text);
    }
    return text;
  }

  elements() {
    return (this.#elements ??= this.file("custom-elements.json").then((text) =>
      (JSON.parse(text) as Manifest).modules.flatMap((module) =>
        (module.declarations ?? []).flatMap((entry) =>
          typeof entry.tagName === "string" ? [entry as Element] : [],
        ),
      ),
    ));
  }

  listCatalog = async (): Promise<CatalogEntry> => {
    const llms = await this.file("llms.txt");
    const lines = [...componentIndex(llms)].map(
      ([name, { title, summary }]) => `- ${name} (${title}): ${summary}`,
    );
    const text = [
      llms.split("\n## ")[0].trim(),
      "",
      `## Components (${lines.length})`,
      "Import nothing: a prototype registers every <ui-*> element before its scripts run.",
      ...lines,
      "",
      TOPICS,
    ].join("\n");
    return { topic: "index", text: capped(text, TOPICS) };
  };

  readCatalogEntry = async (topic = ""): Promise<CatalogEntry> => {
    const asked = topic.trim().toLowerCase();
    if (!asked || asked === "index" || asked === "llms.txt") return this.listCatalog();
    if (asked === "styles" || asked === "tokens")
      return { topic: "styles", text: stylesSummary(await this.file("web.css")) };
    if (asked === "web.css")
      return {
        topic: "web.css",
        text: capped(await this.file("web.css"), 'Read "styles" for a summary of the tokens.'),
      };
    if (asked.startsWith("tag:")) return this.tagged(asked.slice(4).trim());
    if (asked.startsWith("elements:")) return this.prefixed(asked.slice(9).trim());
    const split = topic.indexOf("#");
    const name = (split < 0 ? asked : asked.slice(0, asked.indexOf("#")))
      .trim()
      .replace(/\s+/g, "-")
      .replace(/^ui-/, "")
      .replace(/\.md$/, "");
    if (!COMPONENT.test(name)) throw new CatalogError(`${topic} is not a topic. ${TOPICS}`);
    // The section keeps the agent's spelling; only the page name is normalized.
    return this.component(name, split < 0 ? "" : topic.slice(split + 1));
  };

  async component(name: string, section: string): Promise<CatalogEntry> {
    const pages = componentIndex(await this.file("llms.txt"));
    if (!pages.has(name)) {
      const near = [...pages.keys()].filter((page) => page.includes(name) || name.includes(page));
      throw new CatalogError(
        `There is no ui-sdk component page named ${name}.${near.length ? ` Did you mean ${near.join(", ")}?` : ""} ${TOPICS}`,
      );
    }
    const page = await this.file(`components/${name}.md`);
    if (section.trim()) return pageSection(name, page, section);
    const sections = headings(page)
      .filter((mark) => mark.level <= 3)
      .map((mark) => mark.text)
      .join("; ");
    return {
      topic: name,
      text: capped(
        page,
        `Read one section with "${name}#<heading>", or "tag:ui-${name}" for exact attributes. Sections: ${sections}.`,
      ),
    };
  }

  async tagged(tag: string): Promise<CatalogEntry> {
    const elements = await this.elements();
    const entry = TAG.test(tag) ? elements.find((item) => item.tagName === tag) : undefined;
    if (!entry)
      throw new CatalogError(
        `There is no <${tag}> element. Use "elements:${tag.split("-").slice(0, 2).join("-")}" to list similar tags.`,
      );
    const parts = elements.map((item) => item.tagName).filter((name) => name.startsWith(`${tag}-`));
    const text = [
      elementDetails(entry),
      ...(parts.length ? [`Parts, each with its own "tag:" entry: ${parts.join(", ")}`] : []),
    ].join("\n");
    return { topic: `tag:${tag}`, text: capped(text, `Read a part with "tag:<part>".`) };
  }

  async prefixed(prefix: string): Promise<CatalogEntry> {
    const start = prefix.startsWith("ui-") || prefix === "ui" ? prefix : `ui-${prefix}`;
    if (!/^[a-z0-9-]+$/.test(start)) throw new CatalogError(`${prefix} is not a tag prefix.`);
    const matched = (await this.elements()).filter((item) => item.tagName.startsWith(start));
    if (!matched.length) throw new CatalogError(`No element tag starts with ${start}. ${TOPICS}`);
    const full = matched.map(elementDetails).join("\n\n");
    return {
      topic: `elements:${start}`,
      text: capped(
        full.length <= CATALOG_LIMIT ? full : matched.map(elementSummary).join("\n"),
        `Read one element in full with "tag:<ui-tag>".`,
      ),
    };
  }
}

/** The ui-sdk docs Scope bundles with the desktop app. */
export const uiSdkCatalog = (read: BundledReader): Catalog => new UiSdkDocs(read);
