import { Schema } from "effect";

export const MAX_CANVASES_REQUEST_BYTES = 1024 * 1024;
export const MAX_CANVASES_REPLY_BYTES = 32 * 1024 * 1024;

export const CanvasTabId = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
);
export const CanvasCardId = Schema.String.check(Schema.isPattern(/^(?:[a-z0-9]{8}|app)$/));
export const CanvasCardType = Schema.Literals(["boxes", "notebook", "prototype"]);
export type CanvasCardType = typeof CanvasCardType.Type;

const ShortTitle = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const ToolName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,64}$/));
const RequestId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,56}$/));
const TurnId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
const Coordinate = Schema.Finite.check(
  Schema.isBetween({ minimum: -10_000_000, maximum: 10_000_000 }),
);
const Dimension = Schema.Finite.check(Schema.isBetween({ minimum: 120, maximum: 10_000 }));
const JsonObject = Schema.Record(Schema.String, Schema.Json);

export const CanvasCardSummary = Schema.Struct({
  cardId: CanvasCardId,
  type: Schema.String,
  title: Schema.String,
  x: Schema.Finite,
  y: Schema.Finite,
  w: Schema.Finite,
  h: Schema.Finite,
  version: Schema.Int,
});
export type CanvasCardSummary = typeof CanvasCardSummary.Type;

export const CanvasSummary = Schema.Struct({
  tabId: CanvasTabId,
  title: Schema.String,
  hidden: Schema.Boolean,
  openCardId: Schema.NullOr(CanvasCardId),
  cards: Schema.Array(CanvasCardSummary),
});
export type CanvasSummary = typeof CanvasSummary.Type;

export const CanvasesCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("list"),
  }),
  Schema.Struct({
    action: Schema.Literal("create"),
    title: Schema.optionalKey(ShortTitle),
  }),
  Schema.Struct({
    action: Schema.Literal("add-card"),
    tabId: CanvasTabId,
    type: CanvasCardType,
    title: Schema.optionalKey(ShortTitle),
    x: Schema.optionalKey(Coordinate),
    y: Schema.optionalKey(Coordinate),
    w: Schema.optionalKey(Dimension),
    h: Schema.optionalKey(Dimension),
    open: Schema.optionalKey(Schema.Boolean),
    turnId: Schema.optionalKey(TurnId),
  }),
  Schema.Struct({
    action: Schema.Literal("open-card"),
    tabId: CanvasTabId,
    cardId: Schema.NullOr(CanvasCardId),
  }),
  Schema.Struct({
    action: Schema.Literal("arrange"),
    tabId: CanvasTabId,
    turnId: Schema.optionalKey(TurnId),
  }),
  Schema.Struct({
    action: Schema.Literal("card-read"),
    tabId: CanvasTabId,
    cardId: CanvasCardId,
    input: Schema.optionalKey(JsonObject),
  }),
  Schema.Struct({
    action: Schema.Literal("card-edit"),
    tabId: CanvasTabId,
    cardId: CanvasCardId,
    changes: Schema.Array(JsonObject).check(Schema.isMinLength(1), Schema.isMaxLength(50)),
    version: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    requestId: Schema.optionalKey(RequestId),
    turnId: Schema.optionalKey(TurnId),
  }),
  Schema.Struct({
    action: Schema.Literal("card-extra"),
    tabId: CanvasTabId,
    cardId: CanvasCardId,
    tool: ToolName,
    input: Schema.optionalKey(JsonObject),
  }),
]);
export type CanvasesCommand = typeof CanvasesCommand.Type;

export const CanvasesReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("list"),
    canvases: Schema.Array(CanvasSummary),
  }),
  Schema.Struct({
    type: Schema.Literal("created"),
    tabId: CanvasTabId,
    title: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("card-added"),
    tabId: CanvasTabId,
    cardId: CanvasCardId,
    cardType: CanvasCardType,
    title: Schema.String,
    x: Schema.Finite,
    y: Schema.Finite,
    w: Schema.Finite,
    h: Schema.Finite,
    version: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("card-opened"),
    tabId: CanvasTabId,
    cardId: Schema.NullOr(CanvasCardId),
  }),
  Schema.Struct({
    type: Schema.Literal("arranged"),
    tabId: CanvasTabId,
    count: Schema.Int,
  }),
  Schema.Struct({
    type: Schema.Literal("card-tool"),
    ok: Schema.Boolean,
    text: Schema.String,
    png: Schema.optionalKey(Schema.String),
    version: Schema.optionalKey(Schema.Int),
    changes: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
]);
export type CanvasesReply = typeof CanvasesReply.Type;
