import { Schema } from "effect";
import {
  CardTitle,
  MAX_CARD_BYTES,
  MAX_CARD_RECORDS,
  OrderKey,
  type CardContent,
} from "../../contract.ts";
import type { CardTypeContract } from "../types.ts";

/** Screen, style, script and data names; screens use theirs in `navigate(name)`. */
const Name = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/));
/** The whole card stays within MAX_CARD_BYTES, which the store checks. */
const Source = Schema.String.check(Schema.isMaxLength(MAX_CARD_BYTES));

export const PROTOTYPE_VIEWPORTS = ["fit", "desktop", "mobile"] as const;
export type PrototypeViewport = (typeof PROTOTYPE_VIEWPORTS)[number];

/** How the prototype opens. A card has at most one. */
const MetaRecord = Schema.Struct({
  type: Schema.Literal("meta"),
  defaultScreen: Schema.optionalKey(Name),
  viewport: Schema.optionalKey(Schema.Literals(PROTOTYPE_VIEWPORTS)),
  colorScheme: Schema.optionalKey(Schema.Literals(["system", "light", "dark"])),
  useDefaultStyles: Schema.optionalKey(Schema.Boolean),
});
/** One screen's markup. Only one screen shows at a time. */
const ScreenRecord = Schema.Struct({
  type: Schema.Literal("screen"),
  name: Name,
  title: Schema.optionalKey(CardTitle),
  order: OrderKey,
  html: Source,
});
const StyleRecord = Schema.Struct({
  type: Schema.Literal("style"),
  name: Name,
  order: OrderKey,
  css: Source,
});
/** A module script. Scripts run in order, so behaviors can register before the app uses them. */
const ScriptRecord = Schema.Struct({
  type: Schema.Literal("script"),
  name: Name,
  order: OrderKey,
  js: Source,
});
/** JSON the prototype's scripts read with `getData(name)`. */
const DataRecord = Schema.Struct({ type: Schema.Literal("data"), name: Name, json: Schema.Json });
const PrototypeRecord = Schema.Union([
  MetaRecord,
  ScreenRecord,
  StyleRecord,
  ScriptRecord,
  DataRecord,
]);

export type MetaRecord = typeof MetaRecord.Type;
export type ScreenRecord = typeof ScreenRecord.Type;
export type StyleRecord = typeof StyleRecord.Type;
export type ScriptRecord = typeof ScriptRecord.Type;
export type DataRecord = typeof DataRecord.Type;
export type PrototypeRecord = typeof PrototypeRecord.Type;

const decode = Schema.decodeUnknownSync(PrototypeRecord, { onExcessProperty: "error" });

/** Record kinds whose names must be unique within a card. */
const NAMED = ["screen", "style", "script", "data"] as const;

function check(content: CardContent): string[] {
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
  const screens = new Set(
    records.flatMap((record) => (record.type === "screen" ? [record.name] : [])),
  );
  for (const meta of metas)
    if (meta.defaultScreen !== undefined && !screens.has(meta.defaultScreen))
      problems.push(`The default screen ${meta.defaultScreen} is not a screen.`);
  return problems;
}

export const prototypeCard: CardTypeContract = {
  type: "prototype",
  version: 1,
  label: "UI prototype",
  validate: (record) => {
    decode(record);
  },
  check,
  empty: () => ({}),
  limits: { records: MAX_CARD_RECORDS, textChars: MAX_CARD_BYTES },
};
