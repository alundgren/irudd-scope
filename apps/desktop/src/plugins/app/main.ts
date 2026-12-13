import { decode } from "@irudd-scope/protocol";
import {
  type AppAgentTurnUpdate,
  AppVfsApplyRequest,
  AppVfsExportRequest,
  AppVfsHistoryRequest,
  AppVfsReadRequest,
  AppVfsTabRequest,
  ConfirmAppCapabilityRequest,
  InvokeAppCapabilityRequest,
  ReadAppCapabilitiesRequest,
  ReadAppCapabilityLogRequest,
  RegisterAppFrameRequest,
  SetAppCapabilityRequest,
  UnregisterAppFrameRequest,
} from "../../capabilities/contract.ts";
import type { GitHubWorkspaceSync } from "../../capabilities/github-workspace/sync.ts";
import {
  AppDeleteCheckpointRequest,
  AppMigrationRunRequest,
  AppMigrationTabRequest,
  AppRestoreCheckpointRequest,
  AppStagingReadRequest,
} from "../../capabilities/migrations/contract.ts";
import { createElectronMigrationExecutor } from "../../capabilities/migrations/runner.ts";
import { AppMigrationService } from "../../capabilities/migrations/service.ts";
import { AppCapabilitiesService } from "../../capabilities/service.ts";
import type { MainPluginContext } from "../main-api.ts";
import { CreateAppRequest, PromotePrototypeRequest } from "./contract.ts";

export function registerAppIpc(
  { window, handle, lifecycle, artifacts, workspace }: MainPluginContext,
  options?: { githubWorkspaceSync?: GitHubWorkspaceSync },
) {
  const capabilities = new AppCapabilitiesService({
    window,
    artifacts,
    workspace,
    githubWorkspaceSync: options?.githubWorkspaceSync,
  });
  const migrations = new AppMigrationService({
    window,
    artifacts,
    workspace,
    executor: createElectronMigrationExecutor(),
  });

  handle("scope:create-app", (input) => lifecycle.createAppTab(decode(CreateAppRequest, input)));
  handle("scope:promote-prototype-to-app", (input) =>
    lifecycle.promotePrototypeToApp(decode(PromotePrototypeRequest, input)),
  );
  handle("scope:app-capabilities-read", (input) =>
    capabilities.readGrants(decode(ReadAppCapabilitiesRequest, input).tabId),
  );
  handle("scope:app-capabilities-set", (input) =>
    capabilities.setGrant(decode(SetAppCapabilityRequest, input)),
  );
  handle("scope:app-capability-log", (input) => {
    const parsed = decode(ReadAppCapabilityLogRequest, input);
    return capabilities.readLog(parsed.tabId, parsed.limit);
  });
  handle("scope:app-register-frame", (input) =>
    capabilities.registerFrame(decode(RegisterAppFrameRequest, input)),
  );
  handle("scope:app-unregister-frame", (input) => {
    capabilities.unregisterFrame(decode(UnregisterAppFrameRequest, input));
  });
  handle("scope:app-capability-invoke", (input) =>
    capabilities.invoke(decode(InvokeAppCapabilityRequest, input)),
  );
  handle("scope:app-capability-confirm", (input) =>
    capabilities.confirmExternalLink(decode(ConfirmAppCapabilityRequest, input)),
  );
  handle("scope:app-vfs-snapshot", (input) =>
    capabilities.personVfsSnapshot(decode(AppVfsTabRequest, input).tabId),
  );
  handle("scope:app-vfs-recent-deletes", (input) =>
    capabilities.personVfsRecentDeletes(decode(AppVfsTabRequest, input).tabId),
  );
  handle("scope:app-vfs-read", (input) =>
    capabilities.personVfsRead(decode(AppVfsReadRequest, input)),
  );
  handle("scope:app-vfs-history", (input) =>
    capabilities.personVfsHistory(decode(AppVfsHistoryRequest, input)),
  );
  handle("scope:app-vfs-apply", (input) =>
    capabilities.personVfsApply(decode(AppVfsApplyRequest, input)),
  );
  handle("scope:app-vfs-export", (input) =>
    capabilities.personVfsExport(decode(AppVfsExportRequest, input)),
  );
  handle("scope:app-migration-status", (input) =>
    migrations.getStatus(decode(AppMigrationTabRequest, input).tabId),
  );
  handle("scope:app-migration-run", (input) => {
    const parsed = decode(AppMigrationRunRequest, input);
    return migrations.runMigration(parsed.tabId, { dryRun: parsed.dryRun });
  });
  handle("scope:app-migration-restore-checkpoint", (input) => {
    const parsed = decode(AppRestoreCheckpointRequest, input);
    return migrations.restoreCheckpoint(parsed.tabId, parsed.checkpointId);
  });
  handle("scope:app-migration-delete-checkpoint", (input) => {
    const parsed = decode(AppDeleteCheckpointRequest, input);
    return migrations.deleteCheckpoint(parsed.tabId, parsed.checkpointId);
  });
  handle("scope:app-migration-revert-code", (input) =>
    migrations.revertToMatchedCode(decode(AppMigrationTabRequest, input).tabId),
  );
  handle("scope:app-migration-staging-start", (input) =>
    migrations.startStagingCopy(decode(AppMigrationTabRequest, input).tabId),
  );
  handle("scope:app-migration-staging-read", (input) => {
    const parsed = decode(AppStagingReadRequest, input);
    return migrations.stagingRead(parsed.tabId, parsed.ref, parsed.limit);
  });
  handle("scope:app-migration-staging-apply", (input) =>
    migrations.applyStagingCopy(decode(AppMigrationTabRequest, input).tabId),
  );
  handle("scope:app-migration-staging-discard", (input) =>
    migrations.discardStagingCopy(decode(AppMigrationTabRequest, input).tabId),
  );

  return {
    setAgentTurn: (input: AppAgentTurnUpdate) => {
      capabilities.setAgentTurn(input);
      migrations.setAgentTurn(input);
    },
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
