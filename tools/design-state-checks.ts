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

function splitTopLevelCommas(selector: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const ch = selector[i];
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      parts.push(selector.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(selector.slice(start).trim());
  return parts.filter(Boolean);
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

function hasBackgroundDecl(body: string): boolean {
  return /(?:^|;)\s*background(?:-color)?\s*:/i.test(body);
}

function hasTransparentBackgroundDecl(body: string): boolean {
  return /(?:^|;)\s*background(?:-color)?\s*:\s*transparent\b/i.test(body);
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

function checkFocusHighlightConflation(rel: string, rule: CssRule, failures: string[]) {
  const selectors = splitTopLevelCommas(rule.selector);
  const hasFocusVisible = selectors.some((s) => s.includes(":focus-visible"));
  if (!hasFocusVisible) return;
  for (const sel of selectors) {
    if (!sel.includes("[data-highlighted]")) continue;
    const scoped =
      sel.includes('data-highlight-mode="keyboard"') ||
      sel.includes(":focus-visible") ||
      sel.includes("[data-focus-visible]");
    if (!scoped) {
      failures.push(
        `${rel}:${rule.line}: selector "${sel}" shares a rule with :focus-visible without scoping [data-highlighted] to keyboard modality`,
      );
    }
  }
}

function checkHighlightShadowingHover(rel: string, rules: readonly CssRule[], failures: string[]) {
  const hoverBgClasses = new Set<string>();
  for (const rule of rules) {
    if (!hasBackgroundDecl(rule.body)) continue;
    for (const sel of splitTopLevelCommas(rule.selector)) {
      if (!sel.includes(":hover") || sel.includes(":not(:hover)")) continue;
      for (const cls of classNamesIn(sel)) hoverBgClasses.add(cls);
    }
  }
  for (const rule of rules) {
    if (!hasTransparentBackgroundDecl(rule.body)) continue;
    for (const sel of splitTopLevelCommas(rule.selector)) {
      if (!sel.includes("[data-highlighted]") || sel.includes(":not(:hover)")) continue;
      const shadowed = classNamesIn(sel).find((cls) => hoverBgClasses.has(cls));
      if (shadowed) {
        failures.push(
          `${rel}:${rule.line}: "${sel}" resets background to transparent without :not(:hover), shadowing ${shadowed}:hover`,
        );
      }
    }
  }
}

function checkReducedMotion(rel: string, parsed: ParsedCss, failures: string[]) {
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
    const classes = classNamesIn(rule.selector);
    const covered = classes.some((cls) => reducedClasses.has(cls));
    if (!covered) {
      failures.push(
        `${rel}:${rule.line}: hardcoded transition duration on "${rule.selector}" needs a --fm-dur-* token or @media (prefers-reduced-motion: reduce) override`,
      );
    }
  }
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
  for (const rule of parsed.rules) {
    checkFocusHighlightConflation(rel, rule, failures);
  }
  checkHighlightShadowingHover(rel, parsed.rules, failures);
  checkReducedMotion(rel, parsed, failures);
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
