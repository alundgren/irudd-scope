import { decode } from "@irudd-scope/protocol";
import { AppAgentTurnTracker } from "../../capabilities/app-state.ts";
import {
  APP_CAPABILITY_INVOKE_CHANNEL,
  APP_COMMAND_CHANNEL,
  AppCommand,
  InvokeAppCapabilityRequest,
  type AppAgentTurnUpdate,
} from "../../capabilities/contract.ts";
import type { GitHubWorkspaceSync } from "../../capabilities/github-workspace/sync.ts";
import { createElectronMigrationExecutor } from "../../capabilities/migrations/runner.ts";
import { AppMigrationService } from "../../capabilities/migrations/service.ts";
import { AppCapabilitiesService } from "../../capabilities/service.ts";
import type { MainPluginContext } from "../main-api.ts";
import { CreateAppRequest, PromotePrototypeRequest } from "./contract.ts";

function dispatchAppCommand(
  command: AppCommand,
  capabilities: AppCapabilitiesService,
  migrations: AppMigrationService,
): unknown {
  switch (command.action) {
    case "capabilities-read":
      return capabilities.readGrants(command.tabId);
    case "capabilities-set":
      return capabilities.setGrant(command);
    case "capability-log":
      return capabilities.readLog(command.tabId, command.limit);
    case "capability-confirm":
      return capabilities.confirmExternalLink(command);
    case "register-frame":
      return capabilities.registerFrame(command);
    case "unregister-frame":
      capabilities.unregisterFrame(command);
      return;
    case "set-active-tab":
      capabilities.setTabActive(command.tabId, command.active);
      return;
    case "vfs-snapshot":
      return capabilities.personVfsSnapshot(command.tabId);
    case "vfs-recent-deletes":
      return capabilities.personVfsRecentDeletes(command.tabId);
    case "vfs-read":
      return capabilities.personVfsRead(command);
    case "vfs-history":
      return capabilities.personVfsHistory(command);
    case "vfs-apply":
      return capabilities.personVfsApply(command);
    case "vfs-export":
      return capabilities.personVfsExport(command);
    case "migration-status":
      return migrations.getStatus(command.tabId);
    case "migration-run":
      return migrations.runMigration(command.tabId, { dryRun: command.dryRun });
    case "migration-restore-checkpoint":
      return migrations.restoreCheckpoint(command.tabId, command.checkpointId);
    case "migration-delete-checkpoint":
      return migrations.deleteCheckpoint(command.tabId, command.checkpointId);
    case "migration-revert-code":
      return migrations.revertToMatchedCode(command.tabId);
    case "migration-staging-start":
      return migrations.startStagingCopy(command.tabId);
    case "migration-staging-read":
      return migrations.stagingRead(command.tabId, command.ref, command.limit);
    case "migration-staging-apply":
      return migrations.applyStagingCopy(command.tabId);
    case "migration-staging-discard":
      return migrations.discardStagingCopy(command.tabId);
    case "webmcp-tools":
      capabilities.reportWebMcpTools(command);
      return;
    case "drive-result":
      capabilities.receiveDriveResult(command);
      return;
    case "drive-confirm-state":
      capabilities.setDriveConfirmPending(command);
      return;
    case "drive-stop":
      return capabilities.stopDrive(command.tabId);
    case "drive-trace-read":
      return capabilities.readDriveTrace(command.tabId);
    case "drive-trace-clear":
      capabilities.clearDriveTrace(command.tabId);
      return;
    case "ai-abort":
      return capabilities.abortAiRun(command);
    default: {
      const unexpected: never = command;
      throw new Error(`Unsupported app command: ${String(unexpected)}`);
    }
  }
}

export function registerAppIpc(
  { window, handle, store, lifecycle, artifacts, workspace }: MainPluginContext,
  options?: { githubWorkspaceSync?: GitHubWorkspaceSync },
) {
  const agentTurns = new AppAgentTurnTracker();
  const capabilities = new AppCapabilitiesService({
    window,
    artifacts,
    store,
    workspace,
    agentTurns,
    githubWorkspaceSync: options?.githubWorkspaceSync,
  });
  const migrations = new AppMigrationService({
    window,
    artifacts,
    workspace,
    agentTurns,
    executor: createElectronMigrationExecutor(),
  });

  handle("scope:create-app", (input) => lifecycle.createAppTab(decode(CreateAppRequest, input)));
  handle("scope:promote-prototype-to-app", (input) =>
    lifecycle.promotePrototypeToApp(decode(PromotePrototypeRequest, input)),
  );
  handle(APP_CAPABILITY_INVOKE_CHANNEL, (input) =>
    capabilities.invoke(decode(InvokeAppCapabilityRequest, input)),
  );
  handle(APP_COMMAND_CHANNEL, (input) =>
    dispatchAppCommand(decode(AppCommand, input), capabilities, migrations),
  );

  return {
    capabilities,
    setAgentTurn: (input: AppAgentTurnUpdate) => {
      agentTurns.set(input);
    },
    checkCodeEditAllowed: (tabId: string) => capabilities.checkCodeEditAllowed(tabId),
    appsCommand: (
      command: Parameters<AppCapabilitiesService["handleAppsCommand"]>[0],
      signal?: AbortSignal,
    ) => capabilities.handleAppsCommand(command, signal),
    hiddenTabs: (ids: string[]) => capabilities.hiddenTabs(ids),
    resolveAgentVfsBackend: (tabId: string, turnId?: string | null) =>
      migrations.resolveAgentVfsBackend(tabId, turnId),
    cancelTabs: (ids: string[]) => {
      migrations.cancelTabs(ids);
      capabilities.cancelTabs(ids);
    },
    dispose: () => {
      migrations.dispose();
      capabilities.dispose();
    },
  };
}
