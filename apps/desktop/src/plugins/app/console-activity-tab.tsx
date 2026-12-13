import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  OctagonAlert,
  RotateCw,
  TriangleAlert,
} from "lucide-react";
import { formatUsd } from "../../capabilities/ai/config.ts";
import type { AppCapabilityLogEntry } from "../../capabilities/contract.ts";
import { CAPABILITIES, CAPABILITY_MAP, type CapabilityId } from "../../capabilities/registry.ts";
import { Button } from "../../renderer/components/ui/button.tsx";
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
import {
  buildActivityRows,
  formatActorLabel,
  formatTimestamp,
  mergeLogEntries,
  summarizeLogArgs,
  type ActivityActorFilter,
  type ActivityKindFilter,
} from "./debug-console-model.ts";
import { appIpc } from "./ipc-client.ts";

function statusLabel(status: AppCapabilityLogEntry["status"]): string {
  if (status === "denied") return "Denied";
  if (status === "error") return "Error";
  return "OK";
}

function StatusGlyph({ status }: { status: AppCapabilityLogEntry["status"] }) {
  if (status === "denied")
    return <TriangleAlert className="app-console-status-icon" aria-hidden="true" />;
  if (status === "error")
    return <OctagonAlert className="app-console-status-icon" aria-hidden="true" />;
  return <Check className="app-console-status-icon" aria-hidden="true" />;
}

function capabilityFilterLabel(id: string): string {
  if (id === "all") return "All capabilities";
  if (id === "migration") return "Migration (migration)";
  if (id === "ui") return "Live UI & WebMCP (ui)";
  const known = CAPABILITY_MAP.get(id as CapabilityId);
  return known ? `${known.label} (${id})` : id;
}

export function ConsoleActivityTab({ tabId }: { tabId: string }) {
  const [entries, setEntries] = useState<AppCapabilityLogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [kind, setKind] = useState<ActivityKindFilter>("all");
  const [actor, setActor] = useState<ActivityActorFilter>("all");
  const [capability, setCapability] = useState<string>("all");
  const [showReads, setShowReads] = useState(false);
  const [expandedKeys, setExpandedKeys] = useState<ReadonlySet<string>>(() => new Set());

  const loadLog = useCallback(async () => {
    setError("");
    try {
      const initial = await appIpc.readCapabilityLog({ tabId, limit: 500 });
      setEntries((prev) => mergeLogEntries(prev, initial));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Could not load capability activity.");
    } finally {
      setLoading(false);
    }
  }, [tabId]);

  useEffect(() => {
    let active = true;
    setEntries([]);
    setLoading(true);
    setError("");
    setExpandedKeys(new Set());

    // Subscribe before reading so entries written during initial load are never missed.
    const unsubscribe = appIpc.onEvent("capability-log-entry", ({ entry }) => {
      if (!active || entry.tabId !== tabId) return;
      setEntries((prev) => mergeLogEntries(prev, [entry]));
    });

    void appIpc
      .readCapabilityLog({ tabId, limit: 500 })
      .then((initial) => {
        if (!active) return;
        setEntries((prev) => mergeLogEntries(prev, initial));
        setLoading(false);
      })
      .catch((failure: unknown) => {
        if (!active) return;
        setError(
          failure instanceof Error ? failure.message : "Could not load capability activity.",
        );
        setLoading(false);
      });

    return () => {
      active = false;
      unsubscribe();
    };
  }, [tabId]);

  const capabilityOptions = useMemo(() => {
    const ids = new Set<string>(CAPABILITIES.map((item) => item.id));
    for (const entry of entries) ids.add(entry.capability);
    return [
      { value: "all", label: "All capabilities" },
      ...[...ids].map((id) => ({ value: id, label: capabilityFilterLabel(id) })),
    ];
  }, [entries]);

  const { rows, hiddenReadCount } = useMemo(
    () => buildActivityRows(entries, { kind, actor, capability, showReads }),
    [entries, kind, actor, capability, showReads],
  );

  const linkedByCause = useMemo(() => {
    const map = new Map<string, AppCapabilityLogEntry[]>();
    for (const entry of entries) {
      if (!entry.causeId || entry.capability === "ai") continue;
      const list = map.get(entry.causeId) ?? [];
      list.push(entry);
      map.set(entry.causeId, list);
    }
    return map;
  }, [entries]);

  const toggleExpanded = useCallback((key: string) => {
    setExpandedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  return (
    <div className="app-console-activity" data-testid="console-activity-tab">
      <div className="app-console-filters" role="toolbar" aria-label="Activity filters">
        <SegmentedControl<ActivityKindFilter>
          variant="choice"
          aria-label="Filter by status"
          className="app-console-filter-group"
          value={kind}
          onValueChange={(next) => {
            if (next) setKind(next);
          }}
        >
          <SegmentedControlItem value="all">All</SegmentedControlItem>
          <SegmentedControlItem value="writes">Writes</SegmentedControlItem>
          <SegmentedControlItem value="issues">Denied / Errors</SegmentedControlItem>
        </SegmentedControl>

        <SegmentedControl<ActivityActorFilter>
          variant="choice"
          aria-label="Filter by actor"
          className="app-console-filter-group"
          value={actor}
          onValueChange={(next) => {
            if (next) setActor(next);
          }}
        >
          <SegmentedControlItem value="all">All actors</SegmentedControlItem>
          <SegmentedControlItem value="person">By You</SegmentedControlItem>
          <SegmentedControlItem value="agent">By Agent</SegmentedControlItem>
          <SegmentedControlItem value="model">By Model</SegmentedControlItem>
          <SegmentedControlItem value="app">By App</SegmentedControlItem>
        </SegmentedControl>

        <Select
          items={capabilityOptions}
          value={capability}
          onValueChange={(next) => {
            if (next) setCapability(next);
          }}
        >
          <SelectTrigger size="sm" aria-label="Filter by capability">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {capabilityOptions.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>

        <Button
          size="xs"
          variant={showReads ? "default" : "ghost"}
          aria-pressed={showReads}
          className="app-console-reads-toggle"
          onClick={() => setShowReads((prev) => !prev)}
        >
          {showReads
            ? "Hide reads"
            : hiddenReadCount > 0
              ? `Show reads (${hiddenReadCount})`
              : "Show reads"}
        </Button>

        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Refresh activity"
          title="Refresh activity"
          onClick={() => void loadLog()}
        >
          <RotateCw aria-hidden="true" />
        </Button>
      </div>

      {error && (
        <div className="fm-notice fm-notice--failure app-console-notice" role="alert">
          <OctagonAlert aria-hidden="true" />
          <span>{error}</span>
          <Button size="xs" variant="outline" onClick={() => void loadLog()}>
            Retry
          </Button>
        </div>
      )}

      <div className="app-console-list" role="log" aria-label="Capability activity">
        {loading && entries.length === 0 ? (
          <p className="app-console-empty" role="status">
            Loading capability activity…
          </p>
        ) : rows.length === 0 ? (
          <div className="app-console-empty" role="status">
            <p>
              {entries.length === 0
                ? "No capability calls recorded yet."
                : hiddenReadCount > 0 && !showReads && kind === "all"
                  ? `${hiddenReadCount} routine read ${hiddenReadCount === 1 ? "call is" : "calls are"} hidden.`
                  : "No capability calls match the current filters."}
            </p>
            {hiddenReadCount > 0 && !showReads && kind === "all" && (
              <Button size="xs" variant="outline" onClick={() => setShowReads(true)}>
                Show reads
              </Button>
            )}
          </div>
        ) : (
          rows.map((row) => {
            const { entry, count } = row;
            const expanded = expandedKeys.has(row.key);
            const argsSummary = summarizeLogArgs(entry.args);
            return (
              <div
                key={row.key}
                className={`app-console-row app-console-row--${entry.status}`}
                data-status={entry.status}
                data-capability={entry.capability}
                data-actor={entry.actor}
              >
                <button
                  type="button"
                  className="app-console-row-trigger"
                  aria-expanded={expanded}
                  onClick={() => toggleExpanded(row.key)}
                >
                  <span className="app-console-row-chevron" aria-hidden="true">
                    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  </span>
                  <span className="app-console-time fm-mono">
                    {formatTimestamp(entry.createdAt)}
                  </span>
                  <span className={`app-console-status app-console-status--${entry.status}`}>
                    <StatusGlyph status={entry.status} />
                    <span>{statusLabel(entry.status)}</span>
                  </span>
                  <span className="app-console-actor">{formatActorLabel(entry.actor)}</span>
                  <span className="app-console-method fm-mono">
                    {entry.capability}.{entry.method}
                  </span>
                  <span className="app-console-summary fm-mono">
                    {entry.status !== "ok" && entry.detail ? entry.detail : argsSummary}
                  </span>
                  {count > 1 && (
                    <span
                      className="app-console-repeat fm-mono"
                      aria-label={`Repeated ${count} times`}
                    >
                      ×{count}
                    </span>
                  )}
                  <span className="app-console-duration fm-mono">{entry.durationMs} ms</span>
                </button>
                {expanded && (
                  <dl className="app-console-row-details">
                    <dt>Status</dt>
                    <dd>{statusLabel(entry.status)}</dd>
                    <dt>Actor</dt>
                    <dd className="fm-mono">{entry.actor}</dd>
                    <dt>Method</dt>
                    <dd className="fm-mono">
                      {entry.capability}.{entry.method}
                    </dd>
                    <dt>Duration</dt>
                    <dd className="fm-mono">{entry.durationMs} ms</dd>
                    <dt>Timestamp</dt>
                    <dd className="fm-mono">{new Date(entry.createdAt).toLocaleString()}</dd>
                    {count > 1 && (
                      <>
                        <dt>Repeats</dt>
                        <dd>
                          {count} consecutive identical reads (from{" "}
                          {formatTimestamp(row.earliestAt)} to {formatTimestamp(entry.createdAt)})
                        </dd>
                      </>
                    )}
                    {entry.causeId && (
                      <>
                        <dt>Cause ID</dt>
                        <dd className="fm-mono">{entry.causeId}</dd>
                      </>
                    )}
                    {entry.capability === "ai" &&
                      Boolean(entry.args) &&
                      typeof entry.args === "object" &&
                      !Array.isArray(entry.args) &&
                      typeof (entry.args as Record<string, unknown>).model === "string" &&
                      (() => {
                        const rec = entry.args as Record<string, unknown>;
                        const modelName = typeof rec.model === "string" ? rec.model : "";
                        const stepsCount = typeof rec.steps === "number" ? rec.steps : null;
                        const totalTokens =
                          typeof rec.totalTokens === "number" ? rec.totalTokens : null;
                        const promptTokens =
                          typeof rec.promptTokens === "number" ? rec.promptTokens : 0;
                        const completionTokens =
                          typeof rec.completionTokens === "number" ? rec.completionTokens : 0;
                        const costUsd = typeof rec.costUsd === "number" ? rec.costUsd : null;
                        const linked = entry.causeId
                          ? (linkedByCause.get(entry.causeId) ?? [])
                          : [];
                        return (
                          <>
                            <dt>Model</dt>
                            <dd className="fm-mono">{modelName}</dd>
                            {stepsCount !== null && (
                              <>
                                <dt>Steps</dt>
                                <dd className="fm-mono">{stepsCount}</dd>
                              </>
                            )}
                            {totalTokens !== null && (
                              <>
                                <dt>Tokens</dt>
                                <dd className="fm-mono">
                                  {totalTokens} ({promptTokens} in / {completionTokens} out)
                                </dd>
                              </>
                            )}
                            {costUsd !== null && (
                              <>
                                <dt>Cost</dt>
                                <dd className="fm-mono">{formatUsd(costUsd)}</dd>
                              </>
                            )}
                            {linked.length > 0 && (
                              <>
                                <dt>Linked calls</dt>
                                <dd className="fm-mono">
                                  {linked
                                    .map(
                                      (child) =>
                                        `${child.capability}.${child.method} (${child.status})`,
                                    )
                                    .join(", ")}
                                </dd>
                              </>
                            )}
                          </>
                        );
                      })()}
                    {entry.capability === "web-search" &&
                      Boolean(entry.args) &&
                      typeof entry.args === "object" &&
                      !Array.isArray(entry.args) &&
                      (() => {
                        const rec = entry.args as Record<string, unknown>;
                        const query = typeof rec.query === "string" ? rec.query : null;
                        const mode = typeof rec.mode === "string" ? rec.mode : null;
                        const returned =
                          typeof rec.returnedCount === "number" ? rec.returnedCount : null;
                        const total =
                          typeof rec.totalResults === "number" ? rec.totalResults : null;
                        const costUsd = typeof rec.costUsd === "number" ? rec.costUsd : null;
                        const truncated = rec.truncated === true;
                        const hasMore = rec.hasMore === true;
                        return (
                          <>
                            {mode && (
                              <>
                                <dt>Mode</dt>
                                <dd className="fm-mono">{mode}</dd>
                              </>
                            )}
                            {query && (
                              <>
                                <dt>Query</dt>
                                <dd>{query}</dd>
                              </>
                            )}
                            {returned !== null && total !== null && (
                              <>
                                <dt>Results</dt>
                                <dd className="fm-mono">
                                  {returned} / {total}
                                  {hasMore ? " (more pages)" : ""}
                                  {truncated ? " · truncated" : ""}
                                </dd>
                              </>
                            )}
                            {costUsd !== null && (
                              <>
                                <dt>Cost</dt>
                                <dd className="fm-mono">{formatUsd(costUsd)}</dd>
                              </>
                            )}
                          </>
                        );
                      })()}
                    {entry.detail && (
                      <>
                        <dt>Detail</dt>
                        <dd className="app-console-detail-message">{entry.detail}</dd>
                      </>
                    )}
                    <dt>Arguments</dt>
                    <dd>
                      <pre className="app-console-json fm-mono">
                        {JSON.stringify(entry.args ?? null, null, 2)}
                      </pre>
                    </dd>
                  </dl>
                )}
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
