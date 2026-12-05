import { z } from "zod";
import type { ToolAnswer } from "../../chat/harness.ts";
import type { CardContent } from "../../contract.ts";
import type { CardToolContext, ExtraCardTool, FrameReply, FrameRunResult } from "../types.ts";
import { assemblePrototypeHtml, prototypeParts, startScreen } from "./assemble.ts";
import {
  PROTOTYPE_ASSETS,
  PROTOTYPE_FRAME_POLICY,
  PROTOTYPE_SANDBOX,
  PROTOTYPE_VIEWPORT_SIZES,
} from "./frame.ts";

type Viewport = keyof typeof PROTOTYPE_VIEWPORT_SIZES;

const Query = z.object({
  text: z.string().max(200).optional(),
  within: z.string().max(200).optional(),
  kind: z.string().max(64).optional(),
  closed: z.boolean().optional(),
  from: z.number().int().min(0).optional(),
});

const INPUT = {
  screen: z.string().max(64).optional(),
  viewport: z.enum(["desktop", "mobile"]).optional(),
  // ui-sdk checks each step's fields itself and says what to send instead.
  steps: z.array(z.record(z.string(), z.unknown())).min(1).max(30).optional(),
  query: Query.optional(),
  picture: z.boolean().optional(),
} satisfies z.ZodRawShape;

const value = (reply: FrameReply | undefined) =>
  !reply ? undefined : reply.ok ? reply.result : { error: reply.error };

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

type RunInput = {
  screen?: string;
  viewport?: Viewport;
  steps?: Record<string, unknown>[];
  query?: z.infer<typeof Query>;
  picture?: boolean;
};

/** Why the run cannot start on the asked screen, if it cannot. */
function refusal(names: string[], screen: string | undefined) {
  if (!names.length) return "This prototype has no screens yet; add one with edit_prototype.";
  if (screen !== undefined && !names.includes(screen))
    return `There is no screen named ${screen}. Its screens are ${names.join(", ")}.`;
  return undefined;
}

/** What the frame runs after it starts: the steps, the query, then what the agent reads. */
const commandsFor = (input: RunInput) => [
  ...(input.steps ? [{ type: "prototype:act", input: { steps: input.steps } }] : []),
  ...(input.query ? [{ type: "prototype:query", input: input.query }] : []),
  { type: "prototype:snapshot" },
  { type: "prototype:errors" },
];

/** Runs the saved prototype offscreen and reports what ui-sdk's agent bridge sees in it. */
async function runPrototype(
  content: CardContent,
  input: RunInput,
  runFrame: CardToolContext["runFrame"],
): Promise<ToolAnswer> {
  const parts = prototypeParts(content);
  const refused = refusal(
    parts.screens.map((screen) => screen.name),
    input.screen,
  );
  if (refused) return { ok: false, text: refused };
  const viewport: Viewport =
    input.viewport ?? (parts.meta.viewport === "mobile" ? "mobile" : "desktop");
  const [width, height] = PROTOTYPE_VIEWPORT_SIZES[viewport];
  const commands = commandsFor(input);
  const ran = await runFrame({
    html: assemblePrototypeHtml(content, {
      assetBaseUrl: PROTOTYPE_ASSETS,
      activeScreen: input.screen,
    }),
    sandbox: PROTOTYPE_SANDBOX,
    policy: PROTOTYPE_FRAME_POLICY,
    width,
    height,
    ready: "prototype:ready",
    commands,
    picture: input.picture !== false,
  });
  if (!ran.ready)
    return {
      ok: false,
      text: JSON.stringify({
        error: "The prototype did not start within 10 seconds, so nothing ran.",
        errors: reported(ran),
      }),
    };
  const reply = (type: string) => value(ran.replies[commands.findIndex((c) => c.type === type)]);
  const result = {
    screen: endScreen(ran, startScreen(parts, input.screen)),
    viewport,
    ...(input.steps ? { act: reply("prototype:act") } : {}),
    ...(input.query ? { query: reply("prototype:query") } : {}),
    snapshot: reply("prototype:snapshot"),
    errors: reply("prototype:errors") ?? reported(ran),
    ...(ran.png ? { picture: { width, height } } : {}),
  };
  return { ok: true, text: JSON.stringify(result), ...(ran.png ? { png: ran.png } : {}) };
}

export const runTool: ExtraCardTool = {
  name: "run_prototype",
  label: "Run prototype",
  description: [
    "Run the saved prototype offscreen the way the person's editor runs it, try it, and see it. It never changes the card.",
    "Each call starts the prototype over from the saved card, on `screen` (default: meta defaultScreen, else the first screen) at the `viewport` desktop (1280×800) or mobile (390×844; the default when meta viewport is mobile). Then it runs `steps`, then `query`, through ui-sdk's agent bridge.",
    "It returns `act` and `query` results, a `snapshot` of every ui-sdk component on the page (ref, component, label, value, actions), the uncaught `errors`, the `screen` it ends on, and a PNG picture of the frame unless `picture` is false.",
    'steps: [{"ref":"Email me","action":"setChecked","args":[true]},{"ref":"Save","action":"press"},{"ref":"Plan","action":"expect","args":["Pro"]}]. ref is a snapshot ref such as c3, a label, row text or a kind; "Settings > Name" names one inside a tab, section or dialog. action is one of the component\'s snapshot actions, press to click it or a button inside it, or expect to check its value. Steps stop at the first that fails. Only ui-sdk components take steps; give plain controls a ui-sdk wrapper and an accessible name.',
    'query: {"text":"Europe","within":"Region","kind":"select","closed":true,"from":50} finds components and list choices by name.',
  ].join("\n"),
  input: INPUT,
  run: ({ content, runFrame }, input) => runPrototype(content, input as RunInput, runFrame),
};
