import { createHash, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ScopeError } from "@irudd-scope/protocol";
import {
  validateT3ThreadId,
  validateWebhookUrl,
  type PairedChatSummary,
} from "@irudd-scope/protocol/chat";
import { APP_CARD_ID, BOARD_CARD_ID } from "../canvas-records/contract.ts";
import {
  MAX_ITEMS,
  resolveChoice,
  STANDARD_SPEED,
  type ChatHarnessId,
  type ChatImageData,
  type ChatImageRef,
  type ChatImageUpload,
  type ChatItem,
  type ChatProgramChoice,
  type ChatProgramModels,
  type ChatSendInput,
  type ChatState,
  type ChatTarget,
  type OpenCardContext,
} from "./contract.ts";
import { validateChatImages } from "./images.ts";
import { EDIT_INPUT, type CardToolService } from "./card-tools.ts";
import { listProgram } from "./programs.ts";
import type {
  ChatHarness,
  HarnessEvent,
  HarnessImage,
  HarnessRun,
  HarnessSession,
  HarnessTool,
} from "./harness.ts";
import { checkT3CliAvailable, deliverT3ThreadMessage, type T3ThreadDeliver } from "./t3-cli.ts";
import {
  deliverChatWebhook,
  type PairedWebhookConfig,
  type PairedWebhookPayload,
  type WebhookDeliver,
} from "./webhook.ts";
import type { SavedChatImage } from "../library/card-chat-store.ts";

/** Where card chats are kept between restarts. */
export type SavedChats = {
  read: (target: ChatTarget) => Promise<SavedChat | null>;
  save: (target: ChatTarget, chat: SavedChat) => Promise<void>;
  saveImages: (target: ChatTarget, images: readonly ChatImageUpload[]) => Promise<SavedChatImage[]>;
  readImage: (target: ChatTarget, id: string) => Promise<ChatImageData | null>;
  /** Records a working folder Scope made, so it can be removed once its card is gone. */
  folderMade: (cardId: string) => Promise<void>;
  /** Cards with a working folder that are gone for good. */
  goneFolders: () => Promise<string[]>;
  forgetFolder: (cardId: string) => Promise<void>;
};
export type SavedChat = {
  harness: ChatHarnessId | null;
  session: string | null;
  running: boolean;
  items: ChatItem[];
  /** The running turn, so Undo turn still works after Scope quits during it. */
  turn: { id: string; changes: string[] } | null;
};

type Chat = {
  target: ChatTarget;
  harness: ChatHarnessId | null;
  session?: Promise<HarnessSession>;
  sessionId?: string;
  account?: string;
  blocked?: string;
  running: boolean;
  items: ChatItem[];
  /** The running turn, which groups the card changes the agent makes in it. */
  turn?: string;
  changes: string[];
  /** The card version the agent last read, which its edits are checked against. */
  lastRead?: number;
  /** The harness has not finished a turn since starting with `resume`. */
  resuming: boolean;
  /** Counts sessions, so events from a session this chat replaced are ignored. */
  generation: number;
  /** Tool names offered to the currently active harness session. */
  offeredTools: Set<string>;
  /** Pending approval items and the session and request they answer. */
  approvals: Map<string, { generation: number; id: string }>;
  saveTimer?: ReturnType<typeof setTimeout>;
};

/**
 * The folder a card's or app's chat runs in. Scope never shows it or reads what is inside. The name
 * includes the profile, so two Scope profiles with a copy of the same board never share one.
 */
export function chatFolderKey(target: ChatTarget): string {
  if (target.cardId === BOARD_CARD_ID) {
    throw new Error("Board chat does not use a local working folder.");
  }
  return target.cardId === APP_CARD_ID ? `${APP_CARD_ID}-${target.tabId}` : target.cardId;
}

export function chatFolder(folderKey: string, profile: string): string {
  const tag = createHash("sha256").update(profile).digest("hex").slice(0, 8);
  return join(tmpdir(), "scope-card-chats", `${folderKey}-${tag}`);
}
const FOLDER_KEY =
  /^(?:[a-z0-9]{8}|app-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** How long streamed text and tool lines wait before the chat is saved. */
const SAVE_DELAY = 500;

const keyOf = (target: ChatTarget) => `${target.tabId}/${target.cardId}`;

/** How long Settings waits for a program's models, and how often it may ask a program again. */
export type ListTiming = { timeout: number; cooldown: number };
export const LIST_TIMING: ListTiming = { timeout: 30_000, cooldown: 60_000 };

/** The last model list a program gave, and the request for a newer one. */
type Listing = { entry?: ChatProgramModels; started: number; pending?: Promise<ChatProgramModels> };

/** What a message runs with, fixed when the message is accepted. */
type Run = { harness: ChatHarness; run: HarnessRun };

const runOf = (choice: ChatProgramChoice): HarnessRun => ({
  ...(choice.model ? { model: choice.model } : {}),
  ...(choice.effort ? { effort: choice.effort } : {}),
  ...(choice.speed ? { speed: choice.speed } : {}),
});

/** Turn lifecycle signal emitted when a card chat starts or finishes an active turn. */
export type CardChatTurnEvent = {
  readonly tabId: string;
  readonly active: boolean;
  readonly turnId?: string;
  readonly harness?: ChatHarnessId | null;
};

/** Optional provider supplying additional session tools for a chat target (e.g. capability tools). */
export type ExtraChatToolsProvider = (context: {
  readonly target: ChatTarget;
  readonly harness: ChatHarnessId;
  readonly getTurnId: () => string | undefined;
}) => Promise<readonly HarnessTool[]>;

type PairedDelivery =
  | { readonly kind: "t3-thread"; readonly threadId: string }
  | { readonly kind: "webhook"; readonly webhook: PairedWebhookConfig };

type PairedSession = {
  readonly sessionId: string;
  readonly target: ChatTarget;
  readonly label: string;
  readonly threadId?: string;
  readonly delivery: PairedDelivery;
  readonly pairedAt: string;
};

const formatPairedRuns = (label: string, target?: ChatTarget) => {
  const trimmed = label.trim();
  const withoutPrefix = trimmed.replace(/^t3\s*code(?:\s*·\s*)?/i, "").trim();
  if (target?.cardId === BOARD_CARD_ID) {
    if (!withoutPrefix || /^canvas$/i.test(withoutPrefix)) return "T3 Code · Canvas";
    if (/^canvas\s*·\s*/i.test(withoutPrefix)) return `T3 Code · ${withoutPrefix}`;
    return `T3 Code · Canvas · ${withoutPrefix}`;
  }
  return /^t3\s*code\b/i.test(trimmed) ? trimmed : `T3 Code · ${trimmed}`;
};

/** Optional dependencies for paired T3 Code sessions. */
export type PairedChatOptions = {
  readonly deliverWebhook?: WebhookDeliver;
  readonly deliverT3Thread?: T3ThreadDeliver;
  readonly checkT3Cli?: () => Promise<unknown>;
  readonly onPairedChange?: (targets: ChatTarget[]) => void;
  readonly isLocalEnabled?: () => boolean;
  readonly openCard?: (tabId: string) => Promise<OpenCardContext | null>;
};

/** Each open card's chat: what the panel shows and the harness session behind it. */
export class CardChats {
  private readonly chats = new Map<string, Chat>();
  /** Active T3 Code paired sessions; webhook URLs and secrets stay in memory only. */
  private readonly paired = new Map<string, PairedSession>();
  /** Programs found the last time a card's chat was shown. */
  private found: ChatHarness[] = [];
  private readonly deliverWebhook: WebhookDeliver;
  private readonly deliverT3Thread: T3ThreadDeliver;
  private readonly checkT3Cli: () => Promise<unknown>;
  private readonly onPairedChange?: (targets: ChatTarget[]) => void;
  private readonly isLocalEnabled: () => boolean;
  private readonly openCard?: (tabId: string) => Promise<OpenCardContext | null>;

  constructor(
    private readonly harnesses: ChatHarness[],
    private readonly changed: (target: ChatTarget) => void,
    private readonly saved: SavedChats,
    /** Scope's own data folder, which keeps each profile's chat folders apart. */
    private readonly profile: string,
    /** The program, model, reasoning and speed chosen in Settings, read at each message. */
    private readonly choice: () => ChatProgramChoice | null,
    private readonly tools?: CardToolService,
    private readonly timing: ListTiming = LIST_TIMING,
    private readonly onTurnChange?: (event: CardChatTurnEvent) => void,
    private readonly extraTools?: ExtraChatToolsProvider,
    pairedOptions?: PairedChatOptions,
  ) {
    this.deliverWebhook = pairedOptions?.deliverWebhook ?? deliverChatWebhook;
    this.deliverT3Thread = pairedOptions?.deliverT3Thread ?? deliverT3ThreadMessage;
    this.checkT3Cli =
      pairedOptions?.checkT3Cli ??
      (pairedOptions?.deliverT3Thread ? async () => "" : () => checkT3CliAvailable());
    this.onPairedChange = pairedOptions?.onPairedChange;
    this.isLocalEnabled = pairedOptions?.isLocalEnabled ?? (() => true);
    this.openCard = pairedOptions?.openCard;
  }

  private deliverPaired(session: PairedSession, payload: PairedWebhookPayload): Promise<void> {
    if (session.delivery.kind === "t3-thread") {
      return this.deliverT3Thread(session.delivery.threadId, payload);
    }
    return this.deliverWebhook(session.delivery.webhook, payload);
  }

  isPaired(target: ChatTarget): boolean {
    return this.paired.has(keyOf(target));
  }

  pairedSessionId(target: ChatTarget): string | undefined {
    return this.paired.get(keyOf(target))?.sessionId;
  }

  pairedTargets(): ChatTarget[] {
    return [...this.paired.values()].map((entry) => entry.target);
  }

  private emitPairedChanged() {
    this.onPairedChange?.(this.pairedTargets());
  }

  private toPairedSummary(session: PairedSession): PairedChatSummary {
    const chat = this.chats.get(keyOf(session.target));
    return {
      sessionId: session.sessionId,
      tabId: session.target.tabId,
      cardId: session.target.cardId,
      label: session.label,
      transport: session.delivery.kind,
      ...(session.threadId ? { threadId: session.threadId } : {}),
      running: chat?.running ?? false,
      pairedAt: session.pairedAt,
    };
  }

  private requirePaired(target: ChatTarget, sessionId?: string): PairedSession {
    const noun = target.cardId === BOARD_CARD_ID ? "canvas" : "card";
    const session = this.paired.get(keyOf(target));
    if (!session) throw new ScopeError(404, `No T3 Code agent is paired with this ${noun}.`);
    if (sessionId && session.sessionId !== sessionId) {
      throw new ScopeError(409, `Another T3 Code session is now paired with this ${noun}.`);
    }
    return session;
  }

  async pair(input: {
    target: ChatTarget;
    label: string;
    webhookUrl?: string;
    webhookSecret?: string;
    signatureHeader?: string;
    signaturePrefix?: string;
    signatureEncoding?: "hex" | "base64";
    threadId?: string;
  }): Promise<PairedChatSummary> {
    let delivery: PairedDelivery;
    let normalizedThreadId = input.threadId?.trim() || undefined;
    if (input.webhookUrl) {
      let url: string;
      try {
        url = validateWebhookUrl(input.webhookUrl);
      } catch (error) {
        throw new ScopeError(400, error instanceof Error ? error.message : "Invalid webhook URL.");
      }
      delivery = {
        kind: "webhook",
        webhook: {
          url,
          ...(input.webhookSecret ? { secret: input.webhookSecret } : {}),
          ...(input.signatureHeader ? { signatureHeader: input.signatureHeader } : {}),
          ...(input.signaturePrefix !== undefined
            ? { signaturePrefix: input.signaturePrefix }
            : {}),
          ...(input.signatureEncoding ? { signatureEncoding: input.signatureEncoding } : {}),
        },
      };
    } else if (normalizedThreadId) {
      try {
        normalizedThreadId = validateT3ThreadId(normalizedThreadId);
        await this.checkT3Cli();
      } catch (error) {
        throw new ScopeError(
          400,
          error instanceof Error ? error.message : "Local T3 Code CLI is unavailable.",
        );
      }
      delivery = { kind: "t3-thread", threadId: normalizedThreadId };
    } else {
      throw new ScopeError(400, "Pair requires either threadId (local T3 Code) or webhookUrl.");
    }
    await this.load(input.target);
    const chat = this.chat(input.target);
    if (chat.session) {
      const wasRunning = chat.running;
      this.retire(chat);
      if (wasRunning) this.finish(chat, { type: "turn-end", state: "stopped" });
    } else if (chat.running && this.isPaired(input.target)) {
      // The new agent never received the message the earlier agent was answering.
      this.finish(chat, { type: "turn-end", state: "stopped" });
    }
    delete chat.blocked;
    if (input.target.cardId === BOARD_CARD_ID) {
      // Stop local card sessions on this canvas whose chat panel is now superseded by the board agent.
      for (const entry of this.chats.values()) {
        if (
          entry.target.tabId === input.target.tabId &&
          entry.target.cardId !== BOARD_CARD_ID &&
          !this.isPaired(entry.target) &&
          entry.session
        ) {
          this.leave(entry.target);
        }
      }
    }
    const session: PairedSession = {
      sessionId: `t3-${randomUUID().slice(0, 12)}`,
      target: input.target,
      label: input.label.trim(),
      ...(normalizedThreadId ? { threadId: normalizedThreadId } : {}),
      delivery,
      pairedAt: new Date().toISOString(),
    };
    this.paired.set(keyOf(input.target), session);
    this.changed(input.target);
    this.emitPairedChanged();
    return this.toPairedSummary(session);
  }

  pairedStatus(filter?: { tabId?: string; cardId?: string }): PairedChatSummary[] {
    const entries = [...this.paired.values()].filter(
      (entry) =>
        (!filter?.tabId || entry.target.tabId === filter.tabId) &&
        (!filter?.cardId || entry.target.cardId === filter.cardId),
    );
    return entries.map((entry) => this.toPairedSummary(entry));
  }

  async postPaired(input: {
    target: ChatTarget;
    sessionId?: string;
    text: string;
    kind?: "agent" | "notice";
  }): Promise<{ turnId?: string }> {
    this.requirePaired(input.target, input.sessionId);
    const chat = this.chat(input.target);
    if (input.kind === "notice") {
      this.push(chat, { kind: "notice", id: this.nextId("notice"), text: input.text });
    } else {
      this.push(chat, {
        kind: "message",
        id: this.nextId("agent"),
        role: "agent",
        text: input.text,
      });
    }
    this.changed(input.target);
    this.save(chat);
    return chat.turn ? { turnId: chat.turn } : {};
  }

  async toolPaired(input: {
    target: ChatTarget;
    sessionId?: string;
    toolId: string;
    name: string;
    detail?: string;
    state: "running" | "done" | "failed";
    error?: string;
  }): Promise<void> {
    this.requirePaired(input.target, input.sessionId);
    const chat = this.chat(input.target);
    const id = `tool-${input.toolId}`;
    const existing = chat.items.find((entry) => entry.kind === "tool" && entry.id === id);
    if (existing) {
      this.update(chat, id, "tool", (item) => ({
        ...item,
        name: input.name,
        state: input.state,
        ...(input.detail !== undefined ? { detail: input.detail } : {}),
        ...(input.state === "failed" && input.error ? { error: input.error.slice(0, 2000) } : {}),
      }));
    } else {
      this.push(chat, {
        kind: "tool",
        id,
        name: input.name,
        state: input.state,
        ...(input.detail ? { detail: input.detail } : {}),
        ...(input.state === "failed" && input.error ? { error: input.error.slice(0, 2000) } : {}),
      });
    }
    this.changed(input.target);
    this.saveSoon(chat);
  }

  /**
   * Resolves which paired chat turn owns an external edit. Matches an explicit `turnId` against
   * active turns first so a board-paired agent editing a card with its own pairing never hijacks
   * or opens a stray turn on that card.
   */
  resolveExternalTurn(
    target: ChatTarget,
    preferredTurnId?: string,
  ): { target: ChatTarget; turnId: string } | undefined {
    const boardTarget: ChatTarget = { tabId: target.tabId, cardId: BOARD_CARD_ID };
    const ownPaired = this.isPaired(target);
    const boardPaired = target.cardId !== BOARD_CARD_ID && this.isPaired(boardTarget);
    if (preferredTurnId) {
      if (ownPaired && this.chats.get(keyOf(target))?.turn === preferredTurnId) {
        return { target, turnId: preferredTurnId };
      }
      if (boardPaired && this.chats.get(keyOf(boardTarget))?.turn === preferredTurnId) {
        return { target: boardTarget, turnId: preferredTurnId };
      }
    }
    if (ownPaired) {
      const chat = this.chat(target);
      if (!preferredTurnId || !chat.turn || chat.turn === preferredTurnId) {
        chat.turn ??= preferredTurnId ?? this.nextId("turn");
        return { target, turnId: chat.turn };
      }
    }
    if (boardPaired) {
      const boardChat = this.chat(boardTarget);
      if (!preferredTurnId || !boardChat.turn || boardChat.turn === preferredTurnId) {
        boardChat.turn ??= preferredTurnId ?? this.nextId("turn");
        return { target: boardTarget, turnId: boardChat.turn };
      }
    }
    return undefined;
  }

  /** Ensures a turn ID exists for an external card edit so Undo turn can group it. */
  ensureExternalTurn(target: ChatTarget, preferredTurnId?: string): string | undefined {
    // Only pairing loads the saved chat here. Touching another card's chat would save over it.
    return this.resolveExternalTurn(target, preferredTurnId)?.turnId;
  }

  /** Records card edits applied through the HTTP API onto the active paired turn. */
  recordExternalChanges(target: ChatTarget, changes: readonly string[], turnId: string): void {
    if (!changes.length || !this.isPaired(target)) return;
    const chat = this.chat(target);
    // The turn can end while the edit is being saved.
    if (chat.turn !== turnId) return;
    chat.changes.push(...changes);
    this.changed(target);
    this.saveSoon(chat);
  }

  async finishPaired(input: {
    target: ChatTarget;
    sessionId?: string;
    turnId?: string;
    state?: "done" | "stopped" | "failed";
    error?: string;
  }): Promise<{ turnId: string; state: "done" | "stopped" | "failed" }> {
    this.requirePaired(input.target, input.sessionId);
    const chat = this.chat(input.target);
    if (input.turnId && input.turnId !== chat.turn)
      throw new ScopeError(409, "That turn has already ended.");
    if (!input.turnId && chat.running)
      throw new ScopeError(
        409,
        "The person's message is waiting. Finish it with the turnId from that message.",
      );
    const turnId = chat.turn ?? this.nextId("turn");
    chat.turn = turnId;
    const state = input.state ?? "done";
    this.finish(chat, {
      type: "turn-end",
      state,
      ...(input.error ? { error: input.error } : {}),
    });
    return { turnId, state };
  }

  async unpair(
    target: ChatTarget,
    options: { sessionId?: string; reason?: string; notifyWebhook?: boolean } = {},
  ): Promise<boolean> {
    const key = keyOf(target);
    const session = this.paired.get(key);
    if (!session) return false;
    if (options.sessionId && session.sessionId !== options.sessionId) {
      const noun = target.cardId === BOARD_CARD_ID ? "canvas" : "card";
      throw new ScopeError(409, `Another T3 Code session is now paired with this ${noun}.`);
    }
    this.paired.delete(key);
    const chat = this.chats.get(key);
    if (chat) {
      if (chat.running) {
        this.finish(chat, { type: "turn-end", state: "stopped" });
      }
      this.push(chat, {
        kind: "notice",
        id: this.nextId("notice"),
        text: options.reason?.trim() || "Unpaired from T3 Code.",
      });
      this.changed(target);
      this.save(chat);
    } else {
      this.changed(target);
    }
    this.emitPairedChanged();
    if (options.notifyWebhook) {
      void this.deliverPaired(session, {
        event: "unpaired",
        sessionId: session.sessionId,
        tabId: target.tabId,
        cardId: target.cardId,
        ...(options.reason ? { reason: options.reason } : {}),
        sentAt: new Date().toISOString(),
      }).catch(() => {});
    }
    return true;
  }

  private hasRunningTurn(tabId: string): boolean {
    for (const chat of this.chats.values()) {
      if (chat.target.tabId === tabId && chat.running) return true;
    }
    return false;
  }

  private notifyTurnEnded(tabId: string) {
    if (!this.hasRunningTurn(tabId)) {
      this.onTurnChange?.({ tabId, active: false });
    }
  }

  /** The program the next message goes to: the one chosen in Settings, or the first found. */
  private harnessNow(): ChatHarness | undefined {
    const chosen = this.choice()?.harness;
    return this.found.find((harness) => harness.id === chosen) ?? this.found[0];
  }

  /** The Settings choice checked against the program's last model list, as Settings shows it. */
  private choiceFor(harness: ChatHarness): ChatProgramChoice {
    const models = this.listings.get(harness.id)?.entry?.models ?? [];
    return resolveChoice(harness.id, models, this.choice());
  }

  /** What the chat header names, such as "Codex · GPT-6.1 Terra · high · fast". */
  private runsLabel(harness: ChatHarness): string {
    const choice = this.choiceFor(harness);
    const speed =
      choice.speed && choice.speed !== STANDARD_SPEED ? (choice.speedName ?? choice.speed) : "";
    return [harness.label, choice.modelName ?? choice.model, choice.effort, speed.toLowerCase()]
      .filter(Boolean)
      .join(" · ");
  }

  private readonly listings = new Map<ChatHarnessId, Listing>();
  private readonly closing = new AbortController();
  /**
   * Each installed program's models, for Settings. Published pages can call this too, so Scope
   * answers from the last lists and starts a program only when it has no list for it yet, or
   * on `refresh`, at most once per cooldown per program. Requests share a running one.
   */
  programs(refresh = false): Promise<ChatProgramModels[]> {
    return Promise.all(this.harnesses.map((harness) => this.listing(harness, refresh)));
  }

  private listing(harness: ChatHarness, refresh: boolean): Promise<ChatProgramModels> {
    let listing = this.listings.get(harness.id);
    if (!listing) {
      listing = { started: -Infinity };
      this.listings.set(harness.id, listing);
    }
    if (listing.entry && !refresh) return Promise.resolve(listing.entry);
    if (listing.pending) return listing.pending;
    const current = listing;
    const { timeout, cooldown } = this.timing;
    const wait = Math.max(0, current.started + cooldown - Date.now());
    const signal = this.closing.signal;
    current.pending = (wait ? delay(wait, undefined, { signal }) : Promise.resolve())
      .then(() => {
        current.started = Date.now();
        return listProgram(harness, timeout, signal);
      })
      .then((entry) => {
        current.entry = entry;
        // The chat header names the model, which the new list may have repaired.
        for (const chat of this.chats.values()) this.changed(chat.target);
        return entry;
      })
      .finally(() => (current.pending = undefined));
    return current.pending;
  }

  /** Brings a card's chat back from the database before the panel shows it. */
  async load(target: ChatTarget): Promise<void> {
    const present = await Promise.all(
      this.harnesses.map((harness) => harness.available().catch(() => false)),
    );
    this.found = this.harnesses.filter((_harness, index) => present[index]);
    const key = keyOf(target);
    const open = this.chats.get(key);
    if (open) {
      // Reopening the card checks the login again on the next message.
      if (open.blocked && !open.session) delete open.blocked;
      return;
    }
    const row = await this.saved.read(target).catch(() => null);
    if (this.chats.has(key)) return;
    const chat = this.chat(target);
    if (!row) return;
    chat.harness = row.harness;
    chat.sessionId = row.session ?? undefined;
    chat.items = row.items;
    if (row.running) {
      // Scope quit during this turn. It does not continue by itself.
      for (const item of chat.items)
        if (item.kind === "approval" && item.state === "pending")
          Object.assign(item, { state: "denied" });
      this.push(chat, {
        kind: "turn",
        id: row.turn?.id ?? this.nextId("turn"),
        state: "interrupted",
        changes: row.turn?.changes ?? [],
      });
      this.save(chat);
    }
  }

  private save(chat: Chat) {
    clearTimeout(chat.saveTimer);
    chat.saveTimer = undefined;
    void this.saved
      .save(chat.target, {
        harness: chat.harness,
        session: chat.sessionId ?? null,
        running: chat.running,
        items: chat.items,
        turn: chat.turn ? { id: chat.turn, changes: chat.changes } : null,
      })
      .catch(() => console.error("Scope could not save a card chat."));
  }

  /** Saves soon, so a stream of small events is one write. */
  private saveSoon(chat: Chat) {
    chat.saveTimer ??= setTimeout(() => this.save(chat), SAVE_DELAY);
  }

  /** Ends the chat's session; anything it still sends is ignored. */
  private retire(chat: Chat) {
    void chat.session?.then((session) => session.close()).catch(() => {});
    chat.session = undefined;
    chat.generation += 1;
    chat.offeredTools.clear();
    chat.approvals.clear();
  }

  state(target: ChatTarget | null): ChatState {
    const key = target ? keyOf(target) : null;
    const chat = key ? this.chats.get(key) : undefined;
    const paired = key ? this.paired.get(key) : undefined;
    const localEnabled = this.isLocalEnabled();
    if (paired) {
      return {
        target,
        harness: null,
        localEnabled,
        paired: {
          sessionId: paired.sessionId,
          label: paired.label,
          ...(paired.threadId ? { threadId: paired.threadId } : {}),
        },
        runs: formatPairedRuns(paired.label, paired.target),
        running: chat?.running ?? false,
        items: chat?.items ?? [],
      };
    }
    if (target?.cardId === BOARD_CARD_ID) {
      return {
        target,
        harness: null,
        localEnabled: false,
        running: false,
        items: chat?.items ?? [],
      };
    }
    const harness = localEnabled ? this.harnessNow() : undefined;
    return {
      target,
      harness: harness?.id ?? null,
      localEnabled,
      ...(harness ? { runs: this.runsLabel(harness) } : {}),
      running: chat?.running ?? false,
      items: chat?.items ?? [],
      // The plan and any block belong to the program the chat last used.
      ...(chat?.account && chat.harness === harness?.id ? { account: chat.account } : {}),
      ...(chat?.blocked && chat.harness === harness?.id ? { blocked: chat.blocked } : {}),
    };
  }

  private chat(target: ChatTarget): Chat {
    const key = keyOf(target);
    let chat = this.chats.get(key);
    if (!chat) {
      chat = {
        target,
        harness: null,
        running: false,
        items: [],
        changes: [],
        resuming: false,
        generation: 0,
        offeredTools: new Set(),
        approvals: new Map(),
      };
      this.chats.set(key, chat);
    }
    return chat;
  }

  /** Adds an item, dropping the oldest ones past the limit but never one still waiting for an answer. */
  private push(chat: Chat, item: ChatItem) {
    chat.items.push(item);
    while (chat.items.length > MAX_ITEMS) {
      const oldest = chat.items.findIndex(
        (entry) => !(entry.kind === "approval" && entry.state === "pending"),
      );
      if (oldest < 0) break;
      chat.items.splice(oldest, 1);
    }
  }

  private update<K extends ChatItem["kind"]>(
    chat: Chat,
    id: string,
    kind: K,
    change: (item: Extract<ChatItem, { kind: K }>) => Extract<ChatItem, { kind: K }>,
  ) {
    const index = chat.items.findIndex((item) => item.id === id && item.kind === kind);
    if (index >= 0) chat.items[index] = change(chat.items[index] as Extract<ChatItem, { kind: K }>);
  }

  private nextId(prefix: string) {
    return `${prefix}-${randomUUID().slice(0, 8)}`;
  }

  readImage(target: ChatTarget, id: string): Promise<ChatImageData | null> {
    return this.saved.readImage(target, id);
  }

  async send(target: ChatTarget, input: ChatSendInput): Promise<void> {
    const text = input.text;
    const uploads = input.images ?? [];
    if (!text.trim() && uploads.length === 0) {
      throw new Error("Enter a message or attach an image.");
    }
    const chat = this.chat(target);
    if (chat.running) throw new Error("Wait for the current turn to finish, or stop it.");
    const paired = this.paired.get(keyOf(target));
    if (paired) {
      await this.sendPaired(target, chat, paired, text, uploads);
      return;
    }
    if (target.cardId === BOARD_CARD_ID) {
      throw new Error("Pair a T3 Code agent with this canvas to chat on the board.");
    }
    if (!this.isLocalEnabled()) {
      throw new Error("Pair a T3 Code agent or turn on Card chat in Settings.");
    }
    const harness = this.harnessNow();
    if (!harness) throw new Error("Scope can't find Claude Code or Codex on this computer.");
    // Settings may change while the program starts; this message keeps what it was sent with.
    const accepted: Run = { harness, run: runOf(this.choiceFor(harness)) };
    const harnessId = harness.id;
    if (chat.harness && chat.harness !== harnessId) {
      // A saved ID belongs to the other program, even when no session is running after a restart.
      this.retire(chat);
      chat.sessionId = undefined;
    }
    // A block is the old program's login; Settings may have chosen another program since.
    if (chat.blocked && !chat.session && chat.harness !== harnessId) delete chat.blocked;
    if (chat.blocked) throw new Error(chat.blocked);
    if (uploads.length > 0) {
      validateChatImages(uploads);
    }
    let hadSaveTimer = false;
    if (chat.saveTimer) {
      clearTimeout(chat.saveTimer);
      chat.saveTimer = undefined;
      hadSaveTimer = true;
    }
    // Mark the chat busy before awaiting image persistence so a second send cannot race through
    // and no delayed background save can prune newly inserted images before items references them.
    chat.running = true;
    let imageRefs: ChatImageRef[] = [];
    let harnessImages: HarnessImage[] = [];
    if (uploads.length > 0) {
      try {
        const stored = await this.saved.saveImages(target, uploads);
        imageRefs = stored.map((image) => ({
          id: image.id,
          mediaType: image.mediaType,
          width: image.width,
          height: image.height,
          ...(image.name ? { name: image.name } : {}),
        }));
        harnessImages = stored.map((image) => ({
          id: image.id,
          mediaType: image.mediaType,
          bytes: image.bytes,
          ...(image.name ? { name: image.name } : {}),
        }));
      } catch (error) {
        chat.running = false;
        if (hadSaveTimer) this.save(chat);
        this.changed(target);
        throw error;
      }
    }
    chat.harness = harnessId;
    this.push(chat, {
      kind: "message",
      id: this.nextId("person"),
      role: "person",
      text,
      ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
    });
    chat.turn = this.nextId("turn");
    chat.changes = [];
    this.onTurnChange?.({
      tabId: target.tabId,
      active: true,
      turnId: chat.turn,
      harness: harnessId,
    });
    this.changed(target);
    this.save(chat);
    try {
      if (chat.session && this.extraTools) {
        const latestExtra = await this.extraTools({
          target: chat.target,
          harness: harnessId,
          getTurnId: () => chat.turn,
        });
        if (latestExtra.some((entry) => !chat.offeredTools.has(entry.name))) {
          this.retire(chat);
        }
      }
      chat.session ??= this.start(chat, accepted);
      const session = await chat.session;
      if (chat.blocked) return;
      await session.send(text, accepted.run, harnessImages.length > 0 ? harnessImages : undefined);
    } catch (error) {
      this.retire(chat);
      if (chat.resuming) this.forgetConversation(chat);
      this.finish(chat, {
        type: "turn-end",
        state: "failed",
        error: error instanceof Error ? error.message : "The chat program could not start.",
      });
    }
  }

  private async sendPaired(
    target: ChatTarget,
    chat: Chat,
    paired: PairedSession,
    text: string,
    uploads: readonly ChatImageUpload[],
  ): Promise<void> {
    if (uploads.length > 0) {
      validateChatImages(uploads);
    }
    let hadSaveTimer = false;
    if (chat.saveTimer) {
      clearTimeout(chat.saveTimer);
      chat.saveTimer = undefined;
      hadSaveTimer = true;
    }
    chat.running = true;
    let imageRefs: ChatImageRef[] = [];
    if (uploads.length > 0) {
      try {
        const stored = await this.saved.saveImages(target, uploads);
        imageRefs = stored.map((image) => ({
          id: image.id,
          mediaType: image.mediaType,
          width: image.width,
          height: image.height,
          ...(image.name ? { name: image.name } : {}),
        }));
      } catch (error) {
        chat.running = false;
        if (hadSaveTimer) this.save(chat);
        this.changed(target);
        throw error;
      }
    }
    this.push(chat, {
      kind: "message",
      id: this.nextId("person"),
      role: "person",
      text,
      ...(imageRefs.length > 0 ? { images: imageRefs } : {}),
    });
    const turnId = this.nextId("turn");
    chat.turn = turnId;
    chat.changes = [];
    this.onTurnChange?.({
      tabId: target.tabId,
      active: true,
      turnId,
      harness: null,
    });
    this.changed(target);
    this.save(chat);
    try {
      const openCard =
        target.cardId === BOARD_CARD_ID && this.openCard
          ? await this.openCard(target.tabId).catch(() => null)
          : null;
      await this.deliverPaired(paired, {
        event: "message",
        sessionId: paired.sessionId,
        tabId: target.tabId,
        cardId: target.cardId,
        turnId,
        text,
        images: imageRefs,
        ...(openCard ? { openCard } : {}),
        sentAt: new Date().toISOString(),
      });
    } catch (error) {
      // The person may have stopped this turn and started another while delivery was failing.
      if (chat.turn !== turnId) return;
      this.finish(chat, {
        type: "turn-end",
        state: "failed",
        error: error instanceof Error ? error.message : "Could not reach the paired T3 Code agent.",
      });
    }
  }

  /** The harness no longer has that conversation, so the next message starts a new one. */
  private forgetConversation(chat: Chat) {
    chat.sessionId = undefined;
    chat.resuming = false;
    this.push(chat, {
      kind: "notice",
      id: this.nextId("notice"),
      text: "The earlier conversation couldn't be continued. Your next message starts a new one.",
    });
  }

  private async start(chat: Chat, { harness, run }: Run): Promise<HarnessSession> {
    chat.generation += 1;
    const generation = chat.generation;
    const folderKey = chatFolderKey(chat.target);
    const folder = chatFolder(folderKey, this.profile);
    // The folder may have been removed since the last turn; the harness keeps its own history.
    await this.saved.folderMade(folderKey);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    chat.resuming = Boolean(chat.sessionId);
    const tools = await this.cardTools(chat, harness.id);
    chat.offeredTools = new Set(tools.map((entry) => entry.name));
    return harness.start({
      target: chat.target,
      run,
      tools,
      folder,
      ...(chat.sessionId ? { resume: chat.sessionId } : {}),
      onEvent: (event) => {
        if (chat.generation === generation) this.receive(chat, event, generation);
      },
    });
  }

  /** The open card's tools for this chat's agent, bound to its turns and last read. */
  private async cardTools(chat: Chat, harnessId: ChatHarnessId): Promise<HarnessTool[]> {
    const service = this.tools;
    const declared = await service?.declared(chat.target);
    const extraProvided = this.extraTools
      ? await this.extraTools({
          target: chat.target,
          harness: harnessId,
          getTurnId: () => chat.turn,
        })
      : [];
    if (!service || !declared) return [...extraProvided];
    const { read, edit, extra = [] } = declared;
    return [
      {
        name: read.name,
        label: read.label,
        description: read.description,
        input: read.input ?? {},
        call: async (input) => {
          const { answer, version } = await service.read(chat.target, input);
          if (version !== undefined) chat.lastRead = version;
          return answer;
        },
      },
      {
        name: edit.name,
        label: edit.label,
        description: edit.description,
        input: EDIT_INPUT,
        call: async (input) => {
          const turn = chat.turn;
          if (!chat.running || !turn || this.closed)
            return { ok: false, text: "Card changes are only accepted during a turn." };
          const { answer, changes } = await service.edit(chat.target, turn, input, chat.lastRead);
          if (changes.length && chat.turn === turn) {
            chat.changes.push(...changes);
            this.changed(chat.target);
          }
          return answer;
        },
      },
      ...extra.map((tool) => ({
        name: tool.name,
        label: tool.label,
        description: tool.description,
        input: tool.input,
        call: (input: Record<string, unknown>) => service.extra(chat.target, tool.name, input),
      })),
      ...extraProvided,
    ];
  }

  private receive(chat: Chat, event: HarnessEvent, generation: number) {
    // Quitting closes every session; a turn cut off then stays running in the database, so it
    // shows as interrupted after the restart.
    if (this.closed) return;
    switch (event.type) {
      case "account":
        chat.account = event.label;
        break;
      case "blocked":
        chat.blocked = event.reason;
        chat.running = false;
        chat.turn = undefined;
        this.retire(chat);
        this.notifyTurnEnded(chat.target.tabId);
        this.save(chat);
        break;
      case "session":
        chat.sessionId = event.id;
        this.save(chat);
        break;
      case "text": {
        const last = chat.items.at(-1);
        if (last?.kind === "message" && last.role === "agent")
          chat.items[chat.items.length - 1] = { ...last, text: last.text + event.text };
        else if (event.text.trim())
          // A reply after a tool line starts a new message; the break before it is not needed.
          this.push(chat, {
            kind: "message",
            id: this.nextId("agent"),
            role: "agent",
            text: event.text.replace(/^\s+/, ""),
          });
        break;
      }
      case "tool-start":
        this.push(chat, {
          kind: "tool",
          id: `tool-${event.id}`,
          name: event.name,
          state: "running",
          ...(event.detail ? { detail: event.detail } : {}),
        });
        break;
      case "tool-end":
        this.update(chat, `tool-${event.id}`, "tool", (item) => ({
          ...item,
          state: event.ok ? "done" : "failed",
          ...(!event.ok && event.error ? { error: event.error.slice(0, 2000) } : {}),
        }));
        break;
      case "approval": {
        // A new session can reuse a request ID, so the item's ID includes the session.
        const id = `approval-${generation}-${event.id}`;
        chat.approvals.set(id, { generation, id: event.id });
        this.push(chat, {
          kind: "approval",
          id,
          title: event.title,
          detail: event.detail,
          state: "pending",
        });
        break;
      }
      case "notice":
        this.push(chat, { kind: "notice", id: this.nextId("notice"), text: event.text });
        break;
      case "turn-end":
        this.finish(chat, event);
        return;
      case "exit":
        chat.session = undefined;
        chat.approvals.clear();
        if (chat.resuming && event.error) this.forgetConversation(chat);
        if (chat.running)
          this.finish(chat, {
            type: "turn-end",
            state: "failed",
            error: event.error ?? "The chat program stopped.",
          });
        return;
    }
    this.changed(chat.target);
    this.saveSoon(chat);
  }

  private finish(chat: Chat, event: Extract<HarnessEvent, { type: "turn-end" }>) {
    const id = chat.turn ?? this.nextId("turn");
    const changes = chat.changes;
    chat.turn = undefined;
    chat.changes = [];
    for (const item of chat.items)
      if (item.kind === "approval" && item.state === "pending")
        Object.assign(item, { state: "denied" });
    this.push(chat, {
      kind: "turn",
      id,
      state: event.state,
      changes,
      ...(event.error ? { error: event.error } : {}),
    });
    chat.running = false;
    chat.resuming = false;
    this.notifyTurnEnded(chat.target.tabId);
    this.changed(chat.target);
    this.save(chat);
  }

  async approve(target: ChatTarget, id: string, allow: boolean): Promise<void> {
    const chat = this.chats.get(keyOf(target));
    const item = chat?.items.find((entry) => entry.id === id);
    const request = chat?.approvals.get(id);
    if (
      !chat?.session ||
      item?.kind !== "approval" ||
      item.state !== "pending" ||
      request?.generation !== chat.generation
    )
      throw new Error("That request is no longer waiting for an answer.");
    chat.approvals.delete(id);
    this.update(chat, item.id, "approval", (entry) => ({
      ...entry,
      state: allow ? "allowed" : "denied",
    }));
    this.changed(target);
    this.save(chat);
    (await chat.session).approve(request.id, allow);
  }

  /**
   * The card's editor closed. Its chat program stops with it, the way quitting stops it; the
   * next message continues the conversation.
   */
  leave(target: ChatTarget) {
    const chat = this.chats.get(keyOf(target));
    if (!chat?.session) return;
    const running = chat.running;
    this.retire(chat);
    if (running) this.finish(chat, { type: "turn-end", state: "stopped" });
  }

  async stop(target: ChatTarget): Promise<void> {
    const key = keyOf(target);
    const chat = this.chats.get(key);
    if (!chat?.running) return;
    const paired = this.paired.get(key);
    if (paired) {
      const turnId = chat.turn;
      this.finish(chat, { type: "turn-end", state: "stopped" });
      void this.deliverPaired(paired, {
        event: "stop",
        sessionId: paired.sessionId,
        tabId: target.tabId,
        cardId: target.cardId,
        ...(turnId ? { turnId } : {}),
        sentAt: new Date().toISOString(),
      }).catch(() => {});
      return;
    }
    if (!chat.session) return;
    (await chat.session).stop();
  }

  async undoTurn(target: ChatTarget, turnId: string): Promise<void> {
    const chat = this.chats.get(keyOf(target));
    const item = chat?.items.find((entry) => entry.id === turnId);
    if (!chat || item?.kind !== "turn" || !item.changes.length || item.undone || !this.tools)
      throw new Error("That turn has nothing to undo.");
    const notices = await this.tools.undoTurn(target, turnId);
    this.update(chat, turnId, "turn", (entry) => ({ ...entry, undone: true }));
    for (const text of notices)
      this.push(chat, { kind: "notice", id: this.nextId("notice"), text });
    this.changed(target);
    this.save(chat);
  }

  private sweeping?: Promise<void>;
  private sweepAgain = false;

  /**
   * Removes the working folders of cards that are gone for good: not on any board and no
   * longer in any history that could bring them back. Only folders this Scope made are touched.
   */
  sweep(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.sweeping) {
      this.sweepAgain = true;
      return this.sweeping;
    }
    const run = (async () => {
      do {
        this.sweepAgain = false;
        await this.sweepOnce();
      } while (this.sweepAgain && !this.closed);
    })().finally(() => {
      if (this.sweeping === run) this.sweeping = undefined;
    });
    this.sweeping = run;
    return run;
  }

  private isRunning(folderKey: string): boolean {
    for (const chat of this.chats.values())
      if (chat.session && chatFolderKey(chat.target) === folderKey) return true;
    return false;
  }

  private async sweepOnce(): Promise<void> {
    let gone: string[];
    try {
      gone = await this.saved.goneFolders();
    } catch {
      console.error("Scope could not remove a card chat folder.");
      return;
    }
    for (const folderKey of gone) {
      if (this.closed) return;
      if (!FOLDER_KEY.test(folderKey) || this.isRunning(folderKey)) continue;
      try {
        await rm(chatFolder(folderKey, this.profile), {
          recursive: true,
          force: true,
          maxRetries: 3,
          retryDelay: 50,
        });
        await this.saved.forgetFolder(folderKey);
      } catch {
        console.error("Scope could not remove a card chat folder.");
      }
    }
  }

  /** Ends the chats of tabs that were removed, then removes folders nothing can use again. */
  removed(tabIds: readonly string[]) {
    let pairedRemoved = false;
    for (const [key, session] of this.paired) {
      if (tabIds.includes(session.target.tabId)) {
        this.paired.delete(key);
        pairedRemoved = true;
      }
    }
    for (const [key, chat] of this.chats)
      if (tabIds.includes(chat.target.tabId)) {
        const wasRunning = chat.running;
        chat.running = false;
        chat.turn = undefined;
        clearTimeout(chat.saveTimer);
        this.retire(chat);
        this.chats.delete(key);
        if (wasRunning) this.notifyTurnEnded(chat.target.tabId);
      }
    if (pairedRemoved) this.emitPairedChanged();
    void this.sweep();
  }

  private closed = false;
  close() {
    this.closed = true;
    this.closing.abort();
    this.paired.clear();
    for (const chat of this.chats.values()) {
      if (chat.saveTimer) this.save(chat);
      void chat.session?.then((session) => session.close()).catch(() => {});
    }
    this.chats.clear();
  }
}
