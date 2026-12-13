import { describe, expect, test } from "vite-plus/test";
import type { CardContent } from "../../apps/desktop/src/plugins/canvas/contract.ts";
import { notebookCard } from "../../apps/desktop/src/plugins/canvas/cards/notebook/contract.ts";
import {
  crossLinkArcs,
  layoutNotebookTree,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/layout.ts";
import { searchNotebook } from "../../apps/desktop/src/plugins/canvas/cards/notebook/search.ts";
import {
  describeNotebook,
  notebookTools,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/tools.ts";

const BLOB_A = "a".repeat(64);

function sampleNotebook(): CardContent {
  return {
    root0001: {
      type: "page",
      order: "V",
      title: "Voyager Program",
      body: "# Overview\n\nTwin probes exploring the outer planets. See [[page:saturn01]].",
    },
    jup00001: {
      type: "page",
      parentId: "root0001",
      order: "V",
      title: "Jupiter Flyby",
      body: "Io volcanism observed.\n\n![Io plume](canvas-image:img00001)",
    },
    saturn01: {
      type: "page",
      parentId: "root0001",
      order: "k",
      title: "Saturn Flyby",
      body: "Ring spokes and Titan haze.",
    },
    titan001: {
      type: "page",
      parentId: "saturn01",
      order: "V",
      title: "Titan Atmosphere",
      body: "Dense nitrogen haze over hydrocarbon lakes.",
    },
    img00001: {
      type: "image",
      blobId: BLOB_A,
      mime: "image/png",
      w: 640,
      h: 480,
    },
  };
}

describe("notebook contract validation", () => {
  test("accepts valid notebook pages and images and tolerates dangling page links", () => {
    const content = sampleNotebook();
    for (const record of Object.values(content)) {
      expect(() => notebookCard.validate(record)).not.toThrow();
    }
    expect(notebookCard.check(content)).toEqual([]);

    // Dangling [[page:...]] reference does not fail check.
    const withDangling: CardContent = {
      ...content,
      root0001: {
        ...content.root0001,
        body: "Refers to [[page:gone0001]] safely.",
      },
    };
    expect(notebookCard.check(withDangling)).toEqual([]);
  });

  test("rejects parent cycles while tolerating orphaned parentId for undo safety", () => {
    const cyclic: CardContent = {
      page0001: { type: "page", parentId: "page0002", order: "V", title: "A", body: "" },
      page0002: { type: "page", parentId: "page0001", order: "V", title: "B", body: "" },
    };
    expect(notebookCard.check(cyclic).some((msg) => msg.includes("cycle"))).toBe(true);

    // An orphaned parentId (e.g. after guarded Undo turn removes an ancestor) is allowed and renders as root.
    const orphan: CardContent = {
      page0001: { type: "page", parentId: "missing1", order: "V", title: "A", body: "" },
    };
    expect(notebookCard.check(orphan)).toEqual([]);
    expect(layoutNotebookTree(orphan).nodes).toHaveLength(1);
  });
});

describe("notebook tidy-tree layout and cross-link arcs", () => {
  test("computes L->R hierarchy, collapses subtrees, and draws non-parent cross-link arcs", () => {
    const content = sampleNotebook();
    const expanded = layoutNotebookTree(content);
    expect(expanded.nodes).toHaveLength(4);
    expect(expanded.edges).toHaveLength(3);
    expect(expanded.byId.root0001!.x).toBe(0);
    expect(expanded.byId.jup00001!.x).toBeGreaterThan(expanded.byId.root0001!.x);
    expect(expanded.byId.titan001!.x).toBeGreaterThan(expanded.byId.saturn01!.x);
    // Root centers vertically between its children.
    expect(expanded.byId.root0001!.y).toBe(
      Math.round((expanded.byId.jup00001!.y + expanded.byId.saturn01!.y) / 2),
    );

    // Collapsing Saturn hides Titan and reports 1 descendant.
    const collapsed = layoutNotebookTree(content, new Set(["saturn01"]));
    expect(collapsed.nodes).toHaveLength(3);
    expect(collapsed.byId.titan001).toBeUndefined();
    expect(collapsed.byId.saturn01!.collapsed).toBe(true);
    expect(collapsed.byId.saturn01!.totalDescendants).toBe(1);

    // Direct parent->child link root0001 -> saturn01 is skipped from dashed arcs,
    // while a cross-branch link jup00001 -> titan001 produces an arc.
    expect(crossLinkArcs(expanded, content, "root0001")).toEqual([]);
    const withCross: CardContent = {
      ...content,
      jup00001: {
        ...content.jup00001,
        body: "Compare with [[page:titan001]].",
      },
    };
    const crossLayout = layoutNotebookTree(withCross);
    expect(crossLinkArcs(crossLayout, withCross, "jup00001")).toHaveLength(1);
    expect(crossLinkArcs(crossLayout, withCross, "titan001")).toHaveLength(1);
  });
});

describe("notebook spatial search", () => {
  test("finds matches in titles, bodies, and image captions, lights ancestor trails, and badges collapsed parents", () => {
    const content = sampleNotebook();
    const res = searchNotebook(content, "haze", new Set(["saturn01"]));
    expect(res.matches.map((m) => m.pageId)).toEqual(["saturn01", "titan001"]);
    expect(res.litEdges.has("root0001->saturn01")).toBe(true);
    expect(res.litEdges.has("saturn01->titan001")).toBe(true);
    expect(res.litEdges.has("root0001->jup00001")).toBe(false);
    expect(res.hiddenMatchCounts.saturn01).toBe(1);
    expect(res.byPageId.titan001?.snippet?.match.toLowerCase()).toBe("haze");

    // Matches image captions too.
    const imgMatch = searchNotebook(content, "Io plume");
    expect(imgMatch.matches.map((m) => m.pageId)).toEqual(["jup00001"]);
  });
});

describe("notebook Card Chat tools", () => {
  test("describeNotebook returns outline, images, and auto-included bodies for small notebooks", () => {
    const content = sampleNotebook();
    const full = describeNotebook(content, {});
    expect(full.pageCount).toBe(4);
    expect(full.images).toHaveLength(1);
    expect(full.pages.every((p) => typeof p.body === "string")).toBe(true);

    const selective = describeNotebook(content, { pageIds: ["titan001"] });
    expect(selective.pages.find((p) => p.id === "titan001")?.body).toContain("nitrogen haze");
    expect(selective.pages.find((p) => p.id === "jup00001")?.body).toBeUndefined();
  });

  test("planNotebookEdit adds, updates, moves, and removes pages safely", () => {
    const content = sampleNotebook();
    const planned = notebookTools.plan(content, [
      {
        action: "add_page",
        ref: "uranus",
        parentId: "root0001",
        title: "Uranus Flyby",
        body: "Tilted axis.",
      },
      { action: "add_page", parentId: "$uranus", title: "Miranda", body: "Verona Rupes." },
      { action: "update_page", id: "saturn01", title: "Saturn & Rings" },
    ]);
    expect("ops" in planned).toBe(true);
    if ("ops" in planned) {
      expect(planned.ops).toHaveLength(3);
    }

    // Rejects cycle in move_page.
    const cycleErr = notebookTools.plan(content, [
      { action: "move_page", id: "root0001", parentId: "titan001" },
    ]);
    expect("error" in cycleErr).toBe(true);

    // Rejects unknown canvas-image reference and $ref page links inside Markdown bodies.
    const badImg = notebookTools.plan(content, [
      { action: "update_page", id: "saturn01", body: "![bad](canvas-image:nope0001)" },
    ]);
    expect("error" in badImg).toBe(true);

    const badRefLink = notebookTools.plan(content, [
      { action: "add_page", ref: "neptune", title: "Neptune", body: "See [[page:$neptune]]." },
    ]);
    expect("error" in badRefLink).toBe(true);

    // Removing the last reference to an image deletes the unused ImageRecord in the same change.
    const dropImg = notebookTools.plan(content, [
      { action: "update_page", id: "jup00001", body: "Io volcanism observed." },
    ]);
    expect("ops" in dropImg).toBe(true);
    if ("ops" in dropImg) {
      expect(dropImg.ops.some((op) => op.op === "del" && op.id === "img00001")).toBe(true);
    }

    // Removing a parent without cascade reparents children with a warning.
    const reparented = notebookTools.plan(content, [{ action: "remove_page", id: "saturn01" }]);
    expect("ops" in reparented).toBe(true);
    if ("ops" in reparented) {
      expect(reparented.warnings.length).toBe(1);
      expect(reparented.ops.some((op) => op.op === "set" && op.id === "titan001")).toBe(true);
      expect(reparented.ops.some((op) => op.op === "del" && op.id === "saturn01")).toBe(true);
    }

    // Removing a parent with cascade deletes the entire subtree.
    const cascaded = notebookTools.plan(content, [
      { action: "remove_page", id: "saturn01", cascade: true },
    ]);
    expect("ops" in cascaded).toBe(true);
    if ("ops" in cascaded) {
      expect(
        cascaded.ops
          .filter((op) => op.op === "del")
          .map((op) => op.id)
          .sort(),
      ).toEqual(["saturn01", "titan001"]);
    }
  });
});
