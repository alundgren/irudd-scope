import { useState } from "react";
import { Shield } from "lucide-react";
import type { AppCapabilitiesSnapshot } from "../../capabilities/contract.ts";
import {
  CAPABILITIES,
  CAPABILITY_MAP,
  findEnabledDependents,
  type CapabilityId,
} from "../../capabilities/registry.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
} from "../../renderer/components/ui/popover.tsx";
import { Switch } from "../../renderer/components/ui/switch.tsx";

type PendingDisable = {
  readonly capability: CapabilityId;
  readonly blockedBy: CapabilityId[];
  readonly message: string;
};

function enabledCapabilitiesSet(snapshot: AppCapabilitiesSnapshot | null): Set<CapabilityId> {
  const result = new Set<CapabilityId>();
  for (const def of CAPABILITIES) {
    const enabled = snapshot ? snapshot.grants[def.id].enabled : def.defaultOn;
    if (enabled) result.add(def.id);
  }
  return result;
}

function labelFor(id: CapabilityId): string {
  return CAPABILITY_MAP.get(id)?.label ?? id;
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

  async function applyToggle(capability: CapabilityId, enabled: boolean, cascade = false) {
    setBusy(capability);
    setNotice("");
    setPendingDisable(null);
    try {
      const result = await window.scope.setAppCapability({
        tabId,
        capability,
        enabled,
        ...(cascade ? { cascade: true } : {}),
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
                onClick={() => void applyToggle(pendingDisable.capability, false, true)}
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
              </div>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
