import { Schema } from "effect";
import { z } from "zod";
import type { CardTools, ExtraCardTool } from "../canvas-records/card-types.ts";
import {
  OrderKey,
  type CanvasOp,
  type CardContent,
  type RecordValue,
} from "../canvas-records/contract.ts";
import { byOrder, keyBetween } from "../canvas-records/order.ts";
import { CapabilityIdSchema } from "../capabilities/registry.ts";
import { CatalogError, uiSdkCatalog, type BundledReader, type Catalog } from "./catalog.ts";
import {
  checkPrototypeContent,
  DEFAULT_DATA_VERSION,
  PROTOTYPE_VIEWPORTS,
  missingMigrationSteps,
  validatePrototypeRecord,
  type PrototypeRecord,
} from "./contract.ts";
import { inspectTool, readPrototypePicture } from "./run.ts";

const KINDS = ["meta", "screen", "style", "script", "data", "migration"] as const;
type Kind = (typeof KINDS)[number];
type Named = Exclude<Kind, "meta" | "migration">;
/** The text field `patch` edits in each kind of record that has one. */
const TEXT_FIELD = { screen: "html", style: "css", script: "js", migration: "js" } as const;
const META_FIELDS = [
  "defaultScreen",
  "viewport",
  "colorScheme",
  "useDefaultStyles",
  "api",
  "dataVersion",
  "capabilities",
] as const;

const Ref = Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/));
/** A record ID from read_prototype, or `$name` for a record added earlier in the same call. */
const RecordId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40));
const Name = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
const TargetVersion = Schema.Int.check(Schema.isGreaterThanOrEqualTo(2));
const Text = Schema.String;
/** An ID, a `$ref` or the name of a record of the same kind. */
const Neighbour = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));

const Fields = {
  title: Schema.optionalKey(Schema.NullOr(Schema.String)),
  html: Schema.optionalKey(Text),
  css: Schema.optionalKey(Text),
  js: Schema.optionalKey(Text),
  json: Schema.optionalKey(Schema.Json),
  targetVersion: Schema.optionalKey(TargetVersion),
  order: Schema.optionalKey(OrderKey),
  before: Schema.optionalKey(Neighbour),
  after: Schema.optionalKey(Neighbour),
  defaultScreen: Schema.optionalKey(Schema.NullOr(Schema.String)),
  viewport: Schema.optionalKey(Schema.NullOr(Schema.Literals(PROTOTYPE_VIEWPORTS))),
  colorScheme: Schema.optionalKey(Schema.NullOr(Schema.Literals(["system", "light", "dark"]))),
  useDefaultStyles: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  api: Schema.optionalKey(Schema.NullOr(Schema.Literal(1))),
  dataVersion: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  ),
  capabilities: Schema.optionalKey(
    Schema.NullOr(Schema.Array(CapabilityIdSchema).check(Schema.isMaxLength(32))),
  ),
};
const Add = Schema.Struct({
  action: Schema.Literals(["add", "upsert"]),
  kind: Schema.Literals(KINDS),
  ref: Schema.optionalKey(Ref),
  name: Schema.optionalKey(Name),
  ...Fields,
});
const Update = Schema.Struct({
  action: Schema.Literal("update"),
  id: Schema.optionalKey(RecordId),
  kind: Schema.optionalKey(Schema.Literals(KINDS)),
  name: Schema.optionalKey(Name),
  ...Fields,
});
const Patch = Schema.Struct({
  action: Schema.Literal("patch"),
  id: Schema.optionalKey(RecordId),
  kind: Schema.optionalKey(Schema.Literals(KINDS)),
  name: Schema.optionalKey(Name),
  targetVersion: Schema.optionalKey(TargetVersion),
  field: Schema.optionalKey(Schema.Literals(["html", "css", "js"])),
  find: Schema.String.check(Schema.isMinLength(1)),
  replace: Schema.String,
});
const Remove = Schema.Struct({
  action: Schema.Literal("remove"),
  id: Schema.optionalKey(RecordId),
  kind: Schema.optionalKey(Schema.Literals(KINDS)),
  name: Schema.optionalKey(Name),
  targetVersion: Schema.optionalKey(TargetVersion),
});
const Change = Schema.Union([Add, Update, Patch, Remove]);
type Change = typeof Change.Type;
type FieldChange = typeof Add.Type | typeof Update.Type;

const DECODERS = {
  add: Schema.decodeUnknownSync(Add, { onExcessProperty: "error" }),
  upsert: Schema.decodeUnknownSync(Add, { onExcessProperty: "error" }),
  update: Schema.decodeUnknownSync(Update, { onExcessProperty: "error" }),
  patch: Schema.decodeUnknownSync(Patch, { onExcessProperty: "error" }),
  remove: Schema.decodeUnknownSync(Remove, { onExcessProperty: "error" }),
} as const;
type Action = keyof typeof DECODERS;

function normalizeChange(record: Record<string, unknown>, action: Action): Record<string, unknown> {
  // Models targeting by kind and name sometimes pass an empty id string; treat it as omitted.
  if (action === "add" || action === "upsert" || record.id !== "") return record;
  const { id: _empty, ...rest } = record;
  return rest;
}

function decodeChange(entry: unknown, index: number): Change {
  if (!entry || typeof entry !== "object" || Array.isArray(entry))
    throw new ToolError(`Change ${index} must be an object.`);
  const record = entry as Record<string, unknown>;
  const action = record.action;
  if (typeof action !== "string" || !(action in DECODERS))
    throw new ToolError(`Change ${index}: action must be add, upsert, update, patch or remove.`);
  try {
    return DECODERS[action as Action](normalizeChange(record, action as Action));
  } catch (error) {
    throw new ToolError(
      `Change ${index} (${action}) is not valid: ${
        error instanceof Error ? error.message.slice(0, 600) : ""
      }`,
    );
  }
}

function decodeChanges(input: unknown): Change[] {
  if (!Array.isArray(input) || input.length < 1 || input.length > 50)
    throw new ToolError("changes must be a list of 1 to 50 changes.");
  return input.map(decodeChange);
}

class ToolError extends Error {}

const META_HAS_NO_NAME =
  'The meta record has no name. Leave "name" out, as in {"action":"upsert","kind":"meta","defaultScreen":"home"}.';
const MIGRATION_HAS_NO_NAME =
  'A migration record uses "targetVersion" (an integer >= 2), not "name", as in {"action":"upsert","kind":"migration","targetVersion":2,"js":"export async function migrate(vfs) {}"}.';

type Work = Record<string, PrototypeRecord>;
type Fields = Record<string, unknown>;

const label = (record: PrototypeRecord) =>
  record.type === "meta"
    ? "meta"
    : record.type === "migration"
      ? `migration v${record.targetVersion}`
      : `${record.type} ${record.name}`;

/** How many times `find` occurs in `text`, counting at most two. */
function matches(text: string, find: string) {
  const first = text.indexOf(find);
  if (first < 0) return { count: 0, first };
  let count = 1;
  for (let at = text.indexOf(find, first + 1); at >= 0; at = text.indexOf(find, at + 1)) count++;
  return { count, first };
}

/** Which fields a change may set on a record of `kind`. */
function allowed(kind: Kind): Set<string> {
  if (kind === "meta") return new Set(META_FIELDS);
  if (kind === "data") return new Set(["json"]);
  if (kind === "migration") return new Set(["js", "targetVersion"]);
  return new Set([
    TEXT_FIELD[kind],
    "order",
    "before",
    "after",
    ...(kind === "screen" ? ["title"] : []),
  ]);
}

function between(before: string | undefined, after: string | undefined) {
  try {
    return keyBetween(before, after);
  } catch {
    throw new ToolError(`Two records share the order key ${before}; give an order instead.`);
  }
}

function validated(record: Record<string, unknown>) {
  try {
    validatePrototypeRecord(record);
  } catch (error) {
    const name = typeof record.name === "string" ? ` ${record.name}` : "";
    throw new ToolError(
      `The ${String(record.type)}${name} would not be valid: ${
        error instanceof Error ? error.message.slice(0, 400) : ""
      }`,
    );
  }
  return record as PrototypeRecord;
}

/**
 * One agent edit in progress: the card as the changes so far leave it, and the ops that make
 * it so. Later changes see earlier ones, so `$name` refers to a record added earlier.
 */
class PrototypeEdit {
  readonly work: Work;
  /** One op per record, in the order the records were first touched. */
  readonly pending = new Map<string, CanvasOp>();
  /** Refs given to records that already existed, so later changes can still use them. */
  readonly aliases = new Map<string, string>();
  readonly warnings: string[] = [];
  readonly summary: string[] = [];
  unnamed = 0;

  constructor(content: CardContent) {
    this.work = { ...(content as Work) };
  }

  apply(change: Change) {
    if (change.action === "add" || change.action === "upsert") this.add(change as typeof Add.Type);
    else if (change.action === "update") this.update(change as typeof Update.Type);
    else if (change.action === "patch") this.patch(change as typeof Patch.Type);
    else this.remove(change as typeof Remove.Type);
  }

  newId(ref: string | undefined) {
    const id = `$${ref ?? `_${++this.unnamed}`}`;
    if (this.work[id] || this.aliases.has(id)) throw new ToolError(`${id} is added twice.`);
    return id;
  }

  meta() {
    return Object.entries(this.work).find(([, record]) => record.type === "meta");
  }

  byTargetVersion(targetVersion: number) {
    return Object.entries(this.work).find(
      ([, record]) => record.type === "migration" && record.targetVersion === targetVersion,
    );
  }

  byName(kind: Kind, name: string) {
    if (kind === "meta") return this.meta();
    return Object.entries(this.work).find(
      ([, record]) => record.type === kind && "name" in record && record.name === name,
    );
  }

  byId(id: string): [string, PrototypeRecord] {
    const key = this.aliases.get(id) ?? id;
    const record = this.work[key];
    if (!record)
      throw new ToolError(
        id.startsWith("$")
          ? `${id} must be added earlier in the same changes.`
          : `There is no record ${id}. Read the prototype again.`,
      );
    return [key, record];
  }

  /** The record a change names by id, by kind and targetVersion (migration), or by kind and name. */
  target(change: {
    id?: string;
    kind?: Kind;
    name?: string;
    targetVersion?: number;
  }): [string, PrototypeRecord] {
    if (change.id !== undefined) {
      const found = this.byId(change.id);
      if (change.kind && found[1].type !== change.kind)
        throw new ToolError(`${change.id} is a ${found[1].type}, not a ${change.kind}.`);
      return found;
    }
    if (change.kind === "migration") {
      if (change.name !== undefined) throw new ToolError(MIGRATION_HAS_NO_NAME);
      if (change.targetVersion === undefined)
        throw new ToolError(
          'Name the migration with "id", or with "kind": "migration" and "targetVersion".',
        );
      const found = this.byTargetVersion(change.targetVersion);
      if (found) return found;
      throw new ToolError(
        `There is no migration for targetVersion ${change.targetVersion}. Read the prototype again.`,
      );
    }
    if (!change.kind || (change.kind !== "meta" && change.name === undefined))
      throw new ToolError(`Name the record with "id", or with "kind" and "name".`);
    const found = this.byName(change.kind, change.name ?? "");
    if (found) return found;
    throw new ToolError(
      change.kind === "meta"
        ? "This prototype has no meta record yet; add one."
        : `There is no ${change.kind} named ${change.name}. Read the prototype again.`,
    );
  }

  /** Records of one kind that have an order, sorted. */
  siblings(kind: Kind, except?: string) {
    return Object.entries(this.work)
      .flatMap(([id, record]) =>
        record.type === kind && "order" in record && id !== except
          ? [{ id, order: record.order }]
          : [],
      )
      .toSorted((a, b) => byOrder(a.order, b.order));
  }

  /** The order key a change asks for, or undefined when it leaves the order alone. */
  placed(kind: Kind, change: FieldChange, self?: string) {
    if (change.order !== undefined) return change.order;
    const neighbour = change.before ?? change.after;
    if (neighbour === undefined) return undefined;
    if (change.before !== undefined && change.after !== undefined)
      throw new ToolError("Give before or after, not both.");
    const list = this.siblings(kind, self);
    const found =
      this.aliases.get(neighbour) ??
      (this.work[neighbour] ? neighbour : this.byName(kind, neighbour)?.[0]);
    if (found !== undefined && found === self)
      throw new ToolError(`A ${kind} cannot be placed next to itself.`);
    const at = list.findIndex((entry) => entry.id === found);
    if (at < 0) throw new ToolError(`There is no ${kind} ${neighbour} to place it next to.`);
    return change.before !== undefined
      ? between(list[at - 1]?.order, list[at].order)
      : between(list[at].order, list[at + 1]?.order);
  }

  /** The fields a change sets, after checking they fit the kind. */
  fieldsOf(kind: Kind, change: FieldChange, self?: string) {
    const permitted = allowed(kind);
    const fields: Fields = {};
    for (const [key, value] of Object.entries(change)) {
      if (["action", "kind", "ref", "id", "name"].includes(key)) continue;
      if (!permitted.has(key))
        throw new ToolError(
          `A ${kind} record has no ${key}. It takes ${[...permitted].join(", ")}${
            kind === "meta" || kind === "migration" ? "" : " and name"
          }.`,
        );
      if (key !== "before" && key !== "after" && key !== "order") fields[key] = value;
    }
    const order =
      kind === "meta" || kind === "data" || kind === "migration"
        ? undefined
        : this.placed(kind, change, self);
    if (order !== undefined) fields.order = order;
    return fields;
  }

  /** Records the new value of a record and the op that makes it. */
  write(id: string, next: PrototypeRecord, fields: Fields) {
    this.work[id] = next;
    const op = this.pending.get(id);
    // A field of null is removed by `set`, so a data record set to JSON null is put whole.
    if (id.startsWith("$") || op?.op === "put" || fields.json === null)
      this.pending.set(id, { op: "put", id, value: next as unknown as RecordValue });
    else
      this.pending.set(id, {
        op: "set",
        id,
        fields: { ...(op?.op === "set" ? op.fields : {}), ...fields } as RecordValue,
      });
  }

  /** Applies field changes, where null removes an optional field, and checks the result. */
  change(id: string, record: PrototypeRecord, fields: Fields) {
    const next: Record<string, unknown> = { ...record };
    for (const [field, value] of Object.entries(fields))
      if (value === null && field !== "json") delete next[field];
      else next[field] = value;
    this.write(id, validated(next), fields);
  }

  /** Keeps the meta record's default screen pointing at a renamed or removed screen. */
  followScreen(from: string, to: string | null) {
    const found = this.meta();
    if (!found || found[1].type !== "meta" || found[1].defaultScreen !== from) return;
    this.change(found[0], found[1], { defaultScreen: to });
    if (!to) this.warnings.push(`The default screen ${from} is gone, so the first screen shows.`);
  }

  add(change: typeof Add.Type) {
    const { kind } = change;
    if (kind === "meta" && change.name !== undefined) throw new ToolError(META_HAS_NO_NAME);
    if (kind === "migration") {
      if (change.name !== undefined) throw new ToolError(MIGRATION_HAS_NO_NAME);
      if (change.targetVersion === undefined)
        throw new ToolError('A migration record needs "targetVersion" (an integer >= 2).');
      const existing = this.byTargetVersion(change.targetVersion);
      if (!existing) return this.create(change);
      if (change.action === "add")
        throw new ToolError(
          `${label(existing[1])} already exists as ${existing[0]}. Use upsert, update or patch.`,
        );
      const fields = this.fieldsOf(kind, change, existing[0]);
      delete fields.targetVersion;
      if (change.ref) this.aliases.set(`$${change.ref}`, existing[0]);
      if (!Object.keys(fields).length) return;
      this.change(existing[0], existing[1], fields);
      this.summary.push(`Changed ${label(existing[1])}`);
      return;
    }
    if (kind !== "meta" && change.name === undefined)
      throw new ToolError(`A new ${kind} needs a name.`);
    const existing = this.byName(kind, change.name ?? "");
    if (!existing) return this.create(change);
    if (change.action === "add")
      throw new ToolError(
        `${label(existing[1])} already exists as ${existing[0]}. Use upsert, update or patch.`,
      );
    const fields = this.fieldsOf(kind, change, existing[0]);
    if (change.ref) this.aliases.set(`$${change.ref}`, existing[0]);
    if (!Object.keys(fields).length) return;
    this.change(existing[0], existing[1], fields);
    this.summary.push(`Changed ${label(existing[1])}`);
  }

  create(change: typeof Add.Type) {
    const { kind } = change;
    const fields = this.fieldsOf(kind, change);
    const record: Record<string, unknown> = { type: kind };
    if (kind === "data" && !("json" in fields))
      throw new ToolError(`The data ${change.name} needs json.`);
    if (kind === "migration") {
      if (fields.targetVersion === undefined)
        throw new ToolError('A migration record needs "targetVersion" (an integer >= 2).');
      record.js = "";
    } else if (kind !== "meta") {
      record.name = change.name;
    }
    if (kind !== "meta" && kind !== "data" && kind !== "migration") {
      record.order = fields.order ?? between(this.siblings(kind).at(-1)?.order, undefined);
      record[TEXT_FIELD[kind]] = "";
    }
    for (const [field, value] of Object.entries(fields))
      if (value !== null || field === "json") record[field] = value;
    const id = this.newId(change.ref);
    const next = validated(record);
    this.write(id, next, {});
    this.summary.push(`Added ${label(next)}`);
  }

  update(change: typeof Update.Type) {
    const [id, record] = this.target(change);
    const fields = this.fieldsOf(record.type, change, id);
    // When targeting a migration by kind + targetVersion, targetVersion identified it rather than changing it.
    if (
      record.type === "migration" &&
      change.id === undefined &&
      fields.targetVersion === record.targetVersion
    ) {
      delete fields.targetVersion;
    }
    // With an id the name is a field to change; otherwise it said which record to change.
    if (change.id !== undefined && change.name !== undefined) {
      if (record.type === "meta") throw new ToolError(META_HAS_NO_NAME);
      if (record.type === "migration") throw new ToolError(MIGRATION_HAS_NO_NAME);
      if (change.name !== record.name) fields.name = change.name;
    }
    if (!Object.keys(fields).length) throw new ToolError(`The change to ${id} changes nothing.`);
    this.change(id, record, fields);
    if (record.type === "screen" && typeof fields.name === "string")
      this.followScreen(record.name, fields.name);
    this.summary.push(`Changed ${label(record)}`);
  }

  patch(change: typeof Patch.Type) {
    const [id, record] = this.target(change);
    if (record.type === "meta" || record.type === "data")
      throw new ToolError(
        `patch changes the html of a screen, the css of a style or the js of a script or migration; use update for ${label(record)}.`,
      );
    const field = TEXT_FIELD[record.type];
    if (change.field && change.field !== field)
      throw new ToolError(`A ${record.type} has ${field}, not ${change.field}.`);
    const text = (record as Record<string, string>)[field];
    const { count, first } = matches(text, change.find);
    if (count !== 1)
      throw new ToolError(
        count === 0
          ? `The find text is not in the ${field} of ${label(record)}, so nothing changed. Read the prototype again and copy the text exactly, including spaces and line breaks.`
          : `The find text matches ${count} places in the ${field} of ${label(record)}, so nothing changed. Include more of the text around it so it matches once.`,
      );
    this.change(id, record, {
      [field]: text.slice(0, first) + change.replace + text.slice(first + change.find.length),
    });
    this.summary.push(`Patched ${label(record)}`);
  }

  remove(change: typeof Remove.Type) {
    const [id, record] = this.target(change);
    delete this.work[id];
    if (id.startsWith("$")) this.pending.delete(id);
    else this.pending.set(id, { op: "del", id });
    if (record.type === "screen") this.followScreen(record.name, null);
    this.summary.push(`Removed ${label(record)}`);
  }
}

function readDataVersion(content: CardContent): number {
  const meta = Object.values(content as Work).find((record) => record.type === "meta");
  if (meta?.type === "meta" && typeof meta.dataVersion === "number") return meta.dataVersion;
  return DEFAULT_DATA_VERSION;
}

/**
 * Turns an agent's list of changes into ops against the card. Any refused change refuses the
 * whole list, so the card never shows half of an edit.
 */
export function planPrototypeEdit(content: CardContent, input: unknown) {
  const changes = decodeChanges(input);
  const beforeDataVersion = readDataVersion(content);
  const edit = new PrototypeEdit(content);
  for (const change of changes) edit.apply(change);
  const afterDataVersion = readDataVersion(edit.work as CardContent);
  if (afterDataVersion > beforeDataVersion) {
    const missing = missingMigrationSteps(
      edit.work as CardContent,
      beforeDataVersion,
      afterDataVersion,
    );
    if (missing.length > 0) {
      throw new ToolError(
        `Bumping meta.dataVersion from ${beforeDataVersion} to ${afterDataVersion} requires migration record(s) for targetVersion ${missing.join(", ")} in the same atomic edit.`,
      );
    }
  }
  const problems = checkPrototypeContent(edit.work as CardContent);
  const meta = edit.meta()?.[1];
  if (meta?.type === "meta" && meta.defaultScreen && !edit.byName("screen", meta.defaultScreen))
    problems.push(
      `Add a screen named ${meta.defaultScreen} in the same changes, or set defaultScreen to one that exists.`,
    );
  if (problems.length) throw new ToolError(problems.join(" "));
  return { ops: [...edit.pending.values()], warnings: edit.warnings, summary: edit.summary };
}

/** What read_prototype returns: every record in order, with the fields an agent changes. */
export function describePrototype(content: CardContent) {
  const entries = Object.entries(content as Work);
  const of = <K extends Named | "migration">(kind: K) =>
    entries.flatMap(([id, record]) =>
      record.type === kind ? [{ id, ...(record as Extract<PrototypeRecord, { type: K }>) }] : [],
    );
  const ordered = <T extends { order: string }>(records: T[]) =>
    records.toSorted((a, b) => byOrder(a.order, b.order));
  const strip = <T extends { type: string }>({ type: _type, ...rest }: T) => rest;
  const found = entries.find(([, record]) => record.type === "meta");
  return {
    meta: found ? { id: found[0], ...strip(found[1]) } : null,
    screens: ordered(of("screen")).map(strip),
    styles: ordered(of("style")).map(strip),
    scripts: ordered(of("script")).map(strip),
    data: of("data")
      .toSorted((a, b) => byOrder(a.name, b.name))
      .map(strip),
    migrations: of("migration")
      .toSorted((a, b) => a.targetVersion - b.targetVersion)
      .map(strip),
  };
}

const catalogs = new WeakMap<BundledReader, Catalog>();
const catalogFor = (read: BundledReader) => {
  let catalog = catalogs.get(read);
  if (!catalog) catalogs.set(read, (catalog = uiSdkCatalog(read)));
  return catalog;
};

const docsTool: ExtraCardTool = {
  name: "read_ui_sdk_docs",
  label: "Read ui-sdk docs",
  description: [
    "Look up the ui-sdk docs that match the components this prototype runs. Offline; one topic per call, a few thousand words at most.",
    'topic: omit or "index" for every component with a one-line summary; a component name such as "checkbox", "alert-dialog" or "segmented-control" for its page with markup examples; "<component>#<heading>" for one section of a long page; "tag:ui-select-trigger" for one element\'s exact attributes, properties, .api methods, events, data-slot and state attributes; "elements:ui-dialog" for every element whose tag starts with that; "styles" for the web.css --ui-* tokens, control sizes and mask icons; "web.css" for its source.',
  ].join("\n"),
  input: { topic: z.string().max(200).optional() },
  async run({ readBundled }, input) {
    try {
      const entry = await catalogFor(readBundled).readCatalogEntry(input.topic as string);
      return { ok: true, text: entry.text };
    } catch (error) {
      if (error instanceof CatalogError) return { ok: false, text: error.message };
      throw error;
    }
  },
};

const GUIDE = [
  'How a prototype runs: one page. Each screen\'s html sits in <div data-prototype-screen="name">, and one screen shows at a time. Styles become <style> tags in order, data records <script type="application/json">, and scripts are ES modules that run in order after every <ui-*> element is registered.',
  'Scripts import from "@scope/prototype": navigate(screen), getData(name), createStore(initial) giving get/set/subscribe, and on(root, event, selector, handler). From "@scope/app": openExternal(url), windows ({ open({ screen, title, context }), close(id?), broadcast(value), watch(fn), window }), vfs ({ stat, list, walk, readText, readBytes, readRange, writeText, writeBytes, mkdir, rename, move, copy, remove, apply, history, snapshot, watch, toBlobUrl }), githubWorkspace ({ snapshot(), watch(fn), sync(), prDetail(nodeId, captured?), loadPrDetails(nodeIds), issueDetail(nodeId) }), ai ({ complete({ role, system, prompt, messages, temperature, maxTokens, signal, onEvent, onDelta }), run({ role, system, prompt, messages, tools, maxSteps, temperature, maxTokens, signal, onEvent, onDelta, onToolCall, onToolResult }) }), FileError, isPreview, and capabilities ({ has(id), list(), watch(fn) }). From "@ui-sdk/core": definePrimitive, createReorder, createTransfer. From "@ui-sdk/web": createParts, toast. Never import scope:// URLs. The sandboxed frame has no network access (CSP blocks remote scripts, stylesheets, Google Fonts and external images); use system fonts, CSS, and inline SVG or data URLs.',
  'App capabilities: meta may request api: 1 and capabilities (such as ["external-links", "windows", "vfs", "github-workspace", "ai", "web-search"]) as declarations only; actual grants live in Scope and are toggled by the person in Edit mode\'s Capabilities menu. Enable "vfs" in meta.capabilities when an app stores persistent files (Unix paths starting with "/"; use vfs.toBlobUrl(path, mediaType) for media/images instead of scope:// URLs). Request "github-workspace" (requires "external-links" and "vfs") to read live repository milestones, issues, pullRequests, board, transitions, and on-demand details via githubWorkspace; the person configures the repository and optional Project v2 board in Capabilities, and app-owned notes/snoozes/tags belong in vfs. Request "ai" to run OpenRouter model completions (ai.complete) or multi-step tool loops (ai.run with role "fast" or "smart" and explicit granted host tools like vfs_*/github_*/web_search plus live WebMCP ui_*/app_* tools) under host spend caps and active-tab-only rules; the person enables App AI models in Settings and grants "ai" in Capabilities. Request "web-search" (requires "ai") when an app needs explicit live web searches inside ai.run({ tools: ["web_search", ...] }): web_search runs bounded searches in Electron main under the same spend caps and supports paged top-N results ({ query, maxResults?, pageSize? }), zero-cost next-page reads ({ cursor, pageSize? }), and zero-cost single-result detail lookup ({ searchId | cursor, resultId }). In Canvas preview and offscreen inspection, isPreview is true, @scope/app runs an ephemeral in-memory VFS (optionally seeded from a data record named "vfs"), githubWorkspace returns a deterministic preview fixture (optionally seeded from a data record named "githubWorkspace") without calling gh, and ai returns deterministic placeholder output ({ preview: true }) without network calls. Floating windows open saved app screens by name with JSON context (no raw HTML).',
  'Data versioning and migrations: prefer additive, backwards-compatible VFS reads (default missing JSON fields, handle older layouts in app scripts) so routine UI edits require no migration. Never store data version numbers inside VFS files; Scope owns the live data_version marker outside VFS. Only when a breaking VFS layout change is necessary, bump meta.dataVersion (integer >= 1, default 1) and include a migration record for every step M+1..N in the same atomic edit_prototype call: {"action":"upsert","kind":"migration","targetVersion":2,"js":"export async function migrate(vfs) { ... }"}. Migration scripts run against a cloned VFS inside a VFS-only sandbox (no network, links, windows, or GitHub access) and must handle empty/missing files cleanly.',
  "Core components: button, input, textarea, field, checkbox, switch, radio, segmented-control, select, combobox, dialog, alert-dialog, drawer, popover, menu, tabs, accordion, toast, slider, progress. read_ui_sdk_docs gives exact markup for these and the rest of the catalog; read a component's page before using it.",
  'Wrap native elements: <ui-button><button>Save</button></ui-button>, <ui-input><input aria-label="Email" /></ui-input>. Composite components use their parts, such as <ui-dialog-trigger> and <ui-dialog-content>.',
  'Events are lowercase and do not bubble: valuechange, checkedchange, openchange. Listen on the element itself, on an ancestor with { capture: true }, or with on(document, "checkedchange", "ui-switch", handler). event.detail.value is the new value.',
  'web.css (on unless meta useDefaultStyles is false) keeps its rules in @layer ui-sdk, so your plain rules win. Theme with --ui-* tokens on :root; read_ui_sdk_docs "styles" lists them.',
  'Agent-ready & WebMCP: ui-sdk components automatically expose ui_snapshot, ui_query, and ui_act through WebMCP without boilerplate. Give every control an accessible name with a label or aria-label, and mark destructive or consequential actions with data-agent-confirm="what it does" so live agent drives pause for person approval. Register app-specific domain tools with navigator.modelContext.registerTool({ name, description, inputSchema, execute }) (or provideContext({ tools }) / unregisterTool(name)); Scope exposes valid custom tools as app_<name>.',
  "After a change, inspect_prototype tests a fresh offscreen copy; in standalone app tabs, use_app drives the live mounted frame.",
].join("\n");

export const prototypeTools: CardTools = {
  describe: describePrototype,
  plan: (content, input) => {
    try {
      return planPrototypeEdit(content, input);
    } catch (error) {
      if (error instanceof ToolError) return { error: error.message };
      throw error;
    }
  },
  read: {
    name: "read_prototype",
    label: "Read prototype",
    run: readPrototypePicture,
    description: [
      "Read the open card: a UI prototype that Scope runs live in a sandboxed frame. Returns its title, version, meta (defaultScreen, viewport fit, desktop or mobile, colorScheme system, light or dark, useDefaultStyles, api, dataVersion, capabilities) and its records in order: screens (id, name, title, order, html), styles (id, name, order, css), scripts (id, name, order, js), data (id, name, json) and migrations (id, targetVersion, js).",
      "When it has a screen, the read also runs the saved prototype offscreen and returns a PNG picture of its default screen at its viewport (desktop for fit), with `picture` naming the screen and size, and the uncaught `errors` its scripts threw while starting.",
      "edit_prototype explains how a prototype runs and how to change it. inspect_prototype runs it on any screen and viewport, takes steps in it and shows a picture.",
    ].join("\n"),
  },
  edit: {
    name: "edit_prototype",
    label: "Edit prototype",
    description: [
      "Change the open card. Each call is saved at once and the person's editor runs the new prototype; the person can undo your whole turn. A call applies all its changes or none.",
      "`changes` is a list applied in order:",
      '- {"action":"add","kind":"screen","name":"home","title":"Home","html":"<h1>Home</h1>","ref":"home"} adds a record. Kinds: screen (html, title), style (css), script (js), data (json), each with a name of letters, digits, - and _, and migration (targetVersion >= 2, js; no name). A screen, style or script goes last unless you give "before" or "after" with the id, $ref or name of one of the same kind, or an "order" key.',
      '- The meta record holds defaultScreen, viewport, colorScheme, useDefaultStyles, api (1), dataVersion (integer >= 1, default 1) and capabilities (requested capability names such as ["external-links", "windows", "vfs", "ai", "web-search"]). A card has at most one, and it has no name: {"action":"upsert","kind":"meta","defaultScreen":"home","colorScheme":"dark"}. defaultScreen must name a screen that exists once the whole call has run, so add that screen in the same call. Bumping dataVersion from M to N requires migration records for every targetVersion in M+1..N in the same call.',
      '- {"action":"upsert",...} takes the same fields: it adds the record, or changes the given fields of the one with that kind and name (or targetVersion for migrations).',
      '- {"action":"update","id":"<id>","css":"..."} sets fields of a record named by id, by "kind" and "name", or by "kind": "migration" and "targetVersion". With an id, "name" renames it. null removes a title or a meta field; before and after move it.',
      '- {"action":"patch","id":"<id>","find":"exact old text","replace":"new text"} replaces text in a screen\'s html, a style\'s css or a script\'s or migration\'s js. Name the record by "id", by "kind" and "name", or by "kind": "migration" and "targetVersion" (leaving "id" out). find must occur exactly once, or the call changes nothing and says why. Prefer patch for small edits to long records.',
      '- {"action":"remove","id":"<id>"} removes a record named by "id", by "kind" and "name", or by "kind": "migration" and "targetVersion".',
      "Use ids from read_prototype. A ref names a record you add, so later changes in the same call can use it as $ref; the result maps each ref to its new id.",
      "Pass `version` from your last read_prototype. If the person changed the same things since, the call is refused with the current value and nothing changes; read again and decide.",
      "Pass a new `requestId` with each call. Sending the same requestId with the same changes again returns the first result without changing anything twice.",
      GUIDE,
    ].join("\n"),
  },
  extra: [docsTool, inspectTool],
};
