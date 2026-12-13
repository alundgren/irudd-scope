import type { ReactNode } from "react";
import { MessageSquare, Redo2, RotateCw, Terminal, Undo2 } from "lucide-react";
import type { CanvasHistoryState } from "../../canvas-records/contract.ts";
import type { PrototypeParts } from "../../prototype/assemble.ts";
import type { PrototypeViewport } from "../../prototype/contract.ts";
import { ErrorIndicator, VIEWPORT_ITEMS } from "../../prototype/frame-controls.tsx";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "../../renderer/components/ui/segmented-control.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../renderer/components/ui/select.tsx";
import type { AppMode } from "./contract.ts";

function AppName({ name, onRename }: { name: string; onRename: (name: string) => void }) {
  return (
    <Input
      key={name}
      className="app-name"
      aria-label="App name"
      defaultValue={name}
      maxLength={160}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          event.preventDefault();
          event.currentTarget.value = name;
          event.currentTarget.blur();
        }
      }}
      onBlur={(event) => {
        const next = event.currentTarget.value.trim();
        if (next && next !== name) onRename(next);
        else event.currentTarget.value = name;
      }}
    />
  );
}

function HistoryControls({
  history,
  onStep,
}: {
  history: CanvasHistoryState | undefined;
  onStep: (direction: "undo" | "redo") => void;
}) {
  return (
    <div className="app-toolbar-group" role="group" aria-label="History">
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={history?.undoLabel ? `Undo ${history.undoLabel}` : "Undo"}
        title="Undo · Ctrl+Z"
        disabled={!history?.canUndo}
        onClick={() => onStep("undo")}
      >
        <Undo2 />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label={history?.redoLabel ? `Redo ${history.redoLabel}` : "Redo"}
        title="Redo · Ctrl+Shift+Z"
        disabled={!history?.canRedo}
        onClick={() => onStep("redo")}
      >
        <Redo2 />
      </Button>
    </div>
  );
}

function PreviewControls({
  parts,
  currentScreen,
  viewport,
  errors,
  onNavigate,
  onViewportChange,
  onReload,
  onClearErrors,
}: {
  parts: PrototypeParts;
  currentScreen: string | undefined;
  viewport: PrototypeViewport;
  errors: string[];
  onNavigate: (screen: string) => void;
  onViewportChange: (viewport: PrototypeViewport) => void;
  onReload: () => void;
  onClearErrors: () => void;
}) {
  return (
    <div className="app-toolbar-group" role="group" aria-label="Preview">
      {parts.screens.length > 1 && (
        <Select
          items={parts.screens.map((item) => ({
            value: item.name,
            label: item.title ?? item.name,
          }))}
          value={currentScreen ?? null}
          onValueChange={(next) => {
            if (next) onNavigate(next);
          }}
        >
          <SelectTrigger size="sm" aria-label="Screen" data-value={currentScreen ?? ""}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {parts.screens.map((item) => (
              <SelectItem key={item.name} value={item.name}>
                {item.title ?? item.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <Select
        items={VIEWPORT_ITEMS}
        value={viewport}
        onValueChange={(next) => {
          if (next) onViewportChange(next);
        }}
      >
        <SelectTrigger size="sm" aria-label="Viewport">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {VIEWPORT_ITEMS.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Reload app"
        title="Reload app"
        onClick={onReload}
      >
        <RotateCw />
      </Button>
      {errors.length > 0 && (
        <ErrorIndicator errors={errors} onClear={onClearErrors} label="App errors" />
      )}
    </div>
  );
}

/** Compact Edit-mode toolbar for a standalone app tab. */
export function AppToolbar({
  name,
  mode,
  parts,
  currentScreen,
  viewport,
  history,
  errors,
  chatEnabled,
  chatOpen,
  consoleOpen,
  capabilitiesControl,
  onRename,
  onModeChange,
  onStep,
  onNavigate,
  onViewportChange,
  onReload,
  onClearErrors,
  onConsoleOpenChange,
  onChatOpenChange,
}: {
  name: string;
  mode: AppMode;
  parts: PrototypeParts;
  currentScreen: string | undefined;
  viewport: PrototypeViewport;
  history: CanvasHistoryState | undefined;
  errors: string[];
  chatEnabled: boolean;
  chatOpen: boolean;
  consoleOpen: boolean;
  capabilitiesControl?: ReactNode;
  onRename: (name: string) => void;
  onModeChange: (mode: AppMode) => void;
  onStep: (direction: "undo" | "redo") => void;
  onNavigate: (screen: string) => void;
  onViewportChange: (viewport: PrototypeViewport) => void;
  onReload: () => void;
  onClearErrors: () => void;
  onConsoleOpenChange: (open: boolean) => void;
  onChatOpenChange: (open: boolean) => void;
}) {
  return (
    <header className="app-toolbar" role="toolbar" aria-label="App">
      <div className="app-toolbar-group">
        <AppName name={name} onRename={onRename} />
        <SegmentedControl
          aria-label="App mode"
          className="app-mode-switch"
          value={mode}
          onValueChange={(next) => {
            if (next) onModeChange(next);
          }}
        >
          <SegmentedControlItem value="use">Use</SegmentedControlItem>
          <SegmentedControlItem value="edit">Edit</SegmentedControlItem>
        </SegmentedControl>
      </div>
      <HistoryControls history={history} onStep={onStep} />
      <PreviewControls
        parts={parts}
        currentScreen={currentScreen}
        viewport={viewport}
        errors={errors}
        onNavigate={onNavigate}
        onViewportChange={onViewportChange}
        onReload={onReload}
        onClearErrors={onClearErrors}
      />
      <div className="app-toolbar-slots" data-slot="app-extensions">
        {capabilitiesControl}
        <Button
          size="xs"
          variant="ghost"
          className="app-console-trigger"
          aria-expanded={consoleOpen}
          title={consoleOpen ? "Close Console" : "Open Console"}
          onClick={() => onConsoleOpenChange(!consoleOpen)}
        >
          <Terminal aria-hidden="true" /> Console
        </Button>
      </div>
      {chatEnabled && (
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={chatOpen}
          aria-label={chatOpen ? "Hide chat" : "Show chat"}
          title={chatOpen ? "Hide chat" : "Show chat"}
          onClick={() => onChatOpenChange(!chatOpen)}
        >
          <MessageSquare aria-hidden="true" /> Chat
        </Button>
      )}
    </header>
  );
}
