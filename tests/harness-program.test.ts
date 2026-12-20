import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { findProgram } from "../packages/harnesses/src/program.ts";
import { codexHarness } from "../apps/desktop/src/card-chat/codex.ts";
import { harnessPath, readLoginShellPath } from "../apps/desktop/src/harnesses.ts";
import { writeNodeStub } from "./windows-stub.ts";

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length) {
    await rm(tempRoots.pop()!, { recursive: true, force: true });
  }
});

async function makeTempHome(prefix = "scope-program-") {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  const home = join(root, "home");
  await mkdir(home, { recursive: true });
  return { root, home };
}

async function writeExecutable(file: string, body = "#!/bin/sh\nexit 0\n") {
  await mkdir(dirname(file), { recursive: true });
  if (process.platform === "win32") {
    await writeNodeStub(file.replace(/\.exe$/i, ""), "process.exit(0);\n");
    return;
  }
  await writeFile(file, body, "utf8");
  await chmod(file, 0o755);
}

describe("harnessPath", () => {
  test("includes Vite+ and user tool folders ahead of macOS system fallbacks and deduplicates", () => {
    const home = "/Users/example";
    const built = harnessPath({
      home,
      platform: "darwin",
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    const parts = built.split(":");
    expect(parts.indexOf("/usr/bin")).toBe(0);
    expect(parts.indexOf(`${home}/.local/share/vite-plus/bin`)).toBeGreaterThan(-1);
    expect(parts.indexOf(`${home}/.vite-plus/bin`)).toBeGreaterThan(-1);
    expect(parts.indexOf(`${home}/.local/bin`)).toBeGreaterThan(-1);
    expect(parts.indexOf(`${home}/.local/share/vite-plus/bin`)).toBeLessThan(
      parts.indexOf("/opt/homebrew/bin"),
    );
    expect(parts.indexOf("/opt/homebrew/bin")).toBeLessThan(
      parts.indexOf(`${home}/.local/share/vite-plus/fallback-bin`),
    );
    expect(new Set(parts).size).toBe(parts.length);
  });

  test("honors VP_HOME, XDG_DATA_HOME, and resolved shell PATH priority", () => {
    const home = "/Users/example";
    const built = harnessPath({
      home,
      platform: "darwin",
      env: {
        PATH: "/usr/bin:/bin",
        VP_HOME: "/custom/vp",
        XDG_DATA_HOME: "/custom/xdg",
      },
      shellPath: "/shell/first:/opt/homebrew/bin:/usr/bin",
    });
    const parts = built.split(":");
    expect(parts.indexOf("/shell/first")).toBeLessThan(parts.indexOf("/custom/vp/bin"));
    expect(parts.indexOf("/custom/vp/bin")).toBeLessThan(
      parts.indexOf("/custom/xdg/vite-plus/bin"),
    );
    expect(parts.filter((entry) => entry === "/usr/bin")).toHaveLength(1);
  });

  test("includes Windows Vite+ bin folders on win32", () => {
    const home = "C:\\Users\\example";
    const built = harnessPath({
      home,
      platform: "win32",
      env: {
        Path: "C:\\Windows\\System32",
        VP_HOME: "D:\\vp",
        LOCALAPPDATA: "C:\\Users\\example\\AppData\\Local",
      },
    });
    const parts = built.split(";");
    expect(parts[0]).toBe("C:\\Windows\\System32");
    expect(parts).toContain(join("D:\\vp", "bin"));
    expect(parts).toContain(join("C:\\Users\\example\\AppData\\Local", "vite-plus", "bin"));
    expect(parts).toContain(join(home, ".vite-plus", "bin"));
  });
});

describe("findProgram", () => {
  test("finds codex installed as a Vite+ symlink under a minimal GUI PATH without resolving the symlink", async () => {
    const { home } = await makeTempHome();
    const isWin = process.platform === "win32";
    const ext = isWin ? ".exe" : "";
    const vpTarget = isWin
      ? join(home, "AppData", "Local", "vite-plus", "current", "bin", "vp.exe")
      : join(home, ".local", "share", "vite-plus", "current", "bin", "vp");
    const codexShim = isWin
      ? join(home, "AppData", "Local", "vite-plus", "bin", "codex.exe")
      : join(home, ".local", "share", "vite-plus", "bin", "codex");

    await writeExecutable(vpTarget);
    await mkdir(dirname(codexShim), { recursive: true });
    if (isWin) {
      await writeExecutable(codexShim);
    } else {
      await symlink(vpTarget, codexShim);
    }

    const guiPath = harnessPath({
      home,
      env: { PATH: isWin ? "C:\\Windows\\System32" : "/usr/bin:/bin:/usr/sbin:/sbin" },
    });
    const found = await findProgram("codex", home, guiPath);
    expect(found).toBe(codexShim);
    expect(found).not.toBe(vpTarget);

    // Also works when called directly with an empty/minimal PATH.
    const foundDirect = await findProgram("codex", home, isWin ? "" : "/usr/bin:/bin");
    expect(foundDirect).toBe(codexShim);
    expect(await findProgram("../codex", home, guiPath)).toBeNull();
    expect(await findProgram(`codex${ext ? "/bad" : "/bad"}`, home, guiPath)).toBeNull();
  });

  test("skips broken symlinks, directories, and non-executable files to find a working codex", async () => {
    if (process.platform === "win32") return;
    const { home, root } = await makeTempHome();
    const dirWithBroken = join(root, "first");
    const dirWithNonExec = join(root, "second");
    const dirWithFolder = join(root, "third");
    const vpBin = join(home, ".local", "share", "vite-plus", "bin");
    const vpCodex = join(vpBin, "codex");

    await mkdir(dirWithBroken, { recursive: true });
    await symlink(join(root, "does-not-exist"), join(dirWithBroken, "codex"));

    await mkdir(dirWithNonExec, { recursive: true });
    await writeFile(join(dirWithNonExec, "codex"), "#!/bin/sh\n", "utf8");
    await chmod(join(dirWithNonExec, "codex"), 0o644);

    await mkdir(join(dirWithFolder, "codex"), { recursive: true });
    await writeExecutable(vpCodex);

    const search = [dirWithBroken, dirWithNonExec, dirWithFolder].join(delimiter);
    expect(await findProgram("codex", home, search)).toBe(vpCodex);
  });

  test("respects explicit PATH order over fallback user folders", async () => {
    const { home, root } = await makeTempHome();
    const preferredDir = join(root, "preferred");
    const ext = process.platform === "win32" ? ".exe" : "";
    const preferred = join(preferredDir, `codex${ext}`);
    const localBin = join(home, ".local", "bin", `codex${ext}`);
    await writeExecutable(preferred);
    await writeExecutable(localBin);

    expect(await findProgram("codex", home, preferredDir)).toBe(preferred);
  });
});

describe("readLoginShellPath", () => {
  test("extracts PATH from a macOS login shell even with startup banner output", async () => {
    if (process.platform !== "darwin") return;
    const { home, root } = await makeTempHome("scope-shell-path-");
    const customBin = join(root, "vp-custom", "bin");
    await mkdir(customBin, { recursive: true });
    await writeFile(
      join(home, ".zshrc"),
      `echo "welcome banner"\nexport PATH="${customBin}:$PATH"\n`,
      "utf8",
    );

    const resolved = await readLoginShellPath({
      platform: "darwin",
      env: { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
    });
    expect(resolved.split(":")).toContain(customBin);
  });

  test("falls back to non-interactive login shell when interactive rc fails", async () => {
    if (process.platform !== "darwin") return;
    const { home, root } = await makeTempHome("scope-shell-fallback-");
    const envBin = join(root, "from-zshenv", "bin");
    await mkdir(envBin, { recursive: true });
    await writeFile(join(home, ".zshenv"), `export PATH="${envBin}:$PATH"\n`, "utf8");
    await writeFile(join(home, ".zshrc"), "exit 1\n", "utf8");

    const resolved = await readLoginShellPath({
      platform: "darwin",
      env: { HOME: home, PATH: "/usr/bin:/bin", SHELL: "/bin/zsh" },
    });
    expect(resolved.split(":")).toContain(envBin);
  });

  test("returns empty string cleanly on non-darwin platforms or missing shell", async () => {
    expect(await readLoginShellPath({ platform: "win32" })).toBe("");
    expect(
      await readLoginShellPath({
        platform: "darwin",
        env: { HOME: tmpdir(), PATH: "/usr/bin:/bin", SHELL: "/nonexistent/shell" },
      }),
    ).toBe("");
  });
});

describe("codexHarness with Vite+ shim", () => {
  test("detects and lists models from a multi-call vp codex symlink", async () => {
    if (process.platform === "win32") return;
    const { home, root } = await makeTempHome("scope-vp-codex-");
    const vpBin = join(home, ".local", "share", "vite-plus", "current", "bin", "vp");
    const codexShim = join(home, ".local", "share", "vite-plus", "bin", "codex");
    const serverScript = join(root, "fake-codex-server.mjs");

    // Multi-call wrapper checks argv[0] ends in /codex, just like Vite+'s vp binary does.
    await writeFile(
      serverScript,
      [
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "scope/0.179.0 (macOS)" } }) + "\\n");',
        '  } else if (msg.method === "account/read") {',
        '    process.stdout.write(JSON.stringify({ id: msg.id, result: { account: { type: "chatgpt", planType: "pro" } } }) + "\\n");',
        '  } else if (msg.method === "model/list") {',
        '    process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ model: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }] } }) + "\\n");',
        "  }",
        "});",
      ].join("\n"),
      "utf8",
    );
    await writeExecutable(
      vpBin,
      [
        "#!/bin/sh",
        'case "$(basename "$0")" in',
        `  codex) exec "${process.execPath}" "${serverScript}" "$@" ;;`,
        "  *) exit 127 ;;",
        "esac",
        "",
      ].join("\n"),
    );
    await mkdir(dirname(codexShim), { recursive: true });
    await symlink(vpBin, codexShim);

    const resolvePath = async () =>
      harnessPath({
        home,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
      });
    const harness = codexHarness({
      program: async () => findProgram("codex", home, await resolvePath()),
      path: resolvePath,
    });

    expect(await harness.available()).toBe(true);
    const models = await harness.models(root, AbortSignal.timeout(10_000));
    expect(models).toEqual([
      {
        id: "gpt-5.4",
        label: "GPT-5.4",
        efforts: [],
        speeds: [{ id: "standard", label: "Standard" }],
        isDefault: true,
      },
    ]);
  });
});
