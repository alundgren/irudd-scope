import { createPreviewGitHubWorkspaceSnapshot } from "../capabilities/github-workspace/types.ts";
import { MemoryVfs, type MemoryVfsSerializedEntry } from "../capabilities/vfs/memory.ts";
import { FileError } from "../capabilities/vfs/paths.ts";
import type { VfsOp, VfsRef } from "../capabilities/vfs/types.ts";
import { PROTOTYPE_ASSETS, PROTOTYPE_FRAME_POLICY, PROTOTYPE_SANDBOX } from "../prototype/frame.ts";

// Main loads this page in a hidden offscreen BrowserWindow with no preload and calls
// `runMigrationPipeline` via executeJavaScript. The page has zero IPC access to Scope.

const MIGRATION_SANDBOX = "allow-scripts";
const MIGRATION_CSP = "default-src 'none'; script-src scope://ui-sdk 'unsafe-inline'";

export type WireVfsEntry = {
  readonly path: string;
  readonly folder: boolean;
  readonly base64?: string;
  readonly version: number;
  readonly modified: number;
};

export type MigrationPipelineInput = {
  readonly entries: readonly WireVfsEntry[];
  readonly steps: readonly { readonly targetVersion: number; readonly js: string }[];
  readonly smokeHtml?: string;
  readonly smokeChannel?: string;
  readonly smokeGrants?: Record<string, boolean>;
  readonly stepTimeoutMs: number;
  readonly smokeTimeoutMs: number;
};

export type MigrationPipelineOutput =
  | {
      readonly ok: true;
      readonly entries: WireVfsEntry[];
    }
  | {
      readonly ok: false;
      readonly phase: "migrate" | "smoke-boot";
      readonly failedStep: number | null;
      readonly error: string;
      readonly errors?: string[];
    };

function decodeBase64(encoded: string): Uint8Array {
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.byteLength; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(bytes.byteLength, i + chunkSize));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function fromWireEntries(wire: readonly WireVfsEntry[]): MemoryVfsSerializedEntry[] {
  return wire.map((item) => ({
    path: item.path,
    folder: item.folder,
    ...(item.folder ? {} : { bytes: item.base64 ? decodeBase64(item.base64) : new Uint8Array(0) }),
    version: item.version,
    modified: item.modified,
  }));
}

function toWireEntries(entries: readonly MemoryVfsSerializedEntry[]): WireVfsEntry[] {
  return entries.map((item) => ({
    path: item.path,
    folder: item.folder,
    ...(item.folder ? {} : { base64: encodeBase64(item.bytes ?? new Uint8Array(0)) }),
    version: item.version,
    modified: item.modified,
  }));
}

const attribute = (value: string) =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
const scriptText = (js: string) =>
  js.replace(/<\/(script)/gi, "<\\/$1").replaceAll("<!--", "<\\x21--");
const jsonText = (value: unknown) => JSON.stringify(value).replaceAll("<", "\\u003c");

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
    `<meta http-equiv="Content-Security-Policy" content="${attribute(MIGRATION_CSP)}" />`,
    `<meta name="scope-channel" content="${attribute(channel)}" />`,
    `<script type="importmap">${jsonText({ imports })}</script>`,
    `<script type="module" src="${attribute(`${PROTOTYPE_ASSETS}migration.js`)}"></script>`,
    "</head>",
    "<body>",
    '<script type="module">',
    `import { runMigration as ${fnName} } from "@scope/migration";`,
    scriptText(js),
    `await ${fnName}(typeof migrate === "function" ? migrate : undefined);`,
    "</script>",
    "</body>",
    "</html>",
  ].join("\n");
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  throw new FileError("InvalidOperation", "", "Expected Uint8Array payload.");
}

function asStringArg(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function dispatchVfsCall(vfs: MemoryVfs, method: string, rawArgs: unknown): unknown {
  const args =
    rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {};
  switch (method) {
    case "stat":
      return vfs.stat(args.ref as VfsRef);
    case "list":
      return vfs.list((args.ref as VfsRef | undefined) ?? "/");
    case "walk":
      return vfs.walk((args.ref as VfsRef | undefined) ?? "/");
    case "read":
      return vfs.read(args.ref as VfsRef, args.limit as number | undefined);
    case "readRange":
      return vfs.readRange(args.ref as VfsRef, Number(args.start), Number(args.length));
    case "history":
      return vfs.history(args.ref as VfsRef);
    case "snapshot":
      return vfs.snapshot();
    case "mkdir":
      return vfs.apply(
        [{ op: "mkdir", path: asStringArg(args.path), parents: Boolean(args.parents) }],
        "person",
      ).results[0];
    case "write":
      return vfs.apply(
        [
          {
            op: "write",
            ref: args.ref as VfsRef,
            bytes: toBytes(args.bytes),
            ...(args.ifVersion !== undefined ? { ifVersion: args.ifVersion as number | null } : {}),
            parents: Boolean(args.parents),
          },
        ],
        "person",
      ).results[0];
    case "rename":
      return vfs.apply(
        [{ op: "rename", ref: args.ref as VfsRef, name: asStringArg(args.name) }],
        "person",
      ).results[0];
    case "move":
      return vfs.apply(
        [
          {
            op: "move",
            ref: args.ref as VfsRef,
            to: asStringArg(args.to),
            overwrite: Boolean(args.overwrite),
            parents: Boolean(args.parents),
          },
        ],
        "person",
      ).results[0];
    case "copy":
      return vfs.apply(
        [
          {
            op: "copy",
            ref: args.ref as VfsRef,
            to: asStringArg(args.to),
            overwrite: Boolean(args.overwrite),
            parents: Boolean(args.parents),
          },
        ],
        "person",
      ).results[0];
    case "remove":
      vfs.apply(
        [
          {
            op: "remove",
            ref: args.ref as VfsRef,
            recursive: Boolean(args.recursive),
            ...(args.ifVersion !== undefined ? { ifVersion: Number(args.ifVersion) } : {}),
          },
        ],
        "person",
      );
      return null;
    case "apply": {
      if (!Array.isArray(args.ops)) {
        throw new FileError("InvalidOperation", "/", "apply requires an ops array.");
      }
      const ops = (args.ops as Record<string, unknown>[]).map((op) => {
        if (op.op === "restore") {
          throw new FileError("InvalidOperation", "/", "restore is not allowed during migration.");
        }
        if (op.op === "write") {
          return { ...op, bytes: toBytes(op.bytes) } as VfsOp;
        }
        return op as VfsOp;
      });
      return vfs.apply(ops, "person");
    }
    default:
      throw new FileError("InvalidOperation", "/", `Unknown VFS method: ${method}`);
  }
}

function clearFrames() {
  for (const el of document.querySelectorAll("iframe")) el.remove();
}

function runStepInSandbox(
  vfs: MemoryVfs,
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
        try {
          const result = dispatchVfsCall(vfs, data.method, data.args);
          iframe.contentWindow?.postMessage(
            { type: "scope:capability-result", channel, id: data.id, ok: true, result },
            "*",
          );
        } catch (error) {
          iframe.contentWindow?.postMessage(
            {
              type: "scope:capability-result",
              channel,
              id: data.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
              ...(error instanceof FileError ? { code: error.reason, path: error.path } : {}),
            },
            "*",
          );
        }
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

async function runSmokeBoot(
  migratedVfs: MemoryVfs,
  smokeHtml: string,
  channel: string,
  grants: Record<string, boolean>,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; error: string; errors: string[] }> {
  clearFrames();
  // Clone so smoke-boot reads the migrated VFS without mutating the snapshot to be swapped in.
  const smokeVfs = migratedVfs.clone();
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
        try {
          const result = dispatchVfsCall(smokeVfs, data.method, data.args);
          iframe.contentWindow?.postMessage(
            { type: "scope:capability-result", channel, id: data.id, ok: true, result },
            "*",
          );
        } catch (error) {
          iframe.contentWindow?.postMessage(
            {
              type: "scope:capability-result",
              channel,
              id: data.id,
              ok: false,
              error: error instanceof Error ? error.message : String(error),
              ...(error instanceof FileError ? { code: error.reason, path: error.path } : {}),
            },
            "*",
          );
        }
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
      timeoutMs,
      false,
    );
    if (!started) {
      return {
        ok: false,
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
      return within(promise, Math.min(timeoutMs, 10_000), {
        ok: false,
        error: `Smoke-boot command ${type} timed out.`,
      }).finally(() => waiting.delete(id));
    };

    const settleReply = await sendCommand("prototype:settle");
    if (!settleReply.ok) {
      return {
        ok: false,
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

async function runMigrationPipeline(
  input: MigrationPipelineInput,
): Promise<MigrationPipelineOutput> {
  const vfs = new MemoryVfs();
  vfs.loadEntries(fromWireEntries(input.entries));

  for (const step of input.steps) {
    const stepResult = await runStepInSandbox(vfs, step, input.stepTimeoutMs);
    if (!stepResult.ok) {
      return {
        ok: false,
        phase: "migrate",
        failedStep: step.targetVersion,
        error: stepResult.error,
      };
    }
  }

  if (input.smokeHtml && input.smokeChannel) {
    const smokeResult = await runSmokeBoot(
      vfs,
      input.smokeHtml,
      input.smokeChannel,
      input.smokeGrants ?? { vfs: true },
      input.smokeTimeoutMs,
    );
    if (!smokeResult.ok) {
      return {
        ok: false,
        phase: "smoke-boot",
        failedStep: null,
        error: smokeResult.error,
        errors: smokeResult.errors,
      };
    }
  }

  return {
    ok: true,
    entries: toWireEntries(vfs.exportEntries()),
  };
}

Object.assign(window, { runMigrationPipeline });
