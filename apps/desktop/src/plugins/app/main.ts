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

  return {
    setAgentTurn: (input: AppAgentTurnUpdate) => capabilities.setAgentTurn(input),
    cancelTabs: (ids: string[]) => capabilities.cancelTabs(ids),
    dispose: () => capabilities.dispose(),
  };
}
