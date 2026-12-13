import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import type { LibrarianView } from "@irudd-scope/protocol/librarian";
import type { MemoryStatus } from "@irudd-scope/protocol/memory";
import type { RetroConfiguration } from "@irudd-scope/protocol/retro";
import { useState } from "react";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import type { ScopeBridge } from "../../apps/desktop/src/bridge.ts";
import type {
  AgentToolStatus,
  UpdateStatus,
} from "../../apps/desktop/src/installation-contract.ts";
import type { ChatProgramModels } from "../../apps/desktop/src/plugins/canvas/chat/contract.ts";
import type { RemoteStatus } from "../../apps/desktop/src/remote-contract.ts";
import type { SettingsUpdate, SettingsView } from "../../apps/desktop/src/settings.ts";
import { Dialog } from "../../apps/desktop/src/renderer/components/ui/dialog.tsx";
import { Input } from "../../apps/desktop/src/renderer/components/ui/input.tsx";
import type { FloatingResizeEdge } from "../../apps/desktop/src/renderer/primitives/floating-window-react.tsx";
import { SettingsDialog } from "../../apps/desktop/src/renderer/settings-dialog.tsx";
import { SettingsSection } from "../../apps/desktop/src/renderer/settings-section.tsx";
import { SettingsViewPanel } from "../../apps/desktop/src/renderer/settings-view.tsx";

let approveConfirm = false;
const agent = createAgent({
  allow: (step) => !step.confirm || approveConfirm,
});

function pointerEvent(type: string, clientX = 0, clientY = 0): PointerEvent {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: type === "pointerup" ? 0 : 1,
    clientX,
    clientY,
  }) as PointerEvent;
  return Object.defineProperties(event, {
    pointerId: { configurable: true, value: 1 },
    pointerType: { configurable: true, value: "mouse" },
    isPrimary: { configurable: true, value: true },
    movementX: { configurable: true, value: 0 },
    movementY: { configurable: true, value: 0 },
  });
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
}

function mockBoxRect(el: HTMLElement) {
  el.getBoundingClientRect = () => {
    const left = Number.parseFloat(el.style.left) || 0;
    const top = Number.parseFloat(el.style.top) || 0;
    const width = Number.parseFloat(el.style.width) || 0;
    const height = Number.parseFloat(el.style.height) || 0;
    return {
      left,
      top,
      width,
      height,
      right: left + width,
      bottom: top + height,
      x: left,
      y: top,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

function readBox(el: HTMLElement) {
  return {
    left: Number.parseFloat(el.style.left),
    top: Number.parseFloat(el.style.top),
    width: Number.parseFloat(el.style.width),
    height: Number.parseFloat(el.style.height),
  };
}

function createFakeScope(options?: { platform?: string; initialSettings?: Partial<SettingsView> }) {
  let settings: SettingsView = {
    voiceGenerationEnabled: false,
    appModelsEnabled: false,
    appModelRoles: {
      fast: "google/gemini-2.5-flash",
      smart: "anthropic/claude-sonnet-4",
    },
    appModelsDailyCapUsd: 5,
    cardChatEnabled: false,
    cardChatProgram: null,
    hasApiKey: true,
    keyStorage: "windows",
    ...options?.initialSettings,
  };
  let retroConfig: RetroConfiguration = {
    version: 1,
    sources: [
      {
        id: "desktop-1",
        name: "This PC",
        sshAlias: null,
        location: { type: "desktop", hostname: "bench-pc" },
        included: true,
        runtimeRoots: { codex: null, claude: null },
        runtimes: ["codex", "claude"],
      },
    ],
    repositories: [{ repository: "owner/repo", included: true }],
    memory: { enabled: false, destinations: [] },
  };
  const remotes: RemoteStatus[] = [
    {
      id: "12345678-1234-1234-1234-123456789012",
      name: "Workstation",
      endpoint: "https://workstation.example.ts.net:8450",
      enabled: true,
      connection: "connected",
      message: "Connected. Publications arrive while Scope is open.",
    },
  ];
  const programs: ChatProgramModels[] = [
    {
      id: "claude",
      label: "Claude Code",
      installed: true,
      models: [
        {
          id: "claude-sonnet",
          label: "Sonnet",
          isDefault: true,
          efforts: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High" },
          ],
          defaultEffort: "medium",
          speeds: [
            { id: "standard", label: "Standard" },
            { id: "fast", label: "Fast" },
          ],
          defaultSpeed: "standard",
        },
        {
          id: "claude-opus",
          label: "Opus",
          isDefault: false,
          efforts: [{ id: "high", label: "High" }],
          defaultEffort: "high",
          speeds: [{ id: "standard", label: "Standard" }],
          defaultSpeed: "standard",
        },
      ],
    },
    {
      id: "codex",
      label: "Codex",
      installed: true,
      models: [
        {
          id: "gpt-5",
          label: "GPT-5",
          isDefault: true,
          efforts: [],
          speeds: [{ id: "standard", label: "Standard" }],
          defaultSpeed: "standard",
        },
      ],
    },
  ];
  const memory: MemoryStatus = {
    configuration: { enabled: false, repository: null },
    okfInstalled: true,
    machines: [],
    conflicts: [],
  };
  const librarian: LibrarianView = {
    version: 1,
    uiRevision: 1,
    view: "browse",
    query: "",
    directory: "",
    offset: 0,
    displayed: null,
    history: [],
    reminder: { enabled: true, dueAt: "2099-01-01T00:00:00.000Z" },
  };
  const updates: UpdateStatus = {
    phase: "idle",
    message: "Scope is up to date.",
    currentCommit: "1234567890abcdef",
  };
  const agentTools: AgentToolStatus = {
    available: true,
    cliInstalled: true,
    cliPath: "C:\\Users\\test\\bin\\irudd-scope",
    skillInstalled: true,
    busy: null,
    message: "",
  };

  const calls = {
    saveSettings: vi.fn(async (input: SettingsUpdate) => {
      settings = {
        ...settings,
        ...(input.voiceGenerationEnabled !== undefined
          ? { voiceGenerationEnabled: input.voiceGenerationEnabled }
          : {}),
        ...(input.appModelsEnabled !== undefined
          ? { appModelsEnabled: input.appModelsEnabled }
          : {}),
        ...(input.appModelRoles !== undefined ? { appModelRoles: input.appModelRoles } : {}),
        ...(input.appModelsDailyCapUsd !== undefined
          ? { appModelsDailyCapUsd: input.appModelsDailyCapUsd }
          : {}),
        ...(input.cardChatEnabled !== undefined ? { cardChatEnabled: input.cardChatEnabled } : {}),
        ...(input.cardChatProgram !== undefined ? { cardChatProgram: input.cardChatProgram } : {}),
        ...(input.apiKey ? { hasApiKey: true } : {}),
        ...(input.removeApiKey ? { hasApiKey: false } : {}),
      };
      return settings;
    }),
    saveRetroConfiguration: vi.fn(async (input: { configuration: RetroConfiguration }) => {
      retroConfig = { ...input.configuration, version: retroConfig.version + 1 };
      return retroConfig;
    }),
    removeRemote: vi.fn(async () => {}),
    setRemoteEnabled: vi.fn(async () => {}),
    pairRemote: vi.fn(async () => {}),
  };

  const scope: Partial<ScopeBridge> = {
    platform: options?.platform ?? "win32",
    settings: async () => ({ ...settings, hasApiKey: null }),
    providerSettings: async () => settings,
    saveSettings: calls.saveSettings,
    cardChatPrograms: async () => programs,
    remotes: async () => remotes,
    onRemotesChange: () => () => {},
    pairRemote: calls.pairRemote,
    setRemoteEnabled: calls.setRemoteEnabled,
    removeRemote: calls.removeRemote,
    retryRemoteUpdate: async () => {},
    retroConfiguration: async () => retroConfig,
    saveRetroConfiguration: calls.saveRetroConfiguration,
    retroCommand: async () => ({ type: "history", entries: [], next: null }),
    memory: async () => memory,
    onMemoryChange: () => () => {},
    setMemoryEnabled: async (enabled) => ({
      ...memory,
      configuration: { ...memory.configuration, enabled },
    }),
    setMemorySyncEnabled: async (syncEnabled) => ({
      ...memory,
      configuration: { ...memory.configuration, syncEnabled },
    }),
    chooseMemoryFolder: async () => memory,
    retryMemory: async () => memory,
    copyMemoryRequest: async () => {},
    librarianRead: async () => librarian,
    librarianHuman: async (command) => ({
      ...librarian,
      reminder: {
        ...librarian.reminder,
        enabled:
          command.action === "reminder" ? (command.enabled ?? librarian.reminder.enabled) : true,
      },
    }),
    onLibrarianChange: () => () => {},
    updates: async () => updates,
    onUpdatesChange: () => () => {},
    checkForUpdates: async () => {},
    cancelUpdate: async () => {},
    restartToUpdate: async () => {},
    agentTools: async () => agentTools,
    onAgentToolsChange: () => () => {},
    installCli: async () => agentTools,
    removeCli: async () => ({ ...agentTools, cliInstalled: false }),
    installSkill: async () => agentTools,
    removeSkill: async () => ({ ...agentTools, skillInstalled: false }),
    signingCertificate: async () => undefined,
    connectSigningCertificate: async () => {},
    disconnectSigningCertificate: async () => {},
    openKeychainAccess: async () => {},
  };

  window.scope = scope as ScopeBridge;
  return { calls, getSettings: () => settings };
}

afterEach(() => {
  approveConfirm = false;
  setViewport(1024, 768);
});

describe("SettingsDialog with FloatingWindow", () => {
  function DialogHarness({ initialOpen = true }: { initialOpen?: boolean }) {
    const [open, setOpen] = useState(initialOpen);
    return (
      <>
        <output data-testid="dialog-state">{open ? "open" : "closed"}</output>
        <Dialog open={open} onOpenChange={setOpen}>
          <SettingsDialog>
            <div className="settings-sections">Body</div>
          </SettingsDialog>
        </Dialog>
      </>
    );
  }

  test("positions with default viewport bounds, moves via titlebar and keyboard, and resets on Home", async () => {
    setViewport(1200, 900);
    render(<DialogHarness />);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    mockBoxRect(dialog);

    expect(readBox(dialog)).toEqual({ left: 90, top: 68, width: 1020, height: 765 });

    const titlebar = dialog.querySelector('[data-slot="floating-window-titlebar"]') as HTMLElement;
    expect(titlebar).toBeTruthy();
    act(() => {
      titlebar.dispatchEvent(pointerEvent("pointerdown", 200, 80));
      document.dispatchEvent(pointerEvent("pointermove", 240, 100));
    });
    await act(settle);
    expect(dialog.hasAttribute("data-dragging")).toBe(true);
    expect(readBox(dialog)).toMatchObject({ left: 130, top: 88 });
    act(() => {
      document.dispatchEvent(pointerEvent("pointerup", 240, 100));
    });
    await act(settle);
    expect(dialog.hasAttribute("data-dragging")).toBe(false);
    expect(readBox(dialog)).toMatchObject({ left: 130, top: 88 });

    const moveButton = screen.getByRole("button", { name: "Move Settings" });
    moveButton.focus();
    fireEvent.keyDown(moveButton, { key: "ArrowRight" });
    expect(readBox(dialog)).toMatchObject({ left: 140, top: 88 });
    fireEvent.keyDown(moveButton, { key: "ArrowDown", shiftKey: true });
    expect(readBox(dialog)).toMatchObject({ left: 140, top: 119 });

    fireEvent.keyDown(moveButton, { key: "Home" });
    expect(readBox(dialog)).toEqual({ left: 90, top: 68, width: 1020, height: 765 });
  });

  test("supports pointer resize on all 8 edges and keyboard resize on se handle", async () => {
    setViewport(1200, 900);
    render(<DialogHarness />);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    mockBoxRect(dialog);

    const seButton = screen.getByRole("button", { name: "Resize Settings" });
    seButton.focus();
    fireEvent.keyDown(seButton, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(seButton, { key: "ArrowLeft", shiftKey: true });
    fireEvent.keyDown(seButton, { key: "ArrowUp", shiftKey: true });
    fireEvent.keyDown(seButton, { key: "ArrowUp", shiftKey: true });
    const start = readBox(dialog);
    expect(start).toEqual({ left: 90, top: 68, width: 940, height: 685 });

    const edgeCases: {
      edge: FloatingResizeEdge;
      dx: number;
      dy: number;
      check: (before: ReturnType<typeof readBox>, after: ReturnType<typeof readBox>) => void;
    }[] = [
      {
        edge: "n",
        dx: 0,
        dy: -20,
        check: (b, a) => {
          expect(a.top).toBe(b.top - 20);
          expect(a.height).toBe(b.height + 20);
        },
      },
      {
        edge: "s",
        dx: 0,
        dy: 20,
        check: (b, a) => {
          expect(a.height).toBe(b.height + 20);
        },
      },
      {
        edge: "e",
        dx: 20,
        dy: 0,
        check: (b, a) => {
          expect(a.width).toBe(b.width + 20);
        },
      },
      {
        edge: "w",
        dx: -20,
        dy: 0,
        check: (b, a) => {
          expect(a.left).toBe(b.left - 20);
          expect(a.width).toBe(b.width + 20);
        },
      },
      {
        edge: "ne",
        dx: -15,
        dy: 15,
        check: (b, a) => {
          expect(a.width).toBe(b.width - 15);
          expect(a.top).toBe(b.top + 15);
          expect(a.height).toBe(b.height - 15);
        },
      },
      {
        edge: "nw",
        dx: 15,
        dy: 15,
        check: (b, a) => {
          expect(a.left).toBe(b.left + 15);
          expect(a.width).toBe(b.width - 15);
          expect(a.top).toBe(b.top + 15);
          expect(a.height).toBe(b.height - 15);
        },
      },
      {
        edge: "sw",
        dx: 15,
        dy: -15,
        check: (b, a) => {
          expect(a.left).toBe(b.left + 15);
          expect(a.width).toBe(b.width - 15);
          expect(a.height).toBe(b.height - 15);
        },
      },
      {
        edge: "se",
        dx: -15,
        dy: -15,
        check: (b, a) => {
          expect(a.width).toBe(b.width - 15);
          expect(a.height).toBe(b.height - 15);
        },
      },
    ];

    for (const entry of edgeCases) {
      const handle = dialog.querySelector(
        `.settings-dialog-resize[data-edge="${entry.edge}"]`,
      ) as HTMLElement;
      expect(handle, `missing handle for edge ${entry.edge}`).toBeTruthy();
      const before = readBox(dialog);
      act(() => {
        handle.dispatchEvent(pointerEvent("pointerdown", 300, 300));
        document.dispatchEvent(pointerEvent("pointermove", 300 + entry.dx, 300 + entry.dy));
        document.dispatchEvent(pointerEvent("pointerup", 300 + entry.dx, 300 + entry.dy));
      });
      await act(settle);
      entry.check(before, readBox(dialog));
    }

    const beforeKey = readBox(dialog);
    fireEvent.keyDown(seButton, { key: "ArrowRight" });
    fireEvent.keyDown(seButton, { key: "ArrowDown" });
    expect(readBox(dialog)).toMatchObject({
      width: beforeKey.width + 10,
      height: beforeKey.height + 10,
    });
  });

  test("Escape mid-drag cancels drag without closing the Dialog, and window resize refits", async () => {
    setViewport(1200, 900);
    render(<DialogHarness />);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    mockBoxRect(dialog);
    const before = readBox(dialog);

    const titlebar = dialog.querySelector('[data-slot="floating-window-titlebar"]') as HTMLElement;
    act(() => {
      titlebar.dispatchEvent(pointerEvent("pointerdown", 200, 80));
      document.dispatchEvent(pointerEvent("pointermove", 250, 120));
    });
    await act(settle);
    expect(dialog.hasAttribute("data-dragging")).toBe(true);

    act(() => {
      dialog.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await act(settle);

    expect(dialog.hasAttribute("data-dragging")).toBe(false);
    expect(screen.getByTestId("dialog-state").textContent).toBe("open");
    expect(readBox(dialog)).toEqual(before);

    setViewport(640, 500);
    act(() => {
      window.dispatchEvent(new Event("resize"));
    });
    const fitted = readBox(dialog);
    expect(fitted.left).toBeGreaterThanOrEqual(16);
    expect(fitted.top).toBeGreaterThanOrEqual(16);
    expect(fitted.left + fitted.width).toBeLessThanOrEqual(640 - 16);
    expect(fitted.top + fitted.height).toBeLessThanOrEqual(500 - 16);

    act(() => {
      dialog.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await act(settle);
    expect(screen.getByTestId("dialog-state").textContent).toBe("closed");
  });
});

describe("SettingsSection with Collapsible", () => {
  test("toggles via click and keyboard and preserves input while collapsed", async () => {
    createFakeScope();
    const user = userEvent.setup();

    function SectionHarness() {
      const [query, setQuery] = useState("");
      const [note, setNote] = useState("");
      return (
        <>
          <Input aria-label="Filter" value={query} onValueChange={setQuery} />
          <SettingsSection id="voice" query={query}>
            <Input aria-label="Draft note" value={note} onValueChange={setNote} />
          </SettingsSection>
        </>
      );
    }

    render(<SectionHarness />);
    const toggle = screen.getByRole("button", { name: "Voice generation" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const panelId = toggle.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    const panel = document.getElementById(panelId!)!;
    expect(panel.hidden).toBe(true);

    await user.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(panel.hidden).toBe(false);

    const draft = screen.getByLabelText<HTMLInputElement>("Draft note");
    await user.type(draft, "keep-me");
    toggle.focus();
    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(panel.hidden).toBe(true);
    await user.keyboard("{Enter}");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByLabelText<HTMLInputElement>("Draft note").value).toBe("keep-me");

    const filter = screen.getByLabelText("Filter");
    await user.type(filter, "nonexistent");
    expect(toggle.closest("section")?.hidden).toBe(true);
    await user.clear(filter);
    expect(toggle.closest("section")?.hidden).toBe(false);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("SettingsViewPanel agent readiness", () => {
  test("every rendered control has a non-empty label and agent.act operates controls", async () => {
    const fake = createFakeScope();
    const onSettingsChange = vi.fn();

    render(
      <Dialog open onOpenChange={() => {}}>
        <SettingsDialog>
          <SettingsViewPanel onSettingsChange={onSettingsChange} />
        </SettingsDialog>
      </Dialog>,
    );

    await waitFor(() => expect(onSettingsChange).toHaveBeenCalled());
    await act(settle);

    const checkAllNamed = () => {
      const entries = agent
        .snapshot()
        .filter(
          (entry) => !entry.offPage && entry.component !== "more" && entry.component !== "closed",
        );
      expect(entries.length).toBeGreaterThan(0);
      for (const entry of entries) {
        expect(entry.label, `${entry.component} ${entry.ref} has no label`).toBeTruthy();
      }
      return entries;
    };

    const initialEntries = checkAllNamed();
    const initialLabels = initialEntries.map((entry) => entry.label);
    expect(initialLabels).toContain("Search settings");
    expect(initialLabels).toContain("Card chat");
    expect(initialLabels).toContain("Voice generation");
    expect(initialLabels).toContain("App AI models");
    expect(initialLabels).toContain("OpenRouter");
    expect(initialLabels).toContain("Remotes");
    expect(initialLabels).toContain("Retrospectives");
    expect(initialLabels).toContain("Memory");
    expect(initialLabels).toContain("App updates");
    expect(initialLabels).toContain("Agent tools");

    const searchResult = await agent.act({
      steps: [{ ref: "Search settings", action: "setValue", args: ["card chat"] }],
    });
    expect(searchResult.ok, searchResult.error?.message).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("Search settings").value).toBe("card chat");

    // Use ref because the open collapsible and its inner switch share the "Card chat" label.
    const cardChatSwitch = agent
      .snapshot()
      .find(
        (entry) => !entry.offPage && entry.component === "switch" && entry.label === "Card chat",
      );
    expect(cardChatSwitch).toBeTruthy();
    const toggleCardChat = await agent.act({
      steps: [{ ref: cardChatSwitch!.ref, action: "setChecked", args: [true] }],
    });
    expect(toggleCardChat.ok, toggleCardChat.error?.message).toBe(true);
    await waitFor(() => expect(screen.getByLabelText("Program")).toBeTruthy());
    await act(settle);
    checkAllNamed();

    const selectResult = await agent.act({
      steps: [
        { ref: "Speed", action: "setValue", args: ["Fast"] },
        { ref: "Model", action: "setValue", args: ["Opus"] },
      ],
    });
    expect(selectResult.ok, selectResult.error?.message).toBe(true);
    expect(fake.calls.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        cardChatProgram: expect.objectContaining({ harness: "claude", model: "claude-opus" }),
      }),
    );

    const retroSearch = await agent.act({
      steps: [{ ref: "Search settings", action: "setValue", args: ["retrospectives"] }],
    });
    expect(retroSearch.ok, retroSearch.error?.message).toBe(true);
    await act(settle);
    checkAllNamed();

    const retroAct = await agent.act({
      steps: [
        { ref: "Memory suggestions", action: "setChecked", args: [true] },
        { ref: "Review owner/repo", action: "setValue", args: ["Exclude"] },
        { ref: "Save settings", action: "press" },
      ],
    });
    expect(retroAct.ok, retroAct.error?.message).toBe(true);
    expect(fake.calls.saveRetroConfiguration).toHaveBeenCalled();

    const openRouterSearch = await agent.act({
      steps: [{ ref: "Search settings", action: "setValue", args: ["openrouter"] }],
    });
    expect(openRouterSearch.ok, openRouterSearch.error?.message).toBe(true);
    await waitFor(() => expect(screen.getByRole("button", { name: "Remove key" })).toBeTruthy());
    await act(settle);
    checkAllNamed();

    const removeStep = { steps: [{ ref: "Remove key", action: "press" }] };
    approveConfirm = false;
    const refused = await agent.act(removeStep);
    expect(refused.ok).toBe(false);
    expect(fake.getSettings().hasApiKey).toBe(true);

    approveConfirm = true;
    const approved = await agent.act(removeStep);
    expect(approved.ok, approved.error?.message).toBe(true);
    expect(fake.getSettings().hasApiKey).toBe(false);

    const openRemotes = await agent.act({
      steps: [
        { ref: "Search settings", action: "setValue", args: [""] },
        { ref: "Remotes", action: "open" },
      ],
    });
    expect(openRemotes.ok, openRemotes.error?.message).toBe(true);
    await act(settle);
    checkAllNamed();

    const pairInput = await agent.act({
      steps: [{ ref: "Pairing URL", action: "setValue", args: ["irudd-scope://pair#abc"] }],
    });
    expect(pairInput.ok, pairInput.error?.message).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>("Pairing URL").value).toBe(
      "irudd-scope://pair#abc",
    );

    const removeRemoteStep = { steps: [{ ref: "Remove remote", action: "press" }] };
    approveConfirm = false;
    expect((await agent.act(removeRemoteStep)).ok).toBe(false);
    expect(fake.calls.removeRemote).not.toHaveBeenCalled();

    approveConfirm = true;
    const removedRemote = await agent.act(removeRemoteStep);
    expect(removedRemote.ok, removedRemote.error?.message).toBe(true);
    expect(fake.calls.removeRemote).toHaveBeenCalledWith("12345678-1234-1234-1234-123456789012");

    const memoryAct = await agent.act({
      steps: [
        { ref: "Memory", action: "open" },
        { ref: "Weekly dreaming reminder", action: "setChecked", args: [false] },
      ],
    });
    expect(memoryAct.ok, memoryAct.error?.message).toBe(true);
    checkAllNamed();
  });

  test("darwin renders Signing certificate controls cleanly with agent confirmation on disconnect", async () => {
    createFakeScope({ platform: "darwin" });
    window.scope.updates = async () => ({
      phase: "idle",
      message: "Scope is up to date.",
      currentCommit: "1234567890abcdef",
      currentSigningIdentity: "ABCD1234",
    });
    window.scope.signingCertificate = async () => ({
      name: "Scope Local Signing",
      fingerprint: "ABCD1234",
    });
    const disconnectSpy = vi.fn(async () => {});
    window.scope.disconnectSigningCertificate = disconnectSpy;

    render(
      <Dialog open onOpenChange={() => {}}>
        <SettingsDialog>
          <SettingsViewPanel onSettingsChange={() => {}} initialQuery="signing" />
        </SettingsDialog>
      </Dialog>,
    );

    await waitFor(() =>
      expect(screen.getByLabelText("Certificate name or fingerprint")).toBeTruthy(),
    );
    await act(settle);

    const entries = agent
      .snapshot()
      .filter(
        (entry) => !entry.offPage && entry.component !== "more" && entry.component !== "closed",
      );
    for (const entry of entries) {
      expect(entry.label, `${entry.component} ${entry.ref} has no label`).toBeTruthy();
    }

    const fillCert = await agent.act({
      steps: [{ ref: "Certificate name or fingerprint", action: "setValue", args: ["My Cert"] }],
    });
    expect(fillCert.ok, fillCert.error?.message).toBe(true);

    approveConfirm = false;
    expect(
      (await agent.act({ steps: [{ ref: "Disconnect certificate", action: "press" }] })).ok,
    ).toBe(false);
    expect(disconnectSpy).not.toHaveBeenCalled();

    approveConfirm = true;
    const disconnected = await agent.act({
      steps: [{ ref: "Disconnect certificate", action: "press" }],
    });
    expect(disconnected.ok, disconnected.error?.message).toBe(true);
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
  });

  test("opening SettingsDialog focuses the Search settings input instead of the move handle", async () => {
    createFakeScope();
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open Settings
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <SettingsDialog>
              <SettingsViewPanel onSettingsChange={() => {}} />
            </SettingsDialog>
          </Dialog>
        </>
      );
    }

    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Open Settings" }));
    const search = await screen.findByLabelText("Search settings");
    await waitFor(() => expect(document.activeElement).toBe(search));
  });

  test("App AI models section toggles enablement, validates OpenRouter model IDs, and saves roles and spend cap", async () => {
    const fake = createFakeScope();
    const user = userEvent.setup();

    render(<SettingsViewPanel onSettingsChange={() => {}} initialQuery="app ai models" />);

    const toggle = await screen.findByRole("switch", { name: "App AI models" });
    await user.click(toggle);
    expect(fake.calls.saveSettings).toHaveBeenCalledWith({ appModelsEnabled: true });

    const fastInput = screen.getByLabelText("Fast role (OpenRouter ID)");
    const smartInput = screen.getByLabelText("Smart role (OpenRouter ID)");
    const capInput = screen.getByLabelText("Global daily spend cap (USD)");
    const saveButton = screen.getByRole("button", { name: "Save app AI settings" });

    await user.clear(fastInput);
    await user.type(fastInput, "invalid-model");
    await user.click(saveButton);
    expect(await screen.findByText(/Fast model must be a valid OpenRouter model ID/)).toBeTruthy();

    await user.clear(fastInput);
    await user.type(fastInput, "openai/gpt-4o-mini");
    await user.clear(smartInput);
    await user.type(smartInput, "anthropic/claude-sonnet-4");
    await user.clear(capInput);
    await user.type(capInput, "2.5");
    await user.click(saveButton);

    await waitFor(() =>
      expect(fake.calls.saveSettings).toHaveBeenCalledWith({
        appModelRoles: {
          fast: "openai/gpt-4o-mini",
          smart: "anthropic/claude-sonnet-4",
        },
        appModelsDailyCapUsd: 2.5,
      }),
    );
  });
});
