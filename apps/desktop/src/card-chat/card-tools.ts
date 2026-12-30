import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { CardTools, FrameRun, ReadRun } from "../canvas-records/card-types.ts";
import {
  BOARD_CARD_ID,
  type CanvasActor,
  type CanvasTarget,
  type CanvasWriteResult,
  type CardContent,
  type KeptField,
} from "../canvas-records/contract.ts";
import type { ChatTarget, ToolAnswer } from "./contract.ts";
import type { CanvasStore } from "../library/canvas-store.ts";
import type { CardImages } from "./card-image.ts";

/** The parameters of every card type's edit tool. */
export const EDIT_INPUT = {
  changes: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
  version: z.number().int().min(0).optional(),
  requestId: z.string().max(56).optional(),
} satisfies z.ZodRawShape;

const AGENT_REQUEST = /^[A-Za-z0-9_-]{1,56}$/;
/** Main's build folder, which holds the files card tools may read, such as dist/ui-sdk-docs. */
const BUNDLED = fileURLToPath(new URL(".", import.meta.url));
const POSITION = new Set(["x", "y", "w", "h"]);

const answer = (ok: boolean, value: unknown): ToolAnswer => ({
  ok,
  text: typeof value === "string" ? value : JSON.stringify(value),
});

type Announce = (
  tabId: string,
  target: CanvasTarget,
  actor: CanvasActor,
  result: CanvasWriteResult,
) => CanvasWriteResult;

/** The card tools behind every card chat: reads, agent edits, and undoing an agent's turn. */
export function cardToolService(
  canvases: CanvasStore,
  announce: Announce,
  images: CardImages | undefined,
  options: {
    findCardTools: (type: string) => CardTools | undefined;
    beforeEdit?: (target: ChatTarget) => string | null;
  },
) {
  async function card({ tabId, cardId }: ChatTarget) {
    const row = await canvases.card(tabId, cardId);
    const tools = row && options.findCardTools(row.type);
    if (!row || !tools) return null;
    const title = await canvases.cardTitle(tabId, cardId);
    return { row, tools, title };
  }

  const runFrame = (run: FrameRun) =>
    images ? images.run(run) : Promise.reject(new Error("Frames cannot run here."));

  /** The picture a read returns, with how it maps to the card, or why there is none. */
  async function pictureOf(type: string, content: CardContent) {
    if (!Object.keys(content).length) return { picture: "None, because the card is empty." };
    // The picture helps but is never needed, so a failure only leaves a note.
    const image = await images?.draw(type, content).catch(() => null);
    if (!image) return { picture: "No picture was available this time." };
    return {
      picture: {
        width: image.width,
        height: image.height,
        // Rounding would turn the tiny scale of a huge card into 0.
        scale: image.scale,
        left: round(image.left),
        top: round(image.top),
      },
      png: image.png,
    };
  }

  /** What a type's offscreen read run found, or a note when it could not run. */
  async function ranFor(run: ReadRun, content: CardContent) {
    try {
      return await run(content, runFrame);
    } catch {
      return { found: { picture: "No picture was available this time." }, png: undefined };
    }
  }

  return {
    /** The tools the card's type declares, or null when it has none. */
    async declared(target: ChatTarget): Promise<CardTools | null> {
      return (await card(target))?.tools ?? null;
    },

    async read(
      target: ChatTarget,
      input: Record<string, unknown>,
    ): Promise<{ answer: ToolAnswer; version?: number }> {
      const found = await card(target);
      if (!found) return { answer: answer(false, "This card is gone.") };
      const { row, tools, title } = found;
      const parsed = parse(tools.read.input ?? {}, input);
      if (typeof parsed === "string") return { answer: answer(false, parsed) };
      const shown = tools.read.run
        ? await ranFor(tools.read.run, row.content)
        : tools.read.picture === false
          ? undefined
          : await pictureOf(row.type, row.content).then(({ png, ...found }) => ({ found, png }));
      return {
        answer: {
          ...answer(true, {
            title,
            version: row.version,
            ...shown?.found,
            ...(tools.describe(row.content, parsed) as object),
          }),
          ...(shown?.png ? { png: shown.png } : {}),
        },
        version: row.version,
      };
    },

    /**
     * Applies an agent's changes at once, as part of its turn. `lastRead` is the version this
     * chat last read; a change says which version it was made from, or is checked against that.
     */
    async edit(
      target: ChatTarget,
      turnId: string,
      call: Record<string, unknown>,
      lastRead: number | undefined,
    ): Promise<{ answer: ToolAnswer; changes: string[] }> {
      const refusal = options?.beforeEdit?.(target);
      if (refusal) return { answer: answer(false, refusal), changes: [] };
      const input = editInput(call);
      const canvasTarget = { card: target.cardId };
      if (input.requestId !== undefined && !AGENT_REQUEST.test(input.requestId))
        return {
          answer: answer(false, "requestId must be 1 to 56 letters, digits, - or _."),
          changes: [],
        };
      const request = { changes: input.changes, version: input.version ?? null };
      const requestId = `agent-${input.requestId ?? randomUUID().replaceAll("-", "")}`;
      if (input.requestId !== undefined) {
        const saved = await canvases.answered(target.tabId, canvasTarget, requestId, request);
        if (saved) return { answer: result(saved), changes: [] };
      }
      const found = await card(target);
      if (!found) return { answer: answer(false, "This card is gone."), changes: [] };
      const planned = found.tools.plan(found.row.content, input.changes);
      if ("error" in planned) return { answer: answer(false, planned.error), changes: [] };
      if (!planned.ops.length) return { answer: answer(false, "Nothing to change."), changes: [] };
      const written = announce(
        target.tabId,
        canvasTarget,
        "agent",
        await canvases.change(
          {
            tabId: target.tabId,
            requestId,
            target: canvasTarget,
            base: input.version ?? lastRead ?? found.row.version,
            label: planned.summary.join(", ").slice(0, 160) || "Agent change",
            ops: planned.ops,
          },
          "agent",
          { turnId, request, warnings: planned.warnings },
        ),
      );
      return {
        answer: result(written),
        changes: written.ok ? planned.summary : [],
      };
    },

    /** Runs one of the card type's extra tools, which never change the card. */
    async extra(target: ChatTarget, name: string, input: Record<string, unknown>) {
      const found = await card(target);
      if (!found) return answer(false, "This card is gone.");
      const tool = found.tools.extra?.find((entry) => entry.name === name);
      if (!tool) return answer(false, `This card has no tool named ${name}.`);
      const parsed = parse(tool.input, input);
      if (typeof parsed === "string") return answer(false, parsed);
      const { row, title } = found;
      try {
        return await tool.run(
          { title, version: row.version, content: row.content, readBundled, runFrame },
          parsed,
        );
      } catch (error) {
        return answer(
          false,
          `${name} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },

    /** Undoes an agent turn on its card and says what it kept because someone changed it since. */
    async undoTurn(target: ChatTarget, turnId: string): Promise<string[]> {
      if (target.cardId === BOARD_CARD_ID) {
        const undone = await canvases.undoBoardTurn(target.tabId, turnId, `undo-${turnId}`);
        if (!undone.ok) throw new Error(undone.message);
        const notices = new Set<string>();
        const snapshot = await canvases.snapshot(target.tabId).catch(() => null);
        for (const entry of undone.entries) {
          announce(target.tabId, entry.target, "person", entry.result);
          if (!entry.result.kept.length) continue;
          const content =
            "board" in entry.target
              ? (snapshot?.board.cards ?? {})
              : (snapshot?.cards[entry.target.card]?.content ?? {});
          for (const notice of keptNotices(
            entry.result.kept,
            content as Record<string, Record<string, unknown>>,
          )) {
            notices.add(notice);
          }
        }
        return [...notices];
      }
      const written = announce(
        target.tabId,
        { card: target.cardId },
        "person",
        await canvases.undoTurn(target.tabId, target.cardId, turnId, `undo-${turnId}`),
      );
      if (!written.ok) throw new Error(written.message);
      const found = await card(target);
      return keptNotices(written.kept, found?.row.content ?? {});
    },
  };
}

export type CardToolService = ReturnType<typeof cardToolService>;

/** Reads a file inside main's build folder; a path that leaves it is refused. */
function readBundled(path: string): Promise<string> {
  const file = resolve(BUNDLED, path);
  const inside = relative(BUNDLED, file);
  if (!inside || inside.startsWith("..") || isAbsolute(inside))
    return Promise.reject(new Error(`${path} is not a bundled file.`));
  return readFile(file, "utf8");
}

/** The parsed parameters, or what is wrong with them. */
function parse(params: z.ZodRawShape, input: Record<string, unknown>) {
  const parsed = z.object(params).safeParse(input);
  return parsed.success
    ? parsed.data
    : `The input is not valid: ${z.prettifyError(parsed.error).slice(0, 600)}`;
}

/**
 * The parts of an edit call Scope reads. The changes go to the card type's `plan`, which checks
 * them; a version or requestId of the wrong type is left out.
 */
function editInput(input: Record<string, unknown>) {
  return {
    changes: input.changes,
    ...(Number.isInteger(input.version) ? { version: input.version as number } : {}),
    ...(typeof input.requestId === "string" ? { requestId: input.requestId } : {}),
  };
}

const round = (value: number) => Math.round(value * 1000) / 1000;

function result(written: CanvasWriteResult): ToolAnswer {
  if (!written.ok) return answer(false, `Refused (${written.code}): ${written.message}`);
  // Records added without a ref get names starting with an underscore, which agents never see.
  const refs = Object.fromEntries(
    Object.entries(written.refs)
      .map(([name, id]) => [name.slice(1), id])
      .filter(([name]) => !name.startsWith("_")),
  );
  return answer(true, {
    version: written.version,
    ...(Object.keys(refs).length ? { refs } : {}),
    ...(written.warnings ? { warnings: written.warnings } : {}),
  });
}

function keptNotices(kept: readonly KeptField[], content: Record<string, Record<string, unknown>>) {
  const notices = new Set<string>();
  for (const { id, field } of kept) {
    const record = content[id];
    const name =
      (typeof record?.title === "string" && record.title.trim().slice(0, 40)) ||
      (typeof record?.text === "string" && record.text.trim().split("\n")[0].slice(0, 40)) ||
      (typeof record?.label === "string" && record.label) ||
      "a record";
    if (field && (POSITION.has(field) || field === "parentId" || field === "order"))
      notices.add(`Kept ${name} where you moved it.`);
    else if (field === "text" || field === "label" || field === "body" || field === "title")
      notices.add(`Kept your text in ${name}.`);
    else notices.add(`Kept your change to ${name}.`);
  }
  return [...notices];
}
