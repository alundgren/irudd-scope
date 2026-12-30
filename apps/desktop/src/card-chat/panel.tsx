import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
} from "react";
import {
  Check,
  CircleAlert,
  ImagePlus,
  PanelRightClose,
  Square,
  Unlink,
  Wrench,
  X,
} from "lucide-react";
import { APP_CARD_ID, BOARD_CARD_ID } from "../canvas-records/contract.ts";
import { Button } from "../renderer/components/ui/button.tsx";
import { Textarea } from "../renderer/components/ui/textarea.tsx";
import { Working } from "../renderer/components/ui/working.tsx";
import { Markdown } from "../renderer/markdown.tsx";
import {
  CHAT_IMAGE_MEDIA_TYPES,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  MAX_MESSAGE,
  type ChatImageUpload,
  type ChatItem,
  type ChatState,
  type ScopeChatBridge,
} from "./contract.ts";
import {
  ChatImageLightbox,
  ComposerAttachmentStrip,
  extractClipboardImageFiles,
  MessageImages,
  preparePendingImages,
  useChatImages,
  type LightboxChatImage,
  type PendingChatImage,
} from "./panel-images.tsx";

declare global {
  interface Window {
    scopeChat: ScopeChatBridge;
  }
}

const TURN_LABELS = {
  done: "Turn finished",
  stopped: "Stopped",
  interrupted: "Interrupted when Scope quit",
  failed: "Turn failed",
} as const;

type Run = (action: Promise<unknown>) => void;

/** One card's chat: its messages, tool activity, approvals, and turn results. */
export function ChatPanel() {
  const [state, setState] = useState<ChatState>();
  const [error, setError] = useState<string>();
  const [prefill, setPrefill] = useState<{ text: string; nonce: number } | null>(null);
  useEffect(() => {
    const stopState = window.scopeChat.onState(setState);
    const stopDraft = window.scopeChat.onDraft((text) =>
      setPrefill((prev) => ({ text, nonce: (prev?.nonce ?? 0) + 1 })),
    );
    void window.scopeChat.state().then(setState, () => {});
    return () => {
      stopState();
      stopDraft();
    };
  }, []);
  const targetKey = state?.target ? `${state.target.tabId}/${state.target.cardId}` : "";
  useEffect(() => setError(undefined), [targetKey]);

  const run: Run = (action) => {
    setError(undefined);
    action.catch((reason: unknown) =>
      setError(reason instanceof Error ? reason.message.replace(/^.*Error: /, "") : String(reason)),
    );
  };
  if (!state) return <div className="chat-panel" aria-busy="true" />;
  const alert = state.blocked ?? error;
  return (
    <div className="chat-panel">
      <ChatHeader state={state} run={run} />
      {/* Sibling keys must differ, or a target change can leave an old list mounted. */}
      <ChatItems key={`items-${targetKey}`} state={state} run={run} />
      {alert && (
        <p className="chat-alert" role="alert">
          <CircleAlert aria-hidden /> {alert}
        </p>
      )}
      <ChatComposer
        key={`composer-${targetKey}`}
        state={state}
        run={run}
        onError={setError}
        prefill={prefill}
        onConsumedPrefill={() => setPrefill(null)}
      />
    </div>
  );
}

const UNPAIR_SWITCH_GUARD_MS = 350;

/** Names what runs, chosen in Settings, and the plan once the program says. */
function ChatHeader({ state, run }: { state: ChatState; run: Run }) {
  const sessionId = state.paired?.sessionId;
  const previousSessionRef = useRef<string | undefined>(sessionId);
  const unpairedSessionRef = useRef<string | undefined>(undefined);
  const guardUntilRef = useRef(0);

  if (previousSessionRef.current !== sessionId) {
    // Only guard when an unpair click just revealed another paired session in the same spot.
    if (
      previousSessionRef.current &&
      sessionId &&
      unpairedSessionRef.current === previousSessionRef.current
    ) {
      guardUntilRef.current = Date.now() + UNPAIR_SWITCH_GUARD_MS;
    } else {
      guardUntilRef.current = 0;
    }
    unpairedSessionRef.current = undefined;
    previousSessionRef.current = sessionId;
  }

  const unpairLabel =
    state.target?.cardId === BOARD_CARD_ID ? "Unpair from this canvas" : "Unpair T3 Code agent";

  return (
    <header className="chat-header">
      <h2>Chat</h2>
      {state.runs && (
        <span className="chat-runs" title={state.runs}>
          {state.runs}
        </span>
      )}
      {state.account && <span className="chat-account">{state.account}</span>}
      {state.paired && (
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={unpairLabel}
          title={unpairLabel}
          onClick={() => {
            if (Date.now() < guardUntilRef.current) return;
            const currentSessionId = state.paired!.sessionId;
            unpairedSessionRef.current = currentSessionId;
            run(window.scopeChat.unpair({ sessionId: currentSessionId }));
          }}
        >
          <Unlink />
        </Button>
      )}
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Hide chat"
        title="Hide chat"
        onClick={() => run(window.scopeChat.hide())}
      >
        <PanelRightClose />
      </Button>
    </header>
  );
}

const LOCAL_MACHINE = navigator.userAgent.includes("Mac")
  ? "This Mac"
  : navigator.userAgent.includes("Windows")
    ? "This PC"
    : "This computer";

/** The conversation, kept scrolled to the newest item unless the person scrolled up. */
function ChatItems({ state, run }: { state: ChatState; run: Run }) {
  const list = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);
  const { urls, failed } = useChatImages(state.items);
  const [lightbox, setLightbox] = useState<LightboxChatImage | null>(null);
  useLayoutEffect(() => {
    if (pinned.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [state]);
  const isBoard = state.target?.cardId === BOARD_CARD_ID;
  const emptyPrompt = isBoard
    ? "Ask about this canvas or its cards."
    : state.target?.cardId === APP_CARD_ID
      ? "Ask about this app, or ask for changes to it."
      : "Ask about this card, or ask for changes to it.";
  return (
    <>
      <ol
        ref={list}
        className="chat-items"
        aria-label="Chat messages"
        onScroll={(event) => {
          const element = event.currentTarget;
          pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
        }}
      >
        {state.items.length === 0 && (
          <li className="chat-empty">
            {state.paired || state.harness
              ? emptyPrompt
              : isBoard
                ? "Pair a T3 Code agent with this canvas."
                : state.localEnabled === false
                  ? "Pair a T3 Code agent or turn on Card chat in Settings."
                  : `Scope can't find Claude Code or Codex on ${LOCAL_MACHINE}.`}
          </li>
        )}
        {state.items.map((item) => (
          <ChatEntry
            key={item.id}
            item={item}
            run={run}
            imageUrls={urls}
            failedImages={failed}
            onOpenImage={setLightbox}
          />
        ))}
      </ol>
      <ChatImageLightbox image={lightbox} onClose={() => setLightbox(null)} />
    </>
  );
}

const IMAGE_ACCEPT = CHAT_IMAGE_MEDIA_TYPES.join(",");

function hasDraggedFiles(data: DataTransfer | null): boolean {
  if (!data) return false;
  if (data.types && Array.from(data.types).includes("Files")) return true;
  return Boolean(data.files && data.files.length > 0);
}

function ChatComposer({
  state,
  run,
  onError,
  prefill,
  onConsumedPrefill,
}: {
  state: ChatState;
  run: Run;
  onError: (message: string | undefined) => void;
  prefill: { text: string; nonce: number } | null;
  onConsumedPrefill: () => void;
}) {
  const [draft, setDraft] = useState("");
  const [pendingImages, setPendingImages] = useState<PendingChatImage[]>([]);
  const [dragging, setDragging] = useState(false);
  const [sending, setSending] = useState(false);
  const pendingRef = useRef<PendingChatImage[]>([]);
  const urlsRef = useRef<Set<string>>(new Set());
  const mountedRef = useRef(true);
  const attachQueueRef = useRef<Promise<void>>(Promise.resolve());
  const nextImageKeyRef = useRef(0);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  pendingRef.current = pendingImages;

  useEffect(() => {
    mountedRef.current = true;
    const urls = urlsRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of urls) URL.revokeObjectURL(url);
      urls.clear();
    };
  }, []);

  useEffect(() => {
    if (!prefill) return;
    setDraft((current) => {
      const incoming = prefill.text.trim();
      if (!incoming) return current;
      const existing = current.trim();
      if (!existing) {
        return prefill.text.length > MAX_MESSAGE
          ? `${prefill.text.slice(0, MAX_MESSAGE - 1)}…`
          : prefill.text;
      }
      if (existing === incoming || current.includes(incoming)) {
        return current;
      }
      const combined = `${current.trimEnd()}\n\n${prefill.text}`;
      return combined.length > MAX_MESSAGE ? `${combined.slice(0, MAX_MESSAGE - 1)}…` : combined;
    });
    onConsumedPrefill();
  }, [prefill, onConsumedPrefill]);

  const ready = Boolean(state.target && (state.paired || state.harness) && !state.blocked);

  const attachFiles = (files: readonly File[]) => {
    if (!ready || files.length === 0) return;
    attachQueueRef.current = attachQueueRef.current
      .then(async () => {
        if (!mountedRef.current) return;
        const { additions, error } = await preparePendingImages(
          files,
          pendingRef.current,
          () => `pending-${++nextImageKeyRef.current}`,
          () => mountedRef.current,
        );
        if (!mountedRef.current) {
          for (const item of additions) URL.revokeObjectURL(item.previewUrl);
          return;
        }
        if (additions.length > 0) {
          for (const item of additions) urlsRef.current.add(item.previewUrl);
          const next = [...pendingRef.current, ...additions];
          pendingRef.current = next;
          setPendingImages(next);
        }
        onError(error);
      })
      .catch(() => {});
  };

  const removePending = (key: string) => {
    const current = pendingRef.current;
    const target = current.find((entry) => entry.key === key);
    if (target) {
      URL.revokeObjectURL(target.previewUrl);
      urlsRef.current.delete(target.previewUrl);
    }
    const next = current.filter((entry) => entry.key !== key);
    pendingRef.current = next;
    setPendingImages(next);
    onError(undefined);
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    // Rich copies (e.g. spreadsheet cells or formatted documents) often include both text/plain
    // and a bitmap preview on the clipboard; let normal text paste win when plain text is present.
    if (event.clipboardData?.getData?.("text/plain")) return;
    const files = extractClipboardImageFiles(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    attachFiles(files);
  };

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = "";
    if (files.length > 0) attachFiles(files);
  };

  const handleDragEnter = (event: DragEvent<HTMLFormElement>) => {
    if (!ready || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const handleDragOver = (event: DragEvent<HTMLFormElement>) => {
    if (!ready || !hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  };

  const handleDragLeave = (event: DragEvent<HTMLFormElement>) => {
    if (!dragging) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    if (!hasDraggedFiles(event.dataTransfer)) return;
    event.preventDefault();
    dragDepthRef.current = 0;
    setDragging(false);
    if (!ready) return;
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) attachFiles(files);
  };

  const canSend = Boolean(
    ready && !state.running && !sending && (draft.trim().length > 0 || pendingImages.length > 0),
  );

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const rawDraft = draft;
    const text = draft.trim();
    const queued = pendingRef.current;
    if (
      (!text && queued.length === 0) ||
      (!state.paired && !state.harness) ||
      state.running ||
      sending
    )
      return;
    const images: ChatImageUpload[] = queued.map(({ mediaType, bytes, name }) => ({
      mediaType,
      bytes,
      ...(name ? { name } : {}),
    }));
    // Clear the composer right away so the person isn't blocked while a harness boots, but keep
    // preview object URLs alive until send settles so a failed send can restore them cleanly.
    pendingRef.current = [];
    setPendingImages([]);
    setDraft("");
    setSending(true);
    const sendPromise = window.scopeChat
      .send(images.length > 0 ? { text, images } : { text })
      .then(
        () => {
          for (const item of queued) {
            URL.revokeObjectURL(item.previewUrl);
            urlsRef.current.delete(item.previewUrl);
          }
        },
        (reason) => {
          if (mountedRef.current) {
            setDraft((current) => current || rawDraft);
            if (queued.length > 0) {
              const restored = [...queued, ...pendingRef.current];
              pendingRef.current = restored;
              setPendingImages(restored);
            }
          }
          throw reason;
        },
      )
      .finally(() => {
        if (mountedRef.current) setSending(false);
      });
    run(sendPromise);
  };

  return (
    <form
      className="chat-composer"
      data-dragging={dragging ? "true" : undefined}
      onSubmit={submit}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept={IMAGE_ACCEPT}
        multiple
        hidden
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFileChange}
      />
      <ComposerAttachmentStrip images={pendingImages} disabled={!ready} onRemove={removePending} />
      <div className="chat-composer-row">
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label="Attach image"
          title="Attach image"
          disabled={!ready || pendingImages.length >= MAX_CHAT_IMAGES_PER_MESSAGE}
          onClick={() => fileInputRef.current?.click()}
        >
          <ImagePlus aria-hidden />
        </Button>
        <Textarea
          aria-label="Message"
          placeholder={ready ? "Message" : undefined}
          value={draft}
          disabled={!ready}
          maxLength={MAX_MESSAGE}
          onChange={(event) => setDraft(event.target.value)}
          onPaste={handlePaste}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing)
              submit(event);
          }}
        />
        {state.running ? (
          <Button type="button" variant="secondary" onClick={() => run(window.scopeChat.stop())}>
            <Square /> Stop
          </Button>
        ) : (
          <Button type="submit" variant="primary" disabled={!canSend}>
            Send
          </Button>
        )}
      </div>
    </form>
  );
}

function ChatEntry({
  item,
  run,
  imageUrls,
  failedImages,
  onOpenImage,
}: {
  item: ChatItem;
  run: Run;
  imageUrls: Record<string, string>;
  failedImages: Record<string, true>;
  onOpenImage: (image: LightboxChatImage) => void;
}) {
  switch (item.kind) {
    case "message":
      return item.role === "agent" ? (
        <li className="chat-message chat-message-agent">
          <Markdown text={item.text} className="chat-markdown" />
        </li>
      ) : (
        <li className="chat-message chat-message-person">
          {item.images && item.images.length > 0 && (
            <MessageImages
              images={item.images}
              urls={imageUrls}
              failed={failedImages}
              onOpen={onOpenImage}
            />
          )}
          {item.text && <span className="chat-message-text">{item.text}</span>}
        </li>
      );
    case "tool":
      return <ToolEntry item={item} />;
    case "approval":
      return <ApprovalCard item={item} run={run} />;
    case "turn":
      return <TurnCard item={item} run={run} />;
    case "notice":
      return <li className="chat-notice">{item.text}</li>;
  }
}

function ToolEntry({ item }: { item: Extract<ChatItem, { kind: "tool" }> }) {
  return (
    <li className="chat-tool" data-state={item.state}>
      {item.state === "running" ? (
        <Working label="Running" />
      ) : item.state === "done" ? (
        <Wrench aria-label="Done" />
      ) : (
        <X aria-label="Failed" />
      )}
      <span className="chat-tool-name">{item.name}</span>
      {item.detail && <span className="chat-tool-detail">{item.detail}</span>}
      {item.error && <p className="chat-tool-error">{item.error}</p>}
    </li>
  );
}

function ApprovalCard({ item, run }: { item: Extract<ChatItem, { kind: "approval" }>; run: Run }) {
  const answer = (allow: boolean) => run(window.scopeChat.approve({ id: item.id, allow }));
  return (
    <li className="chat-card" aria-label={item.title}>
      <strong>{item.title}</strong>
      <pre className="chat-detail">{item.detail}</pre>
      {item.state === "pending" ? (
        <div className="chat-actions">
          <Button size="sm" onClick={() => answer(true)}>
            Allow
          </Button>
          <Button size="sm" variant="secondary" onClick={() => answer(false)}>
            Deny
          </Button>
        </div>
      ) : (
        <span className="chat-muted">{item.state === "allowed" ? "Allowed" : "Denied"}</span>
      )}
    </li>
  );
}

function TurnCard({ item, run }: { item: Extract<ChatItem, { kind: "turn" }>; run: Run }) {
  const label = TURN_LABELS[item.state];
  return (
    <li className="chat-card chat-turn" data-state={item.state} aria-label={label}>
      <span className="chat-turn-title">
        {item.state === "done" ? <Check aria-hidden /> : <CircleAlert aria-hidden />}
        {label}
      </span>
      {item.error && <span className="chat-muted">{item.error}</span>}
      {item.changes.length > 0 &&
        (item.undone ? (
          <span className="chat-muted">Undone</span>
        ) : (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => run(window.scopeChat.undoTurn({ turnId: item.id }))}
          >
            Undo turn
          </Button>
        ))}
    </li>
  );
}
