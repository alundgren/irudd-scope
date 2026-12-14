import { Schema } from "effect";

export const CAPABILITY_IDS = [
  "external-links",
  "windows",
  "vfs",
  "github-workspace",
  "ai",
  "web-search",
] as const;
export type CapabilityId = (typeof CAPABILITY_IDS)[number];

export const CapabilityIdSchema = Schema.Literals(CAPABILITY_IDS);

export type CapabilityDefinition<Id extends string = CapabilityId> = {
  readonly id: Id;
  readonly label: string;
  readonly description: string;
  readonly defaultOn: boolean;
  readonly requires: readonly Id[];
};

export const CAPABILITIES: readonly CapabilityDefinition[] = [
  {
    id: "external-links",
    label: "External links",
    description: "Open HTTP and HTTPS links in your default browser.",
    defaultOn: true,
    requires: [],
  },
  {
    id: "windows",
    label: "Floating windows",
    description: "Open saved app screens in floating windows inside this tab.",
    defaultOn: true,
    requires: [],
  },
  {
    id: "vfs",
    label: "App files",
    description: "Store and read files in a private virtual filesystem for this app.",
    defaultOn: false,
    requires: [],
  },
  {
    id: "github-workspace",
    label: "GitHub workspace",
    description:
      "Sync read-only issues, pull requests, milestones, and optional Project v2 board data for one GitHub repository.",
    defaultOn: false,
    requires: ["external-links", "vfs"],
  },
  {
    id: "ai",
    label: "AI models",
    description:
      "Run OpenRouter model completions and tool loops using Scope's shared API key under your spend caps.",
    defaultOn: false,
    requires: [],
  },
  {
    id: "web-search",
    label: "Web search",
    description:
      "Run explicit web searches via OpenRouter inside AI tool loops using Scope's shared API key under your spend caps.",
    defaultOn: false,
    requires: ["ai"],
  },
] as const;

export const CAPABILITY_MAP: ReadonlyMap<CapabilityId, CapabilityDefinition> = new Map(
  CAPABILITIES.map((definition) => [definition.id, definition]),
);

export function isCapabilityId(value: string): value is CapabilityId {
  return CAPABILITY_MAP.has(value as CapabilityId);
}

export function getCapability(id: CapabilityId): CapabilityDefinition {
  const found = CAPABILITY_MAP.get(id);
  if (!found) throw new Error(`Unknown capability: ${id}`);
  return found;
}

export function defaultCapabilityGrants(): Record<CapabilityId, boolean> {
  return {
    "external-links": getCapability("external-links").defaultOn,
    windows: getCapability("windows").defaultOn,
    vfs: getCapability("vfs").defaultOn,
    "github-workspace": getCapability("github-workspace").defaultOn,
    ai: getCapability("ai").defaultOn,
    "web-search": getCapability("web-search").defaultOn,
  };
}

function registryMap<Id extends string>(
  registry: readonly CapabilityDefinition<Id>[],
): Map<Id, CapabilityDefinition<Id>> {
  return new Map(registry.map((item) => [item.id, item]));
}

/**
 * Returns every transitive `requires` dependency of `id` in dependency-first order,
 * excluding `id` itself. Cycle-safe.
 */
export function resolveTransitiveRequires<Id extends string = CapabilityId>(
  id: Id,
  registry: readonly CapabilityDefinition<Id>[] = CAPABILITIES as readonly CapabilityDefinition<Id>[],
): Id[] {
  const byId = registryMap(registry);
  const visited = new Set<Id>([id]);
  const ordered: Id[] = [];

  function visit(current: Id) {
    const def = byId.get(current);
    if (!def) return;
    for (const dep of def.requires) {
      if (visited.has(dep)) continue;
      visited.add(dep);
      visit(dep);
      ordered.push(dep);
    }
  }

  visit(id);
  return ordered;
}

/**
 * Returns every enabled capability in `registry` that directly or transitively requires `id`.
 */
export function findEnabledDependents<Id extends string = CapabilityId>(
  id: Id,
  enabled: ReadonlySet<Id>,
  registry: readonly CapabilityDefinition<Id>[] = CAPABILITIES as readonly CapabilityDefinition<Id>[],
): Id[] {
  const dependents: Id[] = [];
  for (const def of registry) {
    if (def.id === id || !enabled.has(def.id)) continue;
    if (resolveTransitiveRequires(def.id, registry).includes(id)) {
      dependents.push(def.id);
    }
  }
  return dependents;
}

export type CapabilityEnablePlan<Id extends string = CapabilityId> = {
  readonly toEnable: Id[];
  readonly autoEnabled: Id[];
};

/**
 * Plans enabling `id`: automatically includes any currently disabled transitive `requires`.
 */
export function planCapabilityEnable<Id extends string = CapabilityId>(
  id: Id,
  enabled: ReadonlySet<Id>,
  registry: readonly CapabilityDefinition<Id>[] = CAPABILITIES as readonly CapabilityDefinition<Id>[],
): CapabilityEnablePlan<Id> {
  const deps = resolveTransitiveRequires(id, registry);
  const autoEnabled = deps.filter((dep) => !enabled.has(dep));
  const toEnable = enabled.has(id) ? [...autoEnabled] : [...autoEnabled, id];
  return { toEnable, autoEnabled };
}

export type CapabilityDisablePlan<Id extends string = CapabilityId> =
  | { readonly ok: true; readonly toDisable: Id[] }
  | { readonly ok: false; readonly blockedBy: Id[]; readonly message: string };

/**
 * Plans disabling `id`. When other enabled capabilities require `id`, either refuses cleanly
 * naming those dependents or disables them together when `cascade` is true.
 */
export function planCapabilityDisable<Id extends string = CapabilityId>(
  id: Id,
  enabled: ReadonlySet<Id>,
  options: { readonly cascade?: boolean } = {},
  registry: readonly CapabilityDefinition<Id>[] = CAPABILITIES as readonly CapabilityDefinition<Id>[],
): CapabilityDisablePlan<Id> {
  const byId = registryMap(registry);
  const dependents = findEnabledDependents(id, enabled, registry);
  if (dependents.length > 0 && !options.cascade) {
    const names = dependents.map((dep) => byId.get(dep)?.label ?? dep).join(", ");
    const target = byId.get(id)?.label ?? id;
    return {
      ok: false,
      blockedBy: dependents,
      message: `${target} is required by ${names}. Disable those capabilities too to turn it off.`,
    };
  }
  const toDisable = [...dependents, ...(enabled.has(id) ? [id] : [])];
  return { ok: true, toDisable };
}
