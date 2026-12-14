import { useContext, useState, type FormEvent } from "react";
import { Shield } from "lucide-react";
import { decode } from "@irudd-scope/protocol";
import { WorkspaceBoardRef } from "@irudd-scope/protocol/github-workspace";
import {
  DEFAULT_APP_DAILY_CAP_USD,
  DEFAULT_RUN_CAP_USD,
  formatUsd,
  parseAppAiCapabilityConfig,
  readAppAiCapabilityConfig,
} from "../../capabilities/ai/config.ts";
import type { AppCapabilitiesSnapshot, AppCapabilityConfig } from "../../capabilities/contract.ts";
import {
  parseAllowedDomainsText,
  parseExternalLinksConfig,
  readExternalLinksConfig,
  type ExternalLinkPolicy,
} from "../../capabilities/external-links-config.ts";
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
import { SettingsContext } from "../../renderer/settings-context.tsx";
import { appIpc } from "./ipc-client.ts";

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

function ExternalLinksConfigForm({
  config,
  disabled,
  onSave,
}: {
  config: Record<string, unknown>;
  disabled: boolean;
  onSave: (nextConfig: AppCapabilityConfig) => Promise<void>;
}) {
  const saved = readExternalLinksConfig(config);
  const savedDomainsText = saved.allowedDomains.join(", ");
  const hasCustom = saved.policy !== "agent-confirm" || saved.allowedDomains.length > 0;

  const [policy, setPolicy] = useState<ExternalLinkPolicy>(saved.policy);
  const [domainsText, setDomainsText] = useState(savedDomainsText);
  const [error, setError] = useState("");

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      const allowedDomains = parseAllowedDomainsText(domainsText);
      const normalized = parseExternalLinksConfig({
        policy,
        ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
      });
      await onSave(normalized as AppCapabilityConfig);
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : "Invalid external links configuration.",
      );
    }
  }

  return (
    <form
      className="app-capability-config"
      aria-label="External links configuration"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <p className="app-capability-config-status">
        {saved.policy === "always-confirm"
          ? "Always prompt before opening any link."
          : saved.allowedDomains.length > 0
            ? `Prompt during agent/AI runs · ${saved.allowedDomains.length} allowed ${saved.allowedDomains.length === 1 ? "domain" : "domains"} (others always prompt).`
            : "Prompt during agent/AI runs · human clicks open immediately."}
      </p>
      <div className="app-capability-board-fields">
        <span className="app-capability-field-label">Confirmation policy</span>
        <SegmentedControl
          variant="choice"
          aria-label="External link prompt policy"
          value={policy}
          onValueChange={(value) => {
            if (value === "agent-confirm" || value === "always-confirm") {
              setPolicy(value);
            }
          }}
        >
          <SegmentedControlItem value="agent-confirm" disabled={disabled}>
            During agent/AI
          </SegmentedControlItem>
          <SegmentedControlItem value="always-confirm" disabled={disabled}>
            Always prompt
          </SegmentedControlItem>
        </SegmentedControl>
      </div>
      <label className="app-capability-field">
        <span>Allowed domains (optional)</span>
        <Input
          aria-label="Allowed domains"
          placeholder="github.com, docs.python.org"
          value={domainsText}
          disabled={disabled}
          onChange={(event) => setDomainsText(event.target.value)}
        />
      </label>
      <p className="app-capability-config-hint">
        Matches exact domains and subdomains. Any link outside this list always prompts.
      </p>
      {error && (
        <p className="app-capability-config-error" role="alert">
          {error}
        </p>
      )}
      <div className="app-capability-config-actions">
        <Button size="xs" variant="secondary" type="submit" disabled={disabled}>
          Save
        </Button>
        {hasCustom && (
          <Button
            size="xs"
            variant="ghost"
            type="button"
            disabled={disabled}
            onClick={() => void onSave({})}
          >
            Reset defaults
          </Button>
        )}
      </div>
    </form>
  );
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

function AiCapabilityConfigForm({
  config,
  disabled,
  onSave,
}: {
  config: Record<string, unknown>;
  disabled: boolean;
  onSave: (nextConfig: AppCapabilityConfig) => Promise<void>;
}) {
  const settingsContext = useContext(SettingsContext);
  const globalSettings = settingsContext?.settings;
  const saved = readAppAiCapabilityConfig(config);
  const savedRunCap = saved.runCapUsd !== undefined ? String(saved.runCapUsd) : "";
  const savedDailyCap = saved.dailyCapUsd !== undefined ? String(saved.dailyCapUsd) : "";
  const savedFast = saved.roleOverrides?.fast ?? "";
  const savedSmart = saved.roleOverrides?.smart ?? "";
  const hasCustom =
    saved.runCapUsd !== undefined ||
    saved.dailyCapUsd !== undefined ||
    Boolean(saved.roleOverrides?.fast) ||
    Boolean(saved.roleOverrides?.smart);

  const [runCap, setRunCap] = useState(savedRunCap);
  const [dailyCap, setDailyCap] = useState(savedDailyCap);
  const [fastOverride, setFastOverride] = useState(savedFast);
  const [smartOverride, setSmartOverride] = useState(savedSmart);
  const [error, setError] = useState("");

  async function handleSubmit(event: FormEvent) {
    event.preventDefault();
    setError("");
    const candidate: Record<string, unknown> = {};
    const trimmedRun = runCap.trim();
    if (trimmedRun) {
      const value = Number(trimmedRun);
      if (!Number.isFinite(value)) {
        setError("Per-run spend cap must be a dollar amount.");
        return;
      }
      candidate.runCapUsd = value;
    }
    const trimmedDaily = dailyCap.trim();
    if (trimmedDaily) {
      const value = Number(trimmedDaily);
      if (!Number.isFinite(value)) {
        setError("Per-app daily spend cap must be a dollar amount.");
        return;
      }
      candidate.dailyCapUsd = value;
    }
    const trimmedFast = fastOverride.trim();
    const trimmedSmart = smartOverride.trim();
    if (trimmedFast || trimmedSmart) {
      candidate.roleOverrides = {
        ...(trimmedFast ? { fast: trimmedFast } : {}),
        ...(trimmedSmart ? { smart: trimmedSmart } : {}),
      };
    }
    try {
      const normalized = parseAppAiCapabilityConfig(candidate);
      await onSave(normalized as AppCapabilityConfig);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Invalid AI configuration.");
    }
  }

  const effectiveRunCap = saved.runCapUsd ?? DEFAULT_RUN_CAP_USD;
  const effectiveDailyCap = saved.dailyCapUsd ?? DEFAULT_APP_DAILY_CAP_USD;

  return (
    <form
      className="app-capability-config"
      aria-label="AI models configuration"
      onSubmit={(event) => void handleSubmit(event)}
    >
      <p className="app-capability-config-status">
        Caps: {formatUsd(effectiveRunCap)}/run · {formatUsd(effectiveDailyCap)}/day
        {globalSettings && !globalSettings.appModelsEnabled
          ? " · Global App AI models switch is off in Settings."
          : ""}
      </p>
      <div className="app-capability-board-row">
        <label className="app-capability-field">
          <span>Per-run cap (USD)</span>
          <Input
            aria-label="Per-run spend cap (USD)"
            inputMode="decimal"
            placeholder={String(DEFAULT_RUN_CAP_USD)}
            value={runCap}
            disabled={disabled}
            onChange={(event) => setRunCap(event.target.value)}
          />
        </label>
        <label className="app-capability-field">
          <span>Daily cap (USD)</span>
          <Input
            aria-label="Per-app daily spend cap (USD)"
            inputMode="decimal"
            placeholder={String(DEFAULT_APP_DAILY_CAP_USD)}
            value={dailyCap}
            disabled={disabled}
            onChange={(event) => setDailyCap(event.target.value)}
          />
        </label>
      </div>
      <label className="app-capability-field">
        <span>Fast model override (optional)</span>
        <Input
          aria-label="Fast model override"
          placeholder={globalSettings?.appModelRoles.fast ?? "Use Settings default"}
          value={fastOverride}
          disabled={disabled}
          onChange={(event) => setFastOverride(event.target.value)}
        />
      </label>
      <label className="app-capability-field">
        <span>Smart model override (optional)</span>
        <Input
          aria-label="Smart model override"
          placeholder={globalSettings?.appModelRoles.smart ?? "Use Settings default"}
          value={smartOverride}
          disabled={disabled}
          onChange={(event) => setSmartOverride(event.target.value)}
        />
      </label>
      {error && (
        <p className="app-capability-config-error" role="alert">
          {error}
        </p>
      )}
      <div className="app-capability-config-actions">
        <Button size="xs" variant="secondary" type="submit" disabled={disabled}>
          Save
        </Button>
        {hasCustom && (
          <Button
            size="xs"
            variant="ghost"
            type="button"
            disabled={disabled}
            onClick={() => void onSave({})}
          >
            Reset defaults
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
  const externalLinksConfig = readExternalLinksConfig(snapshot?.grants["external-links"]?.config);
  const githubWorkspaceConfig = readAppGitHubWorkspaceConfig(
    snapshot?.grants["github-workspace"]?.config,
  );
  const aiConfig = readAppAiCapabilityConfig(snapshot?.grants.ai?.config);

  const openPrefix = open ? "open" : "closed";
  const externalLinksFormKey = `${openPrefix}:${externalLinksConfig.policy}:${externalLinksConfig.allowedDomains.join(",")}`;
  const githubWorkspaceFormKey = `${openPrefix}:${
    githubWorkspaceConfig.repository
      ? `${githubWorkspaceConfig.repository.owner}/${githubWorkspaceConfig.repository.name}`
      : ""
  }:${
    githubWorkspaceConfig.board
      ? `${githubWorkspaceConfig.board.ownerType}:${githubWorkspaceConfig.board.owner}:${githubWorkspaceConfig.board.number}`
      : ""
  }`;
  const aiFormKey = `${openPrefix}:${aiConfig.runCapUsd ?? ""}:${aiConfig.dailyCapUsd ?? ""}:${aiConfig.roleOverrides?.fast ?? ""}:${aiConfig.roleOverrides?.smart ?? ""}`;

  const showLinkHardeningNotice =
    enabledSet.has("web-search") &&
    (enabledSet.has("vfs") || enabledSet.has("github-workspace")) &&
    enabledSet.has("external-links") &&
    externalLinksConfig.policy === "agent-confirm" &&
    externalLinksConfig.allowedDomains.length === 0;

  async function applyToggle(
    capability: CapabilityId,
    enabled: boolean,
    options: { cascade?: boolean; config?: AppCapabilityConfig } = {},
  ) {
    setBusy(capability);
    setNotice("");
    setPendingDisable(null);
    try {
      const result = await appIpc.setCapability({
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
      } else if (capability === "ai" && options.config !== undefined) {
        const saved = readAppAiCapabilityConfig(result.snapshot.grants.ai.config);
        setNotice(
          `Saved AI caps (${formatUsd(saved.runCapUsd ?? DEFAULT_RUN_CAP_USD)}/run, ${formatUsd(saved.dailyCapUsd ?? DEFAULT_APP_DAILY_CAP_USD)}/day).`,
        );
      } else if (capability === "external-links" && options.config !== undefined) {
        const saved = readExternalLinksConfig(result.snapshot.grants["external-links"].config);
        const policyText =
          saved.policy === "always-confirm"
            ? "Always prompt before opening"
            : "Prompt during agent/AI runs";
        setNotice(
          saved.allowedDomains.length > 0
            ? `Saved external link policy (${policyText}, ${saved.allowedDomains.length} allowed ${saved.allowedDomains.length === 1 ? "domain" : "domains"}).`
            : `Saved external link policy (${policyText}).`,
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
        {showLinkHardeningNotice && (
          <div
            className="app-capabilities-recommendation"
            role="status"
            data-testid="external-links-recommendation"
          >
            <p>
              This app combines Web search with private app data. Web pages can influence links
              shown after an AI run finishes. Consider switching External links to Always prompt or
              adding allowed domains.
            </p>
            <div className="app-capabilities-confirm-actions">
              <Button
                size="xs"
                variant="secondary"
                disabled={busy !== null}
                onClick={() =>
                  void applyToggle("external-links", true, {
                    config: { policy: "always-confirm" },
                  })
                }
              >
                Switch to Always prompt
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
                {def.id === "external-links" && enabled && (
                  <ExternalLinksConfigForm
                    key={externalLinksFormKey}
                    config={snapshot?.grants["external-links"]?.config ?? {}}
                    disabled={busy !== null}
                    onSave={(nextConfig) =>
                      applyToggle("external-links", true, { config: nextConfig })
                    }
                  />
                )}
                {def.id === "github-workspace" && enabled && (
                  <GitHubWorkspaceConfigForm
                    key={githubWorkspaceFormKey}
                    config={snapshot?.grants["github-workspace"]?.config ?? {}}
                    disabled={busy !== null}
                    onSave={(nextConfig) =>
                      applyToggle("github-workspace", true, { config: nextConfig })
                    }
                  />
                )}
                {def.id === "ai" && enabled && (
                  <AiCapabilityConfigForm
                    key={aiFormKey}
                    config={snapshot?.grants.ai?.config ?? {}}
                    disabled={busy !== null}
                    onSave={(nextConfig) => applyToggle("ai", true, { config: nextConfig })}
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
