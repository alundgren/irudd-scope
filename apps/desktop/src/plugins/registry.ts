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

/** Workspace-control tabs with one instance per type, omitted from the drawer and Trashcan. */
export function isSingletonTab(tab: Pick<Tab, "type">): boolean {
  const contract = contracts.find((entry) => entry.type === tab.type);
  return !!contract && "singleton" in contract && contract.singleton === true;
}

/** Tabs that stay permanent, skip 24-hour expiration, and offer no temporary toggle. */
export function isAlwaysPermanentTab(tab: Pick<Tab, "type">): boolean {
  const contract = contracts.find((entry) => entry.type === tab.type);
  return (
    isSingletonTab(tab) ||
    (!!contract && "alwaysPermanent" in contract && contract.alwaysPermanent === true)
  );
}

/** Tabs whose saved plugin type cannot change and whose artifact kind opens only in that type. */
export function isFixedTypeTab(tab: Pick<Tab, "type">): boolean {
  const contract = contracts.find((entry) => entry.type === tab.type);
  return (
    isSingletonTab(tab) || (!!contract && "fixedType" in contract && contract.fixedType === true)
  );
}

/** Tabs that can move to Trashcan through explicit trash actions or temporary expiration. */
export function canTrashTab(tab: Pick<Tab, "type">): boolean {
  return !isSingletonTab(tab);
}

/** Tabs that start permanent, so the Trashcan rule for unseen temporary tabs never moves them. */
export function createsPermanentTab(tab: Pick<Tab, "type">): boolean {
  const contract = contracts.find((entry) => entry.type === tab.type);
  return (
    isAlwaysPermanentTab(tab) ||
    (!!contract && "permanentOnCreate" in contract && contract.permanentOnCreate === true)
  );
}
