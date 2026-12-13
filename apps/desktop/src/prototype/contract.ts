import { Schema } from "effect";
import { CapabilityIdSchema } from "../capabilities/registry.ts";
import {
  CardTitle,
  MAX_CARD_BYTES,
  OrderKey,
  type CardContent,
} from "../canvas-records/contract.ts";

export const PROTOTYPE_CARD_TYPE = "prototype";

/** Supported `@scope/app` platform SDK major version range and adapter modules. */
export const MIN_SUPPORTED_API = 1;
export const CURRENT_API = 1;
export const DEFAULT_API = 1;
export const DEFAULT_DATA_VERSION = 1;

/**
 * Lookup table mapping each supported `meta.api` major to its `@scope/app` bundle file under
 * `scope://ui-sdk/`. When a future `api: 2` lands, `1` can point at a thin compatibility adapter
 * for one prior major without altering app records.
 */
export const SUPPORTED_API_MODULES: Readonly<Record<number, string>> = {
  1: "app.js",
};

export const SUPPORTED_PREVIEW_API_MODULES: Readonly<Record<number, string>> = {
  1: "app-preview.js",
};

export type AppApiCompatibility = "supported" | "too-old" | "too-new";

export function checkAppApiCompatibility(api?: number): AppApiCompatibility {
  const effective = api ?? DEFAULT_API;
  if (effective < MIN_SUPPORTED_API) return "too-old";
  if (effective > CURRENT_API || !(effective in SUPPORTED_API_MODULES)) return "too-new";
  return "supported";
}

export function resolveAppApiModule(
  api?: number,
  options: { readonly preview?: boolean } = {},
): string | null {
  const effective = api ?? DEFAULT_API;
  if (checkAppApiCompatibility(effective) !== "supported") return null;
  const table = options.preview ? SUPPORTED_PREVIEW_API_MODULES : SUPPORTED_API_MODULES;
  return table[effective] ?? null;
}

/** Screen, style, script and data names; screens use theirs in `navigate(name)`. */
export const PrototypeName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/),
);
/** The whole card stays within MAX_CARD_BYTES, which the store checks. */
const Source = Schema.String.check(Schema.isMaxLength(MAX_CARD_BYTES));

export const PROTOTYPE_VIEWPORTS = ["fit", "desktop", "mobile"] as const;
export type PrototypeViewport = (typeof PROTOTYPE_VIEWPORTS)[number];

/** How the prototype opens. A card has at most one. */
const MetaRecord = Schema.Struct({
  type: Schema.Literal("meta"),
  defaultScreen: Schema.optionalKey(PrototypeName),
  viewport: Schema.optionalKey(Schema.Literals(PROTOTYPE_VIEWPORTS)),
  colorScheme: Schema.optionalKey(Schema.Literals(["system", "light", "dark"])),
  useDefaultStyles: Schema.optionalKey(Schema.Boolean),
  api: Schema.optionalKey(Schema.Literal(1)),
  dataVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  capabilities: Schema.optionalKey(Schema.Array(CapabilityIdSchema).check(Schema.isMaxLength(32))),
});
/** One screen's markup. Only one screen shows at a time. */
const ScreenRecord = Schema.Struct({
  type: Schema.Literal("screen"),
  name: PrototypeName,
  title: Schema.optionalKey(CardTitle),
  order: OrderKey,
  html: Source,
});
const StyleRecord = Schema.Struct({
  type: Schema.Literal("style"),
  name: PrototypeName,
  order: OrderKey,
  css: Source,
});
/** A module script. Scripts run in order, so behaviors can register before the app uses them. */
const ScriptRecord = Schema.Struct({
  type: Schema.Literal("script"),
  name: PrototypeName,
  order: OrderKey,
  js: Source,
});
/** JSON the prototype's scripts read with `getData(name)`. */
const DataRecord = Schema.Struct({
  type: Schema.Literal("data"),
  name: PrototypeName,
  json: Schema.Json,
});
/** A deterministic VFS migration module (`export async function migrate(vfs)`) for one integer step. */
const MigrationRecord = Schema.Struct({
  type: Schema.Literal("migration"),
  targetVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
  js: Source,
});
const PrototypeRecord = Schema.Union([
  MetaRecord,
  ScreenRecord,
  StyleRecord,
  ScriptRecord,
  DataRecord,
  MigrationRecord,
]);

export type MetaRecord = typeof MetaRecord.Type;
export type ScreenRecord = typeof ScreenRecord.Type;
export type StyleRecord = typeof StyleRecord.Type;
export type ScriptRecord = typeof ScriptRecord.Type;
export type DataRecord = typeof DataRecord.Type;
export type MigrationRecord = typeof MigrationRecord.Type;
export type PrototypeRecord = typeof PrototypeRecord.Type;

const decodeRecord = Schema.decodeUnknownSync(PrototypeRecord, { onExcessProperty: "error" });

export function validatePrototypeRecord(record: Record<string, unknown>): void {
  decodeRecord(record);
}

/** Record kinds whose names must be unique within a card. */
const NAMED = ["screen", "style", "script", "data"] as const;

/** Returns integer migration versions in `(fromVersion, toVersion]` missing from `content`. */
export function missingMigrationSteps(
  content: CardContent,
  fromVersion: number,
  toVersion: number,
): number[] {
  if (toVersion <= fromVersion) return [];
  const present = new Set<number>();
  for (const record of Object.values(content) as PrototypeRecord[]) {
    if (record.type === "migration") present.add(record.targetVersion);
  }
  const missing: number[] = [];
  for (let step = fromVersion + 1; step <= toVersion; step++) {
    if (!present.has(step)) missing.push(step);
  }
  return missing;
}

export function checkPrototypeContent(content: CardContent): string[] {
  const problems: string[] = [];
  const records = Object.values(content) as PrototypeRecord[];
  const metas = records.filter((record) => record.type === "meta");
  if (metas.length > 1) problems.push("A prototype card has at most one meta record.");
  for (const kind of NAMED) {
    const seen = new Set<string>();
    for (const record of records) {
      if (record.type !== kind) continue;
      if (seen.has(record.name)) problems.push(`Two ${kind} records are named ${record.name}.`);
      seen.add(record.name);
    }
  }
  const seenMigrations = new Set<number>();
  for (const record of records) {
    if (record.type !== "migration") continue;
    if (seenMigrations.has(record.targetVersion)) {
      problems.push(`Two migration records target version ${record.targetVersion}.`);
    }
    seenMigrations.add(record.targetVersion);
  }
  const screens = new Set(
    records.flatMap((record) => (record.type === "screen" ? [record.name] : [])),
  );
  for (const meta of metas) {
    if (meta.defaultScreen !== undefined && !screens.has(meta.defaultScreen))
      problems.push(`The default screen ${meta.defaultScreen} is not a screen.`);
    if (meta.capabilities && new Set(meta.capabilities).size !== meta.capabilities.length)
      problems.push("The meta capabilities list must not repeat a capability.");
    const dataVersion = meta.dataVersion ?? DEFAULT_DATA_VERSION;
    if (dataVersion > DEFAULT_DATA_VERSION) {
      const missing = missingMigrationSteps(content, DEFAULT_DATA_VERSION, dataVersion);
      if (missing.length > 0) {
        problems.push(
          `meta.dataVersion ${dataVersion} requires migration record(s) for targetVersion ${missing.join(", ")}.`,
        );
      }
    }
  }
  return problems;
}
