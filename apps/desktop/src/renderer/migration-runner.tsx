import { createPreviewGitHubWorkspaceSnapshot } from "../capabilities/github-workspace/types.ts";
import type { ScopeMigrationBridge } from "../capabilities/migrations/contract.ts";
import { escapeHtmlAttribute, escapeJsonText, escapeScriptText } from "../prototype/assemble.ts";
import { PROTOTYPE_ASSETS, PROTOTYPE_FRAME_POLICY, PROTOTYPE_SANDBOX } from "../prototype/frame.ts";

// Main loads this page in a hidden offscreen BrowserWindow with a minimal preload exposing ONLY
// `window.scopeMigration.callVfs(token, method, args)` on the main frame. Each sandboxed iframe
// inside has no preload, an opaque origin, and a per-run channel nonce.

const MIGRATION_SANDBOX = "allow-scripts";
const MIGRATION_CSP = "default-src 'none'; script-src scope://ui-sdk 'unsafe-inline'";

export type MigrationStepsInput = {
  readonly token: string;
  readonly steps: readonly { readonly targetVersion: number; readonly js: string }[];
  readonly stepTimeoutMs: number;
};

export type MigrationSmokeBootInput = {
  readonly token: string;
  readonly smokeHtml: string;
  readonly smokeChannel: string;
  readonly smokeGrants: Record<string, boolean>;
  readonly smokeTimeoutMs: number;
};

export type MigrationPhaseOutput =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly phase: "migrate" | "smoke-boot";
      readonly failedStep: number | null;
      readonly error: string;
      readonly errors?: string[];
    };

function assembleMigrationStepHtml(js: string, channel: string): string {
  const fnName = `__scopeRun_${channel.replaceAll("-", "")}`;
  const imports = {
    "@scope/migration": `${PROTOTYPE_ASSETS}migration.js`,
    "@scope/app": `${PROTOTYPE_ASSETS}migration.js`,
  };
  return [
    "<!doctype html>",
    "<html>",
    "<head>",
    '<meta charset="utf-8" />',
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(MIGRATION_CSP)}" />`,
    `<meta name="scope-channel" content="${escapeHtmlAttribute(channel)}" />`,
    `<script type="importmap">${escapeJsonText({ imports })}</script>`,
    `<script type="module" src="${escapeHtmlAttribute(`${PROTOTYPE_ASSETS}migration.js`)}"></script>`,
    "</head>",
    "<body>",
    '<script type="module">',
    `import { runMigration as ${fnName} } from "@scope/migration";`,
    escapeScriptText(js),
    `await ${fnName}(typeof migrate === "function" ? migrate : undefined);`,
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

function handleVfsMessage(
  iframe: HTMLIFrameElement,
  channel: string,
  id: string,
  token: string,
  method: string,
  args: unknown,
): void {
  const bridge = (window as Window & { scopeMigration?: ScopeMigrationBridge }).scopeMigration;
  if (!bridge) {
    iframe.contentWindow?.postMessage(
      {
        type: "scope:capability-result",
        channel,
        id,
        ok: false,
        error: "Migration VFS bridge is unavailable.",
      },
      "*",
    );
    return;
  }
  void bridge.callVfs(token, method, args).then(
    (reply) => {
      iframe.contentWindow?.postMessage(
        { type: "scope:capability-result", channel, id, ...reply },
        "*",
      );
    },
    (error: unknown) => {
      iframe.contentWindow?.postMessage(
        {
          type: "scope:capability-result",
          channel,
          id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        },
        "*",
      );
    },
  );
}

function clearFrames() {
  for (const el of document.querySelectorAll("iframe")) el.remove();
}

function runStepInSandbox(
  token: string,
  step: { readonly targetVersion: number; readonly js: string },
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  clearFrames();
  const channel = crypto.randomUUID();
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", MIGRATION_SANDBOX);
  iframe.setAttribute("csp", MIGRATION_CSP);
  iframe.style.width = "1px";
  iframe.style.height = "1px";
  iframe.style.border = "0";

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result: { ok: true } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      window.removeEventListener("message", onMessage);
      iframe.remove();
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        error: `Migration step v${step.targetVersion} timed out after ${Math.round(timeoutMs / 1000)}s.`,
      });
    }, timeoutMs);

    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframe.contentWindow) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object" || data.channel !== channel) return;

      if (data.type === "migration:done") {
        finish({ ok: true });
        return;
      }
      if (data.type === "migration:error") {
        const message =
          typeof data.message === "string" && data.message.trim()
            ? data.message
            : `Migration step v${step.targetVersion} failed.`;
        finish({ ok: false, error: message });
        return;
      }
      if (
        data.type === "scope:capability-call" &&
        typeof data.id === "string" &&
        typeof data.capability === "string" &&
        typeof data.method === "string"
      ) {
        if (data.capability !== "vfs") {
          iframe.contentWindow?.postMessage(
            {
              type: "scope:capability-result",
              channel,
              id: data.id,
              ok: false,
              error: `Capability "${data.capability}" is not available during data migrations (VFS-only isolation).`,
            },
            "*",
          );
          return;
        }
        handleVfsMessage(iframe, channel, data.id, token, data.method, data.args);
      }
    };

    window.addEventListener("message", onMessage);
    iframe.srcdoc = assembleMigrationStepHtml(step.js, channel);
    document.body.append(iframe);
  });
}

function within<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function runMigrationSteps(input: MigrationStepsInput): Promise<MigrationPhaseOutput> {
  for (const step of input.steps) {
    const stepResult = await runStepInSandbox(input.token, step, input.stepTimeoutMs);
    if (!stepResult.ok) {
      return {
        ok: false,
        phase: "migrate",
        failedStep: step.targetVersion,
        error: stepResult.error,
      };
    }
  }
  return { ok: true };
}

async function runMigrationSmokeBoot(
  input: MigrationSmokeBootInput,
): Promise<MigrationPhaseOutput> {
  clearFrames();
  const { token, smokeHtml, smokeChannel: channel, smokeGrants: grants, smokeTimeoutMs } = input;
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", PROTOTYPE_SANDBOX);
  iframe.setAttribute("csp", PROTOTYPE_FRAME_POLICY);
  iframe.style.width = "1280px";
  iframe.style.height = "800px";
  iframe.style.border = "0";

  const errors: string[] = [];
  const waiting = new Map<
    string,
    (reply: { ok: boolean; result?: unknown; error?: string }) => void
  >();
  let resolveReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  const onMessage = (event: MessageEvent) => {
    if (event.source !== iframe.contentWindow) return;
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object" || data.channel !== channel) return;

    if (data.type === "prototype:ready") {
      iframe.contentWindow?.postMessage({ type: "scope:capability-grants", channel, grants }, "*");
      resolveReady();
      return;
    }
    if (data.type === "prototype:error") {
      errors.push(typeof data.message === "string" ? data.message : String(data.message));
      return;
    }
    if (data.type === "prototype:result" && typeof data.id === "string") {
      const resolver = waiting.get(data.id);
      if (resolver) {
        waiting.delete(data.id);
        resolver({
          ok: data.ok === true,
          result: data.result,
          error: typeof data.error === "string" ? data.error : undefined,
        });
      }
      return;
    }
    if (
      data.type === "scope:capability-call" &&
      typeof data.id === "string" &&
      typeof data.capability === "string" &&
      typeof data.method === "string"
    ) {
      if (data.capability === "vfs") {
        if (!grants.vfs) {
          iframe.contentWindow?.postMessage(
            {
              type: "scope:capability-result",
              channel,
              id: data.id,
              ok: false,
              error: 'Capability "vfs" is turned off for this app.',
            },
            "*",
          );
          return;
        }
        handleVfsMessage(iframe, channel, data.id, token, data.method, data.args);
        return;
      }
      if (data.capability === "github-workspace") {
        if (data.method === "snapshot") {
          iframe.contentWindow?.postMessage(
            {
              type: "scope:capability-result",
              channel,
              id: data.id,
              ok: true,
              result: createPreviewGitHubWorkspaceSnapshot(),
            },
            "*",
          );
          return;
        }
        iframe.contentWindow?.postMessage(
          {
            type: "scope:capability-result",
            channel,
            id: data.id,
            ok: false,
            error: "GitHub workspace mutations/fetches are disabled during smoke-boot.",
          },
          "*",
        );
        return;
      }
      // Stub external-links and windows without side effects during offscreen smoke-boot.
      iframe.contentWindow?.postMessage(
        {
          type: "scope:capability-result",
          channel,
          id: data.id,
          ok: true,
          result: { preview: true },
        },
        "*",
      );
    }
  };

  window.addEventListener("message", onMessage);
  try {
    const loaded = new Promise<void>((resolve) => {
      iframe.addEventListener("load", () => resolve(), { once: true });
    });
    iframe.srcdoc = smokeHtml;
    document.body.append(iframe);

    const started = await within(
      Promise.all([ready, loaded]).then(() => true),
      smokeTimeoutMs,
      false,
    );
    if (!started) {
      return {
        ok: false,
        phase: "smoke-boot",
        failedStep: null,
        error: "Smoke-boot timed out before the app finished starting.",
        errors,
      };
    }

    const sendCommand = (type: string) => {
      const id = crypto.randomUUID();
      const promise = new Promise<{ ok: boolean; result?: unknown; error?: string }>((resolve) => {
        waiting.set(id, resolve);
      });
      iframe.contentWindow?.postMessage({ type, id, channel }, "*");
      return within(promise, Math.min(smokeTimeoutMs, 10_000), {
        ok: false,
        error: `Smoke-boot command ${type} timed out.`,
      }).finally(() => waiting.delete(id));
    };

    const settleReply = await sendCommand("prototype:settle");
    if (!settleReply.ok) {
      return {
        ok: false,
        phase: "smoke-boot",
        failedStep: null,
        error: settleReply.error ?? "Smoke-boot failed to settle.",
        errors,
      };
    }
    // Give async startup VFS reads and promise rejections a brief turn to settle.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const errorsReply = await sendCommand("prototype:errors");
    if (!errorsReply.ok) {
      return {
        ok: false,
        phase: "smoke-boot",
        failedStep: null,
        error: errorsReply.error ?? "Smoke-boot failed to report startup errors.",
        errors,
      };
    }
    const collected = new Set<string>(errors);
    if (Array.isArray(errorsReply.result)) {
      for (const item of errorsReply.result) collected.add(String(item));
    }
    const allErrors = [...collected];
    if (allErrors.length > 0) {
      return {
        ok: false,
        phase: "smoke-boot",
        failedStep: null,
        error: `Smoke-boot reported ${allErrors.length} startup error${allErrors.length === 1 ? "" : "s"}: ${allErrors[0]}`,
        errors: allErrors,
      };
    }
    return { ok: true };
  } finally {
    window.removeEventListener("message", onMessage);
    iframe.remove();
  }
}

Object.assign(window, { runMigrationSteps, runMigrationSmokeBoot });
