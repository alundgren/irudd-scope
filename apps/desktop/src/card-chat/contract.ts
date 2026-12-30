import { Schema } from "effect";
import { Uuid } from "../workspace/contract.ts";
import { BOARD_CARD_ID, CardId } from "../canvas-records/contract.ts";

export const MAX_MESSAGE = 20_000;
/** The panel keeps the newest items; older ones stay in the harness's own history. */
export const MAX_ITEMS = 500;
export const MAX_CHAT_IMAGES_PER_MESSAGE = 4;
export const MAX_CHAT_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_CHAT_MESSAGE_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_CHAT_IMAGE_NAME = 200;
export const CHAT_PANEL_DEFAULT_WIDTH = 360;
export const CHAT_PANEL_MIN_WIDTH = 260;
export const CHAT_PANEL_MAX_WIDTH = 720;

export const CHAT_IMAGE_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
export const ChatImageMediaType = Schema.Literals(CHAT_IMAGE_MEDIA_TYPES);
export type ChatImageMediaType = typeof ChatImageMediaType.Type;

export function isChatImageMediaType(value: string): value is ChatImageMediaType {
  return (CHAT_IMAGE_MEDIA_TYPES as readonly string[]).includes(value);
}

export const ChatPanelState = Schema.Struct({
  width: Schema.Int.check(
    Schema.isBetween({ minimum: CHAT_PANEL_MIN_WIDTH, maximum: CHAT_PANEL_MAX_WIDTH }),
  ),
  hidden: Schema.Boolean,
});
export type ChatPanelState = typeof ChatPanelState.Type;
export const defaultChatPanel = (): ChatPanelState => ({
  width: CHAT_PANEL_DEFAULT_WIDTH,
  hidden: false,
});

export const ChatHarnessId = Schema.Literals(["claude", "codex"]);
export type ChatHarnessId = typeof ChatHarnessId.Type;

const ChoiceName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200));

/**
 * The program, model, reasoning level and speed every card chat uses, chosen in Settings.
 * Names are kept beside IDs so the chat header can show them without asking the program.
 * A missing model, effort or speed leaves that to the program's own default.
 */
export const ChatProgramChoice = Schema.Struct({
  harness: ChatHarnessId,
  model: Schema.optionalKey(ChoiceName),
  modelName: Schema.optionalKey(ChoiceName),
  effort: Schema.optionalKey(ChoiceName),
  /** `standard`, or a faster option the model offers, such as Claude's `fast`. */
  speed: Schema.optionalKey(ChoiceName),
  speedName: Schema.optionalKey(ChoiceName),
});
export type ChatProgramChoice = typeof ChatProgramChoice.Type;

/** The speed every model offers: the program's normal service. */
export const STANDARD_SPEED = "standard";

export type ChatOption = { id: string; label: string };
/** A reasoning level's name in menus, such as "Extra high" for `xhigh`. */
export const effortLabel = (effort: string) =>
  effort === "xhigh" ? "Extra high" : effort.charAt(0).toUpperCase() + effort.slice(1);
/** A model an installed program offers, with the reasoning levels and speeds it supports. */
export type ChatModel = {
  id: string;
  label: string;
  efforts: ChatOption[];
  defaultEffort?: string;
  /** Always starts with the standard speed. */
  speeds: ChatOption[];
  defaultSpeed?: string;
  isDefault?: boolean;
};
/** What Settings shows for one program. `problem` says why it offers no models. */
export type ChatProgramModels = {
  id: ChatHarnessId;
  label: string;
  installed: boolean;
  models: ChatModel[];
  problem?: string;
};

/**
 * `refresh` asks the programs again even when Scope already has their lists, at most once a
 * minute per program. Settings sends it when its section opens and on Retry.
 */
export const ChatProgramsRequest = Schema.UndefinedOr(
  Schema.Struct({ refresh: Schema.optionalKey(Schema.Boolean) }),
);
export type ChatProgramsRequest = typeof ChatProgramsRequest.Type;

/** The model a program uses when nothing valid is chosen. */
export const defaultModel = (models: readonly ChatModel[]) =>
  models.find((model) => model.isDefault) ?? models[0];

/**
 * The choice that applies with the models a program offers now. Settings shows it, the chat
 * header names it and each message sends it. A saved model the program no longer offers becomes
 * its default model, and a reasoning level or speed the model no longer offers becomes the
 * model's default. Anything not chosen stays the program's own default. A choice for another
 * program, or one that can't be checked because the models aren't known, is used as saved.
 */
export function resolveChoice(
  harness: ChatHarnessId,
  models: readonly ChatModel[],
  saved: ChatProgramChoice | null,
): ChatProgramChoice {
  const own = saved?.harness === harness ? saved : undefined;
  if (!own?.model || !models.length) return own ?? { harness };
  const model = models.find((entry) => entry.id === own.model) ?? defaultModel(models)!;
  const effort =
    own.effort === undefined
      ? undefined
      : model.efforts.some((entry) => entry.id === own.effort)
        ? own.effort
        : model.efforts.find((entry) => entry.id === model.defaultEffort)?.id;
  const speed =
    own.speed === undefined
      ? undefined
      : (model.speeds.find((entry) => entry.id === own.speed) ??
        model.speeds.find((entry) => entry.id === model.defaultSpeed) ??
        model.speeds[0]);
  return {
    harness,
    model: model.id,
    modelName: model.label,
    ...(effort ? { effort } : {}),
    ...(speed ? { speed: speed.id, speedName: speed.label } : {}),
  };
}

/** A card, standalone app, or canvas board chat target. Each target has at most one chat. */
export const ChatCardId = Schema.Union([CardId, Schema.Literal(BOARD_CARD_ID)]);
export type ChatCardId = typeof ChatCardId.Type;
export const ChatTarget = Schema.Struct({ tabId: Uuid, cardId: ChatCardId });
export type ChatTarget = typeof ChatTarget.Type;

export const isBoardTarget = (target: ChatTarget | null | undefined): boolean =>
  target?.cardId === BOARD_CARD_ID;

/** Validated open-card hint attached to messages sent to a board-paired agent. */
export type OpenCardContext = {
  readonly cardId: string;
  readonly type: string;
  readonly title: string;
};

/** Where the card editor keeps room for the panel, in the workspace page's CSS pixels. */
export const ChatBounds = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  height: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type ChatBounds = typeof ChatBounds.Type;
export const ChatLayout = Schema.Struct({
  target: ChatTarget,
  bounds: Schema.NullOr(ChatBounds),
  /** The card's editor closed, which stops its chat program. */
  closed: Schema.optionalKey(Schema.Boolean),
});
export type ChatLayout = typeof ChatLayout.Type;

export const ChatSendMeta = Schema.Struct({
  text: Schema.String.check(Schema.isMaxLength(MAX_MESSAGE)),
});
export const ChatImageUploadMeta = Schema.Struct({
  mediaType: ChatImageMediaType,
  name: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(MAX_CHAT_IMAGE_NAME))),
});
export type ChatImageUpload = {
  mediaType: ChatImageMediaType;
  bytes: Uint8Array;
  name?: string;
};
export type ChatSendInput = {
  text: string;
  images?: readonly ChatImageUpload[];
};
export const ChatImageRequest = Schema.Struct({
  id: Uuid,
});
export type ChatImageRequest = typeof ChatImageRequest.Type;
export type ChatImageData = {
  mediaType: ChatImageMediaType;
  bytes: Uint8Array;
};
/** Lightweight image reference stored in `canvas_chat.items`; bytes live in `canvas_chat_images`. */
export type ChatImageRef = {
  id: string;
  mediaType: ChatImageMediaType;
  width?: number;
  height?: number;
  name?: string;
};
export const ChatPrefill = Schema.Struct({
  target: ChatTarget,
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_MESSAGE)),
});
export type ChatPrefill = typeof ChatPrefill.Type;
export const ChatApprove = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  allow: Schema.Boolean,
});
export const ChatUndoTurn = Schema.Struct({
  turnId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});
export const ChatUnpair = Schema.UndefinedOr(
  Schema.Struct({
    sessionId: Schema.optionalKey(
      Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    ),
  }),
);
export type ChatUnpair = typeof ChatUnpair.Type;

export type ChatItem =
  | {
      kind: "message";
      id: string;
      role: "person" | "agent";
      text: string;
      images?: readonly ChatImageRef[];
    }
  | {
      kind: "tool";
      id: string;
      name: string;
      detail?: string;
      state: "running" | "done" | "failed";
      /** What the tool told the agent when it failed. */
      error?: string;
    }
  | {
      kind: "approval";
      id: string;
      title: string;
      detail: string;
      state: "pending" | "allowed" | "denied";
    }
  | {
      kind: "turn";
      id: string;
      state: "done" | "stopped" | "interrupted" | "failed";
      /** One line per change the turn made to the card, such as "Added Retry queue". */
      changes: string[];
      undone?: boolean;
      error?: string;
    }
  | { kind: "notice"; id: string; text: string };

/** Sanitized metadata for a T3 Code agent currently paired with a card chat. */
export type PairedChatInfo = {
  sessionId: string;
  label: string;
  threadId?: string;
};

/** Everything the panel shows for one card's chat. Main sends it whole after each change. */
export type ChatState = {
  target: ChatTarget | null;
  /** The program the next message goes to, from Settings; null when none is installed. */
  harness: ChatHarnessId | null;
  /** Whether local Card chat is enabled in Settings (when unpaired). */
  localEnabled?: boolean;
  /** Active T3 Code pairing for this card, when paired. */
  paired?: PairedChatInfo;
  /** What runs, such as "Codex · GPT-6.1 Terra · high · fast" or "T3 Code · Auth subagent". */
  runs?: string;
  /** Names the account the chat uses, such as "Max plan", once the harness says. */
  account?: string;
  running: boolean;
  /** Why chat can't start, such as an API key login. The composer stays off while set. */
  blocked?: string;
  items: ChatItem[];
};

/** A tool's reply to the agent, with an optional PNG picture as base64. */
export type ToolAnswer = { text: string; ok: boolean; png?: string };

/** What the chat view's preload exposes as `window.scopeChat`. Nothing else reaches it. */
export type ScopeChatBridge = {
  state: () => Promise<ChatState>;
  send: (input: ChatSendInput) => Promise<void>;
  image: (input: ChatImageRequest) => Promise<ChatImageData | null>;
  approve: (input: typeof ChatApprove.Type) => Promise<void>;
  stop: () => Promise<void>;
  undoTurn: (input: typeof ChatUndoTurn.Type) => Promise<void>;
  unpair: (input?: { sessionId?: string }) => Promise<void>;
  hide: () => Promise<void>;
  onState: (listener: (state: ChatState) => void) => () => void;
  onDraft: (listener: (text: string) => void) => () => void;
};
