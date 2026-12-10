import { useEffect, useRef, useState, type RefObject } from "react";
import { File, Search, Settings, X, type LucideIcon } from "lucide-react";
import type { Artifact } from "@irudd-scope/protocol";
import { Button } from "../renderer/components/ui/button.tsx";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandGroupLabel,
  CommandInput,
  CommandItem,
  CommandList,
} from "../renderer/components/ui/command.tsx";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "../renderer/components/ui/dialog.tsx";
import { matchingSettings } from "../renderer/settings-section.tsx";

interface WorkspaceAction {
  id: string;
  title: string;
  keywords: string;
  icon: LucideIcon;
  onSelect: () => void;
  pressed?: boolean;
  shortcut?: string;
}

function ActionItem({ action, value }: { action: WorkspaceAction; value: string }) {
  const Icon = action.icon;
  return (
    <CommandItem
      value={value}
      label={action.title}
      className="fm-btn fm-btn--flush control-action"
      aria-checked={action.pressed}
      data-pressed={action.pressed ? "" : undefined}
      title={action.shortcut ? `${action.title} · ${action.shortcut}` : action.title}
    >
      <Icon aria-hidden="true" className="control-action-icon" />
      <span>{action.title}</span>
    </CommandItem>
  );
}

export function WorkspaceSearch({
  open,
  onOpenChange,
  query,
  setQuery,
  artifacts,
  onOpenArtifact,
  actions,
  currentTab,
  onOpenSettings,
  finalFocus,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  query: string;
  setQuery: (query: string) => void;
  artifacts: readonly Artifact[];
  onOpenArtifact: (id: string) => void;
  actions: readonly WorkspaceAction[];
  currentTab?: { title: string; actions: readonly WorkspaceAction[] };
  onOpenSettings: (filter?: string) => void;
  finalFocus: boolean | RefObject<HTMLElement | null>;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [highlightMode, setHighlightMode] = useState<"pointer" | "keyboard">("pointer");
  useEffect(() => {
    if (open) setHighlightMode("pointer");
  }, [open]);
  const needle = query.trim().toLowerCase();
  const matches = artifacts
    .filter(
      (artifact) =>
        needle &&
        `${artifact.title} ${artifact.kind} ${Object.values(artifact.source ?? {}).join(" ")}`
          .toLowerCase()
          .includes(needle),
    )
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const matchingActions = (entries: readonly WorkspaceAction[]) =>
    entries.filter((action) => `${action.title} ${action.keywords}`.toLowerCase().includes(needle));
  const controls = matchingActions(actions);
  const tabActions = matchingActions(currentTab?.actions ?? []);
  const settingMatches = needle ? matchingSettings(needle) : [];

  function runAction(value: string) {
    if (value.startsWith("action:")) {
      controls.find((entry) => `action:${entry.id}` === value)?.onSelect();
    } else if (value.startsWith("tab:")) {
      tabActions.find((entry) => `tab:${entry.id}` === value)?.onSelect();
    } else if (value.startsWith("setting:")) {
      onOpenSettings(query);
    } else if (value.startsWith("artifact:")) {
      onOpenArtifact(value.slice("artifact:".length));
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="search-dialog"
        initialFocus={() => input.current}
        finalFocus={finalFocus}
      >
        <Command
          className="search-command"
          data-highlight-mode={highlightMode}
          query={query}
          filter={false}
          autoHighlight={needle ? undefined : false}
          onPointerMove={() => {
            if (highlightMode !== "pointer") setHighlightMode("pointer");
          }}
          onKeyDownCapture={(event) => {
            if (
              event.key === "ArrowDown" ||
              event.key === "ArrowUp" ||
              event.key === "Home" ||
              event.key === "End"
            ) {
              if (highlightMode !== "keyboard") setHighlightMode("keyboard");
            }
          }}
          onQueryChange={(next, details) => {
            if (details.reason === "escape-key") {
              details.cancel();
              onOpenChange(false);
              return;
            }
            setQuery(next);
          }}
          onAction={runAction}
        >
          <div className="search-header">
            <DialogHeader>
              <DialogTitle>Search and controls</DialogTitle>
            </DialogHeader>
            <div className="workspace-search-field">
              <Search aria-hidden="true" />
              <CommandInput
                ref={input}
                aria-label="Search artifacts"
                placeholder="Search artifacts, actions, and settings…"
              />
              {query && (
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label="Clear search"
                  onClick={() => {
                    setQuery("");
                    input.current?.focus();
                  }}
                >
                  <X />
                </Button>
              )}
            </div>
          </div>
          <CommandList
            aria-label="Search results"
            className={`search-body${needle ? " searching" : ""}`}
          >
            {(controls.length > 0 || tabActions.length > 0) && (
              <div className="workspace-controls">
                {controls.length > 0 && (
                  <CommandGroup className="app-controls">
                    <CommandGroupLabel>Workspace</CommandGroupLabel>
                    <div className="control-grid">
                      {controls.map((action) => (
                        <ActionItem key={action.id} action={action} value={`action:${action.id}`} />
                      ))}
                    </div>
                  </CommandGroup>
                )}
                {currentTab && tabActions.length > 0 && (
                  <CommandGroup className="current-tab-controls">
                    <CommandGroupLabel>Current tab</CommandGroupLabel>
                    <p className="current-tab-title">{currentTab.title}</p>
                    <div className="control-grid">
                      {tabActions.map((action) => (
                        <ActionItem key={action.id} action={action} value={`tab:${action.id}`} />
                      ))}
                    </div>
                  </CommandGroup>
                )}
              </div>
            )}
            {settingMatches.length > 0 && (
              <CommandGroup className="search-section">
                <CommandGroupLabel>Settings</CommandGroupLabel>
                <div className="artifact-list">
                  {settingMatches.map((section) => (
                    <CommandItem
                      key={section.id}
                      value={`setting:${section.id}`}
                      label={section.title}
                      className="search-result-row"
                    >
                      <Settings aria-hidden="true" />
                      <span>{section.title}</span>
                      <small>Setting</small>
                    </CommandItem>
                  ))}
                </div>
              </CommandGroup>
            )}
            {matches.length > 0 && (
              <CommandGroup className="search-section">
                <CommandGroupLabel>Artifacts</CommandGroupLabel>
                <div className="artifact-list">
                  {matches.map((artifact) => (
                    <CommandItem
                      key={artifact.id}
                      value={`artifact:${artifact.id}`}
                      label={artifact.title}
                      className="search-result-row"
                    >
                      <File aria-hidden="true" />
                      <span>{artifact.title}</span>
                      <small>{artifact.kind}</small>
                    </CommandItem>
                  ))}
                </div>
              </CommandGroup>
            )}
          </CommandList>
          {needle &&
            controls.length === 0 &&
            tabActions.length === 0 &&
            settingMatches.length === 0 &&
            matches.length === 0 && (
              <CommandEmpty className="search-empty" role="status">
                No matches. Try another title, action, or setting.
              </CommandEmpty>
            )}
        </Command>
      </DialogContent>
    </Dialog>
  );
}
