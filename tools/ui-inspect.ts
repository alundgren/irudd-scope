import type { ElectronApplication, Page } from "@playwright/test";

export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Finding {
  readonly kind: string;
  readonly where: string;
  readonly detail: string;
}

export interface ScanOptions {
  readonly minText: number;
  readonly minTarget: number;
  readonly chrome?: string;
  readonly ignore?: string;
  readonly primary?: string;
}

export interface PageReport {
  readonly failures: Finding[];
  readonly observations: Finding[];
  readonly chrome: string[];
  readonly appearance: { readonly prefersDark: boolean; readonly background: string };
}

export interface InspectOptions extends ScanOptions {
  readonly ready?: string;
  readonly readyTimeoutMs?: number;
  readonly settleMs?: number;
  readonly screenshot?: string;
  readonly blur?: boolean;
  readonly hide?: string;
}

export interface RunReport extends PageReport {
  readonly target: string;
  readonly requested: string;
  readonly measured: string;
  readonly zoom: number;
  readonly incomplete: string | undefined;
  readonly screenshots: string[];
}

function scan(opts: ScanOptions): PageReport {
  const failures: Finding[] = [];
  const observations: Finding[] = [];
  const styles = new Map<Element, CSSStyleDeclaration>();
  const style = (el: Element) => {
    let cached = styles.get(el);
    if (!cached) {
      cached = getComputedStyle(el);
      styles.set(el, cached);
    }
    return cached;
  };
  const describe = (el: Element) => {
    const parts: string[] = [];
    for (
      let current: Element | null = el;
      current && current !== document.documentElement && parts.length < 3;
      current = current.parentElement
    ) {
      const cls = Array.from(current.classList)
        .slice(0, 2)
        .map((c) => `.${c}`)
        .join("");
      parts.unshift(`${current.tagName.toLowerCase()}${current.id ? `#${current.id}` : cls}`);
    }
    const text = (el.getAttribute("aria-label") ?? (el as HTMLElement).innerText ?? "")
      .trim()
      .replace(/\s+/g, " ");
    const r = el.getBoundingClientRect();
    return `${parts.join(" > ")}${text ? ` "${text.slice(0, 50)}"` : ""} @${Math.round(r.left)},${Math.round(r.top)} ${Math.round(r.width)}×${Math.round(r.height)}`;
  };
  const shown = (el: Element) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    return el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  };
  const visuallyHidden = (el: Element) => {
    for (let current: Element | null = el; current; current = current.parentElement) {
      const r = current.getBoundingClientRect();
      const s = style(current);
      if ((r.width <= 1 || r.height <= 1) && s.overflow !== "visible") return true;
      if (
        s.clipPath === "inset(50%)" ||
        /^rect\(0(px)?,? 0(px)?,? 0(px)?,? 0(px)?\)$/.test(s.clip)
      ) {
        return true;
      }
    }
    return false;
  };
  const ignored = (el: Element) => (opts.ignore ? el.closest(opts.ignore) !== null : false);
  const modals = Array.from(
    document.querySelectorAll("dialog:modal, [aria-modal='true'], [role='dialog']"),
  ).filter(shown);
  const background = (el: Element) => {
    if (el.closest("[inert], [aria-hidden='true']")) return true;
    if (modals.length === 0) return false;
    return !modals.some((modal) => modal.contains(el)) && !el.closest(":popover-open");
  };
  const skip = (el: Element) => !shown(el) || ignored(el) || background(el);
  const visibleRect = (el: Element, rect: DOMRect | DOMRectReadOnly) => {
    let { left, top, right, bottom } = rect;
    for (let current: Element | null = el; current; current = current.parentElement) {
      const s = style(current);
      const r = current.getBoundingClientRect();
      if (s.overflowX !== "visible") {
        left = Math.max(left, r.left);
        right = Math.min(right, r.right);
      }
      if (s.overflowY !== "visible") {
        top = Math.max(top, r.top);
        bottom = Math.min(bottom, r.bottom);
      }
      if (s.position === "fixed") break;
    }
    left = Math.max(left, 0);
    top = Math.max(top, 0);
    right = Math.min(right, innerWidth);
    bottom = Math.min(bottom, innerHeight);
    return right - left > 1 && bottom - top > 1 ? { left, top, right, bottom } : undefined;
  };
  const controlSelector =
    "button, a[href], input:not([type=hidden]), select, textarea, summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=switch], [role=radio], [role=combobox], [role=slider], [tabindex]:not([tabindex='-1'])";

  const root = document.scrollingElement ?? document.documentElement;
  if (root.scrollWidth > root.clientWidth + 1) {
    failures.push({
      kind: "page-horizontal-scroll",
      where: "document",
      detail: `${root.scrollWidth - root.clientWidth}px wider than the window`,
    });
  }

  const clipped: Array<{ el: Element; finding: Finding }> = [];
  const candidates = [
    document.documentElement,
    document.body,
    ...Array.from(document.body.querySelectorAll("*")),
  ];
  for (const el of candidates) {
    if (skip(el) || visuallyHidden(el)) continue;
    const s = style(el);
    const hidesX = s.overflowX === "hidden" || s.overflowX === "clip";
    const hidesY = s.overflowY === "hidden" || s.overflowY === "clip";
    const cutX = hidesX && el.scrollWidth > el.clientWidth + 1;
    const cutY = hidesY && el.scrollHeight > el.clientHeight + 1 && s.webkitLineClamp === "none";
    if (cutX && s.textOverflow === "ellipsis") {
      observations.push({
        kind: "truncated-text",
        where: describe(el),
        detail: `${el.scrollWidth - el.clientWidth}px hidden behind an ellipsis`,
      });
    } else if (cutX || cutY) {
      clipped.push({
        el,
        finding: {
          kind: "clipped-content",
          where: describe(el),
          detail: cutX
            ? `${el.scrollWidth - el.clientWidth}px cut horizontally`
            : `${el.scrollHeight - el.clientHeight}px cut vertically`,
        },
      });
    }
    if (s.textTransform === "uppercase" && (el as HTMLElement).innerText?.trim()) {
      observations.push({
        kind: "css-uppercase",
        where: describe(el),
        detail: "text-transform: uppercase",
      });
    }
    if (el.hasAttribute("title") && el.tagName !== "IFRAME") {
      observations.push({
        kind: "native-title",
        where: describe(el),
        detail: el.getAttribute("title") ?? "",
      });
    }
    if (el.tagName === "IFRAME") {
      observations.push({
        kind: "skipped-frame",
        where: describe(el),
        detail: "frame content was not inspected",
      });
    }
    if (el.shadowRoot) {
      observations.push({
        kind: "skipped-shadow-root",
        where: describe(el),
        detail: "shadow DOM was not inspected",
      });
    }
  }
  for (const entry of clipped) {
    if (!clipped.some((other) => other !== entry && entry.el.contains(other.el))) {
      failures.push(entry.finding);
    }
  }

  const primaries = opts.primary
    ? Array.from(document.querySelectorAll(opts.primary)).filter((el) => !skip(el))
    : [];
  if (primaries.length > 1) {
    failures.push({
      kind: "multiple-primary",
      where: primaries.map(describe).join("; "),
      detail: `${primaries.length} primary actions visible`,
    });
  }

  const controls = Array.from(document.querySelectorAll(controlSelector)).filter(
    (el) => !skip(el) && !visuallyHidden(el) && style(el).pointerEvents !== "none",
  );
  const savedScrolls = new Map<Element, readonly [number, number]>();
  const recordScroll = (el: Element) => {
    if (!savedScrolls.has(el)) savedScrolls.set(el, [el.scrollLeft, el.scrollTop]);
  };
  for (const control of controls) {
    const s = style(control);
    const region = s.getPropertyValue("app-region") || s.getPropertyValue("-webkit-app-region");
    if (region === "drag") {
      failures.push({
        kind: "control-in-drag-region",
        where: describe(control),
        detail: "app-region: drag swallows clicks",
      });
    }
    const rect = control.getBoundingClientRect();
    if (rect.width < opts.minTarget || rect.height < opts.minTarget) {
      observations.push({
        kind: "small-target",
        where: describe(control),
        detail: `${Math.round(rect.width)}×${Math.round(rect.height)}px`,
      });
    }
    const text = ((control as HTMLElement).innerText ?? "").replace(/[\uFE0E\uFE0F]/g, "").trim();
    if (/^[×…←-⯿☀-➿]$/u.test(text) || /^\p{Extended_Pictographic}$/u.test(text)) {
      observations.push({
        kind: "glyph-icon",
        where: describe(control),
        detail: `uses "${text}" as an icon`,
      });
    }
    if (text && control.getClientRects().length === 1) {
      const tops = new Set<number>();
      const textWalker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      for (let t = textWalker.nextNode(); t; t = textWalker.nextNode()) {
        if (!t.textContent?.trim()) continue;
        const owner = t.parentElement;
        if (owner && visuallyHidden(owner)) continue;
        const range = document.createRange();
        range.selectNodeContents(t);
        for (const r of Array.from(range.getClientRects())) {
          if (r.width > 0) tops.add(Math.round(r.top));
        }
      }
      if (tops.size > 1) {
        observations.push({
          kind: "wrapped-label",
          where: describe(control),
          detail: `label wraps onto ${tops.size} lines`,
        });
      }
    }
    if (control.scrollWidth > control.clientWidth + 1 && s.textOverflow === "ellipsis") {
      observations.push({
        kind: "truncated-label",
        where: describe(control),
        detail: "label is cut by an ellipsis",
      });
    }
    let lockedScroll = false;
    if (!visibleRect(control, control.getBoundingClientRect())) {
      const locked: Element[] = [];
      for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
        recordScroll(ancestor);
        const ls = style(ancestor);
        if ([ls.overflowX, ls.overflowY].some((o) => o === "hidden" || o === "clip")) {
          locked.push(ancestor);
        }
      }
      recordScroll(root);
      if (locked.includes(document.body) || locked.includes(document.documentElement)) {
        locked.push(root);
      }
      const before = locked.map((a) => [a.scrollLeft, a.scrollTop] as const);
      control.scrollIntoView({ block: "center", inline: "center" });
      locked.forEach((a, i) => {
        if (a.scrollLeft !== before[i]![0] || a.scrollTop !== before[i]![1]) {
          lockedScroll = true;
          a.scrollTo(before[i]![0], before[i]![1]);
        }
      });
    }
    const vis = lockedScroll ? undefined : visibleRect(control, control.getBoundingClientRect());
    if (!vis) {
      failures.push({
        kind: "unreachable-control",
        where: describe(control),
        detail: "scrolling cannot bring it into the window",
      });
      continue;
    }
    const hit = document.elementFromPoint((vis.left + vis.right) / 2, (vis.top + vis.bottom) / 2);
    const labels =
      "labels" in control ? Array.from((control as HTMLInputElement).labels ?? []) : [];
    const related =
      hit &&
      (control.contains(hit) ||
        hit.contains(control) ||
        labels.some((label) => label.contains(hit)));
    if (hit && !related) {
      failures.push({
        kind: "covered-control",
        where: describe(control),
        detail: `covered by ${describe(hit)}`,
      });
    }
  }
  for (const [el, [x, y]] of savedScrolls) el.scrollTo(x, y);
  root.scrollTo(0, 0);

  const runs: Array<{
    owner: Element;
    rect: { left: number; top: number; right: number; bottom: number };
  }> = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const owner = node.parentElement;
    if (!owner || !node.textContent?.trim() || skip(owner) || visuallyHidden(owner)) continue;
    const fontSize = parseFloat(style(owner).fontSize);
    if (fontSize < opts.minText) {
      observations.push({ kind: "small-text", where: describe(owner), detail: `${fontSize}px` });
    }
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const r of Array.from(range.getClientRects())) {
      const rect = visibleRect(owner, r);
      if (rect) runs.push({ owner, rect });
    }
  }
  const limit = 3000;
  if (runs.length > limit) {
    observations.push({
      kind: "overlap-check-truncated",
      where: "document",
      detail: `${runs.length} text runs, compared the first ${limit}`,
    });
  }
  const compared = runs.slice(0, limit);
  for (let i = 0; i < compared.length; i++) {
    const a = compared[i]!;
    const cx = (a.rect.left + a.rect.right) / 2;
    const cy = (a.rect.top + a.rect.bottom) / 2;
    const atCentre = document.elementFromPoint(cx, cy);
    if (atCentre && !a.owner.contains(atCentre) && !atCentre.contains(a.owner)) {
      observations.push({
        kind: "covered-text",
        where: describe(a.owner),
        detail: `under ${describe(atCentre)}`,
      });
    }
    for (let j = i + 1; j < compared.length; j++) {
      const b = compared[j]!;
      if (a.owner === b.owner || a.owner.contains(b.owner) || b.owner.contains(a.owner)) continue;
      const w = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const h = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      const shorter = Math.min(a.rect.bottom - a.rect.top, b.rect.bottom - b.rect.top);
      if (w <= 2 || h <= shorter * 0.4) continue;
      const hit = document.elementFromPoint(
        (Math.max(a.rect.left, b.rect.left) + Math.min(a.rect.right, b.rect.right)) / 2,
        (Math.max(a.rect.top, b.rect.top) + Math.min(a.rect.bottom, b.rect.bottom)) / 2,
      );
      const painted = hit && [a.owner, b.owner].some((o) => o.contains(hit) || hit.contains(o));
      if (painted) {
        failures.push({
          kind: "overlapping-text",
          where: describe(a.owner),
          detail: `overlaps ${describe(b.owner)} by ${Math.round(w)}×${Math.round(h)}px`,
        });
      }
    }
  }

  const chrome = opts.chrome
    ? Array.from(document.querySelectorAll(opts.chrome)).flatMap((region) =>
        Array.from(region.querySelectorAll(controlSelector))
          .filter((el) => !skip(el))
          .map(describe),
      )
    : [];
  const unique = (findings: Finding[]) => {
    const seen = new Set<string>();
    return findings.filter((f) => {
      const key = `${f.kind}|${f.where}|${f.detail}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  return {
    failures: unique(failures),
    observations: unique(observations),
    chrome,
    appearance: {
      prefersDark: matchMedia("(prefers-color-scheme: dark)").matches,
      background: getComputedStyle(document.body).backgroundColor,
    },
  };
}

export function watchErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  return errors;
}

export async function inspectPage(
  page: Page,
  options: InspectOptions,
  errors: string[] = [],
): Promise<PageReport & { incomplete: string | undefined; screenshots: string[] }> {
  let incomplete: string | undefined;
  if (options.ready) {
    await page
      .locator(options.ready)
      .first()
      .waitFor({ state: "visible", timeout: options.readyTimeoutMs ?? 10_000 })
      .catch(() => {
        incomplete = `ready selector ${options.ready} never became visible`;
      });
  }
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  await page.waitForTimeout(options.settleMs ?? 300);
  const screenshots: string[] = [];
  if (options.screenshot) {
    await page.screenshot({ path: options.screenshot });
    screenshots.push(options.screenshot);
    const extra = async (suffix: string, css: string) => {
      const outPath = options.screenshot!.replace(/\.png$/, `-${suffix}.png`);
      const handle = await page.addStyleTag({ content: css });
      await page.screenshot({ path: outPath });
      await handle.evaluate((node) => (node as Element).remove());
      screenshots.push(outPath);
    };
    if (options.hide) await extra("identity", `${options.hide} { visibility: hidden !important; }`);
    if (options.blur) await extra("blur", "html { filter: blur(10px) !important; }");
  }
  const report = await page.evaluate(scan, {
    minText: options.minText,
    minTarget: options.minTarget,
    chrome: options.chrome,
    ignore: options.ignore,
    primary: options.primary,
  });
  for (const message of errors.splice(0)) {
    report.failures.push({ kind: "console-error", where: page.url(), detail: message });
  }
  return { ...report, incomplete, screenshots };
}

export async function setElectronWindow(
  app: ElectronApplication,
  page: Page,
  size: Size,
  zoom = 1,
): Promise<Size> {
  const win = await app.browserWindow(page);
  await win.evaluate(
    (w, s) => {
      if (w.isFullScreen()) w.setFullScreen(false);
      if (w.isMaximized()) w.unmaximize();
      w.setContentSize(s.width, s.height);
      w.webContents.setZoomFactor(s.zoom);
    },
    { ...size, zoom },
  );
  await page.waitForTimeout(200);
  const css = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  return { width: Math.round(css.width * zoom), height: Math.round(css.height * zoom) };
}

export function sameSize(a: Size, b: Size): boolean {
  return Math.abs(a.width - b.width) <= 2 && Math.abs(a.height - b.height) <= 2;
}
