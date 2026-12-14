import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState, type ComponentProps } from "react";
import { afterEach, describe, expect, test } from "vite-plus/test";
import type { ScopeBridge } from "../../apps/desktop/src/bridge.ts";
import { Dialog } from "../../apps/desktop/src/renderer/components/ui/dialog.tsx";
import { SettingsDialog } from "../../apps/desktop/src/renderer/settings-dialog.tsx";
import { SettingsViewPanel } from "../../apps/desktop/src/renderer/settings-view.tsx";
import { WorkspaceSearch } from "../../apps/desktop/src/workspace/search.tsx";
import {
  checkAutoFocusJsx,
  checkCssTokens,
  checkDisabledCss,
  checkInteractionCss,
  checkNativeTitleJsx,
} from "../../tools/design-state-checks.ts";
import {
  assertDialogFocusRoundTrip,
  assertDragReleaseCleanup,
  assertPointerKeyboardModality,
} from "./state-contracts.ts";

afterEach(() => {
  delete (window as { scope?: ScopeBridge }).scope;
});

function installMinimalScopeBridge() {
  const settings = {
    voiceGenerationEnabled: false,
    cardChatEnabled: false,
    cardChatProgram: null,
    hasApiKey: false,
    keyStorage: "windows" as const,
  };
  const noopUnsub = () => () => {};
  (window as { scope?: ScopeBridge }).scope = {
    platform: "win32",
    settings: async () => settings,
    saveSettings: async () => settings,
    cardChatModels: async () => [],
    remotes: async () => [],
    onRemotesChange: noopUnsub,
    retroConfiguration: async () => ({
      version: 1,
      sources: [],
      repositories: [],
      memory: { enabled: false, destinations: [] },
    }),
    onRetroChange: noopUnsub,
    memory: async () => ({
      configuration: { enabled: false, repository: null },
      okfInstalled: false,
      machines: [],
      conflicts: [],
    }),
    onMemoryChange: noopUnsub,
    updates: async () => ({
      phase: "idle",
      message: "Scope is up to date.",
      currentCommit: null,
      currentSigningIdentity: null,
    }),
    onUpdatesChange: noopUnsub,
    agentTools: async () => ({
      cliInstalled: false,
      cliPath: null,
      skillTargets: [],
    }),
    onAgentToolsChange: noopUnsub,
    librarianRead: async () => ({
      version: 1,
      uiRevision: 1,
      view: "browse",
      query: "",
      directory: "",
      offset: 0,
      displayed: null,
      history: [],
      reminder: { enabled: false, dueAt: "2099-01-01T00:00:00.000Z" },
    }),
    onLibrarianChange: noopUnsub,
  } as unknown as ScopeBridge;
}

describe("design-state-checks static rules", () => {
  test("flags transition: all and unguarded hardcoded durations or keyframes", () => {
    expect(checkInteractionCss("a.css", ".btn { transition: all 150ms ease; }")).toHaveLength(2);
    expect(
      checkInteractionCss("b.css", "@keyframes spin { to { transform: rotate(360deg); } }"),
    ).toHaveLength(1);
    expect(
      checkInteractionCss(
        "c.css",
        ".dot { transition: transform 130ms ease-out; } @media (prefers-reduced-motion: reduce) { .dot { transition: none; } }",
      ),
    ).toEqual([]);
    expect(
      checkInteractionCss("d.css", ".btn { transition: transform var(--fm-dur-mark) ease-out; }"),
    ).toEqual([]);
  });

  test("flags undefined --fm-* tokens in CSS and JSX autoFocus without data-autofocus", () => {
    const defined = new Set(["--fm-dur-mark"]);
    expect(
      checkCssTokens("style.css", ".a { transition: transform var(--fm-dur-quick); }", defined),
    ).toHaveLength(1);
    expect(
      checkCssTokens("style.css", ".a { transition: transform var(--fm-dur-mark); }", defined),
    ).toEqual([]);

    expect(checkAutoFocusJsx("view.tsx", "<Input type='search' autoFocus />")).toHaveLength(1);
    expect(
      checkAutoFocusJsx("view.tsx", '<Input type="search" autoFocus data-autofocus="" />'),
    ).toEqual([]);
  });
});

describe("design-state-checks disabled and hover text rules", () => {
  test("flags a disabled control that fades, and leaves enabled controls and sliders alone", () => {
    expect(checkDisabledCss("a.css", ".btn:disabled { opacity: 0.4; }")).toHaveLength(1);
    expect(
      checkDisabledCss("a.css", `.btn[aria-disabled="true"],\n.x { color: red; opacity: .5 }`),
    ).toHaveLength(1);
    expect(
      checkDisabledCss("a.css", ".btn:disabled { opacity: 1; border-style: dashed; }"),
    ).toEqual([]);
    expect(checkDisabledCss("a.css", ".btn:not(:disabled):hover { opacity: 0.8; }")).toEqual([]);
    expect(checkDisabledCss("a.css", `input[type="range"]:disabled { opacity: 0.6; }`)).toEqual([]);
  });

  test("flags browser hover text on a control, and leaves other titles alone", () => {
    expect(
      checkNativeTitleJsx("a.tsx", `<Button\n  onClick={() => go()}\n  title="Remove image"\n/>`),
    ).toEqual([expect.stringContaining("a.tsx:3: native title on <Button>")]);
    expect(checkNativeTitleJsx("a.tsx", "<button title={label}>x</button>")).toHaveLength(1);
    expect(checkNativeTitleJsx("a.tsx", "<h3 title={page.title}>{page.title}</h3>")).toEqual([]);
    expect(checkNativeTitleJsx("a.tsx", `<DropCaret at={drop} title={dragged} />`)).toEqual([]);
  });
});

describe("interaction-state jsdom contracts", () => {
  test("SettingsDialog focuses search input on open, restores trigger on Escape, and cleans up cancelled drags", async () => {
    installMinimalScopeBridge();
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = useState(false);
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
            Open Settings
          </button>
          <Dialog open={open} onOpenChange={setOpen}>
            <SettingsDialog finalFocus={triggerRef}>
              <SettingsViewPanel onSettingsChange={() => {}} />
            </SettingsDialog>
          </Dialog>
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open Settings" });
    await assertDialogFocusRoundTrip({
      user,
      trigger,
      dialogSelector: ".settings-dialog",
      expectedFocus: () => screen.getByLabelText("Search settings"),
      forbiddenFocusSelector: ".settings-dialog-move",
    });

    await user.click(trigger);
    const dialog = document.querySelector<HTMLElement>(".settings-dialog")!;
    const moveHandle = screen.getByRole("button", { name: "Move Settings" });
    await assertDragReleaseCleanup({ handle: moveHandle, surface: dialog });
  });

  test("WorkspaceSearch preserves focus round-trip and pointer/keyboard highlight modality", async () => {
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState("");
      const triggerRef = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button ref={triggerRef} type="button" onClick={() => setOpen(true)}>
            Open Search
          </button>
          <WorkspaceSearch
            open={open}
            onOpenChange={setOpen}
            query={query}
            setQuery={setQuery}
            artifacts={[]}
            onOpenArtifact={() => {}}
            actions={[
              {
                id: "prompts",
                title: "Prompts",
                keywords: "prompts",
                icon: (() => <svg aria-hidden="true" />) as unknown as ComponentProps<
                  typeof WorkspaceSearch
                >["actions"][number]["icon"],
                onSelect: () => {},
              },
            ]}
            onOpenSettings={() => {}}
            finalFocus={triggerRef}
          />
        </>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open Search" });
    await assertDialogFocusRoundTrip({
      user,
      trigger,
      dialogSelector: ".search-dialog",
      expectedFocus: () => screen.getByLabelText("Search artifacts"),
    });

    await user.click(trigger);
    const commandRoot = document.querySelector<HTMLElement>(".search-command")!;
    const input = screen.getByLabelText("Search artifacts");
    const promptsTile = screen.getByRole("option", { name: "Prompts" });
    await assertPointerKeyboardModality({
      user,
      commandRoot,
      input,
      pointerTarget: promptsTile,
    });
  });
});
