import type { TabDropEdge } from "../renderer/primitives/tab-dock.ts";

export type { TabDropEdge };
export type ReorderTab = (id: string, targetId: string, edge: TabDropEdge) => void;
