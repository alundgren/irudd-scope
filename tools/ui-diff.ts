import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { spawn } from "cross-spawn";
import type { ElectronApplication, Page } from "@playwright/test";
import { setElectronWindow, type Size } from "./ui-inspect.ts";
import { clearProbeIds, discoverInteractiveControls } from "./ui-inspect-probes.ts";
import { launchIsolatedScope, scopeStates } from "./ui-inspect-states.ts";

const root = resolve(import.meta.dirname, "..");

type DiffResult = {
  readonly name: string;
  readonly changed: number;
  readonly total: number;
  readonly pct: number;
  readonly bbox: {
    readonly minX: number;
    readonly minY: number;
    readonly maxX: number;
    readonly maxY: number;
  } | null;
  readonly compositePath: string;
};

function parseSize(value: string): Size {
  const match = /^(\d+)[x×](\d+)$/.exec(value.trim());
  if (!match) throw new Error(`Bad size "${value}". Use WIDTHxHEIGHT.`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

async function runChecked(command: string, args: readonly string[], cwd: string) {
  const child = spawn(command, [...args], { cwd, stdio: "inherit" });
  const [code] = await once(child, "exit");
  if (code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed with exit code ${code ?? "unknown"}`);
  }
}

function resolveCommit(ref: string): { sha: string; shortSha: string } {
  const sha = spawnSync("git", ["rev-parse", "--verify", ref], {
    cwd: root,
    encoding: "utf8",
  });
  if (sha.status !== 0) throw new Error(`Cannot resolve git ref "${ref}".`);
  const full = sha.stdout.trim();
  return { sha: full, shortSha: full.slice(0, 10) };
}

async function ensureBaseWorktree(
  ref: string,
  cacheRoot: string,
): Promise<{ dir: string; shortSha: string }> {
  const { sha, shortSha } = resolveCommit(ref);
  const dir = join(cacheRoot, shortSha);
  const builtMain = join(dir, "apps", "desktop", "dist", "main.mjs");
  if (existsSync(builtMain)) {
    console.log(`Reusing cached build for ${ref} (${shortSha}) at ${dir}`);
    return { dir, shortSha };
  }
  mkdirSync(cacheRoot, { recursive: true });
  if (!existsSync(dir)) {
    console.log(`Creating worktree for ${ref} (${shortSha})...`);
    await runChecked("git", ["worktree", "add", "--detach", dir, sha], root);
  }
  if (!existsSync(join(dir, "node_modules"))) {
    console.log(`Installing dependencies in ${dir}...`);
    await runChecked("vp", ["install", "--frozen-lockfile"], dir);
  }
  console.log(`Building ${ref} (${shortSha})...`);
  await runChecked("vp", ["run", "build"], dir);
  return { dir, shortSha };
}

async function captureFrame(
  app: ElectronApplication,
  page: Page,
  targetDir: string,
  name: string,
  captured: string[],
) {
  await page.waitForTimeout(220);
  const outPath = join(targetDir, `${name}.png`);
  const win = await app.browserWindow(page);
  const b64 = await win.evaluate(async (w) =>
    (await w.webContents.capturePage()).toPNG().toString("base64"),
  );
  writeFileSync(outPath, Buffer.from(b64, "base64"));
  captured.push(name);
}

async function captureStateFrames(
  app: ElectronApplication,
  page: Page,
  stateName: string,
  targetDir: string,
  captured: string[],
) {
  await page.mouse.move(10, 10, { steps: 2 });
  await captureFrame(app, page, targetDir, `${stateName}-idle`, captured);
  const controls = await discoverInteractiveControls(page, { maxControls: 2 });
  try {
    for (let i = 0; i < controls.length; i++) {
      const control = controls[i]!;
      const locator = page.locator(`[data-ui-probe-id="${control.id}"]`).first();
      const box = (await locator.isVisible().catch(() => false))
        ? await locator.boundingBox()
        : null;
      if (!box) continue;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 2 });
      await captureFrame(app, page, targetDir, `${stateName}-hover-${i + 1}`, captured);
      await page.mouse.move(10, 10, { steps: 2 });
      await page.waitForTimeout(100);
      await captureFrame(app, page, targetDir, `${stateName}-leave-${i + 1}`, captured);
    }
  } finally {
    await clearProbeIds(page);
  }
}

async function captureAppRun(
  appRoot: string,
  targetDir: string,
  folderDir: string,
  size: Size,
  stateNames: readonly string[],
  label: string,
): Promise<string[]> {
  mkdirSync(targetDir, { recursive: true });
  const allStates = scopeStates();
  const session = await launchIsolatedScope(appRoot, {
    folderDir,
    prefix: `scope-ui-diff-${label}-`,
  });
  const captured: string[] = [];
  let succeeded = false;
  try {
    await setElectronWindow(session.app, session.page, size, 1);
    for (const name of stateNames) {
      await allStates[name]!({ page: session.page, app: session.app });
      await captureStateFrames(session.app, session.page, name, targetDir, captured);
    }
    succeeded = true;
  } finally {
    await session.close(succeeded);
  }
  return captured;
}

async function renderDiffComposites(
  page: Page,
  names: readonly string[],
  oldDir: string,
  newDir: string,
  diffDir: string,
  baseLabel: string,
  headLabel: string,
): Promise<DiffResult[]> {
  mkdirSync(diffDir, { recursive: true });
  const results: DiffResult[] = [];
  for (const name of names) {
    const oldPath = join(oldDir, `${name}.png`);
    const newPath = join(newDir, `${name}.png`);
    if (!existsSync(oldPath) || !existsSync(newPath)) continue;
    const oldBuf = readFileSync(oldPath);
    const newBuf = readFileSync(newPath);
    if (oldBuf.equals(newBuf)) {
      results.push({
        name,
        changed: 0,
        total: 1,
        pct: 0,
        bbox: null,
        compositePath: "",
      });
      continue;
    }
    const diff = await page.evaluate(
      async ({ oldB64, newB64, title, bLabel, hLabel }) => {
        const load = async (b64: string) => {
          const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
          return createImageBitmap(new Blob([bytes], { type: "image/png" }));
        };
        const [imgA, imgB] = await Promise.all([load(oldB64), load(newB64)]);
        const w = Math.max(imgA.width, imgB.width);
        const h = Math.max(imgA.height, imgB.height);
        const read = (img: ImageBitmap) => {
          const c = document.createElement("canvas");
          c.width = w;
          c.height = h;
          const ctx = c.getContext("2d")!;
          ctx.drawImage(img, 0, 0);
          return ctx.getImageData(0, 0, w, h);
        };
        const a = read(imgA);
        const b = read(imgB);
        const diffCanvas = document.createElement("canvas");
        diffCanvas.width = w;
        diffCanvas.height = h;
        const dCtx = diffCanvas.getContext("2d")!;
        const out = dCtx.createImageData(w, h);
        let changed = 0;
        let minX = w;
        let minY = h;
        let maxX = 0;
        let maxY = 0;
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const i = (y * w + x) * 4;
            const delta = Math.max(
              Math.abs(a.data[i]! - b.data[i]!),
              Math.abs(a.data[i + 1]! - b.data[i + 1]!),
              Math.abs(a.data[i + 2]! - b.data[i + 2]!),
              Math.abs(a.data[i + 3]! - b.data[i + 3]!),
            );
            if (delta > 6) {
              changed++;
              if (x < minX) minX = x;
              if (y < minY) minY = y;
              if (x > maxX) maxX = x;
              if (y > maxY) maxY = y;
              out.data[i] = 255;
              out.data[i + 1] = 40;
              out.data[i + 2] = 70;
              out.data[i + 3] = 255;
            } else {
              out.data[i] = Math.round(b.data[i]! * 0.25);
              out.data[i + 1] = Math.round(b.data[i + 1]! * 0.25);
              out.data[i + 2] = Math.round(b.data[i + 2]! * 0.25);
              out.data[i + 3] = 255;
            }
          }
        }
        dCtx.putImageData(out, 0, 0);
        const header = 32;
        const gap = 8;
        const comp = document.createElement("canvas");
        comp.width = w * 3 + gap * 2;
        comp.height = h + header;
        const cCtx = comp.getContext("2d")!;
        cCtx.fillStyle = "#181a1d";
        cCtx.fillRect(0, 0, comp.width, comp.height);
        cCtx.fillStyle = "#e6e2d8";
        cCtx.font = "bold 16px sans-serif";
        const pct = Number(((changed / (w * h)) * 100).toFixed(3));
        cCtx.fillText(`${bLabel} — ${title}`, 12, 22);
        cCtx.fillText(hLabel, w + gap + 12, 22);
        cCtx.fillText(`DIFF (${pct.toFixed(2)}% / ${changed} px)`, w * 2 + gap * 2 + 12, 22);
        cCtx.drawImage(imgA, 0, header);
        cCtx.drawImage(imgB, w + gap, header);
        cCtx.drawImage(diffCanvas, w * 2 + gap * 2, header);
        imgA.close();
        imgB.close();
        return {
          changed,
          total: w * h,
          pct,
          bbox: changed > 0 ? { minX, minY, maxX, maxY } : null,
          dataUrl: comp.toDataURL("image/png"),
        };
      },
      {
        oldB64: oldBuf.toString("base64"),
        newB64: newBuf.toString("base64"),
        title: name,
        bLabel: baseLabel,
        hLabel: headLabel,
      },
    );
    const compositePath = join(diffDir, `${name}.png`);
    if (diff.changed > 0) {
      const pngData = Buffer.from(diff.dataUrl.split(",")[1]!, "base64");
      writeFileSync(compositePath, pngData);
    }
    results.push({
      name,
      changed: diff.changed,
      total: diff.total,
      pct: diff.pct,
      bbox: diff.bbox,
      compositePath: diff.changed > 0 ? compositePath : "",
    });
  }
  return results;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      base: { type: "string", default: "main" },
      size: { type: "string", default: "1440x900" },
      states: { type: "string" },
      out: { type: "string", default: join(root, ".scope-dev", "ui-diff") },
      threshold: { type: "string", default: "0.1" },
      "fail-on-diff": { type: "boolean", default: false },
      "clean-cache": { type: "boolean", default: false },
    },
  });

  const cacheRoot = join(root, ".scope-dev", "ui-diff-cache");
  if (values["clean-cache"]) {
    if (existsSync(cacheRoot)) {
      for (const entry of spawnSync("git", ["worktree", "list", "--porcelain"], {
        cwd: root,
        encoding: "utf8",
      }).stdout.split(/\r?\n/)) {
        if (!entry.startsWith("worktree ")) continue;
        const wtPath = entry.slice("worktree ".length).trim();
        if (resolve(wtPath).startsWith(resolve(cacheRoot))) {
          await runChecked("git", ["worktree", "remove", "--force", wtPath], root);
        }
      }
      rmSync(cacheRoot, { recursive: true, force: true });
    }
    console.log("Cleared ui:diff base worktree cache.");
    return 0;
  }

  const size = parseSize(values.size);
  const threshold = Number(values.threshold);
  const allStates = scopeStates();
  const stateNames = values.states
    ? values.states.split(",").map((s) => s.trim())
    : Object.keys(allStates);
  for (const name of stateNames) {
    if (!(name in allStates)) {
      throw new Error(`Unknown state "${name}". Available: ${Object.keys(allStates).join(", ")}`);
    }
  }

  const outDir = resolve(values.out);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });
  const sharedFolder = join(outDir, "work", "app");

  const { dir: baseDir, shortSha } = await ensureBaseWorktree(values.base, cacheRoot);
  const oldDir = join(outDir, "old");
  const newDir = join(outDir, "new");
  const diffDir = join(outDir, "diff");

  try {
    console.log(`Capturing base (${values.base} @ ${shortSha})...`);
    const baseFrames = await captureAppRun(baseDir, oldDir, sharedFolder, size, stateNames, "base");
    console.log("Capturing current workspace and comparing...");
    mkdirSync(newDir, { recursive: true });
    const headSession = await launchIsolatedScope(root, {
      folderDir: sharedFolder,
      prefix: "scope-ui-diff-head-",
    });
    let results: DiffResult[] = [];
    let headSucceeded = false;
    try {
      await setElectronWindow(headSession.app, headSession.page, size, 1);
      const headFrames: string[] = [];
      for (const name of stateNames) {
        await allStates[name]!({ page: headSession.page, app: headSession.app });
        await captureStateFrames(headSession.app, headSession.page, name, newDir, headFrames);
      }
      const frameNames = [...new Set([...baseFrames, ...headFrames])];
      console.log(`Comparing ${frameNames.length} frames...`);
      results = await renderDiffComposites(
        headSession.page,
        frameNames,
        oldDir,
        newDir,
        diffDir,
        `BASE (${values.base})`,
        "HEAD (working tree)",
      );
      headSucceeded = true;
    } finally {
      await headSession.close(headSucceeded);
    }
    writeFileSync(join(outDir, "summary.json"), JSON.stringify(results, null, 2));
    console.log("\n=== UI DIFF SUMMARY ===");
    let exceeded = 0;
    for (const r of results) {
      const over = r.pct > threshold;
      if (over) exceeded++;
      const tag = over ? "DIFF" : "OK  ";
      const box = r.bbox ? ` bbox=${r.bbox.minX},${r.bbox.minY}-${r.bbox.maxX},${r.bbox.maxY}` : "";
      console.log(
        `  ${tag} ${String(r.pct).padStart(7)}% (${String(r.changed).padStart(7)} px)  ${r.name}${box}`,
      );
    }
    console.log(`\nDiff output: ${outDir}`);
    return values["fail-on-diff"] && exceeded > 0 ? 1 : 0;
  } finally {
    rmSync(join(outDir, "work"), { recursive: true, force: true });
  }
}

if (import.meta.main) {
  main().then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(error instanceof Error ? error.message : error);
      process.exit(2);
    },
  );
}
