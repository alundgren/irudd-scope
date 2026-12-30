import { app, ipcMain, WebContentsView, type IpcMainInvokeEvent } from "electron";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { Schema } from "effect";
import { ScopeError, decode } from "@irudd-scope/protocol";
import type { ChatCommand, ChatReply } from "@irudd-scope/protocol/chat";
import type { CardTools } from "../canvas-records/card-types.ts";
import {
  BOARD_CARD_ID,
  type CanvasActor,
  type CanvasChanged,
  type CanvasTarget,
  type CanvasWriteResult,
} from "../canvas-records/contract.ts";
import { leaveFullscreenOnShortcut } from "../fullscreen-shortcut.ts";
import { findProgram, resolveHarnessPath } from "./program-path.ts";
import type { MainPluginContext } from "../plugins/main-api.ts";
import {
  ChatApprove,
  ChatImageRequest,
  ChatLayout,
  ChatPanelState,
  ChatPrefill,
  ChatProgramsRequest,
  ChatUndoTurn,
  ChatUnpair,
  defaultChatPanel,
  type ChatBounds,
  type ChatTarget,
  type OpenCardContext,
} from "./contract.ts";
import { decodeChatSend } from "./images.ts";
import type { CardImages } from "./card-image.ts";
import { cardToolService } from "./card-tools.ts";
import { claudeHarness } from "./claude.ts";
import { codexHarness } from "./codex.ts";
import type { ChatHarness } from "./harness.ts";
import { scriptedHarness } from "./scripted.ts";
import {
  CardChats,
  LIST_TIMING,
  type CardChatTurnEvent,
  type ExtraChatToolsProvider,
  type ListTiming,
} from "./service.ts";

const PAGE = "scope://app/chat.html";
const CHANNELS = [
  "state",
  "send",
  "image",
  "approve",
  "stop",
  "undo-turn",
  "unpair",
  "hide",
] as const;

/** Tests shorten how long Scope waits for a program's models and how often it asks again. */
function testTiming(): ListTiming {
  const timeout = Number(process.env.SCOPE_TEST_MODEL_LIST_TIMEOUT);
  const cooldown = Number(process.env.SCOPE_TEST_MODEL_LIST_COOLDOWN);
  if (app.isPackaged) return LIST_TIMING;
  return {
    timeout: timeout > 0 ? timeout : LIST_TIMING.timeout,
    cooldown:
      cooldown >= 0 && process.env.SCOPE_TEST_MODEL_LIST_COOLDOWN ? cooldown : LIST_TIMING.cooldown,
  };
}

function defaultHarnesses(): ChatHarness[] {
  const path = () => resolveHarnessPath();
  // Tests chat with a scripted agent, so the person's own programs are never looked for or started.
  const scripted = !app.isPackaged && process.env.SCOPE_TEST_SCRIPTED_CHAT === "1";
  return scripted
    ? [scriptedHarness()]
    : [
        claudeHarness({
          program: async () => findProgram("claude", homedir(), await path()),
          path,
        }),
        codexHarness({
          program: async () => findProgram("codex", homedir(), await path()),
          path,
        }),
      ];
}

export type CardChatOptions = {
  harnesses?: ChatHarness[];
  images?: CardImages;
  findCardTools?: (type: string) => CardTools | undefined;
  onTurnChange?: (event: CardChatTurnEvent) => void;
  beforeEdit?: (target: ChatTarget) => string | null;
  extraTools?: ExtraChatToolsProvider;
  openCard?: (tabId: string) => Promise<OpenCardContext | null>;
};

/**
 * The chat panel runs in its own web view beside the card editor. Published pages share the
 * workspace page, so they can call anything its bridge offers; chat operations are therefore
 * accepted only from this view, whose page and preload Scope alone loads.
 */
export function registerCardChat(
  { window, handle, store, artifacts }: MainPluginContext,
  options: CardChatOptions = {},
) {
  let view: WebContentsView | undefined;
  let chatReady = false;
  let target: ChatTarget | null = null;
  let pendingTarget: ChatTarget | null = null;
  const pendingDrafts = new Map<string, string>();
  const draftKey = (item: ChatTarget) => `${item.tabId}/${item.cardId}`;
  const saved = artifacts.chats;
  // Trimming board history can remove a deleted card for good, and with it its chat folder.
  let swept = 0;
  const sweepLater = () => {
    if (Date.now() - swept < 60_000) return;
    swept = Date.now();
    void chats.sweep();
  };
  const announce = (
    tabId: string,
    canvasTarget: CanvasTarget,
    actor: CanvasActor,
    result: CanvasWriteResult,
  ) => {
    if (!result.ok || window.isDestroyed()) return result;
    sweepLater();
    window.webContents.send("scope:canvas-changed", {
      tabId,
      target: canvasTarget,
      version: result.version,
      actor,
    } satisfies CanvasChanged);
    return result;
  };
  const tools = options.findCardTools
    ? cardToolService(artifacts.canvases, announce, options.images, {
        findCardTools: options.findCardTools,
        beforeEdit: options.beforeEdit,
      })
    : undefined;
  const chats = new CardChats(
    options.harnesses ?? defaultHarnesses(),
    (changed) => {
      if (sameTarget(changed, target)) publish();
    },
    {
      read: ({ tabId, cardId }) => saved.read(tabId, cardId),
      save: ({ tabId, cardId }, chat) => saved.save(tabId, cardId, chat),
      saveImages: ({ tabId, cardId }, images) => saved.saveImages(tabId, cardId, images),
      readImage: ({ tabId, cardId }, id) => saved.readImage(tabId, cardId, id),
      folderMade: (cardId) => saved.folderMade(cardId),
      goneFolders: () => saved.goneFolders(),
      forgetFolder: (cardId) => saved.forgetFolder(cardId),
    },
    app.getPath("userData"),
    () => store.settings().cardChatProgram,
    tools,
    testTiming(),
    options.onTurnChange,
    options.extraTools,
    {
      isLocalEnabled: () => store.settings().cardChatEnabled,
      openCard: options.openCard,
      onPairedChange: (targets) => {
        if (!window.isDestroyed()) window.webContents.send("scope:paired-chats-changed", targets);
      },
    },
  );
  void chats.sweep();

  function flushDraft() {
    if (!chatReady || !target || !view || view.webContents.isDestroyed() || !view.getVisible()) {
      return;
    }
    const key = draftKey(target);
    const text = pendingDrafts.get(key);
    if (!text) return;
    pendingDrafts.delete(key);
    view.webContents.send("scope-chat:draft", text);
  }

  function publish() {
    if (view && !view.webContents.isDestroyed()) {
      view.webContents.send("scope-chat:state", chats.state(target));
      flushDraft();
    }
  }

  function create(): WebContentsView {
    chatReady = false;
    const created = new WebContentsView({
      webPreferences: {
        preload: fileURLToPath(new URL("./chat-preload.cjs", import.meta.url)),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
      },
    });
    const contents = created.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => {
      if (event.url !== PAGE) event.preventDefault();
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("did-finish-load", publish);
    leaveFullscreenOnShortcut(window, contents);
    created.setVisible(false);
    window.contentView.addChildView(created);
    void contents.loadURL(PAGE);
    return created;
  }

  function place(bounds: ChatBounds | null) {
    if (!bounds || bounds.width < 1 || bounds.height < 1) {
      view?.setVisible(false);
      return;
    }
    view ??= create();
    // Settings may have changed what runs while the panel was hidden behind its dialog.
    const shown = view.getVisible();
    const zoom = window.webContents.getZoomFactor();
    view.setBounds({
      x: Math.round(bounds.x * zoom),
      y: Math.round(bounds.y * zoom),
      width: Math.round(bounds.width * zoom),
      height: Math.round(bounds.height * zoom),
    });
    view.setVisible(true);
    if (!shown) publish();
    else flushDraft();
  }

  handle("scope:canvas-chat-panel", () => store.canvasChatPanel());
  handle("scope:save-canvas-chat-panel", (input) =>
    store.saveCanvasChatPanel(decode(Schema.NullOr(ChatPanelState), input)),
  );
  handle("scope:paired-chats", () => chats.pairedTargets());
  handle("scope:chat-prefill", (input) => {
    const prefill = decode(ChatPrefill, input);
    pendingDrafts.set(draftKey(prefill.target), prefill.text);
    if (sameTarget(prefill.target, target)) flushDraft();
  });

  // Loading a chat takes a moment; a layout sent meanwhile wins over the one that waited.
  let layouts = 0;
  const targetAllowed = (candidate: ChatTarget) =>
    candidate.cardId === BOARD_CARD_ID
      ? chats.isPaired(candidate)
      : store.settings().cardChatEnabled || chats.isPaired(candidate);
  handle("scope:chat-layout", async (input) => {
    const layout = decode(ChatLayout, input);
    if (layout.closed) chats.leave(layout.target);
    if (!layout.bounds) {
      const matchesCurrent = sameTarget(layout.target, target);
      const matchesPending = sameTarget(layout.target, pendingTarget);
      if (!matchesCurrent && !matchesPending) return;
      ++layouts;
      pendingTarget = null;
      if (matchesCurrent) {
        // Showing the card again loads it again, which lets a blocked chat check the login anew.
        target = null;
        place(null);
      }
      return;
    }
    if (!targetAllowed(layout.target) || window.isDestroyed()) {
      if (sameTarget(layout.target, target) || sameTarget(layout.target, pendingTarget)) {
        ++layouts;
        pendingTarget = null;
        target = null;
        place(null);
      }
      return;
    }
    const latest = ++layouts;
    pendingTarget = layout.target;
    const moved = !sameTarget(layout.target, target);
    if (moved) await chats.load(layout.target);
    if (latest !== layouts) return;
    pendingTarget = null;
    target = layout.target;
    place(layout.bounds);
    if (moved) publish();
  });
  // Settings lists each installed program's models. Listing starts the program but sends no message.
  handle("scope:card-chat-programs", (input) => {
    const request = decode(ChatProgramsRequest, input);
    if (!store.settings().cardChatEnabled) throw new Error("Card chat is off in Settings.");
    return chats.programs(request?.refresh === true);
  });
  // A reload or crash of the workspace page drops its editors, so nothing holds room for the panel.
  // Ignore subframe navigations (such as a prototype iframe rebuilding) and same-document updates.
  const hide = () => place(null);
  const onNavigate = (
    details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => {
    if (details.isMainFrame && !details.isSameDocument) hide();
  };
  window.webContents.on("did-start-navigation", onNavigate);
  window.webContents.on("render-process-gone", hide);

  function trusted(event: IpcMainInvokeEvent) {
    const contents = view?.webContents;
    if (
      !contents ||
      contents.isDestroyed() ||
      event.sender !== contents ||
      event.senderFrame !== contents.mainFrame ||
      event.senderFrame.url !== PAGE
    )
      throw new Error("Untrusted chat caller.");
  }
  function fromChatView(event: IpcMainInvokeEvent) {
    trusted(event);
    if (!target) throw new Error("Open a card or paired canvas to chat.");
    if (!targetAllowed(target)) {
      throw new Error(
        target.cardId === BOARD_CARD_ID
          ? "No T3 Code agent is paired with this canvas."
          : "Card chat is off in Settings.",
      );
    }
    return target;
  }
  function chatHandle(
    name: (typeof CHANNELS)[number],
    action: (target: ChatTarget, input: unknown) => unknown,
  ) {
    ipcMain.handle(`scope-chat:${name}`, async (event, input: unknown) => {
      const current = fromChatView(event);
      try {
        return await action(current, input);
      } catch (error) {
        throw new Error(error instanceof Error ? error.message : "Chat could not do that.");
      }
    });
  }
  ipcMain.handle("scope-chat:state", (event) => {
    trusted(event);
    chatReady = true;
    queueMicrotask(flushDraft);
    return chats.state(target);
  });
  ipcMain.handle("scope-chat:hide", async (event) => {
    trusted(event);
    const next = { ...((await store.canvasChatPanel()) ?? defaultChatPanel()), hidden: true };
    await store.saveCanvasChatPanel(next);
    if (!window.isDestroyed()) window.webContents.send("scope:canvas-chat-panel", next);
  });
  chatHandle("send", (current, input) => {
    return chats.send(current, decodeChatSend(input));
  });
  chatHandle("image", (current, input) => {
    return chats.readImage(current, decode(ChatImageRequest, input).id);
  });
  chatHandle("approve", (current, input) => {
    const { id, allow } = decode(ChatApprove, input);
    return chats.approve(current, id, allow);
  });
  chatHandle("stop", (current) => chats.stop(current));
  chatHandle("undo-turn", (current, input) =>
    chats.undoTurn(current, decode(ChatUndoTurn, input).turnId),
  );
  chatHandle("unpair", async (current, input) => {
    const parsed = decode(ChatUnpair, input);
    // Ignore stale sessionId clicks so double-clicking Unpair on a card cannot unpair the board chat underneath.
    if (parsed?.sessionId && chats.pairedSessionId(current) !== parsed.sessionId) return;
    await chats.unpair(current, {
      ...(parsed?.sessionId ? { sessionId: parsed.sessionId } : {}),
      notifyWebhook: true,
    });
  });

  async function chatCommand(command: ChatCommand): Promise<ChatReply> {
    if (command.action === "status") {
      return {
        type: "status",
        sessions: chats.pairedStatus({
          ...(command.tabId ? { tabId: command.tabId } : {}),
          ...(command.cardId ? { cardId: command.cardId } : {}),
        }),
      };
    }
    const targetRef: ChatTarget = { tabId: command.tabId, cardId: command.cardId };
    if (command.action === "pair") {
      if (command.cardId === BOARD_CARD_ID) {
        const ensured = await artifacts.canvases.ensureBoard(command.tabId);
        if (!ensured) throw new ScopeError(404, "Canvas tab not found.");
      } else {
        const live = await artifacts.canvases.hasLiveCard(command.tabId, command.cardId);
        if (!live) throw new ScopeError(404, "Target card or app not found.");
      }
      const session = await chats.pair({
        target: targetRef,
        label: command.label,
        ...(command.webhookUrl ? { webhookUrl: command.webhookUrl } : {}),
        ...(command.webhookSecret ? { webhookSecret: command.webhookSecret } : {}),
        ...(command.signatureHeader ? { signatureHeader: command.signatureHeader } : {}),
        ...(command.signaturePrefix !== undefined
          ? { signaturePrefix: command.signaturePrefix }
          : {}),
        ...(command.signatureEncoding ? { signatureEncoding: command.signatureEncoding } : {}),
        ...(command.threadId ? { threadId: command.threadId } : {}),
      });
      if (command.openChat !== false) {
        const currentPanel = (await store.canvasChatPanel()) ?? defaultChatPanel();
        if (currentPanel.hidden) {
          const next = { ...currentPanel, hidden: false };
          await store.saveCanvasChatPanel(next);
          if (!window.isDestroyed()) window.webContents.send("scope:canvas-chat-panel", next);
        }
      }
      return { type: "paired", session };
    }
    if (command.action === "post") {
      const { turnId } = await chats.postPaired({
        target: targetRef,
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
        text: command.text,
        ...(command.kind ? { kind: command.kind } : {}),
      });
      return {
        type: "posted",
        tabId: command.tabId,
        cardId: command.cardId,
        ...(turnId ? { turnId } : {}),
      };
    }
    if (command.action === "tool") {
      await chats.toolPaired({
        target: targetRef,
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
        toolId: command.toolId,
        name: command.name,
        ...(command.detail !== undefined ? { detail: command.detail } : {}),
        state: command.state,
        ...(command.error !== undefined ? { error: command.error } : {}),
      });
      return { type: "posted", tabId: command.tabId, cardId: command.cardId };
    }
    if (command.action === "finish") {
      const { turnId, state } = await chats.finishPaired({
        target: targetRef,
        ...(command.sessionId ? { sessionId: command.sessionId } : {}),
        ...(command.turnId ? { turnId: command.turnId } : {}),
        ...(command.state ? { state: command.state } : {}),
        ...(command.error !== undefined ? { error: command.error } : {}),
      });
      return { type: "finished", tabId: command.tabId, cardId: command.cardId, turnId, state };
    }
    if (command.action === "read-image") {
      const image = await chats.readImage(targetRef, command.imageId);
      if (!image) throw new ScopeError(404, "Chat image not found.");
      return {
        type: "image",
        id: command.imageId,
        mediaType: image.mediaType,
        base64: Buffer.from(image.bytes).toString("base64"),
      };
    }
    const unpaired = await chats.unpair(targetRef, {
      ...(command.sessionId ? { sessionId: command.sessionId } : {}),
      ...(command.reason ? { reason: command.reason } : {}),
      notifyWebhook: false,
    });
    return { type: "unpaired", tabId: command.tabId, cardId: command.cardId, unpaired };
  }

  return {
    chats,
    tools,
    chatCommand,
    ensureExternalTurn: (cardTarget: ChatTarget, preferredTurnId?: string) =>
      chats.ensureExternalTurn(cardTarget, preferredTurnId),
    resolveExternalTurn: (cardTarget: ChatTarget, preferredTurnId?: string) =>
      chats.resolveExternalTurn(cardTarget, preferredTurnId),
    recordExternalChanges: (cardTarget: ChatTarget, changes: readonly string[], turnId: string) =>
      chats.recordExternalChanges(cardTarget, changes, turnId),
    sweepLater,
    removed: (tabIds: readonly string[]) => chats.removed(tabIds),
    dispose() {
      for (const name of CHANNELS) ipcMain.removeHandler(`scope-chat:${name}`);
      window.webContents.removeListener("did-start-navigation", onNavigate);
      window.webContents.removeListener("render-process-gone", hide);
      chats.close();
      if (view && !view.webContents.isDestroyed()) view.webContents.close();
    },
  };
}

function sameTarget(a: ChatTarget | null, b: ChatTarget | null) {
  return a?.tabId === b?.tabId && a?.cardId === b?.cardId && a !== null && b !== null;
}
