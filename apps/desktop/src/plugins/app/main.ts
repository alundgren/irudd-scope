import { decode } from "@irudd-scope/protocol";
import type { MainPluginContext } from "../main-api.ts";
import { CreateAppRequest, PromotePrototypeRequest } from "./contract.ts";

export function registerAppIpc({ handle, lifecycle }: MainPluginContext) {
  handle("scope:create-app", (input) => lifecycle.createAppTab(decode(CreateAppRequest, input)));
  handle("scope:promote-prototype-to-app", (input) =>
    lifecycle.promotePrototypeToApp(decode(PromotePrototypeRequest, input)),
  );
}
