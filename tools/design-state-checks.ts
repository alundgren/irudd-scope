export type CssRule = {
  readonly selector: string;
  readonly body: string;
  readonly line: number;
  readonly inReducedMotion: boolean;
};

type ParsedCss = {
  readonly rules: CssRule[];
  readonly keyframes: Array<{ readonly name: string; readonly line: number }>;
  readonly hasReducedMotionMedia: boolean;
};

function stripCssComments(css: string): string {
  // Replace comment contents with spaces/newlines to preserve line numbers.
  return css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\r\n]/g, " "));
}

function lineAt(text: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = openIndex; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return text.length;
}

function parseBlock(
  text: string,
  start: number,
  end: number,
  inReducedMotion: boolean,
  out: {
    rules: CssRule[];
    keyframes: Array<{ name: string; line: number }>;
    hasReducedMotionMedia: boolean;
  },
) {
  let cursor = start;
  while (cursor < end) {
    const brace = text.indexOf("{", cursor);
    if (brace === -1 || brace >= end) break;
    const semi = text.lastIndexOf(";", brace);
    const headerStart = semi >= cursor ? semi + 1 : cursor;
    const header = text.slice(headerStart, brace).trim();
    const close = findMatchingBrace(text, brace);
    const line = lineAt(text, headerStart);
    if (header.startsWith("@")) {
      const kf = /^@keyframes\s+([a-z0-9_-]+)/i.exec(header);
      if (kf) {
        out.keyframes.push({ name: kf[1]!, line });
      } else {
        const reduced = inReducedMotion || /prefers-reduced-motion\s*:\s*reduce/i.test(header);
        if (reduced) out.hasReducedMotionMedia = true;
        parseBlock(text, brace + 1, close, reduced, out);
      }
    } else if (header.length > 0) {
      out.rules.push({
        selector: header,
        body: text.slice(brace + 1, close),
        line,
        inReducedMotion,
      });
    }
    cursor = close + 1;
  }
}

export function parseCssRules(css: string): ParsedCss {
  const cleaned = stripCssComments(css);
  const out = {
    rules: [] as CssRule[],
    keyframes: [] as Array<{ name: string; line: number }>,
    hasReducedMotionMedia: false,
  };
  parseBlock(cleaned, 0, cleaned.length, false, out);
  return out;
}

function classNamesIn(selector: string): string[] {
  return [...selector.matchAll(/\.[a-z][a-z0-9_-]*/gi)].map((m) => m[0]!);
}

function hasHardcodedMotionDuration(body: string): boolean {
  for (const match of body.matchAll(/(?:^|;)\s*(?:transition(?:-duration)?)\s*:\s*([^;]+)/gi)) {
    const value = match[1]!.trim();
    if (/^none$/i.test(value)) continue;
    const stripped = value.replace(/var\([^)]*\)/g, "");
    if (/(?:\b[1-9]\d*(?:\.\d+)?|\b0\.\d+)m?s\b/i.test(stripped)) {
      return true;
    }
  }
  return false;
}

export function checkCssTokens(
  rel: string,
  css: string,
  definedTokens: ReadonlySet<string>,
): string[] {
  const failures: string[] = [];
  const cleaned = stripCssComments(css);
  for (const match of cleaned.matchAll(/var\(\s*(--fm-[a-z0-9-]+)/g)) {
    const token = match[1]!;
    if (!definedTokens.has(token)) {
      const line = lineAt(cleaned, match.index ?? 0);
      failures.push(`${rel}:${line}: CSS token ${token} is referenced but not defined`);
    }
  }
  return failures;
}

export function checkInteractionCss(rel: string, css: string): string[] {
  const failures: string[] = [];
  const parsed = parseCssRules(css);
  if (parsed.keyframes.length > 0 && !parsed.hasReducedMotionMedia) {
    const first = parsed.keyframes[0]!;
    failures.push(
      `${rel}:${first.line}: @keyframes ${first.name} defined without a @media (prefers-reduced-motion: reduce) override`,
    );
  }
  const reducedClasses = new Set<string>();
  for (const rule of parsed.rules) {
    if (!rule.inReducedMotion) continue;
    for (const cls of classNamesIn(rule.selector)) reducedClasses.add(cls);
  }
  for (const rule of parsed.rules) {
    if (rule.inReducedMotion) continue;
    if (/(?:^|;)\s*transition(?:-property)?\s*:\s*[^;]*\ball\b/i.test(rule.body)) {
      failures.push(
        `${rel}:${rule.line}: avoid "transition: all" on "${rule.selector}" — name explicit properties instead`,
      );
    }
    if (!hasHardcodedMotionDuration(rule.body)) continue;
    const covered = classNamesIn(rule.selector).some((cls) => reducedClasses.has(cls));
    if (!covered) {
      failures.push(
        `${rel}:${rule.line}: hardcoded transition duration on "${rule.selector}" needs a --fm-dur-* token or @media (prefers-reduced-motion: reduce) override`,
      );
    }
  }
  return failures;
}

export function checkAutoFocusJsx(rel: string, source: string): string[] {
  const failures: string[] = [];
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, " "))
    .replace(/\/\/[^\r\n]*/g, (m) => " ".repeat(m.length));
  for (const match of withoutComments.matchAll(/<[A-Za-z][^>]*\bautoFocus\b[^>]*>/g)) {
    const tag = match[0]!;
    if (!/\bdata-autofocus\b/.test(tag)) {
      const line = lineAt(withoutComments, match.index ?? 0);
      failures.push(
        `${rel}:${line}: JSX autoFocus without data-autofocus — React does not emit an autofocus DOM attribute for @ui-sdk dialogs`,
      );
    }
  }
  return failures;
}

const DISABLED_SELECTOR = /:disabled|\[disabled\b|\[aria-disabled\b|\[data-disabled\b/;

/** A disabled control is shown by depth and outline. Fading it also fades its words. */
export function checkDisabledCss(rel: string, css: string): string[] {
  const failures: string[] = [];
  for (const rule of parseCssRules(css).rules) {
    const disabled = rule.selector
      .split(",")
      // `:not(:disabled)` styles the enabled control, and a slider has no words to fade.
      .filter((part) => DISABLED_SELECTOR.test(part.replace(/:not\([^)]*\)/g, "")))
      .filter((part) => !/input\[type="range"\]/.test(part));
    if (!disabled.length) continue;
    const opacity = /(?:^|;)\s*opacity\s*:\s*([^;]+)/i.exec(rule.body)?.[1]?.trim();
    if (opacity === undefined || Number(opacity) === 1 || opacity === "100%") continue;
    failures.push(
      `${rel}:${rule.line}: opacity ${opacity} on disabled "${disabled[0]!.trim()}" fades its words — show disabled with a dashed outline and a matte surface instead`,
    );
  }
  return failures;
}

/**
 * A `title` on a control is the browser's own hover text. It shows after a wait the app
 * cannot set, so it is slower than the hints of the controls beside it.
 */
export function checkNativeTitleJsx(rel: string, source: string): string[] {
  const failures: string[] = [];
  const withoutComments = source
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\r\n]/g, " "))
    .replace(/\/\/[^\r\n]*/g, (m) => " ".repeat(m.length));
  for (const match of withoutComments.matchAll(/\stitle=["{]/g)) {
    const before = withoutComments.slice(0, match.index + 1);
    const tag = [...before.matchAll(/<([A-Za-z][\w.]*)\s/g)].at(-1)?.[1];
    if (!tag || !/^(button|a|input|summary)$|Button$|Trigger$/.test(tag)) continue;
    failures.push(
      `${rel}:${lineAt(withoutComments, match.index + 1)}: native title on <${tag}> — use a Tooltip so the hint shows after the same wait as the others`,
    );
  }
  return failures;
}
