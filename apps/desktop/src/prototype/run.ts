import { z } from "zod";
import type {
  CardToolContext,
  ExtraCardTool,
  FrameReply,
  FrameRun,
  FrameRunResult,
  ReadRun,
} from "../canvas-records/card-types.ts";
import type { CardContent } from "../canvas-records/contract.ts";
import type { ToolAnswer } from "../card-chat/contract.ts";
import {
  assemblePrototypeHtml,
  prototypeParts,
  startScreen,
  type PrototypeParts,
} from "./assemble.ts";
import {
  PROTOTYPE_ASSETS,
  PROTOTYPE_FRAME_POLICY,
  PROTOTYPE_SANDBOX,
  PROTOTYPE_VIEWPORT_SIZES,
} from "./frame.ts";

type RunFrame = CardToolContext["runFrame"];

/** The smallest and largest side of a custom viewport; the offscreen page is 1600 pixels. */
const SIDE = { min: 240, max: 1600 };

const Query = z.object({
  text: z.string().max(200).optional(),
  within: z.string().max(200).optional(),
  kind: z.string().max(64).optional(),
  closed: z.boolean().optional(),
  from: z.number().int().min(0).optional(),
});

const Side = z.number().int().positive().max(100_000);

const INPUT = {
  screen: z.string().max(64).optional(),
  viewport: z.enum(["desktop", "mobile"]).optional(),
  width: Side.optional(),
  height: Side.optional(),
  // ui-sdk checks each step's fields itself and says what to send instead.
  steps: z.array(z.record(z.string(), z.unknown())).min(1).max(30).optional(),
  query: Query.optional(),
  picture: z.boolean().optional(),
} satisfies z.ZodRawShape;

type InspectInput = {
  screen?: string;
  viewport?: keyof typeof PROTOTYPE_VIEWPORT_SIZES;
  width?: number;
  height?: number;
  steps?: Record<string, unknown>[];
  query?: z.infer<typeof Query>;
  picture?: boolean;
};

const value = (reply: FrameReply | undefined) =>
  !reply ? undefined : reply.ok ? reply.result : { error: reply.error };

const clamp = (side: number) => Math.min(SIDE.max, Math.max(SIDE.min, side));

/**
 * The frame size: the asked viewport, else the card's own (desktop for Fit), with a custom
 * width or height in place of either side.
 */
function frameSize(parts: PrototypeParts, input: InspectInput) {
  const named = input.viewport ?? (parts.meta.viewport === "mobile" ? "mobile" : "desktop");
  const [width, height] = PROTOTYPE_VIEWPORT_SIZES[named];
  return {
    width: input.width === undefined ? width : clamp(input.width),
    height: input.height === undefined ? height : clamp(input.height),
  };
}

/** The screen the frame ends on: the last one it navigated to, else the one it started on. */
function endScreen(ran: FrameRunResult, started: string | undefined) {
  const navigated = ran.messages.filter(
    (message) => message.type === "prototype:navigate" && typeof message.screen === "string",
  );
  return (navigated.at(-1)?.screen as string | undefined) ?? started;
}

function reported(ran: FrameRunResult) {
  return ran.messages.flatMap((message) =>
    message.type === "prototype:error" ? [String(message.message)] : [],
  );
}

/** Why the run cannot start on the asked screen, if it cannot. */
function refusal(names: string[], screen: string | undefined) {
  if (!names.length) return "This prototype has no screens yet; add one with edit_prototype.";
  if (screen !== undefined && !names.includes(screen))
    return `There is no screen named ${screen}. Its screens are ${names.join(", ")}.`;
  return undefined;
}

/**
 * What the frame runs after it starts: it waits for fonts and the first frames, runs the
 * steps and the query, then reports what the agent reads.
 */
const commandsFor = (input: InspectInput, snapshot: boolean) => [
  { type: "prototype:settle" },
  ...(input.steps ? [{ type: "prototype:act", input: { steps: input.steps } }] : []),
  ...(input.query ? [{ type: "prototype:query", input: input.query }] : []),
  ...(snapshot ? [{ type: "prototype:snapshot" }] : []),
  { type: "prototype:errors" },
];

/** The offscreen run of the saved prototype on a screen at a frame size, or why it cannot run. */
function prototypeRun(
  content: CardContent,
  input: InspectInput,
  { snapshot, scale }: { snapshot: boolean; scale?: number },
): { refused: string } | { run: FrameRun; parts: PrototypeParts } {
  const parts = prototypeParts(content);
  const refused = refusal(
    parts.screens.map((screen) => screen.name),
    input.screen,
  );
  if (refused) return { refused };
  const channel = crypto.randomUUID();
  return {
    parts,
    run: {
      html: assemblePrototypeHtml(content, {
        assetBaseUrl: PROTOTYPE_ASSETS,
        activeScreen: input.screen,
        channel,
        preview: true,
      }),
      channel,
      sandbox: PROTOTYPE_SANDBOX,
      policy: PROTOTYPE_FRAME_POLICY,
      ...frameSize(parts, input),
      ready: "prototype:ready",
      commands: commandsFor(input, snapshot),
      picture: input.picture !== false,
      ...(scale === undefined ? {} : { scale }),
    },
  };
}

const NOT_STARTED = "The prototype did not start within 10 seconds, so nothing ran.";

/** Runs the saved prototype offscreen and reports what ui-sdk's agent bridge sees in it. */
async function inspectPrototype(
  content: CardContent,
  input: InspectInput,
  runFrame: RunFrame,
): Promise<ToolAnswer> {
  const planned = prototypeRun(content, input, { snapshot: true });
  if ("refused" in planned) return { ok: false, text: planned.refused };
  const { run, parts } = planned;
  const ran = await runFrame(run);
  if (!ran.ready)
    return { ok: false, text: JSON.stringify({ error: NOT_STARTED, errors: reported(ran) }) };
  const reply = (type: string) =>
    value(ran.replies[run.commands.findIndex((command) => command.type === type)]);
  const result = {
    screen: endScreen(ran, startScreen(parts, input.screen)),
    viewport: { width: run.width, height: run.height },
    errors: reply("prototype:errors") ?? reported(ran),
    snapshot: reply("prototype:snapshot"),
    ...(input.steps ? { actResult: reply("prototype:act") } : {}),
    ...(input.query ? { queryResult: reply("prototype:query") } : {}),
  };
  return { ok: true, text: JSON.stringify(result), ...(ran.png ? { png: ran.png } : {}) };
}

/**
 * The read's picture: the default screen as it first renders at the card's viewport, and the
 * errors its scripts threw on the way.
 */
export const readPrototypePicture: ReadRun = async (content, runFrame) => {
  const planned = prototypeRun(content, {}, { snapshot: false });
  if ("refused" in planned) return { found: { picture: "None, because there are no screens." } };
  const { run, parts } = planned;
  const ran = await runFrame(run);
  if (!ran.ready) return { found: { picture: `None. ${NOT_STARTED}`, errors: reported(ran) } };
  const errors = value(ran.replies.at(-1));
  return {
    found: {
      picture: { screen: startScreen(parts), width: run.width, height: run.height },
      errors: Array.isArray(errors) ? errors : reported(ran),
    },
    ...(ran.png ? { png: ran.png } : {}),
  };
};

/**
 * Board cards can be resized large, zoomed in, and shown on high-DPI displays, so capturing at
 * 2x native pixel density keeps text and controls sharp without running live iframes on the board.
 */
const THUMBNAIL_SCALE = 2;

/**
 * The offscreen run behind the board's thumbnail: the default screen at the card's own
 * viewport, or desktop for Fit, as it first renders. Null for a prototype with no screens.
 */
export function prototypeThumbnail(content: CardContent): FrameRun | null {
  const planned = prototypeRun(content, {}, { snapshot: false, scale: THUMBNAIL_SCALE });
  return "refused" in planned ? null : planned.run;
}

export const inspectTool: ExtraCardTool = {
  name: "inspect_prototype",
  label: "Inspect prototype",
  description: [
    "Run the saved prototype offscreen the way the person's editor runs it, try it, and see it. It never changes the card.",
    `Each call starts the prototype over from the saved card, on \`screen\` (default: meta defaultScreen, else the first screen) at the \`viewport\` desktop (1280×800) or mobile (390×844; the default when meta viewport is mobile). \`width\` and \`height\` set either side instead, from ${SIDE.min} to ${SIDE.max} pixels. Then it runs \`steps\`, then \`query\`, through ui-sdk's agent bridge, and waits for the page to draw the result.`,
    "It returns the `screen` it ends on, the `viewport` size, the uncaught `errors`, a `snapshot` of every ui-sdk component on the page (ref, component, label, value, actions), `actResult` and `queryResult`, and a PNG picture of the frame unless `picture` is false.",
    'steps: [{"ref":"Name","action":"setValue","args":["Ada"]},{"ref":"Email me","action":"setChecked","args":[true]},{"ref":"Save","action":"press"},{"ref":"Plan","action":"expect","args":["Pro"]}]. ref is a snapshot ref such as c3, a label, row text or a kind; "Settings > Name" names one inside a tab, section or dialog. action is one of the component\'s snapshot actions, press to click it or a button inside it, or expect to check its value. Steps stop at the first that fails. Only ui-sdk components take steps; give plain controls a ui-sdk wrapper and an accessible name.',
    'query: {"text":"Europe","within":"Region","kind":"select","closed":true,"from":50} finds components and list choices by name.',
  ].join("\n"),
  input: INPUT,
  run: ({ content, runFrame }, input) => inspectPrototype(content, input as InspectInput, runFrame),
};
