import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from "electron";
import { FileError } from "../vfs/paths.ts";
import {
  DEFAULT_MIGRATION_STEP_TIMEOUT_MS,
  MIGRATION_VFS_CHANNEL,
  type MigrationVfsReply,
} from "./contract.ts";

const PAGE = "scope://app/migration-runner.html";
const IDLE_MS = 2 * 60_000;
const SMOKE_TIMEOUT_MS = 10_000;
const OVERHEAD_MS = 10_000;

export type MigrationRunRequest = {
  readonly tabId: string;
  readonly migrateVolumeId: string;
  readonly smokeVolumeId?: string;
  readonly steps: readonly { readonly targetVersion: number; readonly js: string }[];
  readonly smokeHtml?: string;
  readonly smokeChannel?: string;
  readonly smokeGrants?: Record<string, boolean>;
  readonly stepTimeoutMs?: number;
  readonly smokeTimeoutMs?: number;
  readonly prepareSmokeVolume?: () => Promise<void>;
  readonly cleanupSmokeVolume?: () => Promise<void>;
  readonly callVfs: (volumeId: string, method: string, args: unknown) => Promise<unknown>;
};

export type MigrationRunOutcome =
  | { readonly ok: true }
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

/**
 * Runs deterministic migration scripts and offscreen smoke-boots inside a hidden offscreen
 * BrowserWindow loading `scope://app/migration-runner.html` with a minimal single-method
 * preload (`migration-preload.cjs`) and strict navigation guards. Every VFS call is validated
 * against `event.senderFrame === win.webContents.mainFrame` and a per-phase token bound to
 * the target SQLite volume (`migrate:<runId>` or throwaway `smoke:<runId>`).
 */
export function createElectronMigrationExecutor(): MigrationExecutor {
  let win: BrowserWindow | undefined;
  let loaded: Promise<unknown> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let closed = false;
  const activeTokens = new Map<string, (method: string, args: unknown) => Promise<unknown>>();

  const handleMigrationVfs = async (
    event: IpcMainInvokeEvent,
    raw: unknown,
  ): Promise<MigrationVfsReply> => {
    if (!win || win.isDestroyed() || event.senderFrame !== win.webContents.mainFrame) {
      throw new Error("Unauthorized migration VFS caller.");
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, error: "Invalid migration VFS request." };
    }
    const { token, method, args } = raw as {
      token?: unknown;
      method?: unknown;
      args?: unknown;
    };
    if (typeof token !== "string" || typeof method !== "string") {
      return { ok: false, error: "Invalid migration VFS request." };
    }
    const dispatch = activeTokens.get(token);
    if (!dispatch) {
      return { ok: false, error: "Migration VFS token is invalid or expired." };
    }
    try {
      const result = await dispatch(method, args);
      return { ok: true, result };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(error instanceof FileError ? { code: error.reason, path: error.path } : {}),
      };
    }
  };

  ipcMain.removeHandler(MIGRATION_VFS_CHANNEL);
  ipcMain.handle(MIGRATION_VFS_CHANNEL, handleMigrationVfs);

  function drop() {
    clearTimeout(idle);
    idle = undefined;
    activeTokens.clear();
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
        preload: fileURLToPath(new URL("./migration-preload.cjs", import.meta.url)),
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

    const migrateToken = randomUUID();
    activeTokens.set(migrateToken, (method, args) =>
      request.callVfs(request.migrateVolumeId, method, args),
    );
    let stepOutcome: MigrationRunOutcome;
    try {
      const stepPayload = {
        token: migrateToken,
        steps: request.steps,
        stepTimeoutMs,
      };
      stepOutcome = (await targetWin.webContents.executeJavaScript(
        `runMigrationSteps(${JSON.stringify(stepPayload)})`,
      )) as MigrationRunOutcome;
    } finally {
      activeTokens.delete(migrateToken);
    }

    if (!stepOutcome || typeof stepOutcome !== "object") {
      return {
        ok: false,
        phase: "migrate",
        failedStep: request.steps[0]?.targetVersion ?? null,
        error: "Migration runner returned an invalid result.",
      };
    }
    if (!stepOutcome.ok) return stepOutcome;

    if (request.smokeHtml && request.smokeChannel && request.smokeVolumeId) {
      await request.prepareSmokeVolume?.();
      const smokeToken = randomUUID();
      activeTokens.set(smokeToken, (method, args) =>
        request.callVfs(request.smokeVolumeId!, method, args),
      );
      try {
        const smokePayload = {
          token: smokeToken,
          smokeHtml: request.smokeHtml,
          smokeChannel: request.smokeChannel,
          smokeGrants: request.smokeGrants ?? { vfs: true },
          smokeTimeoutMs,
        };
        const smokeOutcome = (await targetWin.webContents.executeJavaScript(
          `runMigrationSmokeBoot(${JSON.stringify(smokePayload)})`,
        )) as MigrationRunOutcome;
        if (!smokeOutcome || typeof smokeOutcome !== "object") {
          return {
            ok: false,
            phase: "smoke-boot",
            failedStep: null,
            error: "Smoke-boot runner returned an invalid result.",
          };
        }
        if (!smokeOutcome.ok) return smokeOutcome;
      } finally {
        activeTokens.delete(smokeToken);
        await request.cleanupSmokeVolume?.().catch(() => {});
      }
    }

    return { ok: true };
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
      if (closed) return;
      closed = true;
      ipcMain.removeHandler(MIGRATION_VFS_CHANNEL);
      drop();
    },
  };
}
