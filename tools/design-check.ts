import { existsSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  checkAutoFocusJsx,
  checkCssTokens,
  checkDisabledCss,
  checkInteractionCss,
  checkNativeTitleJsx,
} from "./design-state-checks.ts";

const root = path.resolve(import.meta.dirname, "..");
const designDir = path.join(root, "docs", "design");
const rendererDir = path.join(root, "apps", "desktop", "src", "renderer");
const uiDir = path.join(rendererDir, "components", "ui");
// Folders whose controls all show their hover text with the shared Tooltip.
const TOOLTIP_ONLY_DIRS = ["apps/desktop/src/plugins/canvas/cards/notebook/"];

function slugifyHeading(text: string): string {
  return text
    .toLowerCase()
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
}

function extractHeadings(markdown: string): Set<string> {
  const headings = new Set<string>();
  const counts = new Map<string, number>();
  for (const line of markdown.split(/\r?\n/)) {
    const match = /^#{1,6}\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const base = slugifyHeading(match[1]!);
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    headings.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return headings;
}

async function listFiles(dir: string, extension: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full, extension)));
    else if (entry.name.endsWith(extension)) files.push(full);
  }
  return files.sort();
}

function parseHexColor(value: string): [number, number, number] | null {
  const trimmed = value.trim();
  const six = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (six) {
    const hex = six[1]!;
    return [
      parseInt(hex.slice(0, 2), 16) / 255,
      parseInt(hex.slice(2, 4), 16) / 255,
      parseInt(hex.slice(4, 6), 16) / 255,
    ];
  }
  const three = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (three) {
    const hex = three[1]!;
    return [
      parseInt(hex[0]! + hex[0]!, 16) / 255,
      parseInt(hex[1]! + hex[1]!, 16) / 255,
      parseInt(hex[2]! + hex[2]!, 16) / 255,
    ];
  }
  return null;
}

function luminance(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: readonly [number, number, number], b: readonly [number, number, number]) {
  const l1 = Math.max(luminance(a), luminance(b));
  const l2 = Math.min(luminance(a), luminance(b));
  return (l1 + 0.05) / (l2 + 0.05);
}

function parseTokenValues(css: string): Map<string, string> {
  const tokens = new Map<string, string>();
  const cleaned = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const match of cleaned.matchAll(/(--fm-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    tokens.set(match[1]!, match[2]!.trim());
  }
  return tokens;
}

function resolveColor(ref: string, tokens: ReadonlyMap<string, string>): [number, number, number] {
  const literal = parseHexColor(ref);
  if (literal) return literal;
  const raw = tokens.get(ref);
  if (!raw) throw new Error(`Missing colour token ${ref} in tokens.css.`);
  const hex = parseHexColor(raw);
  if (!hex) throw new Error(`Token ${ref} is not a hex colour (${raw}).`);
  return hex;
}

type ContrastCheck = {
  readonly fg: string;
  readonly bg: string;
  readonly floor: number;
};

const CONTRAST_PAIRS: readonly ContrastCheck[] = [
  // Bone on dark surfaces
  ...[
    "--fm-board",
    "--fm-bench",
    "--fm-bench-raised",
    "--fm-steel-700",
    "--fm-steel-850",
    "--fm-steel-900",
    "--fm-steel-950",
    "--fm-tape",
  ].map((bg) => ({ fg: "--fm-bone", bg, floor: 4.5 })),
  ...[
    "--fm-bench",
    "--fm-bench-raised",
    "--fm-steel-700",
    "--fm-steel-850",
    "--fm-steel-900",
    "--fm-steel-950",
  ].map((bg) => ({ fg: "--fm-bone-dim", bg, floor: 4.5 })),
  ...["--fm-steel-700", "--fm-steel-800", "--fm-steel-850", "--fm-steel-900", "--fm-steel-950"].map(
    (bg) => ({ fg: "--fm-bone-quiet", bg, floor: 4.5 }),
  ),
  ...["--fm-steel-700", "--fm-steel-800", "--fm-steel-850", "--fm-steel-900", "--fm-steel-950"].map(
    (bg) => ({ fg: "--fm-bone-sub", bg, floor: 4.5 }),
  ),
  // Outcome text on dark surfaces
  ...["--fm-bench", "--fm-bench-raised", "--fm-steel-700", "--fm-steel-850"].map((bg) => ({
    fg: "--fm-danger-text",
    bg,
    floor: 4.5,
  })),
  ...["--fm-bench", "--fm-bench-raised", "--fm-steel-700", "--fm-steel-850"].map((bg) => ({
    fg: "--fm-success",
    bg,
    floor: 4.5,
  })),
  // Kind light labels on selected iron plate
  ...[
    "--fm-kind-canvas-light",
    "--fm-kind-plan-light",
    "--fm-kind-retro-light",
    "--fm-kind-folder-light",
    "--fm-kind-document-light",
    "--fm-kind-pulls-light",
    "--fm-kind-tool-light",
  ].flatMap((fg) => [
    { fg, bg: "--fm-steel-700", floor: 4.5 },
    { fg, bg: "--fm-steel-850", floor: 4.5 },
  ]),
  // Ink on light surfaces
  ...[
    "--fm-putty-lo",
    "--fm-putty",
    "--fm-putty-hi",
    "--fm-parchment",
    "--fm-alu-lo",
    "--fm-alu",
    "--fm-alu-hi",
    "--fm-alu-cap-lo",
    "--fm-alu-cap",
    "--fm-paper",
    "--fm-paper-shade",
    "--fm-bone-plate",
  ].map((bg) => ({ fg: "--fm-ink", bg, floor: 4.5 })),
  ...[
    "--fm-putty-lo",
    "--fm-putty",
    "--fm-parchment",
    "--fm-alu-lo",
    "--fm-alu",
    "--fm-alu-cap-lo",
    "--fm-paper",
    "--fm-paper-shade",
  ].map((bg) => ({ fg: "--fm-ink-dim", bg, floor: 4.5 })),
  { fg: "--fm-ink-link", bg: "--fm-paper", floor: 4.5 },
  { fg: "--fm-ink-link", bg: "--fm-paper-shade", floor: 4.5 },
  { fg: "--fm-failure-ink", bg: "--fm-putty-lo", floor: 4.5 },
  { fg: "--fm-failure-ink", bg: "--fm-putty", floor: 4.5 },
  { fg: "--fm-failure-ink", bg: "--fm-alu-cap-lo", floor: 4.5 },
  { fg: "--fm-failure-ink", bg: "--fm-alu-cap", floor: 4.5 },
  // Kind ink labels on putty drawer
  ...[
    "--fm-kind-canvas-ink",
    "--fm-kind-plan-ink",
    "--fm-kind-retro-ink",
    "--fm-kind-folder-ink",
    "--fm-kind-document-ink",
    "--fm-kind-pulls-ink",
    "--fm-kind-tool-ink",
  ].flatMap((fg) => [
    { fg, bg: "--fm-putty-lo", floor: 4.5 },
    { fg, bg: "--fm-putty", floor: 4.5 },
  ]),
  // Primary and stop button caps
  { fg: "--fm-on-primary", bg: "--fm-primary", floor: 4.5 },
  { fg: "--fm-on-primary", bg: "--fm-primary-hi", floor: 4.5 },
  { fg: "#ffffff", bg: "--fm-red-enamel", floor: 4.5 },
  { fg: "#ffffff", bg: "--fm-red-enamel-hi", floor: 4.5 },
  { fg: "#ffffff", bg: "--fm-red-enamel-lo", floor: 4.5 },
  // Icons and kind tiles (3:1 floor)
  ...["--fm-bench", "--fm-bench-raised", "--fm-steel-700", "--fm-steel-850"].map((bg) => ({
    fg: "--fm-warning",
    bg,
    floor: 3.0,
  })),
  { fg: "--fm-kind-folder-glyph", bg: "--fm-kind-folder", floor: 3.0 },
  { fg: "#ffffff", bg: "--fm-kind-canvas", floor: 3.0 },
  { fg: "#ffffff", bg: "--fm-kind-plan", floor: 3.0 },
  { fg: "#ffffff", bg: "--fm-kind-retro", floor: 3.0 },
  { fg: "#ffffff", bg: "--fm-kind-document", floor: 3.0 },
  { fg: "#ffffff", bg: "--fm-kind-pulls", floor: 3.0 },
  { fg: "#ffffff", bg: "--fm-kind-tool", floor: 3.0 },
];

export async function runDesignCheck() {
  const failures: string[] = [];
  const docFiles = await listFiles(designDir, ".md");
  const desktopSrcDir = path.join(root, "apps", "desktop", "src");
  const cssFiles = await listFiles(desktopSrcDir, ".css");
  const tsxFiles = await listFiles(desktopSrcDir, ".tsx");
  const tokensCss = await readFile(path.join(rendererDir, "tokens.css"), "utf8");
  const cssTexts = await Promise.all(cssFiles.map((file) => readFile(file, "utf8")));
  const allCss = cssTexts.join("\n");

  const definedTokens = new Set<string>();
  for (const match of allCss.matchAll(/(--fm-[a-z0-9-]+)\s*:/g)) definedTokens.add(match[1]!);

  const definedClasses = new Set<string>();
  for (const match of allCss.matchAll(/\.(fm-[a-z0-9-]+|unread-dot)\b/g)) {
    definedClasses.add(`.${match[1]!}`);
  }

  const headingCache = new Map<string, Set<string>>();
  const getHeadings = async (filePath: string) => {
    let cached = headingCache.get(filePath);
    if (!cached) {
      cached = extractHeadings(await readFile(filePath, "utf8"));
      headingCache.set(filePath, cached);
    }
    return cached;
  };

  const headingChecks: Array<{
    rel: string;
    lineNo: number;
    rawTarget: string;
    resolved: string;
    anchor: string;
  }> = [];

  let checkedLinks = 0;
  let checkedTokens = 0;
  let checkedClasses = 0;
  let checkedComponents = 0;

  for (const file of docFiles) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const text = await readFile(file, "utf8");
    const lines = text.split(/\r?\n/);

    lines.forEach((line, index) => {
      const lineNo = index + 1;
      // 1. Placeholders like {placeholder}
      for (const match of line.matchAll(/\{[a-z][a-z0-9 _-]*\}/gi)) {
        failures.push(`${rel}:${lineNo}: leftover placeholder ${match[0]}`);
      }
      // 2. Markdown links
      for (const match of line.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
        const rawTarget = match[1]!.trim();
        if (/^(https?:|mailto:|#)/i.test(rawTarget)) {
          if (rawTarget.startsWith("#")) {
            checkedLinks++;
            const anchor = rawTarget.slice(1);
            const headings = extractHeadings(text);
            if (!headings.has(anchor)) {
              failures.push(`${rel}:${lineNo}: broken anchor link ${rawTarget}`);
            }
          }
          continue;
        }
        checkedLinks++;
        const [filePart, anchor] = rawTarget.split("#");
        const resolved = path.resolve(path.dirname(file), filePart!);
        if (!existsSync(resolved)) {
          failures.push(`${rel}:${lineNo}: broken link target ${rawTarget}`);
          continue;
        }
        if (anchor && resolved.endsWith(".md")) {
          // Checked asynchronously below.
          headingChecks.push({ rel, lineNo, rawTarget, resolved, anchor });
        }
      }
      // 3. Backtick-quoted tokens, classes and component files
      for (const match of line.matchAll(/`([^`]+)`/g)) {
        const code = match[1]!.trim();
        if (code.startsWith("--fm-")) {
          checkedTokens++;
          if (code.endsWith("*")) {
            const prefix = code.slice(0, -1);
            if (![...definedTokens].some((token) => token.startsWith(prefix))) {
              failures.push(`${rel}:${lineNo}: no CSS token matches ${code}`);
            }
          } else if (!definedTokens.has(code)) {
            failures.push(`${rel}:${lineNo}: CSS token ${code} is not defined`);
          }
        } else if (/^\.?(fm-[a-z0-9-]+|unread-dot)$/.test(code)) {
          checkedClasses++;
          const normalized = code.startsWith(".") ? code : `.${code}`;
          if (!definedClasses.has(normalized)) {
            failures.push(`${rel}:${lineNo}: CSS class ${code} is not defined`);
          }
        } else if (/^[a-z0-9-]+\.tsx$/.test(code)) {
          checkedComponents++;
          if (!existsSync(path.join(uiDir, code))) {
            failures.push(`${rel}:${lineNo}: component file ${code} not found in components/ui`);
          }
        }
      }
    });
  }

  // Wait: verify cross-file anchors collected above
  for (const check of headingChecks) {
    const headings = await getHeadings(check.resolved);
    if (!headings.has(check.anchor)) {
      failures.push(`${check.rel}:${check.lineNo}: broken anchor in ${check.rawTarget}`);
    }
  }

  // 4. Token contrast pairs
  const tokenValues = parseTokenValues(tokensCss);
  for (const pair of CONTRAST_PAIRS) {
    try {
      const ratio = contrastRatio(
        resolveColor(pair.fg, tokenValues),
        resolveColor(pair.bg, tokenValues),
      );
      if (ratio < pair.floor) {
        failures.push(
          `tokens.css: contrast ${pair.fg} on ${pair.bg} is ${ratio.toFixed(2)}:1 (floor ${pair.floor.toFixed(1)}:1)`,
        );
      }
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }

  // 5. Static CSS & JSX interaction-state checks
  for (let i = 0; i < cssFiles.length; i++) {
    const rel = path.relative(root, cssFiles[i]!).split(path.sep).join("/");
    const css = cssTexts[i]!;
    failures.push(...checkCssTokens(rel, css, definedTokens));
    failures.push(...checkInteractionCss(rel, css));
    failures.push(...checkDisabledCss(rel, css));
  }
  for (const file of tsxFiles) {
    const rel = path.relative(root, file).split(path.sep).join("/");
    const source = await readFile(file, "utf8");
    failures.push(...checkAutoFocusJsx(rel, source));
    if (TOOLTIP_ONLY_DIRS.some((dir) => rel.startsWith(dir)))
      failures.push(...checkNativeTitleJsx(rel, source));
  }

  return {
    failures,
    summary: `Design check: ${docFiles.length} docs, ${checkedLinks} links, ${checkedTokens} token refs, ${checkedClasses} class refs, ${checkedComponents} components, ${CONTRAST_PAIRS.length} contrast pairs, ${cssFiles.length} CSS files, ${tsxFiles.length} TSX files, ${failures.length} failures.`,
  };
}

if (import.meta.main) {
  const result = await runDesignCheck();
  for (const failure of result.failures) console.error(failure);
  console.log(result.summary);
  process.exitCode = result.failures.length ? 1 : 0;
}
