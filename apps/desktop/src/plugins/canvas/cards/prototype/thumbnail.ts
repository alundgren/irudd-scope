import type { CardContent } from "../../contract.ts";
import type { FrameRun } from "../types.ts";
import { assemblePrototypeHtml, prototypeParts } from "./assemble.ts";
import {
  PROTOTYPE_ASSETS,
  PROTOTYPE_FRAME_POLICY,
  PROTOTYPE_SANDBOX,
  PROTOTYPE_VIEWPORT_SIZES,
} from "./frame.ts";

/** Board cards are small, so half the frame's pixels keep the PNG light and still sharp. */
const SCALE = 0.5;

/**
 * The offscreen run behind the board's thumbnail: the default screen at the card's own
 * viewport, or desktop for Fit, as it first renders. Null for a prototype with no screens.
 */
export function prototypeThumbnail(content: CardContent): FrameRun | null {
  const parts = prototypeParts(content);
  if (!parts.screens.length) return null;
  const [width, height] =
    PROTOTYPE_VIEWPORT_SIZES[parts.meta.viewport === "mobile" ? "mobile" : "desktop"];
  return {
    html: assemblePrototypeHtml(content, { assetBaseUrl: PROTOTYPE_ASSETS }),
    sandbox: PROTOTYPE_SANDBOX,
    policy: PROTOTYPE_FRAME_POLICY,
    width,
    height,
    ready: "prototype:ready",
    commands: [],
    picture: true,
    scale: SCALE,
  };
}
