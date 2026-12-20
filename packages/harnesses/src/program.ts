import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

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
