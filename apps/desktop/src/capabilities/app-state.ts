import { Schema } from "effect";
import { APP_TAB_TYPE, type CardContent } from "../canvas-records/contract.ts";
import type { ArtifactStore } from "../library/store.ts";
import { prototypeParts } from "../prototype/assemble.ts";
import { checkAppApiCompatibility, type AppApiCompatibility } from "../prototype/contract.ts";
import type { Tab, Workspace } from "../workspace/contract.ts";
import type { AppAgentTurnUpdate } from "./contract.ts";
import type { AppMigrationStatus } from "./migrations/contract.ts";

const AppTabCardState = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    cardId: Schema.String,
    mode: Schema.optionalKey(Schema.Literals(["edit", "use"])),
  }),
});

export type ResolvedAppTab = {
  readonly tab: Tab;
  readonly cardId: string;
  readonly mode: "edit" | "use";
};

export type ResolvedAppCard = ResolvedAppTab & {
  readonly card: {
    readonly type: string;
    readonly version: number;
    readonly content: CardContent;
  } | null;
};

export type AppCompatibility = {
  readonly parts: ReturnType<typeof prototypeParts>;
  readonly apiStatus: AppApiCompatibility;
  readonly codeApi: number;
  readonly codeDataVersion: number;
  readonly hostDataVersion: number;
  readonly state: AppMigrationStatus["state"];
  readonly paused: boolean;
  readonly vfsPauseReason: string | null;
};

export type ActiveAppAgentTurn = {
  readonly causeId: string | null;
  readonly actor: string;
  readonly boundStagingId: string | null;
};

/** Decodes an app tab's saved state, returning null for non-app or malformed tabs. */
export function decodeAppTabState(
  tab: Tab,
): { readonly cardId: string; readonly mode: "edit" | "use" } | null {
  if (tab.type !== APP_TAB_TYPE) return null;
  try {
    const decoded = Schema.decodeUnknownSync(AppTabCardState)(tab.state);
    return { cardId: decoded.data.cardId, mode: decoded.data.mode ?? "edit" };
  } catch {
    return null;
  }
}

/** Resolves an open app tab and its backing card ID from the workspace, throwing if closed. */
export async function requireAppTab(
  workspace: () => Promise<Workspace>,
  tabId: string,
): Promise<ResolvedAppTab> {
  const ws = await workspace();
  const tab = ws.tabs.find((entry) => entry.id === tabId);
  if (!tab || tab.type !== APP_TAB_TYPE) {
    throw new Error("This app tab is no longer open.");
  }
  const decoded = Schema.decodeUnknownSync(AppTabCardState)(tab.state);
  return {
    tab,
    cardId: decoded.data.cardId,
    mode: decoded.data.mode ?? "edit",
  };
}

/** Resolves an open app tab together with its live prototype card record. */
export async function resolveAppCard(
  workspace: () => Promise<Workspace>,
  artifacts: ArtifactStore,
  tabId: string,
): Promise<ResolvedAppCard> {
  const resolved = await requireAppTab(workspace, tabId);
  const card = await artifacts.canvases.card(tabId, resolved.cardId);
  return { ...resolved, card };
}

/**
 * Single compatibility and pause evaluation shared by capabilities and migrations:
 * an app pauses whenever its API version is unsupported or its code `dataVersion`
 * disagrees with the host `app_data_state.data_version`.
 */
export function evaluateAppCompatibility(
  content: CardContent,
  hostDataVersion: number,
): AppCompatibility {
  const parts = prototypeParts(content);
  const codeApi = parts.meta.api;
  const apiStatus = checkAppApiCompatibility(codeApi);
  const codeDataVersion = parts.meta.dataVersion;
  const state: AppMigrationStatus["state"] =
    apiStatus !== "supported"
      ? "unsupported-api"
      : codeDataVersion > hostDataVersion
        ? "migration-needed"
        : codeDataVersion < hostDataVersion
          ? "code-behind-data"
          : "ready";
  const paused = state !== "ready";
  const vfsPauseReason =
    apiStatus !== "supported"
      ? `App VFS access is paused: app targets unsupported Scope API v${codeApi}.`
      : codeDataVersion !== hostDataVersion
        ? `App VFS access is paused: code expects data v${codeDataVersion}, while live data is at v${hostDataVersion}.`
        : null;
  return {
    parts,
    apiStatus,
    codeApi,
    codeDataVersion,
    hostDataVersion,
    state,
    paused,
    vfsPauseReason,
  };
}

/**
 * Evaluates whether an app tab's live VFS is paused due to an unsupported API version
 * or code/host `dataVersion` mismatch. Returns `null` when compatible.
 */
export async function checkAppVfsPauseReason(
  workspace: () => Promise<Workspace>,
  artifacts: ArtifactStore,
  tabId: string,
  knownCardId?: string,
): Promise<string | null> {
  let cardId = knownCardId;
  if (!cardId) {
    try {
      ({ cardId } = await requireAppTab(workspace, tabId));
    } catch {
      return "This app tab is no longer open.";
    }
  }
  const [card, dataState] = await Promise.all([
    artifacts.canvases.card(tabId, cardId),
    artifacts.appMigrations.readDataState(tabId),
  ]);
  if (!card) {
    return "This app card is no longer available.";
  }
  return evaluateAppCompatibility(card.content, dataState.dataVersion).vfsPauseReason;
}

/**
 * Shared main-process tracker for active card-chat agent turns on app tabs.
 * Used by both `AppCapabilitiesService` and `AppMigrationService` so turn state
 * lives in one place without fan-out updates.
 */
export class AppAgentTurnTracker {
  private readonly turns = new Map<string, ActiveAppAgentTurn>();
  private readonly endListeners = new Set<(tabId: string) => void>();
  private stagingIdResolver: ((tabId: string) => string | null) | null = null;

  setStagingIdResolver(resolver: ((tabId: string) => string | null) | null): void {
    this.stagingIdResolver = resolver;
  }

  onTurnEnded(listener: (tabId: string) => void): () => void {
    this.endListeners.add(listener);
    return () => {
      this.endListeners.delete(listener);
    };
  }

  set(input: AppAgentTurnUpdate): void {
    if (input.active) {
      this.turns.set(input.tabId, {
        causeId: input.causeId ?? null,
        actor: input.actor ?? "agent:chat",
        boundStagingId: this.stagingIdResolver?.(input.tabId) ?? null,
      });
      return;
    }
    this.turns.delete(input.tabId);
    for (const listener of this.endListeners) {
      listener(input.tabId);
    }
  }

  get(tabId: string): ActiveAppAgentTurn | undefined {
    return this.turns.get(tabId);
  }

  has(tabId: string): boolean {
    return this.turns.has(tabId);
  }

  clearTabs(ids: readonly string[]): void {
    for (const id of ids) {
      this.turns.delete(id);
    }
  }

  clear(): void {
    this.turns.clear();
  }
}
