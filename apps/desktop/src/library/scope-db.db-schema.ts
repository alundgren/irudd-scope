import { defineDatabaseSchema } from "../../../../packages/sqlite/src/schema.ts";
import {
  maintenanceJsonContracts,
  maintenanceSteps,
} from "../../../../packages/sqlite/src/maintenance.db-schema.ts";
import {
  coreJsonContracts,
  coreV2Step,
  coreV3Step,
  coreV4Step,
  coreV5Step,
  guestSharingRemovalV17Step,
  legacyPlansV16Step,
  planFeedbackRemovalV15Step,
  planUpgradeV18Step,
  publicationsV8Step,
} from "./core.db-schema.ts";
import { folderTabSteps } from "./folder-tab.db-schema.ts";
import {
  pullRequestAppStateV10Step,
  pullRequestJsonContracts,
  pullRequestsAppStateV9Step,
  pullRequestsBuiltinV13Step,
  pullRequestsV7Step,
} from "./pull-request.db-schema.ts";
import { retroJsonContracts, retroSteps } from "./retro.db-schema.ts";
import { promptJsonContracts, promptSteps } from "./prompt.db-schema.ts";
import { canvasJsonContracts, canvasSteps } from "./canvas.db-schema.ts";
import { cardChatJsonContracts, cardChatSteps } from "./card-chat.db-schema.ts";
import {
  GITHUB_WORKSPACE_SCHEMA_VERSION,
  githubWorkspaceJsonContracts,
  githubWorkspaceSteps,
} from "./github-workspace.db-schema.ts";

export const scopeDbSchema = defineDatabaseSchema({
  name: "scope.db",
  dialect: "sqlite",
  targetVersion: GITHUB_WORKSPACE_SCHEMA_VERSION,
  domains: {
    core: { label: "Core tabs, artifacts, and blobs" },
    "folder-tabs": { label: "Folder tabs" },
    "pull-requests": { label: "Pull request inbox" },
    publications: { label: "Retained external publications" },
    retro: { label: "Retrospectives" },
    prompts: { label: "Prompt library" },
    canvas: { label: "Canvas boards and card chat" },
    "github-workspace": { label: "GitHub workspace" },
    maintenance: { label: "Database maintenance" },
  },
  steps: [
    coreV2Step,
    coreV3Step,
    coreV4Step,
    coreV5Step,
    ...folderTabSteps,
    pullRequestsV7Step,
    publicationsV8Step,
    pullRequestsAppStateV9Step,
    pullRequestAppStateV10Step,
    ...retroSteps,
    pullRequestsBuiltinV13Step,
    ...promptSteps,
    planFeedbackRemovalV15Step,
    legacyPlansV16Step,
    guestSharingRemovalV17Step,
    planUpgradeV18Step,
    ...canvasSteps,
    ...cardChatSteps,
    ...githubWorkspaceSteps,
    ...maintenanceSteps,
  ],
  jsonContracts: [
    ...coreJsonContracts,
    ...pullRequestJsonContracts,
    ...retroJsonContracts,
    ...promptJsonContracts,
    ...canvasJsonContracts,
    ...cardChatJsonContracts,
    ...githubWorkspaceJsonContracts,
    ...maintenanceJsonContracts,
  ],
});

export const schema = scopeDbSchema;
export default scopeDbSchema;
