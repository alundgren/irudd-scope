import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import { validateT3ThreadId } from "@irudd-scope/protocol/chat";
import { BOARD_CARD_ID } from "../canvas-records/contract.ts";
import type { PairedWebhookPayload } from "./webhook.ts";

export type T3ThreadDeliver = (threadId: string, payload: PairedWebhookPayload) => Promise<void>;

const T3_SEND_TIMEOUT_MS = 30_000;
const MAX_CLI_ERROR_CHARS = 300;

/** Resolves T3 Code's installed local CLI launcher under T3CODE_HOME or ~/.t3/bin. */
export function resolveT3CliPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const pathMod = platform === "win32" ? win32 : posix;
  const baseDir = env.T3CODE_HOME?.trim() || pathMod.join(home, ".t3");
  return pathMod.join(baseDir, "bin", platform === "win32" ? "t3.cmd" : "t3");
}

/** Checks that T3 Code's local CLI launcher exists and can be invoked. */
export async function checkT3CliAvailable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): Promise<string> {
  const cliPath = resolveT3CliPath(env, platform, home);
  try {
    await access(cliPath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return cliPath;
  } catch {
    throw new Error(
      `T3 Code CLI was not found at ${cliPath}. Open T3 Code once to install its CLI, or pass --webhook-url instead.`,
    );
  }
}

/** Formats a Scope paired-chat event as a concise self-contained prompt for `t3 thread send`. */
export function formatT3ThreadMessage(payload: PairedWebhookPayload): string {
  const isBoard = payload.cardId === BOARD_CARD_ID;
  if (payload.event === "message") {
    const lines = [
      "[Scope chat message]",
      `sessionId: ${payload.sessionId}`,
      `tabId: ${payload.tabId}`,
      `cardId: ${payload.cardId}`,
      `turnId: ${payload.turnId}`,
    ];
    if (payload.openCard) {
      lines.push(`openCard: ${JSON.stringify(payload.openCard)}`);
    }
    if (payload.images.length > 0) {
      lines.push(`images: ${JSON.stringify(payload.images)}`);
    }
    lines.push("", payload.text, "");
    if (isBoard) {
      lines.push(
        `This chat is paired with the whole canvas (\`${BOARD_CARD_ID}\`). Pass \`--turn-id ${payload.turnId}\` on \`irudd-scope canvas add-card|arrange|edit|set-prototype\` edits, reply to \`${BOARD_CARD_ID}\` with \`irudd-scope chat post ${payload.tabId} ${BOARD_CARD_ID} "<reply>" --session ${payload.sessionId}\`, and close the turn with \`irudd-scope chat finish ${payload.tabId} ${BOARD_CARD_ID} --session ${payload.sessionId} --turn-id ${payload.turnId}\`.`,
      );
    } else {
      lines.push(
        `Reply in Scope with \`irudd-scope chat post ${payload.tabId} ${payload.cardId} "<reply>" --session ${payload.sessionId}\` (after any \`irudd-scope canvas\` edits) and close the turn with \`irudd-scope chat finish ${payload.tabId} ${payload.cardId} --session ${payload.sessionId} --turn-id ${payload.turnId}\`.`,
      );
    }
    return lines.join("\n");
  }
  if (payload.event === "stop") {
    return [
      "[Scope chat stop requested]",
      `sessionId: ${payload.sessionId}`,
      `tabId: ${payload.tabId}`,
      `cardId: ${payload.cardId}`,
      ...(payload.turnId ? [`turnId: ${payload.turnId}`] : []),
      "",
      "The person clicked Stop in Scope for this turn.",
    ].join("\n");
  }
  return [
    "[Scope chat unpaired]",
    `sessionId: ${payload.sessionId}`,
    `tabId: ${payload.tabId}`,
    `cardId: ${payload.cardId}`,
    ...(payload.reason ? [`reason: ${payload.reason}`] : []),
    "",
    isBoard
      ? "The person unpaired this canvas in Scope. Do not post further replies to this session."
      : "The person unpaired this card in Scope. Do not post further replies to this session.",
  ].join("\n");
}

function summarizeCliFailure(stderr: string, stdout: string, code: number | null): string {
  const detail = (stderr.trim() || stdout.trim())
    .replace(/\s+/g, " ")
    .slice(0, MAX_CLI_ERROR_CHARS);
  if (detail) {
    return `Could not deliver message to T3 Code: ${detail}`;
  }
  return `Could not deliver message to T3 Code (exit ${code ?? "unknown"}). Check that T3 Code is running, or unpair it.`;
}

/** Delivers one paired-chat event to a local T3 Code thread using `t3 thread send --json <threadId> -`. */
export const deliverT3ThreadMessage: T3ThreadDeliver = async (rawThreadId, payload) => {
  const threadId = validateT3ThreadId(rawThreadId);
  const cliPath = await checkT3CliAvailable();
  const message = formatT3ThreadMessage(payload);

  await new Promise<void>((resolve, reject) => {
    // On Windows, `.cmd` launchers run through cmd.exe; escaping `%` avoids expanding `%3A` in delegated thread IDs.
    const child =
      process.platform === "win32"
        ? spawn(
            process.env.ComSpec || "cmd.exe",
            ["/d", "/c", cliPath, "thread", "send", "--json", threadId.replaceAll("%", "^%"), "-"],
            { stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
          )
        : spawn(cliPath, ["thread", "send", "--json", threadId, "-"], {
            stdio: ["pipe", "pipe", "pipe"],
          });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    };

    const timer = setTimeout(() => {
      child.kill();
      finish(
        new Error(
          "Timed out delivering message to T3 Code. Check that T3 Code is running, or unpair it.",
        ),
      );
    }, T3_SEND_TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (stdout.length < 4096) stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      if (stderr.length < 4096) stderr += chunk;
    });
    child.on("error", () => {
      finish(
        new Error("Could not run the T3 Code CLI. Check that T3 Code is installed, or unpair it."),
      );
    });
    child.on("close", (code) => {
      if (code === 0) finish();
      else finish(new Error(summarizeCliFailure(stderr, stdout, code)));
    });
    child.stdin.on("error", () => {});
    child.stdin.end(message, "utf8");
  });
};
