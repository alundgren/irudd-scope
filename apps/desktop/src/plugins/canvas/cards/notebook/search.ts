import type { CardContent } from "../../contract.ts";
import { ancestorsOf, descendantsOf, type PageRecord } from "./contract.ts";
import { extractPlainText, parseMarkdown } from "./doc.ts";
import { flattenedTree } from "./layout.ts";

export type MatchSnippet = {
  before: string;
  match: string;
  after: string;
};

export type PageSearchMatch = {
  pageId: string;
  count: number;
  snippet: MatchSnippet | null;
};

export type NotebookSearchResult = {
  query: string;
  matches: PageSearchMatch[];
  byPageId: Record<string, PageSearchMatch>;
  totalMatches: number;
  matchingPageIds: Set<string>;
  /** `${parentId}->${childId}` edges along ancestor trails down to matching pages. */
  litEdges: Set<string>;
  /** Collapsed page ID -> total match count across its hidden descendants. */
  hiddenMatchCounts: Record<string, number>;
};

const EMPTY_RESULT: NotebookSearchResult = {
  query: "",
  matches: [],
  byPageId: {},
  totalMatches: 0,
  matchingPageIds: new Set(),
  litEdges: new Set(),
  hiddenMatchCounts: {},
};

function countOccurrences(haystackLower: string, needleLower: string): number {
  if (!needleLower) return 0;
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystackLower.indexOf(needleLower, pos);
    if (idx === -1) break;
    count++;
    pos = idx + needleLower.length;
  }
  return count;
}

function buildSnippet(text: string, queryLower: string): MatchSnippet | null {
  const lower = text.toLowerCase();
  const idx = lower.indexOf(queryLower);
  if (idx === -1) return null;
  const radiusBefore = 36;
  const radiusAfter = 68;
  const start = Math.max(0, idx - radiusBefore);
  const end = Math.min(text.length, idx + queryLower.length + radiusAfter);
  const before = (start > 0 ? "…" : "") + text.slice(start, idx).replace(/\s+/g, " ");
  const match = text.slice(idx, idx + queryLower.length);
  const after =
    text.slice(idx + queryLower.length, end).replace(/\s+/g, " ") + (end < text.length ? "…" : "");
  return { before, match, after };
}

/** Searches titles, headings, body text, and image captions across the entire notebook. */
export function searchNotebook(
  content: CardContent,
  rawQuery: string,
  collapsed: ReadonlySet<string> = new Set(),
): NotebookSearchResult {
  const query = rawQuery.trim();
  if (!query) return EMPTY_RESULT;

  const queryLower = query.toLowerCase();
  const resolveTitle = (id: string) => {
    const rec = content[id];
    return rec?.type === "page" ? (rec as PageRecord).title : "Missing page";
  };

  const ordered = flattenedTree(content);
  const matches: PageSearchMatch[] = [];
  const byPageId: Record<string, PageSearchMatch> = {};
  const matchingPageIds = new Set<string>();
  let totalMatches = 0;

  for (const { id, page } of ordered) {
    const doc = parseMarkdown(page.body);
    const plainBody = extractPlainText(doc, resolveTitle);
    const titleCount = countOccurrences(page.title.toLowerCase(), queryLower);
    const bodyCount = countOccurrences(plainBody.toLowerCase(), queryLower);
    const count = titleCount + bodyCount;
    if (count === 0) continue;

    const snippet = buildSnippet(plainBody, queryLower) ?? buildSnippet(page.title, queryLower);
    const entry: PageSearchMatch = { pageId: id, count, snippet };
    matches.push(entry);
    byPageId[id] = entry;
    matchingPageIds.add(id);
    totalMatches += count;
  }

  const litEdges = new Set<string>();
  for (const pageId of matchingPageIds) {
    const chain = [...ancestorsOf(content, pageId), pageId];
    for (let i = 0; i < chain.length - 1; i++) {
      litEdges.add(`${chain[i]!}->${chain[i + 1]!}`);
    }
  }

  const hiddenMatchCounts: Record<string, number> = {};
  for (const collapsedId of collapsed) {
    let hidden = 0;
    for (const descId of descendantsOf(content, collapsedId)) {
      const m = byPageId[descId];
      if (m) hidden += m.count;
    }
    if (hidden > 0) hiddenMatchCounts[collapsedId] = hidden;
  }

  return {
    query,
    matches,
    byPageId,
    totalMatches,
    matchingPageIds,
    litEdges,
    hiddenMatchCounts,
  };
}
