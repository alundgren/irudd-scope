import { Schema } from "effect";
import { CanvasCardId, CanvasTabId } from "./canvases.ts";

export const BOARD_CHAT_ID = "board" as const;
/** Any paired chat target: a canvas card ID, an app tab's `"app"` card, or a canvas `"board"`. */
export const ChatCardId = Schema.Union([CanvasCardId, Schema.Literal(BOARD_CHAT_ID)]);
export type ChatCardId = typeof ChatCardId.Type;

export const MAX_CHAT_REQUEST_BYTES = 256 * 1024;
export const MAX_CHAT_REPLY_BYTES = 32 * 1024 * 1024;
export const MAX_CHAT_LABEL_CHARS = 120;
export const MAX_CHAT_TEXT_CHARS = 40_000;
export const MAX_WEBHOOK_URL_CHARS = 2048;
export const MAX_WEBHOOK_SECRET_CHARS = 512;

const SessionId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
const TurnId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
const ThreadId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));
const ChatLabel = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_CHAT_LABEL_CHARS),
);
const ChatText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_CHAT_TEXT_CHARS),
);
const ToolId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
const ToolName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120));
const ToolDetail = Schema.String.check(Schema.isMaxLength(400));
const ToolErrorText = Schema.String.check(Schema.isMaxLength(2000));
const ImageId = CanvasTabId;
const HeaderName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/));
const SignaturePrefix = Schema.String.check(Schema.isMaxLength(64));
const WebhookUrl = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_WEBHOOK_URL_CHARS),
);
const WebhookSecret = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(MAX_WEBHOOK_SECRET_CHARS),
);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const T3_THREAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:%/@+-]{0,199}$/;

/** Validates a local T3 Code thread identifier before passing it to the local T3 CLI. */
export function validateT3ThreadId(raw: string): string {
  const trimmed = raw.trim();
  if (!T3_THREAD_ID_PATTERN.test(trimmed)) {
    throw new Error("T3 Code thread ID must be a non-empty identifier without whitespace.");
  }
  return trimmed;
}

/** Validates a paired-agent webhook URL: HTTPS, or loopback HTTP only. */
export function validateWebhookUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_WEBHOOK_URL_CHARS || /[\r\n]/.test(trimmed)) {
    throw new Error("Webhook URL must be a valid https or loopback http URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Webhook URL must be a valid https or loopback http URL.");
  }
  if (parsed.protocol === "https:") {
    if (!parsed.hostname) throw new Error("Webhook URL must include a hostname.");
    return parsed.toString();
  }
  if (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return parsed.toString();
  }
  throw new Error("Webhook URL must use https, or http on loopback (127.0.0.1, localhost, ::1).");
}

export const PairedChatTransport = Schema.Literals(["t3-thread", "webhook"]);
export type PairedChatTransport = typeof PairedChatTransport.Type;

export const PairedChatSummary = Schema.Struct({
  sessionId: SessionId,
  tabId: CanvasTabId,
  cardId: ChatCardId,
  label: ChatLabel,
  transport: Schema.optionalKey(PairedChatTransport),
  threadId: Schema.optionalKey(ThreadId),
  running: Schema.Boolean,
  pairedAt: Schema.String,
});
export type PairedChatSummary = typeof PairedChatSummary.Type;

export const ChatCommand = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("pair"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    label: ChatLabel,
    webhookUrl: Schema.optionalKey(WebhookUrl),
    webhookSecret: Schema.optionalKey(WebhookSecret),
    signatureHeader: Schema.optionalKey(HeaderName),
    signaturePrefix: Schema.optionalKey(SignaturePrefix),
    signatureEncoding: Schema.optionalKey(Schema.Literals(["hex", "base64"])),
    threadId: Schema.optionalKey(ThreadId),
    openChat: Schema.optionalKey(Schema.Boolean),
  }),
  Schema.Struct({
    action: Schema.Literal("status"),
    tabId: Schema.optionalKey(CanvasTabId),
    cardId: Schema.optionalKey(ChatCardId),
  }),
  Schema.Struct({
    action: Schema.Literal("post"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    sessionId: Schema.optionalKey(SessionId),
    text: ChatText,
    kind: Schema.optionalKey(Schema.Literals(["agent", "notice"])),
  }),
  Schema.Struct({
    action: Schema.Literal("tool"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    sessionId: Schema.optionalKey(SessionId),
    toolId: ToolId,
    name: ToolName,
    detail: Schema.optionalKey(ToolDetail),
    state: Schema.Literals(["running", "done", "failed"]),
    error: Schema.optionalKey(ToolErrorText),
  }),
  Schema.Struct({
    action: Schema.Literal("finish"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    sessionId: Schema.optionalKey(SessionId),
    turnId: Schema.optionalKey(TurnId),
    state: Schema.optionalKey(Schema.Literals(["done", "stopped", "failed"])),
    error: Schema.optionalKey(ToolErrorText),
  }),
  Schema.Struct({
    action: Schema.Literal("read-image"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    imageId: ImageId,
  }),
  Schema.Struct({
    action: Schema.Literal("unpair"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    sessionId: Schema.optionalKey(SessionId),
    reason: Schema.optionalKey(ToolDetail),
  }),
]);
export type ChatCommand = typeof ChatCommand.Type;

export const ChatReply = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("paired"),
    session: PairedChatSummary,
  }),
  Schema.Struct({
    type: Schema.Literal("status"),
    sessions: Schema.Array(PairedChatSummary),
  }),
  Schema.Struct({
    type: Schema.Literal("posted"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    turnId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("finished"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    turnId: Schema.String,
    state: Schema.Literals(["done", "stopped", "failed"]),
  }),
  Schema.Struct({
    type: Schema.Literal("image"),
    id: ImageId,
    mediaType: Schema.String,
    base64: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("unpaired"),
    tabId: CanvasTabId,
    cardId: ChatCardId,
    unpaired: Schema.Boolean,
  }),
]);
export type ChatReply = typeof ChatReply.Type;
