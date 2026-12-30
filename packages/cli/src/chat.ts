import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import { CanvasTabId } from "@irudd-scope/protocol/canvases";
import { ChatCardId, ChatCommand, MAX_CHAT_REQUEST_BYTES } from "@irudd-scope/protocol/chat";
import type { ScopeClient } from "@irudd-scope/protocol/client";

export const ChatGuide = {
  pair: "Pair a T3 Code agent/subagent with a Scope card, app (`app`), or whole canvas (`board`) chat. On the same machine as T3 Code, omit `--webhook-url` to deliver directly via T3 Code's local CLI (`--thread-id` defaults to `T3CODE_THREAD_ID`): `irudd-scope chat pair TAB_ID CARD_ID|board|app --label LABEL [--thread-id ID] [--no-open]`. For remote / T3 Connect pairing, pass `--webhook-url URL [--webhook-secret SECRET] [--signature-header H] [--signature-prefix P] [--signature-encoding hex|base64]`.",
  status:
    "List active paired chat sessions: `irudd-scope chat status [TAB_ID] [CARD_ID|board|app]`.",
  post: "Post an agent reply or notice into a paired Scope chat: `irudd-scope chat post TAB_ID CARD_ID|board|app TEXT [--session ID] [--kind agent|notice]`.",
  tool: "Report a tool activity line in a paired Scope chat: `irudd-scope chat tool TAB_ID CARD_ID|board|app --tool-id ID --name NAME --state running|done|failed [--detail TEXT] [--error TEXT] [--session ID]`.",
  finish:
    "Finish the current paired turn (enabling Undo turn for canvas/card edits): `irudd-scope chat finish TAB_ID CARD_ID|board|app [--turn-id ID] [--state done|stopped|failed] [--error TEXT] [--session ID]`. `--turn-id` is the `turnId` from the person's message and is required while that message waits for an answer.",
  readImage:
    "Save a user-attached image from a paired chat message: `irudd-scope chat read-image TAB_ID CARD_ID|board|app IMAGE_ID --output FILE`.",
  unpair:
    "Unpair from a Scope card, app, or canvas chat: `irudd-scope chat unpair TAB_ID CARD_ID|board|app [--session ID] [--reason TEXT]`.",
  apply: "Send a validated `ChatCommand` JSON request file: `irudd-scope chat apply REQUEST.json`.",
  schema: Schema.toJsonSchemaDocument(ChatCommand, { onExcessProperty: "error" }).schema,
};

export type ChatCliOptions = {
  readonly label?: string;
  readonly "webhook-url"?: string;
  readonly "webhook-secret"?: string;
  readonly "signature-header"?: string;
  readonly "signature-prefix"?: string;
  readonly "signature-encoding"?: string;
  readonly "thread-id"?: string;
  readonly "no-open"?: boolean;
  readonly session?: string;
  readonly "turn-id"?: string;
  readonly kind?: string;
  readonly "tool-id"?: string;
  readonly name?: string;
  readonly detail?: string;
  readonly state?: string;
  readonly error?: string;
  readonly reason?: string;
  readonly output?: string;
};

export async function chatCommand(
  client: ScopeClient,
  positionals: string[],
  values: ChatCliOptions,
  signal: AbortSignal,
) {
  const [, subcommand, arg1, arg2, arg3] = positionals;

  if (subcommand === "apply") {
    if (!arg1) throw new Error("Provide a request JSON file. Use `irudd-scope chat guide`.");
    if ((await stat(arg1)).size > MAX_CHAT_REQUEST_BYTES) {
      throw new Error("Chat command exceeds 256 KiB.");
    }
    const raw = JSON.parse(await readFile(arg1, { encoding: "utf8", signal })) as unknown;
    return client.chat(decode(ChatCommand, raw));
  }

  if (subcommand === "status") {
    return client.chat({
      action: "status",
      ...(arg1 ? { tabId: decode(CanvasTabId, arg1) } : {}),
      ...(arg2 ? { cardId: decode(ChatCardId, arg2) } : {}),
    });
  }

  if (subcommand === "pair") {
    if (!arg1 || !arg2) {
      throw new Error(
        "Use `irudd-scope chat pair TAB_ID CARD_ID --label LABEL [--thread-id ID | --webhook-url URL]`.",
      );
    }
    if (!values.label) throw new Error("`chat pair` requires `--label LABEL`.");
    const webhookUrl = values["webhook-url"]?.trim() || undefined;
    const threadId =
      values["thread-id"]?.trim() || process.env.T3CODE_THREAD_ID?.trim() || undefined;
    if (!webhookUrl && !threadId) {
      throw new Error(
        "`chat pair` requires `--thread-id ID` (auto-detected from `T3CODE_THREAD_ID` inside T3 Code) or `--webhook-url URL`.",
      );
    }
    const encoding = values["signature-encoding"];
    if (encoding !== undefined && encoding !== "hex" && encoding !== "base64") {
      throw new Error("`--signature-encoding` must be `hex` or `base64`.");
    }
    return client.chat({
      action: "pair",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(ChatCardId, arg2),
      label: values.label,
      ...(webhookUrl ? { webhookUrl } : {}),
      ...(values["webhook-secret"] ? { webhookSecret: values["webhook-secret"] } : {}),
      ...(values["signature-header"] ? { signatureHeader: values["signature-header"] } : {}),
      ...(values["signature-prefix"] !== undefined
        ? { signaturePrefix: values["signature-prefix"] }
        : {}),
      ...(encoding ? { signatureEncoding: encoding } : {}),
      ...(threadId ? { threadId } : {}),
      ...(values["no-open"] ? { openChat: false } : {}),
    });
  }

  if (subcommand === "post") {
    if (!arg1 || !arg2 || !arg3) {
      throw new Error("Use `irudd-scope chat post TAB_ID CARD_ID TEXT`.");
    }
    const kind = values.kind;
    if (kind !== undefined && kind !== "agent" && kind !== "notice") {
      throw new Error("`--kind` must be `agent` or `notice`.");
    }
    return client.chat({
      action: "post",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(ChatCardId, arg2),
      text: arg3,
      ...(values.session ? { sessionId: values.session } : {}),
      ...(kind ? { kind } : {}),
    });
  }

  if (subcommand === "tool") {
    if (!arg1 || !arg2) {
      throw new Error(
        "Use `irudd-scope chat tool TAB_ID CARD_ID --tool-id ID --name NAME --state running|done|failed`.",
      );
    }
    if (!values["tool-id"] || !values.name) {
      throw new Error("`chat tool` requires `--tool-id ID` and `--name NAME`.");
    }
    const state = values.state ?? "done";
    if (state !== "running" && state !== "done" && state !== "failed") {
      throw new Error("`--state` must be `running`, `done`, or `failed`.");
    }
    return client.chat({
      action: "tool",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(ChatCardId, arg2),
      toolId: values["tool-id"],
      name: values.name,
      state,
      ...(values.detail !== undefined ? { detail: values.detail } : {}),
      ...(values.error !== undefined ? { error: values.error } : {}),
      ...(values.session ? { sessionId: values.session } : {}),
    });
  }

  if (subcommand === "finish") {
    if (!arg1 || !arg2) {
      throw new Error(
        "Use `irudd-scope chat finish TAB_ID CARD_ID [--turn-id ID] [--state done|stopped|failed]`.",
      );
    }
    const state = values.state;
    if (state !== undefined && state !== "done" && state !== "stopped" && state !== "failed") {
      throw new Error("`--state` must be `done`, `stopped`, or `failed`.");
    }
    return client.chat({
      action: "finish",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(ChatCardId, arg2),
      ...(values["turn-id"] ? { turnId: values["turn-id"] } : {}),
      ...(state ? { state } : {}),
      ...(values.error !== undefined ? { error: values.error } : {}),
      ...(values.session ? { sessionId: values.session } : {}),
    });
  }

  if (subcommand === "read-image") {
    if (!arg1 || !arg2 || !arg3) {
      throw new Error("Use `irudd-scope chat read-image TAB_ID CARD_ID IMAGE_ID --output FILE`.");
    }
    const reply = await client.chat({
      action: "read-image",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(ChatCardId, arg2),
      imageId: decode(CanvasTabId, arg3),
    });
    if (reply.type === "image" && values.output) {
      const bytes = Buffer.from(reply.base64, "base64");
      await mkdir(dirname(values.output), { recursive: true });
      await writeFile(values.output, bytes);
      return {
        id: reply.id,
        mediaType: reply.mediaType,
        output: values.output,
        bytes: bytes.byteLength,
      };
    }
    return reply;
  }

  if (subcommand === "unpair") {
    if (!arg1 || !arg2) {
      throw new Error("Use `irudd-scope chat unpair TAB_ID CARD_ID [--reason TEXT]`.");
    }
    return client.chat({
      action: "unpair",
      tabId: decode(CanvasTabId, arg1),
      cardId: decode(ChatCardId, arg2),
      ...(values.session ? { sessionId: values.session } : {}),
      ...(values.reason ? { reason: values.reason } : {}),
    });
  }

  throw new Error(
    "Use `irudd-scope chat guide|pair|status|post|tool|finish|read-image|unpair|apply`.",
  );
}
