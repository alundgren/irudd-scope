import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Check, CircleAlert, PanelRightClose, Square, Wrench, X } from "lucide-react";
import { Button } from "../../../renderer/components/ui/button.tsx";
import { Textarea } from "../../../renderer/components/ui/textarea.tsx";
import { Working } from "../../../renderer/components/ui/working.tsx";
import { Markdown } from "../../../renderer/markdown.tsx";
import {
  MAX_MESSAGE,
  type ChatItem,
  type ChatState,
  type ScopeChatBridge,
} from "../../../card-chat/contract.ts";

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
        prefill={prefill}
        onConsumedPrefill={() => setPrefill(null)}
      />
    </div>
  );
}

/** Names what runs, chosen in Settings, and the plan once the program says. */
function ChatHeader({ state, run }: { state: ChatState; run: Run }) {
  return (
    <header className="chat-header">
      <h2>Chat</h2>
      {state.runs && (
        <span className="chat-runs" title={state.runs}>
          {state.runs}
        </span>
      )}
      {state.account && <span className="chat-account">{state.account}</span>}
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
  useLayoutEffect(() => {
    if (pinned.current && list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [state]);
  return (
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
          {state.harness
            ? "Ask about this card, or ask for changes to it."
            : `Scope can't find Claude Code or Codex on ${LOCAL_MACHINE}.`}
        </li>
      )}
      {state.items.map((item) => (
        <ChatEntry key={item.id} item={item} run={run} />
      ))}
    </ol>
  );
}

function ChatComposer({
  state,
  run,
  prefill,
  onConsumedPrefill,
}: {
  state: ChatState;
  run: Run;
  prefill: { text: string; nonce: number } | null;
  onConsumedPrefill: () => void;
}) {
  const [draft, setDraft] = useState("");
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
  const ready = Boolean(state.target && state.harness && !state.blocked);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    const text = draft.trim();
    if (!text || !state.harness || state.running) return;
    setDraft("");
    run(window.scopeChat.send({ text }));
  };
  return (
    <form className="chat-composer" onSubmit={submit}>
      <Textarea
        aria-label="Message"
        placeholder={ready ? "Message" : undefined}
        value={draft}
        disabled={!ready}
        maxLength={MAX_MESSAGE}
        onChange={(event) => setDraft(event.target.value)}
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
        <Button type="submit" variant="primary" disabled={!ready || !draft.trim()}>
          Send
        </Button>
      )}
    </form>
  );
}

function ChatEntry({ item, run }: { item: ChatItem; run: Run }) {
  switch (item.kind) {
    case "message":
      return item.role === "agent" ? (
        <li className="chat-message chat-message-agent">
          <Markdown text={item.text} className="chat-markdown" />
        </li>
      ) : (
        <li className="chat-message chat-message-person">{item.text}</li>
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
