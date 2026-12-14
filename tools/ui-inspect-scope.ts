import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  inspectPage,
  sameSize,
  setElectronWindow,
  watchErrors,
  type RunReport,
  type Size,
} from "./ui-inspect.ts";
import { probeInteractiveStates } from "./ui-inspect-probes.ts";
import { launchIsolatedScope, scopeStates } from "./ui-inspect-states.ts";

const root = resolve(import.meta.dirname, "..");

function parseSize(value: string): Size {
  const match = /^(\d+)[x×](\d+)$/.exec(value.trim());
  if (!match) throw new Error(`Bad size "${value}". Use WIDTHxHEIGHT.`);
  return { width: Number(match[1]), height: Number(match[2]) };
}

function fileName(...parts: string[]): string {
  return `${parts
    .map((part) => part.replace(/[^a-z0-9]+/gi, "_").replace(/^_|_$/g, "") || "state")
    .join("-")}.png`;
}

function printReports(reports: readonly RunReport[], asJson: boolean) {
  if (asJson) {
    console.log(JSON.stringify(reports, null, 2));
    return;
  }
  for (const report of reports) {
    const size =
      report.measured === report.requested
        ? report.requested
        : `${report.requested} (measured ${report.measured})`;
    console.log(
      `\n${report.target} ${size}${report.screenshots.length ? ` → ${report.screenshots.join(", ")}` : ""}`,
    );
    if (report.incomplete) console.log(`  INCOMPLETE ${report.incomplete}`);
    for (const f of report.failures) console.log(`  FAIL ${f.kind}: ${f.where} (${f.detail})`);
    for (const o of report.observations) {
      console.log(`  note ${o.kind}: ${o.where} (${o.detail})`);
    }
  }
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      sizes: { type: "string", default: "1920x1080,1440x900" },
      states: { type: "string" },
      screenshots: { type: "string", default: join(root, ".scope-dev", "ui-inspect") },
      blur: { type: "boolean", default: false },
      "disable-gpu": { type: "boolean", default: false },
      hidden: { type: "boolean", default: process.platform === "darwin" },
      show: { type: "boolean", default: false },
      "no-probes": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
  });

  const sizes = values.sizes.split(",").map(parseSize);
  const allStates = scopeStates();
  const stateNames = values.states
    ? values.states.split(",").map((name) => name.trim())
    : Object.keys(allStates);
  for (const name of stateNames) {
    if (!(name in allStates)) {
      throw new Error(`Unknown state "${name}". Available: ${Object.keys(allStates).join(", ")}`);
    }
  }
  if (values.screenshots) mkdirSync(values.screenshots, { recursive: true });

  const session = await launchIsolatedScope(root, {
    disableGpu: values["disable-gpu"],
    hidden: values.show ? false : values.hidden,
  });
  const reports: RunReport[] = [];
  let succeeded = false;
  try {
    const { app, page } = session;
    const errors = watchErrors(page);
    const renderer = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl");
      const info = gl?.getExtension("WEBGL_debug_renderer_info");
      return gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : "no WebGL";
    });

    for (const target of stateNames) {
      await allStates[target]!({ page, app });
      for (let sizeIndex = 0; sizeIndex < sizes.length; sizeIndex++) {
        const size = sizes[sizeIndex]!;
        const measured = await setElectronWindow(app, page, size, 1);
        const label = `${size.width}x${size.height}`;
        const screenshot = values.screenshots
          ? join(values.screenshots, fileName(target, label))
          : undefined;
        const report = await inspectPage(
          page,
          {
            minText: 12,
            minTarget: 18,
            chrome: ".workspace-bar",
            primary: ".fm-btn--primary",
            ignore: ".excalidraw, iframe",
            ready: ".workspace-bar",
            settleMs: 250,
            screenshot,
            blur: values.blur,
          },
          errors,
        );
        if (!values["no-probes"] && sizeIndex === 0) {
          const probe = await probeInteractiveStates(app, page, { ignore: ".excalidraw, iframe" });
          report.failures.push(...probe.failures);
          report.observations.push({
            kind: "probes",
            where: target,
            detail: `probed ${probe.probed} distinct controls`,
          });
        }
        const notApplied = sameSize(measured, size)
          ? undefined
          : `window stayed at ${measured.width}x${measured.height}`;
        report.observations.push({ kind: "renderer", where: "window", detail: renderer });
        reports.push({
          target,
          requested: label,
          measured: `${measured.width}x${measured.height}`,
          zoom: 1,
          ...report,
          incomplete: report.incomplete ?? notApplied,
        });
      }
    }
    succeeded = true;
  } finally {
    await session.close(succeeded);
  }

  printReports(reports, values.json);
  if (reports.some((r) => r.incomplete)) return 2;
  return reports.some((r) => r.failures.length > 0) ? 1 : 0;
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
