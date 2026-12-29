import type { IncomingMessage, ServerResponse } from "node:http";
import { ScopeError, decode } from "@irudd-scope/protocol";
import {
  ChatCommand,
  ChatReply,
  MAX_CHAT_REPLY_BYTES,
  MAX_CHAT_REQUEST_BYTES,
} from "@irudd-scope/protocol/chat";

export type ChatHttpHandler = (command: ChatCommand, signal: AbortSignal) => Promise<ChatReply>;

export async function handleChatHttp(
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  handler: ChatHttpHandler | undefined,
): Promise<boolean> {
  if (!url.pathname.startsWith("/v1/chat")) return false;
  if (url.search) throw new ScopeError(400, "Chat routes do not accept query parameters.");
  if (url.pathname !== "/v1/chat" || request.method !== "POST")
    throw new ScopeError(404, "Chat endpoint not found.");
  if (!handler) throw new ScopeError(503, "Paired chat is unavailable in this Scope.");

  const parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_CHAT_REQUEST_BYTES) throw new ScopeError(413, "Chat command exceeds 256 KiB.");
    parts.push(chunk);
  }
  let command: ChatCommand;
  try {
    command = decode(ChatCommand, JSON.parse(Buffer.concat(parts).toString("utf8")));
  } catch {
    throw new ScopeError(400, "Invalid chat command.");
  }

  request.setTimeout(30_000);
  const controller = new AbortController();
  const onClose = () => {
    if (!response.writableEnded) controller.abort();
  };
  response.on("close", onClose);
  let replyValue: ChatReply;
  try {
    replyValue = decode(ChatReply, await handler(command, controller.signal));
  } finally {
    response.off("close", onClose);
  }

  const reply = JSON.stringify(replyValue);
  if (Buffer.byteLength(reply) > MAX_CHAT_REPLY_BYTES)
    throw new ScopeError(413, "Chat reply exceeds 32 MiB.");
  response.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(reply);
  return true;
}
