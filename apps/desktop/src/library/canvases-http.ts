import type { IncomingMessage, ServerResponse } from "node:http";
import { ScopeError, decode } from "@irudd-scope/protocol";
import {
  CanvasesCommand,
  CanvasesReply,
  MAX_CANVASES_REPLY_BYTES,
  MAX_CANVASES_REQUEST_BYTES,
} from "@irudd-scope/protocol/canvases";

export type CanvasesHttpHandler = (
  command: CanvasesCommand,
  signal: AbortSignal,
) => Promise<CanvasesReply>;

export async function handleCanvasesHttp(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  handler: CanvasesHttpHandler | undefined,
): Promise<boolean> {
  if (!url.pathname.startsWith("/v1/canvases")) return false;
  if (url.search) throw new ScopeError(400, "Canvas routes do not accept query parameters.");
  if (url.pathname !== "/v1/canvases" || request.method !== "POST")
    throw new ScopeError(404, "Canvas endpoint not found.");
  if (!handler) throw new ScopeError(503, "Canvases are unavailable in this Scope.");

  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_CANVASES_REQUEST_BYTES)
      throw new ScopeError(413, "Canvas command exceeds 1 MiB.");
    parts.push(chunk);
  }
  let command: CanvasesCommand;
  try {
    command = decode(CanvasesCommand, JSON.parse(Buffer.concat(parts).toString("utf8")));
  } catch {
    throw new ScopeError(400, "Invalid canvas command.");
  }

  request.setTimeout(60_000);
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) controller.abort();
  };
  response.on("close", onClose);
  let replyValue: CanvasesReply;
  try {
    replyValue = decode(CanvasesReply, await handler(command, controller.signal));
  } finally {
    response.off("close", onClose);
  }

  const reply = JSON.stringify(replyValue);
  if (Buffer.byteLength(reply) > MAX_CANVASES_REPLY_BYTES)
    throw new ScopeError(413, "Canvas reply exceeds 32 MiB.");
  response.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(reply);
  return true;
}
