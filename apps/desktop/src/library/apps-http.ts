import type { IncomingMessage, ServerResponse } from "node:http";
import { ScopeError, decode } from "@irudd-scope/protocol";
import {
  AppsCommand,
  AppsReply,
  MAX_APPS_REPLY_BYTES,
  MAX_APPS_REQUEST_BYTES,
} from "@irudd-scope/protocol/apps";

export type AppsHttpHandler = (command: AppsCommand, signal: AbortSignal) => Promise<AppsReply>;

export async function handleAppsHttp(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  handler: AppsHttpHandler | undefined,
): Promise<boolean> {
  if (!url.pathname.startsWith("/v1/apps")) return false;
  if (url.search) throw new ScopeError(400, "App routes do not accept query parameters.");
  if (url.pathname !== "/v1/apps" || request.method !== "POST")
    throw new ScopeError(404, "App endpoint not found.");
  if (!handler) throw new ScopeError(503, "Apps are unavailable in this Scope.");

  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_APPS_REQUEST_BYTES) throw new ScopeError(413, "App command exceeds 256 KiB.");
    parts.push(chunk);
  }
  let command: AppsCommand;
  try {
    command = decode(AppsCommand, JSON.parse(Buffer.concat(parts).toString("utf8")));
  } catch {
    throw new ScopeError(400, "Invalid app command.");
  }

  request.setTimeout(60_000);
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) controller.abort();
  };
  response.on("close", onClose);
  let replyValue: AppsReply;
  try {
    replyValue = decode(AppsReply, await handler(command, controller.signal));
  } finally {
    response.off("close", onClose);
  }

  const reply = JSON.stringify(replyValue);
  if (Buffer.byteLength(reply) > MAX_APPS_REPLY_BYTES)
    throw new ScopeError(413, "App reply exceeds 32 MiB.");
  response.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(reply);
  return true;
}
