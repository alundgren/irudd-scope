import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, join } from "node:path";
import { readHarnessFile, scanMachine } from "@irudd-scope/harnesses";
import type {
  HarnessFileReply,
  HarnessFileRequest,
  HarnessMachine,
  HarnessScan,
  HarnessesReply,
} from "@irudd-scope/protocol/harnesses";
import type { HarnessScanStore } from "./harness-scans.ts";
import type { HarnessesState } from "./plugins/registry.ts";

const SCAN_FAILED = "Scope could not scan this computer's harnesses.";

/**
 * Scans this computer's harnesses at startup and on request, and keeps the latest scan in
 * desktop.db. A scan answers once every fact except folder sizes is known; sizes are counted
 * afterwards and saved when they finish. There is no periodic scan. `onChange` reports each
 * started, finished or failed scan and each finished size count.
 */
export class HarnessesService {
  private latest: HarnessScan | null = null;
  private running: Promise<HarnessScan> | null = null;
  private sizes: { controller: AbortController; done: Promise<void> } | null = null;
  private error: string | null = null;
  private readonly closing = new AbortController();

  constructor(
    private readonly store: HarnessScanStore,
    private readonly onChange: (state: HarnessesState) => void = () => {},
    private readonly home = homedir(),
    private readonly path: string | (() => Promise<string>) = () => resolveHarnessPath(),
  ) {}

  async start(): Promise<void> {
    this.latest = await this.store.read("local");
    void this.scan().catch(() => console.error("Scope could not scan harnesses."));
  }

  async read(): Promise<HarnessesReply> {
    if (!this.latest && this.running) await this.running.catch(() => {});
    return this.reply();
  }

  /** Answers at once, without waiting for a running scan. */
  state(): HarnessesState {
    return {
      reply: this.reply(),
      scanning: this.running !== null,
      error: this.error,
    };
  }

  /** The latest scan of one machine. This desktop scans only its own computer. */
  latestScan(machine: HarnessMachine): HarnessScan | null {
    return machine === "local" ? this.latest : null;
  }

  /**
   * Reads one instruction file or SKILL.md that the latest scan lists. The text is returned
   * only to the caller; it is never saved or logged.
   */
  async file(request: HarnessFileRequest): Promise<HarnessFileReply> {
    if (!this.latest && this.running) await this.running.catch(() => {});
    return readHarnessFile({
      home: this.home,
      scan: this.latestScan(request.machine),
      harness: request.harness,
      path: request.path,
    });
  }

  /** Concurrent requests share one scan. A new scan replaces a size count still running. */
  scan(): Promise<HarnessScan> {
    if (this.closing.signal.aborted) return Promise.reject(new Error("Scope is closing."));
    if (this.running) return this.running;
    this.error = null;
    this.running = this.run().then(
      (scan) => {
        this.running = null;
        this.changed();
        return scan;
      },
      (error: unknown) => {
        this.running = null;
        if (!this.closing.signal.aborted) this.error = SCAN_FAILED;
        this.changed();
        throw error;
      },
    );
    this.changed();
    return this.running;
  }

  async close(): Promise<void> {
    this.closing.abort();
    this.sizes?.controller.abort();
    await this.running?.catch(() => {});
    await this.sizes?.done;
  }

  /** The scanner validates each scan, so an invalid scan never replaces the latest one. */
  private async run(): Promise<HarnessScan> {
    const resolvedPath = typeof this.path === "function" ? await this.path() : this.path;
    const run = await scanMachine({
      home: this.home,
      path: resolvedPath,
      signal: this.closing.signal,
    });
    // Quitting stops version calls early, so this scan's versions may be wrong.
    if (this.closing.signal.aborted) return run.scan;
    this.sizes?.controller.abort();
    await this.sizes?.done;
    this.latest = run.scan;
    await this.save(run.scan);
    if (this.closing.signal.aborted) return run.scan;
    const controller = new AbortController();
    const sizes = {
      controller,
      done: run
        .sizes(controller.signal)
        .then(async (scan) => {
          if (controller.signal.aborted) return;
          this.latest = scan;
          this.changed();
          await this.save(scan);
        })
        // The saved scan keeps its pending sizes until the next scan. The tab shows no sizes,
        // so a failed count is only logged.
        .catch(() => {
          if (!controller.signal.aborted) console.error("Scope could not count harness folders.");
        })
        .finally(() => {
          if (this.sizes === sizes) this.sizes = null;
        }),
    };
    this.sizes = sizes;
    return run.scan;
  }

  private reply(): HarnessesReply {
    return { machines: this.latest ? [this.latest] : [] };
  }

  private changed() {
    if (!this.closing.signal.aborted) this.onChange(this.state());
  }

  /** A scan that cannot be saved is still shown; the next scan tries again. */
  private async save(scan: HarnessScan): Promise<void> {
    try {
      if (!(await this.store.save(scan)))
        console.error("The harness scan exceeds 256 KiB and was not saved.");
    } catch {
      console.error("Scope could not save the harness scan.");
    }
  }
}

export type HarnessPathOptions = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  shellPath?: string;
};

function envPathValue(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const key =
    platform === "win32"
      ? (Object.keys(env).find((name) => name.toUpperCase() === "PATH") ?? "PATH")
      : "PATH";
  return env[key] ?? "";
}

function vitePlusDirs(
  home: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  sub: "bin" | "fallback-bin",
): string[] {
  const dirs: string[] = [];
  if (env.VP_HOME) dirs.push(join(env.VP_HOME, sub));
  if (platform === "win32") {
    if (sub === "fallback-bin") return dirs;
    if (env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, "vite-plus", sub));
    dirs.push(join(home, "AppData", "Local", "vite-plus", sub), join(home, ".vite-plus", sub));
    return dirs;
  }
  if (env.XDG_DATA_HOME) dirs.push(join(env.XDG_DATA_HOME, "vite-plus", sub));
  dirs.push(join(home, ".local", "share", "vite-plus", sub), join(home, ".vite-plus", sub));
  return dirs;
}

function userToolDirs(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string[] {
  const dirs = [join(home, ".local", "bin")];
  if (platform === "win32") return dirs;
  if (env.BUN_INSTALL) dirs.push(join(env.BUN_INSTALL, "bin"));
  dirs.push(join(home, ".bun", "bin"));
  if (env.PNPM_HOME) dirs.push(env.PNPM_HOME);
  if (platform === "darwin") dirs.push(join(home, "Library", "pnpm"));
  if (env.XDG_DATA_HOME) dirs.push(join(env.XDG_DATA_HOME, "pnpm"));
  dirs.push(join(home, ".local", "share", "pnpm"));
  if (env.VOLTA_HOME) dirs.push(join(env.VOLTA_HOME, "bin"));
  dirs.push(join(home, ".volta", "bin"));
  if (env.MISE_DATA_DIR) dirs.push(join(env.MISE_DATA_DIR, "shims"));
  dirs.push(join(home, ".local", "share", "mise", "shims"), join(home, ".asdf", "shims"));
  if (platform === "darwin")
    dirs.push(join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin"));
  dirs.push(
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".cargo", "bin"),
  );
  return dirs;
}

function joinUniquePaths(entries: readonly string[], sep: string): string {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const entry of entries) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    kept.push(entry);
  }
  return kept.join(sep);
}

/**
 * PATH for finding and running harness programs; GUI launches on macOS omit shell-configured
 * and package-manager folders such as Vite+'s bin directory.
 */
export function harnessPath(options: HarnessPathOptions = {}): string {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const sep = platform === "win32" ? ";" : delimiter;
  const current = envPathValue(env, platform).split(sep);
  const fromShell = (options.shellPath ?? "").split(sep);
  const system =
    platform === "darwin"
      ? ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/bin"]
      : [];
  return joinUniquePaths(
    [
      ...current,
      ...fromShell,
      ...vitePlusDirs(home, env, platform, "bin"),
      ...userToolDirs(home, env, platform),
      ...system,
      ...vitePlusDirs(home, env, platform, "fallback-bin"),
    ],
    sep,
  );
}

const INTERACTIVE_SHELL_TIMEOUT_MS = 2500;
const LOGIN_SHELL_TIMEOUT_MS = 1500;
const MAX_SHELL_OUTPUT = 256 * 1024;
const SHELL_RETRY_COOLDOWN_MS = 60_000;

function loginShell(env: NodeJS.ProcessEnv): string {
  const fromEnv = env.SHELL?.trim();
  if (fromEnv?.startsWith("/")) return fromEnv;
  try {
    const fromUser = userInfo().shell?.trim();
    if (fromUser?.startsWith("/")) return fromUser;
  } catch {
    // Missing passwd entry falls back to macOS's default shell.
  }
  return "/bin/zsh";
}

function shellArgs(shell: string, interactive: boolean, marker: string): string[] {
  const flag = interactive ? "-ilc" : "-lc";
  if (basename(shell) === "fish") {
    return [flag, 'printf "%s%s%s" "$argv[1]" (string join : -- $PATH) "$argv[1]"', "--", marker];
  }
  return [flag, 'printf "%s%s%s" "$1" "$PATH" "$1"', "_", marker];
}

function extractMarkedPath(output: string, marker: string): string {
  const start = output.indexOf(marker);
  if (start < 0) return "";
  const end = output.indexOf(marker, start + marker.length);
  if (end < 0) return "";
  return output.slice(start + marker.length, end).trim();
}

function stopShellGroup(child: ChildProcess) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    child.kill("SIGKILL");
  }
}

function probeShellPath(
  shell: string,
  interactive: boolean,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string> {
  const marker = `__SCOPE_PATH_${randomUUID()}__`;
  return new Promise((resolve) => {
    const child = spawn(shell, shellArgs(shell, interactive, marker), {
      env,
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    let output = "";
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const stop = () => {
      stopShellGroup(child);
      finish("");
    };
    const timer = setTimeout(stop, timeoutMs);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MAX_SHELL_OUTPUT) stop();
    });
    child.on("error", () => finish(""));
    child.on("close", (code) => finish(code === 0 ? extractMarkedPath(output, marker) : ""));
  });
}

const INTERACTIVE_SHELLS = new Set(["zsh", "bash", "fish"]);

/**
 * Reads PATH from the account's macOS login shell so GUI launches see tools configured in
 * shell startup files (such as Vite+, nvm, fnm, bun or custom prefixes). Falls back from an
 * interactive login shell to a non-interactive login shell, and returns "" on failure.
 */
export async function readLoginShellPath(
  options: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; timeoutMs?: number } = {},
): Promise<string> {
  const { env = process.env, platform = process.platform, timeoutMs } = options;
  if (platform !== "darwin") return "";
  const shell = loginShell(env);
  if (INTERACTIVE_SHELLS.has(basename(shell))) {
    const interactive = await probeShellPath(
      shell,
      true,
      env,
      timeoutMs ?? INTERACTIVE_SHELL_TIMEOUT_MS,
    );
    if (interactive) return interactive;
  }
  return probeShellPath(shell, false, env, timeoutMs ?? LOGIN_SHELL_TIMEOUT_MS);
}

let cachedShellPath: string | null = null;
let lastShellAttempt = -Infinity;
let shellProbe: Promise<string> | null = null;

/**
 * Resolves the harness PATH, enriching it once with the user's macOS login shell PATH when
 * available. Concurrent callers share one probe; failed probes retry after a cooldown.
 */
export async function resolveHarnessPath(): Promise<string> {
  if (process.platform !== "darwin") return harnessPath();
  if (cachedShellPath) return harnessPath({ shellPath: cachedShellPath });
  if (!shellProbe && Date.now() - lastShellAttempt >= SHELL_RETRY_COOLDOWN_MS) {
    lastShellAttempt = Date.now();
    shellProbe = readLoginShellPath()
      .then((resolved) => {
        if (resolved) cachedShellPath = resolved;
        return resolved;
      })
      .finally(() => {
        shellProbe = null;
      });
  }
  const shellPath = shellProbe ? await shellProbe : "";
  return harnessPath({ shellPath });
}
