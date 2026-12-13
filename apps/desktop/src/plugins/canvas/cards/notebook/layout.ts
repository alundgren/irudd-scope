import type { CardContent } from "../../contract.ts";
import { pagesOf, type PageRecord } from "./contract.ts";
import { extractPageLinks, parseMarkdown } from "./doc.ts";

export const NODE_W = 350;
export const NODE_H = 310;
export const GAP_X = 96;
export const GAP_Y = 38;
const ROOT_GAP_Y = 64;

export type TreeNodeLayout = {
  id: string;
  page: PageRecord;
  depth: number;
  x: number;
  y: number;
  w: number;
  h: number;
  childIds: string[];
  totalDescendants: number;
  collapsed: boolean;
};

export type TreeEdge = {
  from: string;
  to: string;
  d: string;
};

export type CrossLinkArc = {
  from: string;
  to: string;
  d: string;
};

export type TreeBounds = { x: number; y: number; w: number; h: number };

export type TreeLayout = {
  nodes: TreeNodeLayout[];
  byId: Record<string, TreeNodeLayout>;
  edges: TreeEdge[];
  bounds: TreeBounds | null;
};

/** Computes a deterministic left-to-right tidy tree layout over visible notebook pages. */
export function layoutNotebookTree(
  content: CardContent,
  collapsed: ReadonlySet<string> = new Set(),
): TreeLayout {
  const allPages = pagesOf(content);
  if (!allPages.length) {
    return { nodes: [], byId: {}, edges: [], bounds: null };
  }

  const childMap = new Map<string, [string, PageRecord][]>();
  const roots: [string, PageRecord][] = [];
  for (const entry of allPages) {
    const [, page] = entry;
    if (!page.parentId || content[page.parentId]?.type !== "page") {
      roots.push(entry);
    } else {
      const list = childMap.get(page.parentId) ?? [];
      list.push(entry);
      childMap.set(page.parentId, list);
    }
  }

  // Fallback in case of degenerate data: ensure deterministic root list
  const effectiveRoots = roots.length ? roots : [allPages[0]!];

  const subtreeSpan = new Map<string, number>();
  const descendantCounts = new Map<string, number>();
  const visited = new Set<string>();

  function measure(id: string): number {
    if (visited.has(id)) return NODE_H;
    visited.add(id);
    const kids = childMap.get(id) ?? [];
    let descTotal = 0;
    let span = 0;
    for (let i = 0; i < kids.length; i++) {
      const kidId = kids[i]![0];
      const kidSpan = measure(kidId);
      descTotal += 1 + (descendantCounts.get(kidId) ?? 0);
      if (i > 0) span += GAP_Y;
      span += kidSpan;
    }
    descendantCounts.set(id, descTotal);
    if (!kids.length || collapsed.has(id)) {
      subtreeSpan.set(id, NODE_H);
      return NODE_H;
    }
    const height = Math.max(NODE_H, span);
    subtreeSpan.set(id, height);
    return height;
  }

  for (const [rootId] of effectiveRoots) measure(rootId);

  const nodes: TreeNodeLayout[] = [];
  const byId: Record<string, TreeNodeLayout> = {};
  const edges: TreeEdge[] = [];
  const placed = new Set<string>();

  function place(id: string, page: PageRecord, depth: number, topY: number): number {
    if (placed.has(id)) return topY;
    placed.add(id);
    const kids = childMap.get(id) ?? [];
    const isCollapsed = collapsed.has(id) && kids.length > 0;
    const x = depth * (NODE_W + GAP_X);
    let y = topY;

    if (kids.length && !isCollapsed) {
      let cursorY = topY;
      const childYs: number[] = [];
      for (let i = 0; i < kids.length; i++) {
        const [kidId, kidPage] = kids[i]!;
        const kidSpan = subtreeSpan.get(kidId) ?? NODE_H;
        const kidY = place(kidId, kidPage, depth + 1, cursorY);
        childYs.push(kidY);
        cursorY += kidSpan + GAP_Y;
      }
      y = Math.round((childYs[0]! + childYs[childYs.length - 1]!) / 2);
    }

    const node: TreeNodeLayout = {
      id,
      page,
      depth,
      x,
      y,
      w: NODE_W,
      h: NODE_H,
      childIds: kids.map(([kidId]) => kidId),
      totalDescendants: descendantCounts.get(id) ?? 0,
      collapsed: isCollapsed,
    };
    nodes.push(node);
    byId[id] = node;

    if (!isCollapsed) {
      for (const [kidId] of kids) {
        const child = byId[kidId];
        if (!child) continue;
        const x1 = node.x + node.w;
        const y1 = node.y + node.h / 2;
        const x2 = child.x;
        const y2 = child.y + child.h / 2;
        const dx = Math.max(36, (x2 - x1) * 0.5);
        edges.push({
          from: id,
          to: kidId,
          d: `M ${x1} ${y1} C ${x1 + dx} ${y1}, ${x2 - dx} ${y2}, ${x2} ${y2}`,
        });
      }
    }

    return y;
  }

  let rootCursorY = 0;
  for (let i = 0; i < effectiveRoots.length; i++) {
    const [rootId, rootPage] = effectiveRoots[i]!;
    if (i > 0) rootCursorY += ROOT_GAP_Y;
    place(rootId, rootPage, 0, rootCursorY);
    rootCursorY += subtreeSpan.get(rootId) ?? NODE_H;
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const node of nodes) {
    if (node.x < minX) minX = node.x;
    if (node.y < minY) minY = node.y;
    if (node.x + node.w > maxX) maxX = node.x + node.w;
    if (node.y + node.h > maxY) maxY = node.y + node.h;
  }

  return {
    nodes,
    byId,
    edges,
    bounds: nodes.length > 0 ? { x: minX, y: minY, w: maxX - minX, h: maxY - minY } : null,
  };
}

/** Computes dashed cross-link arcs connected to the hovered or selected page. */
export function crossLinkArcs(
  layout: TreeLayout,
  content: CardContent,
  focusPageId: string | null,
): CrossLinkArc[] {
  if (!focusPageId || !layout.byId[focusPageId]) return [];
  const directEdge = (a: string, b: string) =>
    layout.byId[a]?.page.parentId === b || layout.byId[b]?.page.parentId === a;

  const pairs = new Map<string, { from: string; to: string }>();
  const addLink = (from: string, to: string) => {
    if (from === to) return;
    if (!layout.byId[from] || !layout.byId[to]) return;
    if (directEdge(from, to)) return;
    const key = `${from}->${to}`;
    if (!pairs.has(key)) pairs.set(key, { from, to });
  };

  // Outgoing links from focusPageId
  const focusNode = layout.byId[focusPageId]!;
  for (const targetId of extractPageLinks(parseMarkdown(focusNode.page.body))) {
    addLink(focusPageId, targetId);
  }
  // Incoming links to focusPageId from other visible nodes
  for (const node of layout.nodes) {
    if (node.id === focusPageId) continue;
    const links = extractPageLinks(parseMarkdown(node.page.body));
    if (links.includes(focusPageId)) addLink(node.id, focusPageId);
  }

  const arcs: CrossLinkArc[] = [];
  for (const { from, to } of pairs.values()) {
    const a = layout.byId[from]!;
    const b = layout.byId[to]!;
    const ax = a.x + a.w / 2;
    const ay = a.y + a.h / 2;
    const bx = b.x + b.w / 2;
    const by = b.y + b.h / 2;
    const dx = bx - ax;
    const dy = by - ay;
    const dist = Math.hypot(dx, dy) || 1;
    const bend = Math.min(180, Math.max(48, dist * 0.22));
    // Perpendicular offset for a clean arc
    const mx = (ax + bx) / 2 - (dy / dist) * bend;
    const my = (ay + by) / 2 + (dx / dist) * bend;
    arcs.push({
      from,
      to,
      d: `M ${Math.round(ax)} ${Math.round(ay)} Q ${Math.round(mx)} ${Math.round(my)}, ${Math.round(bx)} ${Math.round(by)}`,
    });
  }
  return arcs;
}

/** Flat depth-first ordered list of all pages for the sidebar and keyboard navigation. */
export function flattenedTree(
  content: CardContent,
): { id: string; page: PageRecord; depth: number; hasChildren: boolean }[] {
  const allPages = pagesOf(content);
  const childMap = new Map<string, [string, PageRecord][]>();
  const roots: [string, PageRecord][] = [];
  for (const entry of allPages) {
    const [, page] = entry;
    if (!page.parentId || content[page.parentId]?.type !== "page") {
      roots.push(entry);
    } else {
      const list = childMap.get(page.parentId) ?? [];
      list.push(entry);
      childMap.set(page.parentId, list);
    }
  }

  const result: { id: string; page: PageRecord; depth: number; hasChildren: boolean }[] = [];
  const visited = new Set<string>();

  function visit(entries: readonly [string, PageRecord][], depth: number) {
    for (const [id, page] of entries) {
      if (visited.has(id)) continue;
      visited.add(id);
      const kids = childMap.get(id) ?? [];
      result.push({ id, page, depth, hasChildren: kids.length > 0 });
      visit(kids, depth + 1);
    }
  }

  visit(roots, 0);
  return result;
}
