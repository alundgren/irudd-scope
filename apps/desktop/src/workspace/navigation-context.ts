import { createContext } from "react";
import type { Tab } from "./contract.ts";

export const WorkspaceNavigationContext = createContext<{
  openMemoryTab: () => Promise<void>;
  openSavedTab: (tabId: string) => Promise<void>;
  openCreatedTab: (tab: Tab) => Promise<void>;
} | null>(null);
