import type { CardTools, FrameRun } from "../../../canvas-records/card-types.ts";
import type { CardContent } from "../../../canvas-records/contract.ts";
import { prototypeThumbnail } from "../../../prototype/run.ts";
import { prototypeTools } from "../../../prototype/tools.ts";
import { boxesCard } from "./boxes/contract.ts";
import { boxesTools } from "./boxes/tools.ts";
import { notebookCard } from "./notebook/contract.ts";
import { notebookTools } from "./notebook/tools.ts";
import { prototypeCard } from "./prototype/contract.ts";

export const cardTypes = [boxesCard, notebookCard, prototypeCard];
export const findCardType = (type: string) => cardTypes.find((entry) => entry.type === type);

/** Names Claude's MCP tools and Codex's dynamic tools both accept. */
const TOOL_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/** Fails at startup when a card type's tool names would clash or be refused by a harness. */
function checked(type: string, cardTools: CardTools): CardTools {
  const names = [cardTools.read, cardTools.edit, ...(cardTools.extra ?? [])].map(
    (tool) => tool.name,
  );
  for (const name of names)
    if (!TOOL_NAME.test(name))
      throw new Error(`The ${type} card tool ${name} has an invalid name.`);
  if (new Set(names).size !== names.length)
    throw new Error(`The ${type} card type names two tools the same.`);
  return cardTools;
}

const tools: Record<string, CardTools> = {
  boxes: checked("boxes", boxesTools),
  notebook: checked("notebook", notebookTools),
  prototype: checked("prototype", prototypeTools),
};
/** The agent tools for a card type, if it has them. */
export const findCardTools = (type: string): CardTools | undefined => tools[type];

const thumbnails: Record<string, (content: CardContent) => FrameRun | null> = {
  prototype: prototypeThumbnail,
};
/**
 * How a card type's board thumbnail is captured offscreen, if it has one. The run gives null
 * when the content has nothing to show.
 */
export const findCardThumbnail = (
  type: string,
): ((content: CardContent) => FrameRun | null) | undefined => thumbnails[type];
