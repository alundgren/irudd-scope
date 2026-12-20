import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

const SHIM_CACHE_PATH = join(tmpdir(), "scope-test-node-shim-v2.exe");
let shimCompile: Promise<string> | undefined;

const SHIM_SOURCE = `
using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;

internal static class ScopeTestNodeShim {
  private static string Quote(string arg) {
    if (arg.Length > 0 && arg.IndexOfAny(new[] { ' ', '\\t', '\\n', '\\v', '"' }) < 0) return arg;
    var sb = new StringBuilder();
    sb.Append('"');
    for (int i = 0; ; i++) {
      int backslashes = 0;
      while (i < arg.Length && arg[i] == '\\\\') { i++; backslashes++; }
      if (i == arg.Length) {
        sb.Append('\\\\', backslashes * 2);
        break;
      }
      if (arg[i] == '"') {
        sb.Append('\\\\', backslashes * 2 + 1);
        sb.Append('"');
      } else {
        sb.Append('\\\\', backslashes);
        sb.Append(arg[i]);
      }
    }
    sb.Append('"');
    return sb.ToString();
  }

  private static void CopyStream(Stream source, Stream target, bool closeTarget) {
    try {
      source.CopyTo(target);
      target.Flush();
    } catch (IOException) {
    } catch (ObjectDisposedException) {
    } finally {
      if (closeTarget) {
        try { target.Close(); } catch (IOException) {} catch (ObjectDisposedException) {}
      }
    }
  }

  private static int Main(string[] args) {
    string exe = Process.GetCurrentProcess().MainModule.FileName;
    string[] lines = File.ReadAllLines(exe + ".shim", Encoding.UTF8);
    if (lines.Length < 2) {
      Console.Error.WriteLine("Invalid shim metadata: " + exe + ".shim");
      return 127;
    }
    var argBuilder = new StringBuilder();
    argBuilder.Append(Quote(lines[1]));
    foreach (string arg in args) {
      argBuilder.Append(' ');
      argBuilder.Append(Quote(arg));
    }
    var info = new ProcessStartInfo {
      FileName = lines[0],
      Arguments = argBuilder.ToString(),
      UseShellExecute = false,
      CreateNoWindow = true,
      RedirectStandardInput = true,
      RedirectStandardOutput = true,
      RedirectStandardError = true,
    };
    using (Process child = Process.Start(info)) {
      if (child == null) return 127;
      var input = Console.OpenStandardInput();
      var output = Console.OpenStandardOutput();
      var error = Console.OpenStandardError();
      var inThread = new Thread(() => CopyStream(input, child.StandardInput.BaseStream, true)) { IsBackground = true };
      var outThread = new Thread(() => CopyStream(child.StandardOutput.BaseStream, output, false)) { IsBackground = true };
      var errThread = new Thread(() => CopyStream(child.StandardError.BaseStream, error, false)) { IsBackground = true };
      inThread.Start();
      outThread.Start();
      errThread.Start();
      child.WaitForExit();
      outThread.Join();
      errThread.Join();
      return child.ExitCode;
    }
  }
}
`;

async function ensureWindowsShim(): Promise<string> {
  if (existsSync(SHIM_CACHE_PATH)) return SHIM_CACHE_PATH;
  shimCompile ??= (async () => {
    const compiler = join(
      process.env.SystemRoot ?? "C:\\Windows",
      "Microsoft.NET/Framework64/v4.0.30319/csc.exe",
    );
    const id = randomUUID();
    const sourcePath = join(tmpdir(), `scope-test-node-shim-${id}.cs`);
    const outputPath = join(tmpdir(), `scope-test-node-shim-${id}.exe`);
    await writeFile(sourcePath, SHIM_SOURCE, "utf8");
    try {
      await exec(
        compiler,
        ["/nologo", "/platform:x64", "/target:exe", `/out:${outputPath}`, sourcePath],
        { windowsHide: true, timeout: 30_000 },
      );
      try {
        await rename(outputPath, SHIM_CACHE_PATH);
      } catch (error) {
        if (!existsSync(SHIM_CACHE_PATH)) throw error;
      }
      return SHIM_CACHE_PATH;
    } finally {
      await rm(sourcePath, { force: true });
      await rm(outputPath, { force: true });
    }
  })();
  return shimCompile;
}

/**
 * Writes an executable stub running `scriptSource` under `process.execPath`.
 * On Windows, `spawn(..., { shell: false })` cannot run shebang scripts, so a small compiled
 * native launcher (`<targetBase>.exe`) executes the script with inherited stdio and exit code.
 */
export async function writeNodeStub(
  targetBase: string,
  scriptSource: string,
  options: { ext?: ".mjs" | ".cjs" } = {},
): Promise<string> {
  const ext = options.ext ?? ".mjs";
  await mkdir(dirname(targetBase), { recursive: true });
  if (process.platform !== "win32") {
    await writeFile(targetBase, `#!${process.execPath}\n${scriptSource}`, { mode: 0o700 });
    return targetBase;
  }
  const stem = targetBase.endsWith(ext) ? targetBase.slice(0, -ext.length) : targetBase;
  const scriptPath = `${stem}${ext}`;
  const exePath = `${stem}.exe`;
  await writeFile(scriptPath, scriptSource, "utf8");
  const shim = await ensureWindowsShim();
  await copyFile(shim, exePath);
  await writeFile(`${exePath}.shim`, `${process.execPath}\n${scriptPath}\n`, "utf8");
  return exePath;
}
