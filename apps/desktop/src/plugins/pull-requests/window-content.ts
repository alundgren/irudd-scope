import type { FrameIdentity, WindowContext } from "./frame-sdk.ts";

export {
  MAX_FLOATING_WINDOWS,
  windowContent,
  windowJSON,
} from "../../capabilities/window-content.ts";

export type ContentWindow = {
  identity: FrameIdentity;
  environment: WindowContext;
  title: string;
  html: string;
  z: number;
};
