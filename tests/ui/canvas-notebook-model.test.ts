import { describe, expect, test } from "vite-plus/test";
import type { CardContent } from "../../apps/desktop/src/canvas-records/contract.ts";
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
import { applyOps } from "../../apps/desktop/src/canvas-records/changes.ts";
import { pageBlocks } from "../../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import { pageBlockRecords, show } from "../notebook-fixture.ts";

const BLOB_A = "a".repeat(64);

function sampleNotebook(): CardContent {
  return {
    root0001: {
      type: "page",
      order: "V",
      title: "Voyager Program",
    },
    ...pageBlockRecords(
      "root0001",
      "# Overview\n\nTwin probes exploring the outer planets. See [[page:saturn01]].",
      "broo",
    ),
    jup00001: {
      type: "page",
      parentId: "root0001",
      order: "V",
      title: "Jupiter Flyby",
    },
    ...pageBlockRecords(
      "jup00001",
      "Io volcanism observed.\n\n![Io plume](canvas-image:img00001)",
      "bjup",
    ),
    saturn01: {
      type: "page",
      parentId: "root0001",
      order: "k",
      title: "Saturn Flyby",
    },
    ...pageBlockRecords("saturn01", "Ring spokes and Titan haze.", "bsat"),
    titan001: {
      type: "page",
      parentId: "saturn01",
      order: "V",
      title: "Titan Atmosphere",
    },
    ...pageBlockRecords("titan001", "Dense nitrogen haze over hydrocarbon lakes.", "btit"),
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

    // A link to a page that is gone, and a block whose page is gone, do not fail the check.
    const withDangling: CardContent = {
      ...content,
      ...pageBlockRecords("root0001", "Refers to [[page:gone0001]] safely.", "dan"),
      ...pageBlockRecords("gone0001", "Left behind.", "str"),
    };
    expect(notebookCard.check(withDangling)).toEqual([]);
  });

  test("rejects parent cycles while tolerating orphaned parentId for undo safety", () => {
    const cyclic: CardContent = {
      page0001: { type: "page", parentId: "page0002", order: "V", title: "A" },
      page0002: { type: "page", parentId: "page0001", order: "V", title: "B" },
    };
    expect(notebookCard.check(cyclic).some((msg) => msg.includes("cycle"))).toBe(true);

    // An orphaned parentId (e.g. after guarded Undo turn removes an ancestor) is allowed and renders as root.
    const orphan: CardContent = {
      page0001: { type: "page", parentId: "missing1", order: "V", title: "A" },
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
      ...pageBlockRecords("jup00001", "Compare with [[page:titan001]].", "crs"),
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
  /** Applies planned changes the way main does, apart from giving `$` names real IDs. */
  const apply = (content: CardContent, changes: unknown) => {
    const planned = notebookTools.plan(content, changes);
    if ("error" in planned) throw new Error(planned.error);
    const after = applyOps(content, planned.ops).content;
    return { ...planned, content: after };
  };
  const pageNamed = (content: CardContent, title: string) =>
    Object.entries(content).find(([, record]) => record.title === title)![0];

  test("describeNotebook returns the outline, images, and the blocks of small notebooks", () => {
    const content = sampleNotebook();
    const full = describeNotebook(content, {});
    expect(full.pageCount).toBe(4);
    expect(full.images).toHaveLength(1);
    expect(full.pages.every((p) => Array.isArray(p.blocks))).toBe(true);
    // Plain text reads as `text`; formatted text and links read as `inlines`.
    expect(full.pages.find((p) => p.id === "root0001")?.blocks).toEqual([
      { id: "broo0001", kind: "h1", text: "Overview" },
      {
        id: "broo0002",
        kind: "paragraph",
        inlines: [
          { type: "text", text: "Twin probes exploring the outer planets. See " },
          { type: "pageLink", pageId: "saturn01" },
          { type: "text", text: "." },
        ],
      },
    ]);
    expect(full.pages.find((p) => p.id === "jup00001")?.blocks?.[1]).toEqual({
      id: "bjup0002",
      kind: "image",
      imageId: "img00001",
      caption: "Io plume",
    });

    const selective = describeNotebook(content, { pageIds: ["titan001"] });
    expect(JSON.stringify(selective.pages.find((p) => p.id === "titan001")?.blocks)).toContain(
      "nitrogen haze",
    );
    expect(selective.pages.find((p) => p.id === "jup00001")?.blocks).toBeUndefined();
  });

  test("pages are added with blocks, renamed, and rewritten", () => {
    const content = sampleNotebook();
    const added = apply(content, [
      {
        action: "add_page",
        ref: "uranus",
        parentId: "root0001",
        title: "Uranus Flyby",
        blocks: [
          { kind: "h1", text: "Tilt" },
          { kind: "bullet", text: "Axis at 98 degrees" },
          { kind: "bullet", inlines: [{ type: "text", text: "Rings", bold: true }] },
          { kind: "code", lang: "ts", text: "const tilt = 98;\nexport {};" },
          { kind: "paragraph", inlines: [{ type: "pageLink", pageId: "$uranus" }] },
        ],
      },
      { action: "add_page", parentId: "$uranus", title: "Miranda" },
      { action: "update_page", id: "saturn01", title: "Saturn & Rings" },
    ]);
    expect(added.ops.filter((op) => op.op === "put")).toHaveLength(7);
    expect(show(pageBlocks(added.content, pageNamed(added.content, "Uranus Flyby")))).toBe(
      "# Tilt\n\n- Axis at 98 degrees\n- **Rings**\n\n```ts\nconst tilt = 98;\nexport {};\n```\n\n[[page:$uranus]]",
    );
    expect(added.content.saturn01).toMatchObject({ title: "Saturn & Rings" });

    // `blocks` on update_page replaces what the page said.
    const rewritten = apply(content, [
      { action: "update_page", id: "root0001", blocks: [{ kind: "paragraph", text: "Short." }] },
    ]);
    expect(show(pageBlocks(rewritten.content, "root0001"))).toBe("Short.");
    expect(rewritten.content.broo0001).toBeUndefined();
  });

  test("blocks are added, changed, moved and removed one at a time", () => {
    const content = sampleNotebook();
    const edited = apply(content, [
      {
        action: "add_blocks",
        page: "root0001",
        after: "broo0001",
        blocks: [{ kind: "quote", text: "Launched 1977" }, { kind: "divider" }],
      },
      {
        action: "update_block",
        id: "broo0001",
        block: { kind: "h2", text: "Overview of the\nprogram" },
      },
      { action: "move_block", id: "bsat0001", page: "titan001", before: "btit0001" },
      { action: "remove_blocks", ids: ["bjup0001"] },
    ]);
    expect(show(pageBlocks(edited.content, "root0001"))).toBe(
      "## Overview of the program\n\n> Launched 1977\n\n---\n\nTwin probes exploring the outer planets. See [[page:saturn01]].",
    );
    // The heading kept its record, so only the changed fields were written.
    expect(edited.ops).toContainEqual({
      op: "set",
      id: "broo0001",
      fields: { kind: "h2", inlines: [{ type: "text", text: "Overview of the program" }] },
    });
    expect(show(pageBlocks(edited.content, "titan001"))).toBe(
      "Ring spokes and Titan haze.\n\nDense nitrogen haze over hydrocarbon lakes.",
    );
    expect(pageBlocks(edited.content, "saturn01")).toEqual([]);
    expect(show(pageBlocks(edited.content, "jup00001"))).toBe("![Io plume](canvas-image:img00001)");
    for (const [id, record] of Object.entries(edited.content))
      if (!id.startsWith("$")) notebookCard.validate(record);
  });

  test("an image block takes a width and a float, and refuses a width out of range", () => {
    const content = sampleNotebook();
    const image = pageBlocks(content, "jup00001").find((block) => block.kind === "image")!;
    const block = { kind: "image", imageId: "img00001", caption: "Io plume" };
    const edited = apply(content, [
      { action: "update_block", id: image.id, block: { ...block, width: 40, float: "right" } },
    ]);
    expect(edited.content[image.id]).toMatchObject({ width: 40, float: "right" });
    notebookCard.validate(edited.content[image.id]!);

    const tooWide = notebookTools.plan(content, [
      { action: "update_block", id: image.id, block: { ...block, width: 250 } },
    ]);
    expect(tooWide).toMatchObject({ error: expect.stringContaining("20 to 100 percent") });
  });

  test("refuses changes that point at something missing or would break the tree", () => {
    const content = sampleNotebook();
    const refused = (changes: unknown) => "error" in notebookTools.plan(content, changes);

    expect(refused([{ action: "move_page", id: "root0001", parentId: "titan001" }])).toBe(true);
    expect(
      refused([
        {
          action: "add_blocks",
          page: "saturn01",
          blocks: [{ kind: "image", imageId: "nope0001" }],
        },
      ]),
    ).toBe(true);
    expect(
      refused([
        {
          action: "add_blocks",
          page: "saturn01",
          blocks: [{ kind: "paragraph", inlines: [{ type: "pageLink", pageId: "gone0001" }] }],
        },
      ]),
    ).toBe(true);
    expect(
      refused([
        {
          action: "add_blocks",
          page: "saturn01",
          blocks: [
            { kind: "paragraph", inlines: [{ type: "text", text: "x", href: "javascript:1" }] },
          ],
        },
      ]),
    ).toBe(true);
    // A block on another page cannot say where new blocks go.
    expect(
      refused([
        {
          action: "add_blocks",
          page: "saturn01",
          after: "btit0001",
          blocks: [{ kind: "divider" }],
        },
      ]),
    ).toBe(true);
    expect(refused([{ action: "update_page", id: "saturn01", body: "# Markdown" }])).toBe(true);
    expect(refused([{ action: "update_page", id: "saturn01", title: "Saturn Flyby" }])).toBe(true);
  });

  test("removing pages takes their blocks and unused images along", () => {
    const content = sampleNotebook();
    const dels = (ops: readonly { op: string; id: string }[]) =>
      ops
        .filter((op) => op.op === "del")
        .map((op) => op.id)
        .sort((a, b) => a.localeCompare(b));

    // Removing the last block that shows an image deletes the image record in the same change.
    const dropImg = apply(content, [{ action: "remove_blocks", ids: ["bjup0002"] }]);
    expect(dels(dropImg.ops)).toEqual(["bjup0002", "img00001"]);

    // Removing a parent without cascade reparents children with a warning.
    const reparented = apply(content, [{ action: "remove_page", id: "saturn01" }]);
    expect(reparented.warnings.length).toBe(1);
    expect(reparented.ops.some((op) => op.op === "set" && op.id === "titan001")).toBe(true);
    expect(dels(reparented.ops)).toEqual(["bsat0001", "saturn01"]);

    // Removing a parent with cascade deletes the entire subtree.
    const cascaded = apply(content, [{ action: "remove_page", id: "saturn01", cascade: true }]);
    expect(dels(cascaded.ops)).toEqual(["bsat0001", "btit0001", "saturn01", "titan001"]);
  });
});
