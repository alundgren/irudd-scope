import type { ElectronApplication, Page } from "@playwright/test";
import type { Finding } from "./ui-inspect.ts";

export interface DiscoveredControl {
  readonly id: number;
  readonly label: string;
  readonly tag: string;
  readonly role: string;
  readonly selected: boolean;
  readonly focusable: boolean;
  readonly textInput: boolean;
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
    readonly outlineStyle: string;
    readonly outlineColor: string;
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
  "outlineStyle",
  "outlineColor",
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
        outlineStyle: cs.outlineStyle,
        outlineColor: cs.outlineColor,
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

async function chooseParkPoint(
  page: Page,
  rect: ElementSnapshot["rect"],
  viewport: { width: number; height: number },
  ignore?: string,
): Promise<{ readonly x: number; readonly y: number }> {
  const candidates = [
    { x: 4, y: 4 },
    { x: 1, y: 1 },
    { x: Math.max(4, viewport.width - 4), y: 1 },
    { x: Math.round(viewport.width / 2), y: 1 },
    { x: Math.max(4, viewport.width - 4), y: Math.max(4, viewport.height - 4) },
    { x: 4, y: Math.max(4, viewport.height - 4) },
  ];
  const outside = candidates.filter(
    (pt) =>
      !(
        pt.x >= rect.x - 2 &&
        pt.x <= rect.x + rect.width + 2 &&
        pt.y >= rect.y - 2 &&
        pt.y <= rect.y + rect.height + 2
      ),
  );
  if (outside.length === 0) return candidates[1]!;
  // Avoid parking over iframes (e.g. sandboxed app views): moving a synthetic pointer directly
  // into an out-of-process iframe skips main-frame pointer exit and leaves :hover stuck.
  return page.evaluate(
    ({ points, ignoreSelector }) => {
      for (const pt of points) {
        const hit = document.elementFromPoint(pt.x, pt.y);
        if (!hit || hit.tagName === "IFRAME") continue;
        if (ignoreSelector && hit.closest(ignoreSelector)) continue;
        return pt;
      }
      return points[0]!;
    },
    { points: outside, ignoreSelector: ignore ?? null },
  );
}

export async function discoverInteractiveControls(
  page: Page,
  options?: { readonly ignore?: string; readonly maxControls?: number },
): Promise<DiscoveredControl[]> {
  return page.evaluate(
    ({ ignore, maxControls }) => {
      document.querySelectorAll("[data-ui-probe-id]").forEach((node) => {
        node.removeAttribute("data-ui-probe-id");
      });
      const shown = (el: Element) => {
        const r = el.getBoundingClientRect();
        if (r.width < 8 || r.height < 8) return false;
        if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight) {
          return false;
        }
        return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
      };
      const dialogs = Array.from(
        document.querySelectorAll("dialog:modal, [aria-modal='true'], [role='dialog']"),
      ).filter(shown);
      const popovers = Array.from(document.querySelectorAll(":popover-open")).filter(shown);
      const activeScope = dialogs.at(-1) ?? popovers.at(-1) ?? document.body;

      const selector = [
        "button",
        "a[href]",
        "[role='tab']",
        "[role='option']",
        "[role='menuitem']",
        "[role='treeitem']",
        "[role='slider']",
        "[role='switch']",
        "[role='checkbox']",
      ].join(",");

      const candidates = Array.from(activeScope.querySelectorAll<HTMLElement>(selector));
      const bySignature = new Map<string, { el: HTMLElement; selected: boolean }>();

      for (const el of candidates) {
        if (!shown(el)) continue;
        if (ignore && el.closest(ignore)) continue;
        if (el.closest("[inert], [aria-hidden='true']")) continue;
        if (
          el.matches(":disabled") ||
          el.getAttribute("aria-disabled") === "true" ||
          el.hasAttribute("data-disabled")
        ) {
          continue;
        }
        const r = el.getBoundingClientRect();
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const hit = document.elementFromPoint(cx, cy);
        if (hit && !el.contains(hit) && !hit.contains(el)) continue;

        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role") ?? "";
        const stateClasses = new Set(["selected", "active", "is-active", "is-selected"]);
        const classes = Array.from(el.classList)
          .filter((c) => !stateClasses.has(c))
          .sort()
          .join(".");
        const signature = `${tag}|${role}|${classes}`;
        const selected =
          el.getAttribute("aria-selected") === "true" ||
          el.getAttribute("aria-pressed") === "true" ||
          el.getAttribute("aria-checked") === "true" ||
          el.classList.contains("selected") ||
          el.closest(".selected") !== null;

        const existing = bySignature.get(signature);
        if (!existing || (existing.selected && !selected)) {
          bySignature.set(signature, { el, selected });
        }
      }

      const results: DiscoveredControl[] = [];
      let nextId = 1;
      for (const { el, selected } of bySignature.values()) {
        if (results.length >= maxControls) break;
        const id = nextId++;
        el.setAttribute("data-ui-probe-id", String(id));
        const tag = el.tagName.toLowerCase();
        const role = el.getAttribute("role") ?? "";
        const classes = Array.from(el.classList)
          .slice(0, 2)
          .map((c) => `.${c}`)
          .join("");
        const text = (el.getAttribute("aria-label") ?? el.innerText ?? "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 40);
        const label = `${tag}${classes}${role ? `[role=${role}]` : ""}${text ? ` "${text}"` : ""}`;
        const tabIndexAttr = el.getAttribute("tabindex");
        const focusable =
          el.tabIndex >= 0 && tabIndexAttr !== "-1" && !el.hasAttribute("data-disabled");
        results.push({
          id,
          label,
          tag,
          role,
          selected,
          focusable,
          textInput: tag === "input" || tag === "textarea",
        });
      }
      return results;
    },
    { ignore: options?.ignore ?? ".excalidraw, iframe", maxControls: options?.maxControls ?? 14 },
  );
}

export async function clearProbeIds(page: Page) {
  await page.evaluate(() => {
    document.querySelectorAll("[data-ui-probe-id]").forEach((node) => {
      node.removeAttribute("data-ui-probe-id");
    });
  });
}

export async function probeOpenDialogFocus(page: Page): Promise<Finding[]> {
  return page.evaluate(() => {
    const shown = (el: Element) => {
      const r = el.getBoundingClientRect();
      return (
        r.width > 0 &&
        r.height > 0 &&
        el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
      );
    };
    const dialog = Array.from(
      document.querySelectorAll<HTMLElement>("dialog:modal, [aria-modal='true'], [role='dialog']"),
    )
      .filter(shown)
      .at(-1);
    if (!dialog) return [];
    const active = document.activeElement as HTMLElement | null;
    const activeLabel = active
      ? `${active.tagName.toLowerCase()}${active.className ? `.${String(active.className).trim().split(/\s+/).slice(0, 2).join(".")}` : ""}`
      : "null";
    const dialogLabel = dialog.getAttribute("aria-label") || dialog.className || "dialog";
    const findings: Finding[] = [];
    if (!active || !dialog.contains(active)) {
      findings.push({
        kind: "dialog-focus-outside",
        where: dialogLabel,
        detail: `activeElement ${activeLabel} is outside open dialog`,
      });
      return findings;
    }
    if (active.matches("[data-slot='floating-window-move-handle']")) {
      findings.push({
        kind: "dialog-focus-on-move-handle",
        where: dialogLabel,
        detail: `window move handle ${activeLabel} captured initial dialog focus`,
      });
    }
    return findings;
  });
}

export async function probeSliderBounds(page: Page): Promise<Finding[]> {
  return page.evaluate(() => {
    const findings: Finding[] = [];
    const sliders = Array.from(document.querySelectorAll<HTMLElement>("[role='slider']"));
    for (const slider of sliders) {
      const thumb = slider.closest<HTMLElement>("[data-slot='slider-thumb']") ?? slider;
      const track =
        thumb
          .closest<HTMLElement>("[data-slot='slider']")
          ?.querySelector<HTMLElement>("[data-slot='slider-track']") ?? thumb.parentElement;
      if (!track) continue;
      const tr = thumb.getBoundingClientRect();
      const kr = track.getBoundingClientRect();
      if (tr.width === 0 || kr.width === 0) continue;
      const leftOver = kr.left - tr.left;
      const rightOver = tr.right - kr.right;
      if (leftOver > 1.5 || rightOver > 1.5) {
        findings.push({
          kind: "slider-thumb-overhang",
          where: slider.getAttribute("aria-label") || "slider",
          detail: `thumb extends ${Math.max(leftOver, rightOver).toFixed(1)}px beyond its track`,
        });
      }
    }
    return findings;
  });
}

async function captureRectPng(
  app: ElectronApplication,
  page: Page,
  rect: ElementSnapshot["rect"],
): Promise<Buffer> {
  const win = await app.browserWindow(page);
  const clip = {
    x: Math.max(0, Math.floor(rect.x)),
    y: Math.max(0, Math.floor(rect.y)),
    width: Math.max(1, Math.ceil(rect.width)),
    height: Math.max(1, Math.ceil(rect.height)),
  };
  const b64 = await win.evaluate(async (w, r) => {
    const img = await w.webContents.capturePage(r);
    return img.toPNG().toString("base64");
  }, clip);
  return Buffer.from(b64, "base64");
}

async function assertRestingReturn(
  app: ElectronApplication,
  page: Page,
  kind: string,
  label: string,
  before: ElementSnapshot,
  beforePng: Buffer,
  selector: string,
  findings: Finding[],
) {
  const after = await readElementSnapshot(page, selector);
  if (!after) return;
  const afterPng = await captureRectPng(app, page, after.rect);
  const stuckStyles = changedStyleProps(before.styles, after.styles);
  const returnDiff = await diffPngBuffers(page, beforePng, afterPng);
  const pct = (returnDiff.changedPixels / Math.max(1, returnDiff.totalPixels)) * 100;
  if (stuckStyles.length > 0 || (returnDiff.changedPixels >= 12 && pct > 0.5)) {
    const parts: string[] = [];
    if (stuckStyles.length > 0) parts.push(`styles stayed changed: ${stuckStyles.join(", ")}`);
    if (returnDiff.changedPixels >= 12 && pct > 0.5) {
      parts.push(
        `${returnDiff.changedPixels} px (${pct.toFixed(2)}%) did not return to resting state`,
      );
    }
    findings.push({ kind, where: label, detail: parts.join("; ") });
  }
}

export async function probeInteractiveStates(
  app: ElectronApplication,
  page: Page,
  options?: { readonly ignore?: string; readonly maxControls?: number },
): Promise<{ readonly failures: Finding[]; readonly probed: number }> {
  const failures: Finding[] = [];
  failures.push(...(await probeOpenDialogFocus(page)));
  failures.push(...(await probeSliderBounds(page)));

  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  const controls = await discoverInteractiveControls(page, options);
  try {
    for (const control of controls) {
      if (control.textInput) continue;
      const selector = `[data-ui-probe-id="${control.id}"]`;
      const initial = await readElementSnapshot(page, selector);
      if (!initial) continue;
      const park = await chooseParkPoint(page, initial.rect, viewport, options?.ignore);

      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
      await page.mouse.move(park.x, park.y, { steps: 2 });
      await settleFrames(page, 60);

      const before = await readElementSnapshot(page, selector);
      if (!before) continue;
      const beforePng = await captureRectPng(app, page, before.rect);

      // 1. Hover round-trip
      const cx = before.rect.x + before.rect.width / 2;
      const cy = before.rect.y + before.rect.height / 2;
      await page.mouse.move(cx, cy, { steps: 2 });
      await settleFrames(page, 110);

      const hovered = await readElementSnapshot(page, selector);
      if (hovered) {
        const hoveredPng = await captureRectPng(app, page, hovered.rect);
        const shift = shiftDelta(before.rect, hovered.rect);
        if (shift > 1.5) {
          failures.push({
            kind: "hover-layout-shift",
            where: control.label,
            detail: `bounding box shifted by ${shift.toFixed(1)}px on hover`,
          });
        }
        if (!control.selected) {
          const styleChanges = changedStyleProps(before.styles, hovered.styles);
          const hoverDiff = await diffPngBuffers(page, beforePng, hoveredPng);
          if (styleChanges.length === 0 && hoverDiff.changedPixels === 0) {
            failures.push({
              kind: "hover-no-feedback",
              where: control.label,
              detail: "no style or pixel change on hover",
            });
          }
        }
      }

      await page.mouse.move(park.x, park.y, { steps: 2 });
      await settleFrames(page, 300);
      await assertRestingReturn(
        app,
        page,
        "hover-stuck-state",
        control.label,
        before,
        beforePng,
        selector,
        failures,
      );

      // 2. Keyboard :focus-visible round-trip
      if (!control.focusable) continue;
      await page.keyboard.press("Shift");
      const matchedFocusVisible = await page.evaluate((sel) => {
        const el = document.querySelector<HTMLElement>(sel);
        if (!el) return false;
        el.focus({ preventScroll: true });
        return document.activeElement === el && el.matches(":focus-visible");
      }, selector);

      if (matchedFocusVisible) {
        await settleFrames(page, 100);
        const focused = await readElementSnapshot(page, selector);
        if (focused) {
          const focusedPng = await captureRectPng(app, page, focused.rect);
          const styleChanges = changedStyleProps(before.styles, focused.styles);
          const focusDiff = await diffPngBuffers(page, beforePng, focusedPng);
          if (styleChanges.length === 0 && focusDiff.changedPixels === 0) {
            failures.push({
              kind: "focus-no-visible-indicator",
              where: control.label,
              detail: ":focus-visible matched with no visible style or pixel change",
            });
          }
        }
        await page.evaluate((sel) => {
          const el = document.querySelector<HTMLElement>(sel);
          el?.blur();
        }, selector);
        await settleFrames(page, 260);
        await assertRestingReturn(
          app,
          page,
          "focus-stuck-state",
          control.label,
          before,
          beforePng,
          selector,
          failures,
        );
      }
    }
  } finally {
    await clearProbeIds(page);
  }
  return { failures, probed: controls.length };
}
