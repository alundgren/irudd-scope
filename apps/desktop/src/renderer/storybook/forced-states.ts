/**
 * Lets a story hold a control in a pointer or keyboard state. Every style rule that names
 * `:hover`, `:focus-visible`, `:focus-within`, `:focus` or `:active` gets a twin that names
 * a class instead, so a specimen with that class looks as the real control does in that state.
 * The twins live in one constructed sheet that exists only while the Storybook is open.
 */
const STATES: readonly (readonly [RegExp, string])[] = [
  [/:hover\b/g, ".story-hover"],
  [/:focus-visible\b/g, ".story-focus-visible"],
  [/:focus-within\b/g, ".story-focus-within"],
  [/:focus\b(?!-)/g, ".story-focus"],
  [/:active\b/g, ".story-active"],
];
const ANY_STATE = /:(hover|focus-visible|focus-within|focus|active)\b/;

function twin(selector: string) {
  return STATES.reduce((text, [state, held]) => text.replace(state, held), selector);
}

function twinRule(rule: CSSStyleRule): string | undefined {
  // Sketchpad's Excalidraw is borrowed and has no specimens here.
  if (!ANY_STATE.test(rule.selectorText) || rule.selectorText.includes(".excalidraw")) return;
  const declarations = rule.style.cssText;
  return declarations ? `${twin(rule.selectorText)} { ${declarations} }` : undefined;
}

/** The at-rule a twin stays inside, so it applies and ranks as its original does. */
function enclosure(rule: CSSRule): string | undefined {
  if (rule instanceof CSSMediaRule) return `@media ${rule.conditionText}`;
  if (rule instanceof CSSSupportsRule) return `@supports ${rule.conditionText}`;
  if (rule instanceof CSSLayerBlockRule) return `@layer ${rule.name}`;
  return undefined;
}

function twins(rules: CSSRuleList, out: string[]) {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) {
      const text = twinRule(rule);
      if (text) out.push(text);
      continue;
    }
    const around = enclosure(rule);
    if (!around) continue;
    const inner: string[] = [];
    twins((rule as CSSGroupingRule).cssRules, inner);
    if (inner.length) out.push(`${around} { ${inner.join("\n")} }`);
  }
}

/** Adds the held-state twins to the page. Returns the cleanup that removes them. */
export function holdStates(): () => void {
  const text: string[] = [];
  for (const sheet of document.styleSheets) {
    try {
      twins(sheet.cssRules, text);
    } catch {
      // A sheet from another origin cannot be read, and none of Scope's controls use one.
    }
  }
  const held = new CSSStyleSheet();
  held.replaceSync(text.join("\n"));
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, held];
  return () => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((sheet) => sheet !== held);
  };
}
