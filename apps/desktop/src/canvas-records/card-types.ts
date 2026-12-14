import type { z } from "zod";
import type { ToolAnswer } from "../card-chat/contract.ts";
import type { CanvasOp, CardContent } from "./contract.ts";

/** What main and the views know about a card type, without React or Electron. */
export type CardTypeContract = {
  /** Stored in every card of this type forever. */
  type: string;
  version: number;
  label: string;
  /** Throws when one record is not valid for this type. */
  validate: (record: Record<string, unknown>) => void;
  /** Rules about the whole content, such as a connector pointing at a missing box. */
  check: (content: CardContent) => string[];
  /** The content of a new card. */
  empty: () => CardContent;
  limits: { records: number; textChars: number };
};

/**
 * A document to run offscreen in a sandboxed frame of a fixed size, and the commands to send
 * it once it is ready. Each command goes to the frame as `{ type, id, input, channel }` and
 * waits for the frame to answer `{ id, ok, result, channel }` or `{ id, ok: false, error, channel }`.
 */
export type FrameRun = {
  html: string;
  /** Per-run channel nonce stamped on commands and validated on incoming frame messages. */
  channel: string;
  /** The frame's `sandbox` and `csp` attributes. */
  sandbox: string;
  policy: string;
  width: number;
  height: number;
  /** The `type` of the message the frame posts once it listens for commands. */
  ready: string;
  commands: readonly { type: string; input?: unknown }[];
  /** Whether to return a PNG of the frame after the last command. */
  picture: boolean;
  /** The picture's size as a share of the frame's; 1 when left out. */
  scale?: number;
};

export type FrameReply = { ok: true; result: unknown } | { ok: false; error: string };

export type FrameRunResult = {
  /** False when the frame never said it was ready, so no command ran. */
  ready: boolean;
  /** One reply per command, in order. */
  replies: FrameReply[];
  /** The other messages the frame posted, oldest first, such as the errors it reported. */
  messages: Record<string, unknown>[];
  /** The frame as base64 PNG, when asked for. */
  png?: string;
};

/** The card as an extra tool sees it when the agent calls it. */
export type CardToolContext = {
  title: string;
  version: number;
  content: CardContent;
  /** Reads a file Scope ships in its build folder, such as bundled docs. It refuses other paths. */
  readBundled: (path: string) => Promise<string>;
  /** Runs a document in a sandboxed frame offscreen, one call at a time; see FrameRun. */
  runFrame: (run: FrameRun) => Promise<FrameRunResult>;
};

/**
 * Runs the saved card offscreen for a read in place of the chat image. `found` joins the read's
 * answer, and `png` is its picture.
 */
export type ReadRun = (
  content: CardContent,
  runFrame: CardToolContext["runFrame"],
) => Promise<{ found: Record<string, unknown>; png?: string }>;

/**
 * A tool a card type adds beside its read and edit tools, such as a catalog lookup. It never
 * changes the card.
 */
export type ExtraCardTool = {
  /** The tool's name as agents call it. */
  name: string;
  /** What the chat panel shows while the tool runs. */
  label: string;
  description: string;
  /** Checked before `run`, which gets the parsed values. */
  input: z.ZodRawShape;
  run: (context: CardToolContext, input: Record<string, unknown>) => Promise<ToolAnswer>;
};

/**
 * How agents read and change a card type through the card chat's tools. Each type names its
 * own tools; the chat binds them and handles versions, retries and turn undo the same way.
 */
export type CardTools = {
  read: {
    name: string;
    label: string;
    description: string;
    /** Optional parameters, checked and then passed to `describe`. */
    input?: z.ZodRawShape;
    /** False for a type whose card chat image draws nothing, so reads skip the picture. */
    picture?: boolean;
    /** Takes the read's picture by running the card offscreen instead of drawing it. */
    run?: ReadRun;
  };
  edit: { name: string; label: string; description: string };
  extra?: readonly ExtraCardTool[];
  /** The content as an agent reads it. `input` holds the read tool's parsed parameters. */
  describe: (content: CardContent, input: Record<string, unknown>) => unknown;
  /** Turns an agent's changes into ops, or says why it can't. */
  plan: (
    content: CardContent,
    changes: unknown,
  ) => { ops: CanvasOp[]; warnings: string[]; summary: string[] } | { error: string };
};
