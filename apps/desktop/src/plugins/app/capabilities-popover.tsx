import { useEffect, useState, type FormEvent } from "react";
import { Shield } from "lucide-react";
import { decode } from "@irudd-scope/protocol";
import { WorkspaceBoardRef } from "@irudd-scope/protocol/github-workspace";
import type { AppCapabilitiesSnapshot, AppCapabilityConfig } from "../../capabilities/contract.ts";
import {
  parseRepositorySlug,
  readAppGitHubWorkspaceConfig,
} from "../../capabilities/github-workspace/config.ts";
import {
  CAPABILITIES,
  CAPABILITY_MAP,
  findEnabledDependents,
  type CapabilityId,
} from "../../capabilities/registry.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "../../renderer/components/ui/popover.tsx";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "../../renderer/components/ui/segmented-control.tsx";
import { Switch } from "../../renderer/components/ui/switch.tsx";

type PendingDisable = {
  readonly capability: CapabilityId;
  readonly blockedBy: CapabilityId[];
  readonly message: string;
};

function enabledCapabilitiesSet(snapshot: AppCapabilitiesSnapshot | null): Set<CapabilityId> {
  const result = new Set<CapabilityId>();
  for (const def of CAPABILITIES) {
    const enabled = snapshot ? (snapshot.grants[def.id]?.enabled ?? def.defaultOn) : def.defaultOn;
    if (enabled) result.add(def.id);
  }
  return result;
}

function labelFor(id: CapabilityId): string {
  return CAPABILITY_MAP.get(id)?.label ?? id;
}

function GitHubWorkspaceConfigForm({
  config,
  disabled,
  onSave,
}: {
  config: Record<string, unknown>;
  disabled: boolean;
  onSave: (nextConfig: AppCapabilityConfig) => Promise<void>;
}) {
  const saved = readAppGitHubWorkspaceConfig(config);
  const savedRepoSlug = saved.repository
    ? `${saved.repository.owner}/${saved.repository.name}`
    : "";
  const savedBoardOwner = saved.board?.owner ?? "";
  const savedBoardType = saved.board?.ownerType ?? "organization";
  const savedBoardNumber = saved.board ? String(saved.board.number) : "";

  const [repoSlug, setRepoSlug] = useState(savedRepoSlug);
  const [boardOwner, setBoardOwner] = useState(savedBoardOwner);
  const [boardType, setBoardType] = useState<"organization" | "user">(savedBoardType);
  const [boardNumber, setBoardNumber] = useState(savedBoardNumber);
  const [error, setError] = useState("");

  useEffect(() => {
    setRepoSlug(savedRepoSlug);
    setBoardOwner(savedBoardOwner);
    setBoardType(savedBoardType);
    setBoardNumber(savedBoardNumber);
    setError("");
  }, [savedRepoSlug, savedBoardOwner, savedBoardType, savedBoardNumber]);

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError("");
    let repository;
    try {
      repository = parseRepositorySlug(repoSlug);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Enter repository as owner/name.");
      return;
    }

    const trimmedNumber = boardNumber.trim();
    const trimmedOwner = boardOwner.trim();
    let board: WorkspaceBoardRef | undefined;
    if (trimmedNumber || trimmedOwner) {
      if (!/^\d+$/.test(trimmedNumber) || Number(trimmedNumber) < 1) {
        setError("Enter a positive Project v2 board number.");
        return;
      }
      try {
        board = decode(WorkspaceBoardRef, {
          owner: trimmedOwner || repository.owner,
          ownerType: boardType,
          number: Number(trimmedNumber),
        });
      } catch {
        setError("Enter a valid Project v2 board owner and number.");
        return;
      }
    }

    await onSave(board ? { repository, board } : { repository });
  }

  return (
    <form
      className="app-capability-config"
      aria-label="GitHub workspace configuration"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <p className="app-capability-config-status">
        {saved.repository
          ? saved.board
            ? `Connected: ${saved.repository.owner}/${saved.repository.name} · Project #${saved.board.number}`
            : `Connected: ${saved.repository.owner}/${saved.repository.name}`
          : "Configure a repository to start syncing."}
      </p>
      <label className="app-capability-field">
        <span>Repository</span>
        <Input
          aria-label="GitHub repository"
          placeholder="owner/name"
          value={repoSlug}
          disabled={disabled}
          onChange={(event) => setRepoSlug(event.target.value)}
        />
      </label>
      <div className="app-capability-board-fields">
        <span className="app-capability-field-label">Project v2 board (optional)</span>
        <SegmentedControl
          variant="choice"
          aria-label="Project board owner type"
          value={boardType}
          onValueChange={(value) => {
            if (value === "organization" || value === "user") setBoardType(value);
          }}
        >
          <SegmentedControlItem value="organization" disabled={disabled}>
            Org
          </SegmentedControlItem>
          <SegmentedControlItem value="user" disabled={disabled}>
            User
          </SegmentedControlItem>
        </SegmentedControl>
        <div className="app-capability-board-row">
          <Input
            aria-label="Project board owner"
            placeholder="owner (default: repo)"
            value={boardOwner}
            disabled={disabled}
            onChange={(event) => setBoardOwner(event.target.value)}
          />
          <Input
            aria-label="Project board number"
            inputMode="numeric"
            placeholder="#"
            className="app-capability-board-number"
            value={boardNumber}
            disabled={disabled}
            onChange={(event) => setBoardNumber(event.target.value)}
          />
        </div>
      </div>
      {error && (
        <p className="app-capability-config-error" role="alert">
          {error}
        </p>
      )}
      <div className="app-capability-config-actions">
        <Button size="xs" variant="secondary" type="submit" disabled={disabled}>
          Save
        </Button>
        {saved.repository && (
          <Button
            size="xs"
            variant="ghost"
            type="button"
            disabled={disabled}
            onClick={() => void onSave({})}
          >
            Clear
          </Button>
        )}
      </div>
    </form>
  );
}

export function AppCapabilitiesPopover({
  tabId,
  snapshot,
  requested,
  open,
  onOpenChange,
  onSnapshot,
}: {
  tabId: string;
  snapshot: AppCapabilitiesSnapshot | null;
  requested: readonly CapabilityId[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSnapshot: (snapshot: AppCapabilitiesSnapshot) => void;
}) {
  const [busy, setBusy] = useState<CapabilityId | null>(null);
  const [notice, setNotice] = useState("");
  const [pendingDisable, setPendingDisable] = useState<PendingDisable | null>(null);

  const requestedSet = new Set(requested);
  const enabledSet = enabledCapabilitiesSet(snapshot);
  const pendingRequestedCount = requested.filter((id) => !enabledSet.has(id)).length;

  async function applyToggle(
    capability: CapabilityId,
    enabled: boolean,
    options: { cascade?: boolean; config?: AppCapabilityConfig } = {},
  ) {
    setBusy(capability);
    setNotice("");
    setPendingDisable(null);
    try {
      const result = await window.scope.setAppCapability({
        tabId,
        capability,
        enabled,
        ...(options.cascade ? { cascade: true } : {}),
        ...(options.config !== undefined ? { config: options.config } : {}),
      });
      if (!result.ok) {
        setPendingDisable({
          capability,
          blockedBy: result.blockedBy,
          message: result.error,
        });
        return;
      }
      onSnapshot(result.snapshot);
      if (result.autoEnabled.length > 0) {
        setNotice(
          `Also enabled ${result.autoEnabled.map(labelFor).join(", ")} (required by ${labelFor(capability)}).`,
        );
      } else if (result.disabled.length > 1) {
        setNotice(`Disabled ${result.disabled.map(labelFor).join(", ")}.`);
      } else if (capability === "github-workspace" && options.config !== undefined) {
        const saved = readAppGitHubWorkspaceConfig(
          result.snapshot.grants["github-workspace"].config,
        );
        setNotice(
          saved.repository
            ? `Saved ${saved.repository.owner}/${saved.repository.name}.`
            : "Cleared GitHub repository configuration.",
        );
      }
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not update capability.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) {
          setPendingDisable(null);
          setNotice("");
        }
        onOpenChange(next);
      }}
    >
      <PopoverTrigger
        render={
          <Button
            size="xs"
            variant="ghost"
            className="app-capabilities-trigger"
            aria-label="Capabilities"
            title="App capabilities"
          />
        }
      >
        <Shield aria-hidden="true" />
        <span>Capabilities</span>
        {pendingRequestedCount > 0 && (
          <span
            className="app-capabilities-badge"
            aria-label={`${pendingRequestedCount} requested`}
          >
            {pendingRequestedCount}
          </span>
        )}
      </PopoverTrigger>
      <PopoverContent
        align="end"
        className="app-capabilities-popover"
        aria-label="App capabilities"
      >
        <div className="app-capabilities-head">
          <PopoverTitle>Capabilities</PopoverTitle>
          <PopoverDescription>Control what this app can access.</PopoverDescription>
        </div>
        {notice && (
          <p className="app-capabilities-notice" role="status">
            {notice}
          </p>
        )}
        {pendingDisable && (
          <div className="app-capabilities-confirm" role="alert">
            <p>{pendingDisable.message}</p>
            <div className="app-capabilities-confirm-actions">
              <Button
                size="xs"
                variant="destructive"
                disabled={busy !== null}
                onClick={() =>
                  void applyToggle(pendingDisable.capability, false, { cascade: true })
                }
              >
                Disable all
              </Button>
              <Button
                size="xs"
                variant="ghost"
                disabled={busy !== null}
                onClick={() => setPendingDisable(null)}
              >
                Cancel
              </Button>
            </div>
          </div>
        )}
        <div className="app-capabilities-list" role="group" aria-label="App capability toggles">
          {CAPABILITIES.map((def) => {
            const enabled = enabledSet.has(def.id);
            const isRequested = requestedSet.has(def.id);
            const dependents = findEnabledDependents(def.id, enabledSet);
            return (
              <div
                key={def.id}
                className="app-capability-row"
                data-capability={def.id}
                data-requested={isRequested ? "true" : undefined}
              >
                <Switch
                  label={def.label}
                  checked={enabled}
                  disabled={busy !== null}
                  onCheckedChange={(next) => void applyToggle(def.id, next)}
                />
                <p className="app-capability-description">{def.description}</p>
                {(isRequested || def.requires.length > 0 || dependents.length > 0) && (
                  <div className="app-capability-meta">
                    {isRequested && (
                      <span className="app-capability-requested">Requested by app</span>
                    )}
                    {def.requires.length > 0 && (
                      <span className="app-capability-dep">
                        Requires: {def.requires.map(labelFor).join(", ")}
                      </span>
                    )}
                    {dependents.length > 0 && (
                      <span className="app-capability-dep">
                        Required by: {dependents.map(labelFor).join(", ")}
                      </span>
                    )}
                  </div>
                )}
                {def.id === "github-workspace" && enabled && (
                  <GitHubWorkspaceConfigForm
                    config={snapshot?.grants["github-workspace"].config ?? {}}
                    disabled={busy !== null}
                    onSave={(nextConfig) =>
                      applyToggle("github-workspace", true, { config: nextConfig })
                    }
                  />
                )}
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
