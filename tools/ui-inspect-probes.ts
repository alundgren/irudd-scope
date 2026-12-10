import type { Page } from "@playwright/test";
import type { Finding } from "./ui-inspect.ts";

export interface HoverProbeTarget {
  readonly name: string;
  readonly selector: string;
  readonly expectHoverChange?: boolean;
  readonly allowShift?: boolean;
  readonly park?: { readonly x: number; readonly y: number };
}

export interface FocusProbe {
  readonly name: string;
  readonly dialogSelector: string;
  readonly expectedFocusSelector?: string;
  readonly forbiddenFocusSelector?: string;
}

type ElementSnapshot = {
  readonly rect: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly styles: {
    readonly backgroundColor: string;
    readonly backgroundImage: string;
    readonly boxShadow: string;
    readonly borderColor: string;
    readonly color: string;
    readonly transform: string;
    readonly opacity: string;
  };
};

type PixelDiffResult = {
  readonly changedPixels: number;
  readonly totalPixels: number;
  readonly maxChannelDelta: number;
};

const VISUAL_STYLE_KEYS = [
  "backgroundColor",
  "backgroundImage",
  "boxShadow",
  "borderColor",
  "color",
  "transform",
  "opacity",
] as const;

async function readElementSnapshot(page: Page, selector: string): Promise<ElementSnapshot | null> {
  return page.evaluate((sel) => {
    const el = document.querySelector<HTMLElement>(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    const cs = getComputedStyle(el);
    return {
      rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      styles: {
        backgroundColor: cs.backgroundColor,
        backgroundImage: cs.backgroundImage,
        boxShadow: cs.boxShadow,
        borderColor: cs.borderColor,
        color: cs.color,
        transform: cs.transform,
        opacity: cs.opacity,
      },
    };
  }, selector);
}

async function diffPngBuffers(page: Page, a: Buffer, b: Buffer): Promise<PixelDiffResult> {
  if (a.equals(b)) return { changedPixels: 0, totalPixels: 1, maxChannelDelta: 0 };
  return page.evaluate(
    async ({ aB64, bB64 }) => {
      const decode = async (b64: string) => {
        const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        return createImageBitmap(new Blob([bytes], { type: "image/png" }));
      };
      const [imgA, imgB] = await Promise.all([decode(aB64), decode(bB64)]);
      const width = Math.max(imgA.width, imgB.width);
      const height = Math.max(imgA.height, imgB.height);
      const read = (img: ImageBitmap) => {
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(img, 0, 0);
        return ctx.getImageData(0, 0, width, height).data;
      };
      const dataA = read(imgA);
      const dataB = read(imgB);
      imgA.close();
      imgB.close();
      let changedPixels = 0;
      let maxChannelDelta = 0;
      for (let i = 0; i < dataA.length; i += 4) {
        const delta = Math.max(
          Math.abs(dataA[i]! - dataB[i]!),
          Math.abs(dataA[i + 1]! - dataB[i + 1]!),
          Math.abs(dataA[i + 2]! - dataB[i + 2]!),
          Math.abs(dataA[i + 3]! - dataB[i + 3]!),
        );
        if (delta > maxChannelDelta) maxChannelDelta = delta;
        if (delta > 4) changedPixels++;
      }
      return { changedPixels, totalPixels: width * height, maxChannelDelta };
    },
    { aB64: a.toString("base64"), bB64: b.toString("base64") },
  );
}

function changedStyleProps(a: ElementSnapshot["styles"], b: ElementSnapshot["styles"]): string[] {
  const changed: string[] = [];
  for (const key of VISUAL_STYLE_KEYS) {
    if (a[key] !== b[key]) changed.push(key);
  }
  return changed;
}

function shiftDelta(a: ElementSnapshot["rect"], b: ElementSnapshot["rect"]): number {
  return Math.max(
    Math.abs(a.x - b.x),
    Math.abs(a.y - b.y),
    Math.abs(a.width - b.width),
    Math.abs(a.height - b.height),
  );
}

async function settleFrames(page: Page, ms: number) {
  await page.waitForTimeout(ms);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

export async function probeHoverRoundTrip(
  page: Page,
  targets: readonly HoverProbeTarget[],
): Promise<Finding[]> {
  const failures: Finding[] = [];
  for (const target of targets) {
    const park = target.park ?? { x: 4, y: 4 };
    await page.mouse.move(park.x, park.y);
    await settleFrames(page, 180);

    const locator = page.locator(target.selector).first();
    const visible = await locator.isVisible().catch(() => false);
    const before = visible ? await readElementSnapshot(page, target.selector) : null;
    if (!before) {
      failures.push({
        kind: "hover-probe-missing",
        where: target.name,
        detail: `selector ${target.selector} was not visible`,
      });
      continue;
    }
    const beforePng = await locator.screenshot({ animations: "allow" });

    const cx = before.rect.x + before.rect.width / 2;
    const cy = before.rect.y + before.rect.height / 2;
    await page.mouse.move(cx, cy);
    await settleFrames(page, 220);

    const hovered = await readElementSnapshot(page, target.selector);
    const hoveredPng = await locator.screenshot({ animations: "allow" });
    if (hovered) {
      const shift = shiftDelta(before.rect, hovered.rect);
      if (!target.allowShift && shift > 1) {
        failures.push({
          kind: "hover-layout-shift",
          where: target.name,
          detail: `bounding box shifted by ${shift.toFixed(1)}px on hover`,
        });
      }
      if (target.expectHoverChange !== false) {
        const styleChanges = changedStyleProps(before.styles, hovered.styles);
        const hoverDiff = await diffPngBuffers(page, beforePng, hoveredPng);
        if (styleChanges.length === 0 && hoverDiff.changedPixels === 0) {
          failures.push({
            kind: "hover-no-feedback",
            where: target.name,
            detail: `${target.selector} showed no style or pixel change on hover`,
          });
        }
      }
    }

    await page.mouse.move(park.x, park.y);
    await settleFrames(page, 320);

    const after = await readElementSnapshot(page, target.selector);
    const afterPng = await locator.screenshot({ animations: "allow" });
    if (after) {
      const stuckStyles = changedStyleProps(before.styles, after.styles);
      const returnDiff = await diffPngBuffers(page, beforePng, afterPng);
      const pct = (returnDiff.changedPixels / Math.max(1, returnDiff.totalPixels)) * 100;
      if (stuckStyles.length > 0 || (returnDiff.changedPixels > 0 && pct > 0.1)) {
        const parts: string[] = [];
        if (stuckStyles.length > 0) parts.push(`styles stayed changed: ${stuckStyles.join(", ")}`);
        if (returnDiff.changedPixels > 0) {
          parts.push(
            `${returnDiff.changedPixels} px (${pct.toFixed(2)}%) did not return to resting state`,
          );
        }
        failures.push({
          kind: "hover-stuck-state",
          where: target.name,
          detail: parts.join("; "),
        });
      }
    }
  }
  return failures;
}

export async function probeDialogFocus(page: Page, probe: FocusProbe): Promise<Finding[]> {
  return page.evaluate((opts) => {
    const out: Finding[] = [];
    const dialog = document.querySelector<HTMLElement>(opts.dialogSelector);
    if (!dialog) {
      out.push({
        kind: "dialog-focus-missing",
        where: opts.name,
        detail: `dialog ${opts.dialogSelector} was not found`,
      });
      return out;
    }
    const active = document.activeElement as HTMLElement | null;
    const label = active
      ? `${active.tagName.toLowerCase()}${active.className ? `.${String(active.className).trim().split(/\s+/).slice(0, 2).join(".")}` : ""}`
      : "null";
    if (!active || !dialog.contains(active)) {
      out.push({
        kind: "dialog-focus-outside",
        where: opts.name,
        detail: `activeElement ${label} is outside ${opts.dialogSelector}`,
      });
      return out;
    }
    if (opts.forbiddenFocusSelector && active.matches(opts.forbiddenFocusSelector)) {
      out.push({
        kind: "dialog-forbidden-focus",
        where: opts.name,
        detail: `activeElement ${label} matched forbidden selector ${opts.forbiddenFocusSelector}`,
      });
    }
    if (opts.expectedFocusSelector && !active.matches(opts.expectedFocusSelector)) {
      out.push({
        kind: "dialog-initial-focus",
        where: opts.name,
        detail: `expected ${opts.expectedFocusSelector}, got ${label}`,
      });
    }
    return out;
  }, probe);
}
