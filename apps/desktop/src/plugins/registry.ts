import { promptsTabContract } from "./prompts/contract.ts";
import { memoryTabContract } from "./memory/contract.ts";
import { decode } from "@irudd-scope/protocol";
import type { Tab } from "../workspace/contract.ts";
import { fileContract } from "./file/contract.ts";
import { sketchpadTabContract } from "./sketchpad/contract.ts";
import { planTabContract } from "./plan/contract.ts";

import { pullRequestsTabContract } from "./pull-requests/contract.ts";
import { githubWorkspaceTabContract } from "./github-workspace/contract.ts";
import { retroTabContract } from "./retro/contract.ts";
import { folderTabContract } from "./folder/contract.ts";
import { harnessesTabContract } from "./harnesses/contract.ts";
import { sessionsTabContract } from "./sessions/contract.ts";
import { canvasTabContract } from "./canvas/contract.ts";
import { appTabContract } from "./app/contract.ts";

const contracts = [
  promptsTabContract,
  memoryTabContract,
  fileContract,
  sketchpadTabContract,
  planTabContract,
  pullRequestsTabContract,
  githubWorkspaceTabContract,
  retroTabContract,
  folderTabContract,
  harnessesTabContract,
  sessionsTabContract,
  canvasTabContract,
  appTabContract,
];
export function validateTabState(tab: Tab, preserveFuture = false): void {
  const contract = contracts.find((entry) => entry.type === tab.type);
  if (contract && !(preserveFuture && tab.state.version > contract.version))
    decode(contract.state, tab.state);
}

export type TabCategory = "builtin" | "app" | "document";

export function tabCategory(tab: Pick<Tab, "type">): TabCategory {
  const contract = contracts.find((entry) => entry.type === tab.type);
  return contract && "category" in contract ? contract.category : "document";
}

/** Built-in workspace-control tabs: one instance per type, omitted from the drawer and Trashcan. */
export function isBuiltinTab(tab: Pick<Tab, "type">): boolean {
  return tabCategory(tab) === "builtin";
}

/** Tabs that stay permanent, skip 24-hour expiration, and offer no temporary toggle. */
export function isAlwaysPermanentTab(tab: Pick<Tab, "type">): boolean {
  return tabCategory(tab) !== "document";
}

/** Tabs that can move to Trashcan through explicit trash actions or temporary expiration. */
export function canTrashTab(tab: Pick<Tab, "type">): boolean {
  return !isBuiltinTab(tab);
}

/** Tabs that start permanent, so the Trashcan rule for unseen temporary tabs never moves them. */
export function createsPermanentTab(tab: Pick<Tab, "type">): boolean {
  const contract = contracts.find((entry) => entry.type === tab.type);
  return (
    isAlwaysPermanentTab(tab) ||
    (!!contract && "permanentOnCreate" in contract && contract.permanentOnCreate === true)
  );
}

export { findCardType } from "./canvas/cards/registry.ts";
export {
  appTabState,
  type CreateAppRequest,
  type PromotePrototypeRequest,
} from "./app/contract.ts";
export { CANVAS_TAB_TYPE, canvasTabState } from "./canvas/contract.ts";
export {
  FOLDER_TAB_TYPE,
  FolderTabState,
  folderName,
  folderTabState,
  mergeFolderTab,
  selectFolderFile,
  type FolderDropChoice,
  type FolderDropPlan,
  type FolderDropResult,
  type FolderFileSaveResult,
  type FolderFileVersionResult,
  type FolderFilterResult,
  type FolderListResult,
  type FolderSearchResult,
  type FolderSelection,
  type FolderTabOpened,
  type FolderTransfer,
  type FolderViewEvent,
} from "./folder/contract.ts";
export {
  type WorkspaceCancelReads,
  type WorkspaceExternalLink,
  type WorkspaceFrame,
  type WorkspaceInterestPayload,
  type WorkspaceLinkResult,
} from "./github-workspace/contract.ts";
export {
  harnessesTabState,
  type HarnessFileCopyRequest,
  type HarnessJsonRequest,
  type HarnessesState,
} from "./harnesses/contract.ts";
export {
  LegacyMemoryTabState,
  MemoryConcept,
  MemoryGraph,
  MemoryList,
  MemorySearch,
  memoryFields,
  memoryTabState,
  type MemoryActivity,
  type MemoryChangeSummary,
  type MemoryChanges,
  type MemoryConnections,
  type MemoryFacets,
  type MemoryListPage,
  type MemoryStageName,
  type MemoryStages,
  type MemorySummary,
} from "./memory/contract.ts";
export {
  PromptDraft,
  promptsTabState,
  type PromptDesktopCommand,
  type PromptResult,
} from "./prompts/contract.ts";
export {
  type PullRequestsExternalLink,
  type PullRequestsFrame,
  type PullRequestsLinkResult,
} from "./pull-requests/contract.ts";
export {
  type PullRequestsCancelReads,
  type PullRequestsDetailUpdate,
  type PullRequestsInterest,
} from "./pull-requests/interest.ts";
export { sessionsTabState, type SessionsReadRequest } from "./sessions/contract.ts";
export { SketchpadDraft, sketchpadTabState } from "./sketchpad/contract.ts";
