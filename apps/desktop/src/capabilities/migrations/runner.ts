import { BrowserWindow } from "electron";
import type { MemoryVfsSerializedEntry } from "../vfs/memory.ts";
import { DEFAULT_MIGRATION_STEP_TIMEOUT_MS } from "./contract.ts";

const PAGE = "scope://app/migration-runner.html";
const IDLE_MS = 2 * 60_000;
const SMOKE_TIMEOUT_MS = 10_000;
const OVERHEAD_MS = 10_000;

export type MigrationRunRequest = {
  readonly entries: readonly MemoryVfsSerializedEntry[];
  readonly steps: readonly { readonly targetVersion: number; readonly js: string }[];
  readonly smokeHtml?: string;
  readonly smokeChannel?: string;
  readonly smokeGrants?: Record<string, boolean>;
  readonly stepTimeoutMs?: number;
  readonly smokeTimeoutMs?: number;
};

export type MigrationRunOutcome =
  | {
      readonly ok: true;
      readonly entries: MemoryVfsSerializedEntry[];
    }
  | {
      readonly ok: false;
      readonly phase: "migrate" | "smoke-boot";
      readonly failedStep: number | null;
      readonly error: string;
      readonly errors?: string[];
    };

export type MigrationExecutor = {
  readonly run: (request: MigrationRunRequest) => Promise<MigrationRunOutcome>;
  readonly close: () => void;
};

type WireEntry = {
  readonly path: string;
  readonly folder: boolean;
  readonly base64?: string;
  readonly version: number;
  readonly modified: number;
};

type RawOutcome =
  | { readonly ok: true; readonly entries: WireEntry[] }
  | {
      readonly ok: false;
      readonly phase: "migrate" | "smoke-boot";
      readonly failedStep: number | null;
      readonly error: string;
      readonly errors?: string[];
    };

function toWire(entries: readonly MemoryVfsSerializedEntry[]): WireEntry[] {
  return entries.map((item) => ({
    path: item.path,
    folder: item.folder,
    ...(item.folder
      ? {}
      : { base64: Buffer.from(item.bytes ?? new Uint8Array(0)).toString("base64") }),
    version: item.version,
    modified: item.modified,
  }));
}

function fromWire(entries: readonly WireEntry[]): MemoryVfsSerializedEntry[] {
  return entries.map((item) => ({
    path: item.path,
    folder: item.folder,
    ...(item.folder
      ? {}
      : {
          bytes: item.base64
            ? new Uint8Array(Buffer.from(item.base64, "base64"))
            : new Uint8Array(0),
        }),
    version: item.version,
    modified: item.modified,
  }));
}

/**
 * Runs deterministic migration scripts and offscreen smoke-boots inside a hidden offscreen
 * BrowserWindow loading `scope://app/migration-runner.html` with no preload and strict navigation
 * guards. Hung scripts (e.g. infinite loops) hit the main-process deadline and destroy the window.
 */
export function createElectronMigrationExecutor(): MigrationExecutor {
  let win: BrowserWindow | undefined;
  let loaded: Promise<unknown> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;

  function drop() {
    clearTimeout(idle);
    idle = undefined;
    if (win && !win.isDestroyed()) win.destroy();
    win = undefined;
    loaded = undefined;
  }

  function open() {
    if (win && !win.isDestroyed() && loaded) return { win, loaded };
    const created = new BrowserWindow({
      show: false,
      width: 1280,
      height: 800,
      frame: false,
      skipTaskbar: true,
      webPreferences: {
        offscreen: true,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        webviewTag: false,
        backgroundThrottling: false,
      },
    });
    const contents = created.webContents;
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    contents.on("will-navigate", (event) => event.preventDefault());
    contents.on("will-frame-navigate", (event) => {
      if (event.url !== PAGE && (event.isMainFrame || event.url !== "about:srcdoc")) {
        event.preventDefault();
      }
    });
    contents.on("will-attach-webview", (event) => event.preventDefault());
    contents.on("render-process-gone", () => {
      if (win === created) drop();
    });
    win = created;
    loaded = contents.loadURL(PAGE);
    return { win: created, loaded };
  }

  async function execute(request: MigrationRunRequest): Promise<MigrationRunOutcome> {
    const stepTimeoutMs = request.stepTimeoutMs ?? DEFAULT_MIGRATION_STEP_TIMEOUT_MS;
    const smokeTimeoutMs = request.smokeTimeoutMs ?? SMOKE_TIMEOUT_MS;
    const { win: targetWin, loaded: readyPromise } = open();
    await readyPromise;

    const payload = {
      entries: toWire(request.entries),
      steps: request.steps,
      ...(request.smokeHtml ? { smokeHtml: request.smokeHtml } : {}),
      ...(request.smokeChannel ? { smokeChannel: request.smokeChannel } : {}),
      ...(request.smokeGrants ? { smokeGrants: request.smokeGrants } : {}),
      stepTimeoutMs,
      smokeTimeoutMs,
    };

    const raw = (await targetWin.webContents.executeJavaScript(
      `runMigrationPipeline(${JSON.stringify(payload)})`,
    )) as RawOutcome;

    if (!raw || typeof raw !== "object") {
      return {
        ok: false,
        phase: "migrate",
        failedStep: request.steps[0]?.targetVersion ?? null,
        error: "Migration runner returned an invalid result.",
      };
    }
    if (!raw.ok) return raw;
    return { ok: true, entries: fromWire(raw.entries) };
  }

  return {
    run(request: MigrationRunRequest): Promise<MigrationRunOutcome> {
      if (closed) {
        return Promise.resolve({
          ok: false,
          phase: "migrate",
          failedStep: request.steps[0]?.targetVersion ?? null,
          error: "Scope is closing.",
        });
      }
      const stepTimeoutMs = request.stepTimeoutMs ?? DEFAULT_MIGRATION_STEP_TIMEOUT_MS;
      const smokeTimeoutMs = request.smokeTimeoutMs ?? SMOKE_TIMEOUT_MS;
      const hardLimit =
        Math.max(1, request.steps.length) * stepTimeoutMs +
        (request.smokeHtml ? smokeTimeoutMs : 0) +
        OVERHEAD_MS;

      const next = queue.then(async (): Promise<MigrationRunOutcome> => {
        clearTimeout(idle);
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            execute(request),
            new Promise<MigrationRunOutcome>((resolve) => {
              timer = setTimeout(() => {
                drop();
                resolve({
                  ok: false,
                  phase: "migrate",
                  failedStep: request.steps[0]?.targetVersion ?? null,
                  error: `Migration execution timed out after ${Math.round(hardLimit / 1000)}s.`,
                });
              }, hardLimit);
            }),
          ]);
        } catch (error) {
          drop();
          return {
            ok: false,
            phase: "migrate",
            failedStep: request.steps[0]?.targetVersion ?? null,
            error: error instanceof Error ? error.message : "Migration runner failed unexpectedly.",
          };
        } finally {
          clearTimeout(timer);
          if (win && !closed) idle = setTimeout(drop, IDLE_MS);
        }
      });
      queue = next.catch(() => undefined);
      return next;
    },
    close() {
      closed = true;
      drop();
    },
  };
}
