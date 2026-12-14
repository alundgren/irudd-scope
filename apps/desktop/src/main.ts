import { initializeBuiltinPlugins } from "./plugins/registry.main.ts";
import { VoiceService } from "./voice/service.ts";
import {
  app,
  BrowserWindow,
  dialog,
  nativeTheme,
  protocol,
  safeStorage,
  powerMonitor,
} from "electron";
import { homedir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultConnectionFile, ScopeError } from "@irudd-scope/protocol";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { DesktopLifecycle } from "./lifecycle.ts";
import { DesktopStore } from "./desktop-store.ts";
import { macCredentials, memoryCredentials, windowsCredentials } from "./credentials.ts";
import { CREDENTIAL_HELPER_NAME } from "./credential-helper.ts";
import { startLocalArtifacts } from "./library/local.ts";
import { ArtifactLibrary } from "./library/library.ts";
import { registerDesktopIpc } from "./ipc.ts";
import { serveRendererContent } from "./renderer-content.ts";
import { readInstallation } from "./installation-files.ts";
import { WINDOWS_APP_ID } from "./windows-installation.ts";
import { AppUpdates } from "./updates.ts";
import { AgentTools } from "./agent-tools.ts";
import { Remotes } from "./remotes.ts";
import { MemoryService } from "./memory.ts";
import { LibrarianService } from "./librarian.ts";
import { HarnessesService } from "./harnesses.ts";
import { createApplicationMenu } from "./menu.ts";
import { registerExternalLinks } from "./external-links.ts";

app.setName("irudd-scope");
const hideTestWindow = !app.isPackaged && process.env.SCOPE_TEST_HIDE_WINDOW === "1";
// Hide the macOS Dock icon before ready so test launches never flash in the Dock or steal focus.
if (hideTestWindow) app.dock?.hide();
if (process.platform === "win32") app.setAppUserModelId(WINDOWS_APP_ID);
if (process.env.SCOPE_DESKTOP_DATA_DIR)
  app.setPath("userData", resolve(process.env.SCOPE_DESKTOP_DATA_DIR));
protocol.registerSchemesAsPrivileged([
  {
    scheme: "scope",
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);
async function main() {
  await app.whenReady();
  // Windows scales one large picture badly for the title bar; the .ico carries drawn small sizes.
  const icon = fileURLToPath(
    new URL(
      process.platform === "win32" ? "../resources/icon.ico" : "../resources/icon.png",
      import.meta.url,
    ),
  );
  if (!hideTestWindow) app.dock?.setIcon(icon);

  const installation =
    app.isPackaged && (process.platform === "darwin" || process.platform === "win32")
      ? await readInstallation(app.getAppPath()).catch(() => undefined)
      : undefined;

  const store = new DesktopStore(
    app.getPath("userData"),
    process.platform === "darwin" && process.env.SCOPE_SESSION_CREDENTIALS !== "1"
      ? await macCredentials(
          app.getPath("userData"),
          installation?.signingIdentity
            ? join(process.resourcesPath, "../Helpers", CREDENTIAL_HELPER_NAME)
            : undefined,
        )
      : process.platform === "win32" && process.env.SCOPE_SESSION_CREDENTIALS !== "1"
        ? windowsCredentials(safeStorage)
        : memoryCredentials(),
    process.platform === "darwin"
      ? async (bytes) => (await safeStorage.decryptStringAsync(bytes)).result
      : undefined,
  );
  await store.load();
  const voice = new VoiceService(store);
  await voice.start();
  // Scope has one look, so the title bar and pages that follow the system scheme are dark
  // whatever the device prefers.
  nativeTheme.themeSource = "dark";
  let lifecycle: DesktopLifecycle;
  let memory: MemoryService | undefined;
  let librarian: LibrarianService | undefined;
  let harnesses: HarnessesService | undefined;
  let folderCommand: ReturnType<typeof registerDesktopIpc>["folderCommand"] | undefined;
  let watchFolder: ReturnType<typeof registerDesktopIpc>["watchFolder"] | undefined;
  let appsCommand: ReturnType<typeof registerDesktopIpc>["appsCommand"] | undefined;
  const startedMemory = () => {
    if (!memory) throw new ScopeError(503, "Scope is still starting. Retry shortly.");
    return memory;
  };
  const startedHarnesses = () => {
    if (!harnesses) throw new ScopeError(503, "Scope is still starting. Retry shortly.");
    return harnesses;
  };
  const artifacts = await startLocalArtifacts({
    librarian: (command) => {
      if (!librarian) throw new ScopeError(503, "Scope is still starting. Retry shortly.");
      return librarian.command(command);
    },
    voice,
    harnesses: {
      read: () => startedHarnesses().read(),
      scan: async () => ({ machines: [await startedHarnesses().scan()] }),
      file: (request) => startedHarnesses().file(request),
    },
    memory: {
      status: () => startedMemory().read(),
      connect: (repository) => startedMemory().connect(repository),
    },
    retroConfiguration: {
      read: () => store.retroConfiguration(),
      configure: (command) => store.saveRetroConfiguration(command),
    },
    initialize: async (artifacts) => {
      lifecycle = new DesktopLifecycle(artifacts, store);
      await lifecycle.recover();
      await initializeBuiltinPlugins(lifecycle);
    },
    deleteArtifact: (id) => lifecycle.deleteArtifact(id),
    folders: (command, input, machineId) => {
      if (!folderCommand) throw new ScopeError(503, "Scope is still starting. Retry shortly.");
      return folderCommand(command, input, machineId);
    },
    watchFolder: (input, machineId, signal) => {
      if (!watchFolder) throw new ScopeError(503, "Scope is still starting. Retry shortly.");
      return watchFolder(input, machineId, signal);
    },
    apps: (command, signal) => {
      if (!appsCommand) throw new ScopeError(503, "Scope is still starting. Retry shortly.");
      return appsCommand(command, signal);
    },
    shrink: (timeoutMs) => lifecycle.shrink(timeoutMs),
    maintenanceStatus: () =>
      [lifecycle.artifacts.maintenance.latest(), store.maintenance.latest()].filter(
        (value) => value !== null,
      ),
    directory: process.env.SCOPE_DATA_DIR ?? join(app.getPath("userData"), "artifacts"),
    connectionFile:
      process.env.SCOPE_CONNECTION_FILE ??
      defaultConnectionFile(process.platform, homedir(), process.env.LOCALAPPDATA),
    port: process.env.SCOPE_PORT ? Number(process.env.SCOPE_PORT) : undefined,
  }).catch(async (error: unknown) => {
    await voice.close();
    await store.close();
    throw error;
  });
  store.maintenance.start();
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 640,
    minHeight: 480,
    title: "Scope",
    // The bench colour of renderer/tokens.css, so the window is not white before the page paints.
    backgroundColor: "#1e4f40",
    titleBarStyle: process.platform === "darwin" ? "hidden" : "default",
    autoHideMenuBar: true,
    // macOS keeps a window inside the screen, and ui:inspect needs 1920×1080 on a smaller one.
    enableLargerThanScreen: !app.isPackaged,
    icon,
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL("./preload.cjs", import.meta.url)),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      backgroundThrottling: !hideTestWindow,
    },
  });
  if (installation?.platform === "win32")
    window.setAppDetails({
      appId: WINDOWS_APP_ID,
      appIconPath: join(installation.root, "Scope.exe"),
      relaunchCommand: `"${join(installation.root, "Scope.exe")}"`,
      relaunchDisplayName: "Scope",
    });
  if (process.platform === "darwin") window.setWindowButtonVisibility(false);
  const client = new ScopeClient(artifacts.url, artifacts.token);
  const setSketchpadMenu = createApplicationMenu(window);
  const remotes = new Remotes(
    store,
    artifacts,
    (status) => {
      if (!window.isDestroyed()) window.webContents.send("scope:remotes-changed", status);
    },
    installation?.commit,
  );
  memory = new MemoryService(store, remotes, (status) => {
    if (!window.isDestroyed()) window.webContents.send("scope:memory-changed", status);
  });
  await memory.start();
  librarian = new LibrarianService(store, memory, (state) => {
    if (!window.isDestroyed()) window.webContents.send("scope:librarian-changed", state);
  });
  await librarian.start();
  harnesses = new HarnessesService(store.harnessScans, (state) => {
    if (!window.isDestroyed()) window.webContents.send("scope:harnesses-changed", state);
  });
  await harnesses.start();
  await remotes.start();
  powerMonitor.on("resume", () => {
    void store.maintenance.check();
    void artifacts.store.maintenance.check();
    void remotes.resume().catch(() => console.error("Could not reconnect remotes after waking."));
    void memory?.retry().catch(() => console.error("Could not sync memory after waking."));
  });
  const updates = new AppUpdates(
    installation,
    join(app.getAppPath(), process.platform === "win32" ? "install.ps1" : "install.sh"),
    (status) => {
      if (!window.isDestroyed()) window.webContents.send("scope:updates-changed", status);
    },
  );
  const agentTools = new AgentTools(installation, homedir(), (status) => {
    if (!window.isDestroyed()) window.webContents.send("scope:agent-tools-changed", status);
  });
  await agentTools.syncSkills();
  const library = new ArtifactLibrary(client, (snapshot) => {
    if (!window.isDestroyed()) window.webContents.send("scope:artifact-library-changed", snapshot);
  });
  let closeReady: ((saved: boolean) => void) | undefined;
  const desktopIpc = registerDesktopIpc({
    window,
    store,
    library,
    client,
    lifecycle: lifecycle!,
    hideTestWindow,
    onCloseReady: (saved) => closeReady?.(saved),
    updates,
    agentTools,
    remotes,
    memory,
    librarian,
    harnesses,
    setSketchpadMenu,
    onRestartToUpdate: async () => {
      if (updates.snapshot().phase !== "ready") throw new Error("No update is ready.");
      if (agentTools.isBusy()) throw new Error("Wait for the agent tools installation to finish.");
      await close(true);
    },
  });
  folderCommand = desktopIpc.folderCommand;
  watchFolder = desktopIpc.watchFolder;
  appsCommand = desktopIpc.appsCommand;
  const externalLinks = registerExternalLinks(window);
  lifecycle!.onRemoved = (ids) => desktopIpc.cancelTabs(ids);
  lifecycle!.onHidden = (ids) => desktopIpc.hiddenTabs(ids);
  lifecycle!.onRetentionChanged = (snapshot) => {
    if (!window.isDestroyed()) window.webContents.send("scope:retention-changed", snapshot);
  };
  lifecycle!.onClosed = (ids) => {
    if (!window.isDestroyed()) window.webContents.send("scope:tabs-closed", ids);
  };
  let closing = false;
  let closed = false;
  async function close(restart = false) {
    if (closing || closed) return;
    closing = true;
    desktopIpc.cancelPending();
    if (!window.isDestroyed()) {
      const saved = await new Promise<boolean>((done) => {
        const timer = setTimeout(() => {
          closeReady = undefined;
          done(false);
        }, 10_000);
        closeReady = (value) => {
          clearTimeout(timer);
          closeReady = undefined;
          done(value);
        };
        window.webContents.send("scope:before-close");
      });
      if (!saved) {
        const answer = await dialog.showMessageBox(window, {
          type: "warning",
          message: "Scope could not save the workspace.",
          detail: "Keep the window open to retry, or quit without the latest changes.",
          buttons: ["Keep open", "Quit without saving"],
          defaultId: 0,
          cancelId: 0,
        });
        if (answer.response === 0) {
          closing = false;
          await desktopIpc.resumePending();
          return;
        }
      }
    }
    let executable: string | undefined;
    if (restart) {
      try {
        executable = await updates.activate();
      } catch (error) {
        closing = false;
        await desktopIpc.resumePending();
        throw error;
      }
    }
    try {
      await Promise.all([updates.cancel(), agentTools.cancel()]);
      desktopIpc.dispose();
      externalLinks.dispose();
      library.close();
      await remotes.close();
      await librarian?.close();
      await memory?.close();
      await harnesses?.close();
      await voice.close();
      await Promise.all([artifacts.close(), store.close()]);
      closed = true;
      if (executable) app.relaunch({ execPath: executable, args: [] });
      app.quit();
    } catch {
      console.error("Scope could not finish shutting down.");
      try {
        await dialog.showMessageBox(window, {
          type: "error",
          message: "Scope could not finish closing.",
          detail: restart
            ? "Scope will quit without restarting. Reopen it to continue."
            : "Scope will quit. Reopen it to continue.",
          buttons: ["Quit Scope"],
          defaultId: 0,
          cancelId: 0,
        });
      } finally {
        app.exit(1);
      }
    }
  }
  function requestClose(event: { preventDefault: () => void }) {
    if (closed) return;
    event.preventDefault();
    void close().catch(() => {
      console.error("Scope could not close its databases.");
      app.exit(1);
    });
  }
  app.on("before-quit", requestClose);
  app.on("second-instance", () => {
    if (hideTestWindow || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  });
  serveRendererContent({
    app: fileURLToPath(new URL("./renderer", import.meta.url)),
    uiSdk: fileURLToPath(new URL("./ui-sdk", import.meta.url)),
  });
  window.on("close", requestClose);
  window.once("ready-to-show", () => {
    if (hideTestWindow) return;
    window.maximize();
    window.show();
  });
  void window.loadURL("scope://app/index.html");
  void library.connect();
  void updates
    .prune()
    .catch(() => console.error("Could not remove old Scope builds."))
    .then(() => updates.check());
  app.on("window-all-closed", () => app.quit());
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  void main().catch((error: unknown) => {
    console.error(
      `Scope could not start: ${error instanceof Error ? error.message : "Check desktop permissions."}`,
    );
    app.quit();
  });
}
