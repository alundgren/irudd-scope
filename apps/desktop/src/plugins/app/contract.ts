import { Schema } from "effect";
import { APP_TAB_TYPE, CanvasId, CardTitle } from "../../canvas-records/contract.ts";
import { PROTOTYPE_VIEWPORTS, PrototypeName } from "../../prototype/contract.ts";
import { Uuid } from "../../workspace/contract.ts";

export { APP_TAB_TYPE };

export const APP_MODES = ["edit", "use"] as const;
export type AppMode = (typeof APP_MODES)[number];

export const AppTabState = Schema.Struct({
  version: Schema.Literal(1),
  data: Schema.Struct({
    cardId: CanvasId,
    mode: Schema.Literals(APP_MODES),
    viewport: Schema.optionalKey(Schema.Literals(PROTOTYPE_VIEWPORTS)),
    screen: Schema.optionalKey(PrototypeName),
  }),
});
export type AppTabState = typeof AppTabState.Type;

export const appTabContract = {
  type: APP_TAB_TYPE,
  version: 1,
  state: AppTabState,
  permanentOnCreate: true as const,
  fixedType: true as const,
  alwaysPermanent: true as const,
};

export const appTabState = (cardId: string, mode: AppMode = "edit"): AppTabState => ({
  version: 1,
  data: { cardId, mode },
});

export const CreateAppRequest = Schema.Struct({
  groupId: Uuid,
  title: Schema.optionalKey(CardTitle),
});
export type CreateAppRequest = typeof CreateAppRequest.Type;

export const PromotePrototypeRequest = Schema.Struct({
  sourceTabId: Uuid,
  sourceCardId: CanvasId,
});
export type PromotePrototypeRequest = typeof PromotePrototypeRequest.Type;
