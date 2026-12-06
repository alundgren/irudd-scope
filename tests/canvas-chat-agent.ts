import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { syntheticCli } from "./synthetic-cli.ts";

const exec = promisify(execFile);

export type AgentStep =
  | { call: string; arguments?: Record<string, unknown> }
  | { say: string }
  | { waitFor: string };

export type AgentScript = Record<string, readonly AgentStep[]>;

export type AgentLogEntry = {
  event: string;
  names?: string[];
  tool?: string;
  text?: string;
  isError?: boolean;
  content?: string[];
  image?: { mimeType?: string; png: boolean; width: number; height: number; ink: string[] };
  [key: string]: unknown;
};

export type AgentToolResult = {
  event: "tool-result";
  tool: string;
  text: string;
  isError: boolean;
  content: string[];
  image?: { mimeType?: string; png: boolean; width: number; height: number; ink: string[] };
};

export type FakeClaudeAgent = {
  directory: string;
  command: string;
  env: NodeJS.ProcessEnv;
  setScript: (script: AgentScript) => Promise<void>;
  addTurn: (trigger: string, steps: readonly AgentStep[]) => Promise<void>;
  log: () => Promise<AgentLogEntry[]>;
  declaredTools: () => Promise<string[]>;
  toolResults: (options?: { tool?: string; since?: number }) => Promise<AgentToolResult[]>;
  toolResultCount: () => Promise<number>;
  dispose: () => Promise<void>;
};

/**
 * Prepends `bin` to the active PATH key, matching Windows' existing casing (`Path` vs `PATH`)
 * so spreading into `process.env` never leaves a duplicate key ahead of the test directory.
 */
function prependPath(bin: string): NodeJS.ProcessEnv {
  const key =
    process.platform === "win32"
      ? (Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH")
      : "PATH";
  const current = process.env[key] ?? "";
  return { [key]: current ? `${bin}${delimiter}${current}` : bin };
}

const WINDOWS_LAUNCHER_CS = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

internal static class TestAgentLauncher
{
  private static string Quote(string arg)
  {
    if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\t', '\n', '\v', '"' }) < 0) return arg;
    var sb = new StringBuilder("\"");
    int slashes = 0;
    foreach (char c in arg)
    {
      if (c == '\\') { slashes++; }
      else if (c == '"') { sb.Append('\\', slashes * 2 + 1).Append('"'); slashes = 0; }
      else { if (slashes > 0) { sb.Append('\\', slashes); slashes = 0; } sb.Append(c); }
    }
    if (slashes > 0) sb.Append('\\', slashes * 2);
    return sb.Append('"').ToString();
  }

  private static int Main(string[] args)
  {
    var sb = new StringBuilder(Quote(__PROGRAM__));
    foreach (string arg in args) sb.Append(' ').Append(Quote(arg));
    var psi = new ProcessStartInfo(__NODE__, sb.ToString())
    {
      UseShellExecute = false,
      RedirectStandardInput = true,
      CreateNoWindow = true,
    };
    using (var child = Process.Start(psi))
    {
      // Pipe stdin through the launcher so terminating the launcher delivers EOF to Node.
      var pump = new Thread(() =>
      {
        try
        {
          using (var input = Console.OpenStandardInput())
          using (var target = child.StandardInput.BaseStream)
          {
            var buffer = new byte[4096];
            int count;
            while ((count = input.Read(buffer, 0, buffer.Length)) > 0)
            {
              target.Write(buffer, 0, count);
              target.Flush();
            }
          }
        }
        catch { }
      }) { IsBackground = true };
      pump.Start();
      child.WaitForExit();
      return child.ExitCode;
    }
  }
}
`;

async function buildWindowsLauncher(bin: string, name: string, program: string) {
  const compiler = join(
    process.env.SystemRoot ?? "C:\\Windows",
    "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
  );
  const hasCompiler = await access(compiler).then(
    () => true,
    () => false,
  );
  if (hasCompiler) {
    const sourcePath = join(bin, `${name}.cs`);
    const outputPath = join(bin, `${name}.exe`);
    const cs = WINDOWS_LAUNCHER_CS.replace("__PROGRAM__", JSON.stringify(program)).replace(
      "__NODE__",
      JSON.stringify(process.execPath),
    );
    await writeFile(sourcePath, cs);
    await exec(
      compiler,
      ["/nologo", "/platform:x64", "/target:exe", `/out:${outputPath}`, sourcePath],
      {
        windowsHide: true,
        timeout: 30_000,
      },
    );
    await rm(sourcePath, { force: true });
    return;
  }
  const source = [
    'const { spawn } = require("node:child_process");',
    `const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(program)}, ...process.argv.slice(2)], {`,
    '  stdio: ["pipe", "inherit", "inherit"],',
    "  windowsHide: true,",
    "});",
    "process.stdin.pipe(child.stdin);",
    'child.stdin.on("error", () => {});',
    'child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));',
    'child.on("error", () => process.exit(1));',
  ].join("\n");
  await syntheticCli(bin, name, source);
}

/**
 * Wraps the ESM fake-claude script in a native executable so Scope discovers and spawns it
 * through the exact production path on both Windows (`.exe`) and POSIX.
 */
async function buildLauncher(bin: string, name: string, program: string) {
  if (process.platform !== "win32") {
    const launcher = join(bin, name);
    await writeFile(launcher, `#!/bin/sh\nexec "${process.execPath}" "${program}" "$@"\n`);
    await chmod(launcher, 0o755);
    return;
  }
  await buildWindowsLauncher(bin, name, program);
}

/**
 * Creates a cross-platform fake Claude program under a unique name on PATH, ready for
 * multi-turn scripted card-tool sessions without touching the machine's real Claude or Codex.
 */
export async function createFakeClaudeAgent(
  initialScript: AgentScript = {},
): Promise<FakeClaudeAgent> {
  const directory = await mkdtemp(join(tmpdir(), "scope-fake-claude-"));
  const bin = join(directory, "bin");
  await mkdir(bin);
  const command = `fnaude-${randomUUID().slice(0, 8)}`;
  const program = resolve("tests/fixtures/fake-claude/fake-claude.mjs");
  await buildLauncher(bin, command, program);

  const logPath = join(directory, "log.jsonl");
  const scriptPath = join(directory, "script.json");
  let currentScript: AgentScript = { ...initialScript };
  await writeFile(scriptPath, JSON.stringify(currentScript));

  const readLog = async (): Promise<AgentLogEntry[]> =>
    (await readFile(logPath, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as AgentLogEntry);

  const allToolResults = async (): Promise<AgentToolResult[]> =>
    (await readLog()).filter((entry): entry is AgentToolResult => entry.event === "tool-result");

  return {
    directory,
    command,
    env: {
      SCOPE_CLAUDE_COMMAND: command,
      // No test may start the person's own codex.
      SCOPE_CODEX_COMMAND: `fnodex-${randomUUID().slice(0, 8)}`,
      ...prependPath(bin),
      FAKE_CLAUDE_LOG: logPath,
      FAKE_CLAUDE_SCRIPT: scriptPath,
      TMPDIR: directory,
    },
    async setScript(script) {
      currentScript = { ...script };
      await writeFile(scriptPath, JSON.stringify(currentScript));
    },
    async addTurn(trigger, steps) {
      currentScript = { ...currentScript, [trigger]: steps };
      await writeFile(scriptPath, JSON.stringify(currentScript));
    },
    log: readLog,
    async declaredTools() {
      const entry = (await readLog()).find((item) => item.event === "tools");
      return entry?.names ?? [];
    },
    async toolResults(options = {}) {
      const results = (await allToolResults()).slice(options.since ?? 0);
      return options.tool ? results.filter((item) => item.tool === options.tool) : results;
    },
    async toolResultCount() {
      return (await allToolResults()).length;
    },
    async dispose() {
      await rm(directory, { recursive: true, force: true });
    },
  };
}
