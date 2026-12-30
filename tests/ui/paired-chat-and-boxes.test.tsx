import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { ChatPanel } from "../../apps/desktop/src/card-chat/panel.tsx";
import { resolveCanvasChatTarget } from "../../apps/desktop/src/card-chat/panel-state.ts";
import type { ChatState, ScopeChatBridge } from "../../apps/desktop/src/card-chat/contract.ts";
import { BOARD_CARD_ID } from "../../apps/desktop/src/canvas-records/contract.ts";
import {
  boxesCard,
  type BoxRecord,
  type BoxesContent,
  type ConnectorRecord,
  type SectionRecord,
} from "../../apps/desktop/src/plugins/canvas/cards/boxes/contract.ts";
import {
  describeBoxes,
  planBoxesEdit,
} from "../../apps/desktop/src/plugins/canvas/cards/boxes/tools.ts";
import { BoxesPicture } from "../../apps/desktop/src/plugins/canvas/cards/boxes/picture.tsx";
import { validateT3ThreadId, validateWebhookUrl } from "@irudd-scope/protocol/chat";
import {
  formatT3ThreadMessage,
  resolveT3CliPath,
} from "../../apps/desktop/src/card-chat/t3-cli.ts";
import { splitPrototypeHtmlFile } from "../../packages/cli/src/canvas.ts";

const TAB_ID = "11111111-1111-4111-8111-111111111111";
const CARD_ID = "card1234";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function applyOps(initial: BoxesContent, ops: ReturnType<typeof planBoxesEdit>["ops"]) {
  const content: Record<string, unknown> = { ...initial };
  let seq = 0;
  const refs = new Map<string, string>();
  const resolveId = (id: string) => {
    if (!id.startsWith("$")) return id;
    let mapped = refs.get(id);
    if (!mapped) {
      mapped = `id${String(++seq).padStart(6, "0")}`;
      refs.set(id, mapped);
    }
    return mapped;
  };
  const resolveValue = (value: unknown): unknown => {
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(resolveValue);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] =
        k === "id" && typeof v === "string" && v.startsWith("$") ? resolveId(v) : resolveValue(v);
    }
    return out;
  };
  for (const op of ops) {
    const id = resolveId(op.id);
    if (op.op === "put") {
      const value = resolveValue(op.value) as Record<string, unknown>;
      boxesCard.validate(value);
      content[id] = value;
    } else if (op.op === "set") {
      const next = { ...(content[id] as Record<string, unknown>) };
      for (const [k, v] of Object.entries(op.fields)) {
        if (v === null) delete next[k];
        else next[k] = resolveValue(v);
      }
      boxesCard.validate(next);
      content[id] = next;
    } else {
      delete content[id];
    }
  }
  return { content: content as BoxesContent, refs };
}

describe("high-fidelity Boxes and arrows model and tools", () => {
  test("creates sections, toned boxes, note captions, z-layering, and auto-separated parallel connectors", () => {
    const planned = planBoxesEdit({}, [
      {
        action: "add_section",
        ref: "t3",
        text: "T3 CODE",
        x: 0,
        y: 0,
        w: 440,
        h: 240,
        title: 0.08,
        tone: "blue",
      },
      {
        action: "add",
        ref: "main",
        text: "Main Agent\nCoding thread",
        x: 20,
        y: 60,
        w: 160,
        h: 120,
      },
      {
        action: "add",
        ref: "sub",
        text: "Subagent\nRepo + Scope CLI",
        tone: "blue",
        x: 240,
        y: 60,
        w: 180,
        h: 140,
      },
      {
        action: "add",
        ref: "hook",
        text: "Thread Webhook\nwakes / steers",
        tone: "brass",
        layer: "front",
        x: 260,
        y: 120,
        w: 140,
        h: 60,
      },
      {
        action: "add",
        ref: "footer",
        kind: "note",
        text: "No CLI polling · Wakes instantly on Send",
        x: 20,
        y: 260,
        w: 400,
        h: 40,
      },
      {
        action: "connect",
        ref: "spawn",
        from: "$main",
        to: "$sub",
        label: "1. Spawn",
      },
      {
        action: "connect",
        ref: "relay",
        from: "$sub",
        to: "$main",
        label: "Relay back",
        tone: "teal",
        dashed: true,
      },
    ]);

    expect(planned.warnings).toEqual([]);
    const { content, refs } = applyOps({}, planned.ops);
    const idOf = (ref: string) => refs.get(ref)!;
    const section = content[idOf("$t3")] as SectionRecord;
    expect(section.type).toBe("section");
    expect(section.tone).toBe("blue");
    expect(section.title).toBe(0.08);

    const sub = content[idOf("$sub")] as BoxRecord;
    const hook = content[idOf("$hook")] as BoxRecord;
    expect(sub.tone).toBe("blue");
    expect(hook.z > sub.z).toBe(true);

    const note = content[idOf("$footer")] as BoxRecord;
    expect(note.kind).toBe("note");

    // Both connectors between $main and $sub should be spread apart rather than stacked at 0.5.
    const spawn = content[idOf("$spawn")] as ConnectorRecord;
    const relay = content[idOf("$relay")] as ConnectorRecord;
    expect(spawn.from.ry).toBe(0.3);
    expect(spawn.to.ry).toBe(0.3);
    expect(relay.from.ry).toBe(0.7);
    expect(relay.to.ry).toBe(0.7);
    expect(relay.tone).toBe("teal");
    expect(relay.dashed).toBe(true);

    const described = describeBoxes(content);
    expect(described.sections).toHaveLength(1);
    expect(described.sections[0]).toMatchObject({ text: "T3 CODE", tone: "blue", title: 0.08 });
    expect(described.connectors).toHaveLength(2);
    expect(described.connectors.find((c) => c.label === "Relay back")).toMatchObject({
      tone: "teal",
      dashed: true,
      fromAnchor: { rx: 0, ry: 0.7 },
      toAnchor: { rx: 1, ry: 0.7 },
    });

    // Update connector anchors, arrows, and clear tone.
    const updated = planBoxesEdit(content, [
      {
        action: "update",
        id: idOf("$relay"),
        tone: null,
        dashed: false,
        arrowStart: true,
        arrowEnd: false,
        fromAnchor: { rx: 0, ry: 0.8 },
        toAnchor: { rx: 1, ry: 0.8 },
      },
      {
        action: "update",
        id: idOf("$t3"),
        title: 0.25,
        tone: "teal",
      },
    ]);
    const { content: next } = applyOps(content, updated.ops);
    const nextRelay = next[idOf("$relay")] as ConnectorRecord;
    expect(nextRelay.tone).toBeUndefined();
    expect(nextRelay.dashed).toBeUndefined();
    expect(nextRelay.arrowStart).toBe(true);
    expect(nextRelay.arrowEnd).toBe(false);
    expect(nextRelay.from.ry).toBe(0.8);
    expect((next[idOf("$t3")] as SectionRecord).tone).toBe("teal");
    expect((next[idOf("$t3")] as SectionRecord).title).toBe(0.25);

    // Render BoxesPicture and verify title/body hierarchy, tones, dashed attribute, and borderless note.
    const { container } = render(<BoxesPicture content={content} />);
    expect(container.querySelector('[data-tone="blue"]')).not.toBeNull();
    expect(container.querySelector('path.boxes-line[data-dashed="true"]')).not.toBeNull();
    expect(container.querySelector(".boxes-label-title")?.textContent).toBe("Main Agent");
    expect(container.querySelector(".boxes-label-body")?.textContent).toBe("Coding thread");
    expect(container.querySelector(".boxes-node-note .boxes-outline")).toBeNull();
  });

  test("a new connector never moves one that was placed on purpose", () => {
    const box = (ref: string, x: number) =>
      ({ action: "add", ref, text: ref, x, y: 0, w: 160, h: 80 }) as const;
    const place = (ref: string, from: [number, number], to: [number, number]) => ({
      action: "connect",
      ref,
      from: "$a",
      to: "$b",
      fromAnchor: { rx: from[0], ry: from[1] },
      toAnchor: { rx: to[0], ry: to[1] },
    });
    const slotsAfter = (...placed: ReturnType<typeof place>[]) => {
      const { ops } = planBoxesEdit({}, [
        box("a", 0),
        box("b", 400),
        ...placed,
        { action: "connect", ref: "added", from: "$b", to: "$a" },
      ]);
      const { content, refs } = applyOps({}, ops);
      return Object.fromEntries(
        [...placed.map(({ ref }) => ref), "added"].map((ref) => {
          const { from, to } = content[refs.get(`$${ref}`)!] as ConnectorRecord;
          return [
            ref,
            [
              [from.rx, from.ry],
              [to.rx, to.ry],
            ],
          ];
        }),
      );
    };

    expect(slotsAfter(place("low", [1, 0.9], [0, 0.9]))).toEqual({
      low: [
        [1, 0.9],
        [0, 0.9],
      ],
      added: [
        [0, 0.45],
        [1, 0.45],
      ],
    });
    // Two connectors already spread apart stay put, and the third takes the space between them.
    expect(slotsAfter(place("one", [1, 0.3], [0, 0.3]), place("two", [1, 0.7], [0, 0.7]))).toEqual({
      one: [
        [1, 0.3],
        [0, 0.3],
      ],
      two: [
        [1, 0.7],
        [0, 0.7],
      ],
      added: [
        [0, 0.5],
        [1, 0.5],
      ],
    });
    // A connector over the top does not touch the facing sides.
    expect(slotsAfter(place("over", [0.5, 0], [0.5, 0]))).toEqual({
      over: [
        [0.5, 0],
        [0.5, 0],
      ],
      added: [
        [0, 0.5],
        [1, 0.5],
      ],
    });
  });
});

describe("webhook URL and local T3 thread validation", () => {
  test("accepts https and loopback http, rejects non-loopback http and unsafe schemes", () => {
    expect(validateWebhookUrl("http://127.0.0.1:4123/webhooks/abc")).toBe(
      "http://127.0.0.1:4123/webhooks/abc",
    );
    expect(validateWebhookUrl("http://localhost:8080/hook")).toBe("http://localhost:8080/hook");
    expect(validateWebhookUrl("https://hooks.example.test/t3")).toBe(
      "https://hooks.example.test/t3",
    );
    expect(() => validateWebhookUrl("http://192.168.1.50:8080/hook")).toThrow(/loopback/i);
    expect(() => validateWebhookUrl("file:///etc/passwd")).toThrow(/https|loopback/i);
    expect(() => validateWebhookUrl("javascript:alert(1)")).toThrow(/https|loopback/i);
  });

  test("validates local T3 thread IDs, resolves T3 CLI path, and formats thread messages", () => {
    expect(
      validateT3ThreadId("thread:delegated-task:command%3Amcp%3A80df-1%3Adelegate-task%3Ademo-1"),
    ).toBe("thread:delegated-task:command%3Amcp%3A80df-1%3Adelegate-task%3Ademo-1");
    expect(() => validateT3ThreadId("-flag")).toThrow(/thread ID/i);
    expect(() => validateT3ThreadId("has space")).toThrow(/thread ID/i);
    expect(() => validateT3ThreadId("bad;cmd")).toThrow(/thread ID/i);

    expect(resolveT3CliPath({ T3CODE_HOME: "/custom/t3" }, "darwin", "/Users/dev")).toBe(
      "/custom/t3/bin/t3",
    );
    expect(resolveT3CliPath({}, "win32", "C:/Users/dev")).toContain("t3.cmd");

    const formatted = formatT3ThreadMessage({
      event: "message",
      sessionId: "t3-abc",
      tabId: TAB_ID,
      cardId: CARD_ID,
      turnId: "turn-1",
      text: "Move the webhook box right",
      images: [],
      sentAt: "2026-12-29T13:00:00Z",
    });
    expect(formatted).toContain("[Scope chat message]");
    expect(formatted).toContain("Move the webhook box right");
    expect(formatted).toContain(`--session t3-abc --turn-id turn-1`);

    const boardFormatted = formatT3ThreadMessage({
      event: "message",
      sessionId: "t3-board",
      tabId: TAB_ID,
      cardId: BOARD_CARD_ID,
      turnId: "turn-2",
      openCard: { cardId: CARD_ID, type: "boxes", title: "Auth\nFlow" },
      text: "Make the header blue",
      images: [],
      sentAt: "2026-12-29T13:01:00Z",
    });
    expect(boardFormatted).toContain(
      `openCard: ${JSON.stringify({ cardId: CARD_ID, type: "boxes", title: "Auth\nFlow" })}`,
    );
    expect(boardFormatted).toContain(`--turn-id turn-2`);
    expect(boardFormatted).toContain(`irudd-scope chat post ${TAB_ID} board`);

    const boardUnpaired = formatT3ThreadMessage({
      event: "unpaired",
      sessionId: "t3-board",
      tabId: TAB_ID,
      cardId: BOARD_CARD_ID,
      sentAt: "2026-12-29T13:02:00Z",
    });
    expect(boardUnpaired).toContain("unpaired this canvas");
  });
});

describe("resolveCanvasChatTarget", () => {
  test("resolves board-only pairing, Option B fallback into unpaired cards, and card override precedence", () => {
    const boardPair = { tabId: TAB_ID, cardId: BOARD_CARD_ID };
    const cardPair = { tabId: TAB_ID, cardId: CARD_ID };

    // Board view: never shows local chat, only shows board pairing.
    expect(
      resolveCanvasChatTarget({
        tabId: TAB_ID,
        openCardId: undefined,
        pairedTargets: [],
        localEnabled: true,
        editable: true,
        active: true,
      }),
    ).toBeNull();
    expect(
      resolveCanvasChatTarget({
        tabId: TAB_ID,
        openCardId: undefined,
        pairedTargets: [boardPair],
        localEnabled: false,
        editable: true,
        active: true,
      }),
    ).toEqual(boardPair);

    // Card open: card pairing > board pairing > local chat > none.
    expect(
      resolveCanvasChatTarget({
        tabId: TAB_ID,
        openCardId: CARD_ID,
        pairedTargets: [boardPair, cardPair],
        localEnabled: true,
        editable: true,
        active: true,
      }),
    ).toEqual(cardPair);
    expect(
      resolveCanvasChatTarget({
        tabId: TAB_ID,
        openCardId: CARD_ID,
        pairedTargets: [boardPair],
        localEnabled: true,
        editable: true,
        active: true,
      }),
    ).toEqual(boardPair);
    expect(
      resolveCanvasChatTarget({
        tabId: TAB_ID,
        openCardId: CARD_ID,
        pairedTargets: [],
        localEnabled: true,
        editable: true,
        active: true,
      }),
    ).toEqual(cardPair);
    expect(
      resolveCanvasChatTarget({
        tabId: TAB_ID,
        openCardId: CARD_ID,
        pairedTargets: [],
        localEnabled: false,
        editable: true,
        active: true,
      }),
    ).toBeNull();
    expect(
      resolveCanvasChatTarget({
        tabId: TAB_ID,
        openCardId: CARD_ID,
        pairedTargets: [boardPair],
        localEnabled: true,
        editable: false,
        active: true,
      }),
    ).toBeNull();
  });
});

describe("splitPrototypeHtmlFile", () => {
  test("extracts title, style blocks, inline scripts, and body markup while preserving JSON script blocks", () => {
    const split = splitPrototypeHtmlFile(`<!doctype html>
<html>
  <head>
    <title>Paired Mockup</title>
    <style>body { color: #f0e9d6; }</style>
  </head>
  <body>
    <main><h1>Hello</h1></main>
    <script type="application/json" id="seed">{"ok":true}</script>
    <script>console.log("hi");</script>
  </body>
</html>`);
    expect(split.title).toBe("Paired Mockup");
    expect(split.css).toBe("body { color: #f0e9d6; }");
    expect(split.js).toBe('console.log("hi");');
    expect(split.html).toContain("<main><h1>Hello</h1></main>");
    expect(split.html).toContain('type="application/json"');
    expect(split.html).not.toContain('console.log("hi")');
  });
});

describe("ChatPanel paired T3 Code UI", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("renders paired header, Unpair button, enables composer without local harness, and shows unpaired state", async () => {
    const user = userEvent.setup();
    const sendMock = vi.fn().mockResolvedValue(undefined);
    const unpairMock = vi.fn().mockResolvedValue(undefined);
    let onStateListener: ((state: ChatState) => void) | undefined;

    const initial: ChatState = {
      target: { tabId: TAB_ID, cardId: CARD_ID },
      harness: null,
      localEnabled: false,
      paired: { sessionId: "t3-abc", label: "Auth subagent", threadId: "thread-1" },
      runs: "T3 Code · Auth subagent",
      running: false,
      items: [],
    };
    const bridge: ScopeChatBridge = {
      state: vi.fn().mockResolvedValue(initial),
      send: sendMock,
      image: vi.fn().mockResolvedValue(null),
      approve: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      undoTurn: vi.fn().mockResolvedValue(undefined),
      unpair: unpairMock,
      hide: vi.fn().mockResolvedValue(undefined),
      onState: vi.fn((listener: (next: ChatState) => void) => {
        onStateListener = listener;
        return () => {
          onStateListener = undefined;
        };
      }),
      onDraft: vi.fn(() => () => {}),
    };
    Object.assign(window, { scopeChat: bridge });

    render(<ChatPanel />);
    await act(settle);

    expect(screen.getByText("T3 Code · Auth subagent")).toBeTruthy();
    const unpairBtn = screen.getByRole("button", { name: "Unpair T3 Code agent" });
    const textbox = screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement;
    expect(textbox.disabled).toBe(false);

    await user.type(textbox, "Add a session store box");
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect(sendMock).toHaveBeenCalledWith({ text: "Add a session store box" });

    await user.click(unpairBtn);
    expect(unpairMock).toHaveBeenCalledWith({ sessionId: "t3-abc" });

    await act(async () => {
      onStateListener?.({
        target: { tabId: TAB_ID, cardId: CARD_ID },
        harness: null,
        localEnabled: false,
        running: false,
        items: [],
      });
    });

    expect(screen.queryByRole("button", { name: "Unpair T3 Code agent" })).toBeNull();
    expect((screen.getByRole("textbox", { name: "Message" }) as HTMLTextAreaElement).disabled).toBe(
      true,
    );
    expect(screen.getByText("Pair a T3 Code agent or turn on Card chat in Settings.")).toBeTruthy();
  });

  test("renders whole-canvas board header, copy, and guards Unpair briefly across a session switch", async () => {
    const user = userEvent.setup();
    const unpairMock = vi.fn().mockResolvedValue(undefined);
    let onStateListener: ((state: ChatState) => void) | undefined;

    const cardState: ChatState = {
      target: { tabId: TAB_ID, cardId: CARD_ID },
      harness: null,
      localEnabled: false,
      paired: { sessionId: "t3-card", label: "Card specialist" },
      runs: "T3 Code · Card specialist",
      running: false,
      items: [],
    };
    const boardState: ChatState = {
      target: { tabId: TAB_ID, cardId: BOARD_CARD_ID },
      harness: null,
      localEnabled: false,
      paired: { sessionId: "t3-board", label: "Canvas coordinator" },
      runs: "T3 Code · Canvas · Coordinator",
      running: false,
      items: [],
    };
    const bridge: ScopeChatBridge = {
      state: vi.fn().mockResolvedValue(cardState),
      send: vi.fn().mockResolvedValue(undefined),
      image: vi.fn().mockResolvedValue(null),
      approve: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      undoTurn: vi.fn().mockResolvedValue(undefined),
      unpair: unpairMock,
      hide: vi.fn().mockResolvedValue(undefined),
      onState: vi.fn((listener: (next: ChatState) => void) => {
        onStateListener = listener;
        return () => {
          onStateListener = undefined;
        };
      }),
      onDraft: vi.fn(() => () => {}),
    };
    Object.assign(window, { scopeChat: bridge });

    render(<ChatPanel />);
    await act(settle);

    await user.click(screen.getByRole("button", { name: "Unpair T3 Code agent" }));
    expect(unpairMock).toHaveBeenCalledWith({ sessionId: "t3-card" });

    // Card unpairs and immediately reveals the canvas-wide board agent underneath.
    await act(async () => {
      onStateListener?.(boardState);
    });

    expect(screen.getByText("T3 Code · Canvas · Coordinator")).toBeTruthy();
    expect(screen.getByText("Ask about this canvas or its cards.")).toBeTruthy();
    const boardUnpairBtn = screen.getByRole("button", {
      name: "Unpair from this canvas",
    }) as HTMLButtonElement;
    // Button stays enabled without flashing a disabled outline, but ignores immediate double-clicks.
    expect(boardUnpairBtn.disabled).toBe(false);
    await user.click(boardUnpairBtn);
    expect(unpairMock).toHaveBeenCalledTimes(1);
    await new Promise<void>((resolve) => setTimeout(resolve, 400));
    await act(settle);
    await user.click(boardUnpairBtn);
    expect(unpairMock).toHaveBeenCalledTimes(2);
    expect(unpairMock).toHaveBeenLastCalledWith({ sessionId: "t3-board" });
  });
});
