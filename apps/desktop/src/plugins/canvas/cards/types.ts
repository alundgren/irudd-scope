import type { z } from "zod";
import type { ToolAnswer } from "../chat/harness.ts";
import type { CanvasOp, CardContent } from "../contract.ts";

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

/** The card as an extra tool sees it when the agent calls it. */
export type CardToolContext = {
  title: string;
  version: number;
  content: CardContent;
  /** Reads a file Scope ships in its build folder, such as bundled docs. It refuses other paths. */
  readBundled: (path: string) => Promise<string>;
};

/** A read-only tool a card type adds beside its read and edit tools, such as a catalog lookup. */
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
