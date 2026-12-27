import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, delimiter, join } from "node:path";

/**
 * Fallback user install folders below `home` when a GUI launch or minimal PATH omits them.
 * Order matches priority: Vite+ shims and `~/.local/bin` first, Vite+ `fallback-bin` last.
 */
function fallbackFolders(name: string, home: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return [
      join(home, "AppData", "Local", "vite-plus", "bin"),
      join(home, ".vite-plus", "bin"),
      join(home, ".local", "bin"),
      ...(name === "codex" ? [join(home, ".codex", "packages", "standalone", "current")] : []),
    ];
  }
  return [
    join(home, ".local", "share", "vite-plus", "bin"),
    join(home, ".vite-plus", "bin"),
    join(home, ".local", "bin"),
    ...(name === "codex" ? [join(home, ".codex", "packages", "standalone", "current")] : []),
    join(home, ".bun", "bin"),
    ...(platform === "darwin" ? [join(home, "Library", "pnpm")] : []),
    join(home, ".local", "share", "pnpm"),
    join(home, ".volta", "bin"),
    join(home, ".local", "share", "mise", "shims"),
    join(home, ".asdf", "shims"),
    ...(platform === "darwin"
      ? [join(home, "Library", "Application Support", "fnm", "aliases", "default", "bin")]
      : []),
    join(home, ".local", "share", "fnm", "aliases", "default", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".cargo", "bin"),
    join(home, ".local", "share", "vite-plus", "fallback-bin"),
    join(home, ".vite-plus", "fallback-bin"),
  ];
}

function searchFolders(
  name: string,
  home: string,
  path: string,
  platform: NodeJS.Platform,
): string[] {
  const sep = platform === "win32" ? ";" : delimiter;
  const seen = new Set<string>();
  const folders: string[] = [];
  for (const folder of [...path.split(sep), ...fallbackFolders(name, home, platform)]) {
    if (!folder || seen.has(folder)) continue;
    seen.add(folder);
    folders.push(folder);
  }
  return folders;
}

/**
 * Checks that `file` points to a runnable file without replacing symlink paths, because shims
 * such as Vite+'s `codex -> .../vp` dispatch on `argv[0]`.
 */
async function isRunnable(file: string, platform: NodeJS.Platform): Promise<boolean> {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) return false;
  if (platform === "win32") return true;
  try {
    await access(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds a runnable harness program by name along PATH and common user install folders below
 * `home`. Skips directories, broken links and non-executable files; never runs the program. A
 * name with a path in it finds nothing.
 */
export async function findProgram(
  name: string,
  home: string,
  path: string,
): Promise<string | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name)) return null;
  const platform = process.platform;
  const candidate = platform === "win32" ? `${name}.exe` : name;
  for (const folder of searchFolders(name, home, path, platform)) {
    const file = join(folder, candidate);
    if (await isRunnable(file, platform)) return file;
  }
  return null;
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
