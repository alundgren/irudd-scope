import { createHmac } from "node:crypto";
import type { ChatImageRef, OpenCardContext } from "./contract.ts";

export type PairedWebhookConfig = {
  readonly url: string;
  readonly secret?: string;
  readonly signatureHeader?: string;
  readonly signaturePrefix?: string;
  readonly signatureEncoding?: "hex" | "base64";
};

export type PairedWebhookPayload =
  | {
      readonly event: "message";
      readonly sessionId: string;
      readonly tabId: string;
      readonly cardId: string;
      readonly turnId: string;
      readonly text: string;
      readonly images: readonly ChatImageRef[];
      readonly openCard?: OpenCardContext;
      readonly sentAt: string;
    }
  | {
      readonly event: "stop";
      readonly sessionId: string;
      readonly tabId: string;
      readonly cardId: string;
      readonly turnId?: string;
      readonly sentAt: string;
    }
  | {
      readonly event: "unpaired";
      readonly sessionId: string;
      readonly tabId: string;
      readonly cardId: string;
      readonly reason?: string;
      readonly sentAt: string;
    };

export type WebhookDeliver = (
  config: PairedWebhookConfig,
  payload: PairedWebhookPayload,
) => Promise<void>;

const WEBHOOK_TIMEOUT_MS = 15_000;
const DEFAULT_SIGNATURE_HEADER = "X-Scope-Signature-256";

/** Signs a serialized JSON body with HMAC-SHA256 when a shared secret is configured. */
export function signWebhookBody(
  body: string,
  config: Pick<
    PairedWebhookConfig,
    "secret" | "signatureHeader" | "signaturePrefix" | "signatureEncoding"
  >,
): { header: string; value: string } | null {
  if (!config.secret) return null;
  const encoding = config.signatureEncoding ?? "hex";
  const digest = createHmac("sha256", config.secret).update(body, "utf8").digest(encoding);
  const header = config.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
  const prefix = config.signaturePrefix ?? (encoding === "hex" ? "sha256=" : "");
  return { header, value: `${prefix}${digest}` };
}

/** Delivers one paired-chat event to a validated T3 Code webhook URL. */
export const deliverChatWebhook: WebhookDeliver = async (config, payload) => {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "irudd-scope",
  };
  const signature = signWebhookBody(body, config);
  if (signature) headers[signature.header] = signature.value;
  let response: Response;
  try {
    response = await fetch(config.url, {
      method: "POST",
      headers,
      body,
      // A redirect could lead to an address that pairing would have refused.
      redirect: "manual",
      signal: AbortSignal.timeout(WEBHOOK_TIMEOUT_MS),
    });
  } catch {
    throw new Error(
      "Could not reach the paired T3 Code agent. Check that T3 Code is running, or unpair it.",
    );
  }
  if (!response.ok) {
    throw new Error(
      `The paired T3 Code agent refused the message (HTTP ${response.status}). Check the agent thread, or unpair it.`,
    );
  }
};
