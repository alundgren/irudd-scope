import { decode } from "@irudd-scope/protocol";
import {
  ConfirmAppCapabilityRequest,
  InvokeAppCapabilityRequest,
  ReadAppCapabilitiesRequest,
  ReadAppCapabilityLogRequest,
  RegisterAppFrameRequest,
  SetAppAgentTurnRequest,
  SetAppCapabilityRequest,
  UnregisterAppFrameRequest,
} from "../../capabilities/contract.ts";
import { AppCapabilitiesService } from "../../capabilities/service.ts";
import type { MainPluginContext } from "../main-api.ts";
import { CreateAppRequest, PromotePrototypeRequest } from "./contract.ts";

export function registerAppIpc({
  window,
  handle,
  lifecycle,
  artifacts,
  workspace,
}: MainPluginContext) {
  const capabilities = new AppCapabilitiesService({ window, artifacts, workspace });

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
  handle("scope:app-set-agent-turn", (input) => {
    capabilities.setAgentTurn(decode(SetAppAgentTurnRequest, input));
  });

  return {
    cancelTabs: (ids: string[]) => capabilities.cancelTabs(ids),
    dispose: () => capabilities.dispose(),
  };
}
