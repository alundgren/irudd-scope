import { expect, test } from "vite-plus/test";
import { rm } from "node:fs/promises";
import { desktopFixture } from "./desktop-fixture.ts";
import { board, newCanvas, openCard, pane, seedContent } from "./canvas-fixture.ts";

/** What one view of the page looks like, measured the same way in the tree and in the editor. */
type Measured = {
  tags: string[];
  lists: { tag: string; marker: string; room: number }[];
  pictures: { ratio: number; share: number; float: string; onTop: boolean }[];
  text: { tag: string; words: string; contrast: number }[];
  /** Selected text: how it reads on the selection colour, and how that colour shows on the block. */
  selected: { tag: string; words: string; reads: number; shows: number }[];
  pastEdge: string[];
};

/**
 * Runs in the page. `root` holds the blocks of one page. Sizes are layout sizes, which do
 * not change when the tree is zoomed, so the tree and the editor can be compared.
 */
function measure(root: HTMLElement): Measured {
  const paint = document.createElement("canvas").getContext("2d", { willReadFrequently: true })!;
  const rgba = (color: string) => {
    paint.clearRect(0, 0, 1, 1);
    paint.fillStyle = color;
    paint.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = paint.getImageData(0, 0, 1, 1).data;
    return { r: r!, g: g!, b: b!, a: a! / 255 };
  };
  /** The colour behind an element: its own and its parents' backgrounds, laid over each other. */
  const behind = (el: Element) => {
    const layers: ReturnType<typeof rgba>[] = [];
    for (let at: Element | null = el; at; at = at.parentElement) {
      const layer = rgba(getComputedStyle(at).backgroundColor);
      if (layer.a > 0) layers.push(layer);
      if (layer.a === 1) break;
    }
    let out = { r: 255, g: 255, b: 255 };
    for (const layer of layers.reverse())
      out = {
        r: layer.r * layer.a + out.r * (1 - layer.a),
        g: layer.g * layer.a + out.g * (1 - layer.a),
        b: layer.b * layer.a + out.b * (1 - layer.a),
      };
    return out;
  };
  const light = ({ r, g, b }: { r: number; g: number; b: number }) => {
    const part = (value: number) => {
      const c = value / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * part(r) + 0.7152 * part(g) + 0.0722 * part(b);
  };
  type Colour = { r: number; g: number; b: number };
  const over = (color: string, back: Colour): Colour => {
    const ink = rgba(color);
    return {
      r: ink.r * ink.a + back.r * (1 - ink.a),
      g: ink.g * ink.a + back.g * (1 - ink.a),
      b: ink.b * ink.a + back.b * (1 - ink.a),
    };
  };
  const ratio = (a: Colour, b: Colour) => {
    const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
    return Math.round(((hi! + 0.05) / (lo! + 0.05)) * 10) / 10;
  };
  const contrast = (el: Element, color: string) => ratio(over(color, behind(el)), behind(el));
  /** The worst case over a block and the elements inside it, which can each colour a selection. */
  const whenSelected = (block: HTMLElement) => {
    let reads = Infinity;
    let shows = Infinity;
    for (const el of [block, ...block.querySelectorAll("*")]) {
      if (!el.textContent) continue;
      const picked = getComputedStyle(el, "::selection");
      const back = behind(el);
      const fill = over(picked.backgroundColor, back);
      reads = Math.min(reads, ratio(over(picked.color, fill), fill));
      shows = Math.min(shows, ratio(fill, back));
    }
    return { reads, shows };
  };

  const style = getComputedStyle(root);
  const column =
    root.clientWidth - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight);
  const blocks = [
    ...root.querySelectorAll<HTMLElement>("h1, h2, h3, p, li, blockquote, pre, hr, figure"),
  ].filter((el) => !el.closest("figure") || el.tagName === "FIGURE");
  const worded = blocks.filter(
    (el) => el.tagName !== "HR" && el.tagName !== "FIGURE" && el.textContent,
  );
  const edge = root.getBoundingClientRect().right + 1;

  return {
    tags: blocks.map((el) => el.tagName.toLowerCase()),
    lists: [...root.querySelectorAll<HTMLElement>("ol, ul")].map((list) => ({
      tag: list.tagName.toLowerCase(),
      marker: getComputedStyle(list).listStyleType,
      // Markers are drawn in the list's own left padding; with none they are cut off.
      room: Number.parseFloat(getComputedStyle(list).paddingLeft),
    })),
    pictures: [...root.querySelectorAll<HTMLElement>("figure")].map((figure) => {
      const img = figure.querySelector("img")!;
      img.scrollIntoView({ block: "center" });
      const box = img.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return {
        ratio: img.offsetWidth / img.offsetHeight,
        share: img.offsetWidth / column,
        float: getComputedStyle(figure).float,
        onTop: hit !== null && figure.contains(hit),
      };
    }),
    text: [...worded, ...root.querySelectorAll<HTMLElement>("figcaption, .nb-editor-caption")].map(
      (el) => {
        // A caption in the editor is a field. Empty, it shows its hint in the hint colour.
        const field = el instanceof HTMLInputElement ? el : null;
        const hint = field !== null && field.value === "";
        const color = getComputedStyle(el, hint ? "::placeholder" : null).color;
        return {
          tag: hint ? "caption hint" : el.tagName.toLowerCase(),
          words: (field ? field.value || field.placeholder : el.textContent!).slice(0, 24),
          contrast: contrast(el, color),
        };
      },
    ),
    selected: worded.map((el) => ({
      tag: el.tagName.toLowerCase(),
      words: el.textContent!.slice(0, 24),
      ...whenSelected(el),
    })),
    pastEdge: blocks
      .filter((el) => el.getBoundingClientRect().right > edge)
      .map((el) => `${el.tagName.toLowerCase()} ${el.textContent!.slice(0, 24)}`),
  };
}

const LONG = "Text that runs beside a picture once the picture floats to one side. ".repeat(3);

test("a page with every kind of block is readable and unclipped, and its lists and pictures look the same in the tree and in the editor", async () => {
  const fixture = await desktopFixture();
  const app = await fixture.launch();
  try {
    const page = await app.firstWindow();
    const tabId = await newCanvas(page, "Everything Notebook");
    const boardToolbar = pane(page).getByRole("toolbar", { name: "Board" });
    await boardToolbar.getByRole("button", { name: /add card/i }).click();
    await page.getByRole("menuitem", { name: "Notebook", exact: true }).click();
    await expect.poll(async () => Object.keys(await board(page, tabId)).length).toBe(1);
    const [cardId] = Object.keys(await board(page, tabId));

    const stored = await page.evaluate(
      async ({ tabId, cardId }) => {
        const canvas = document.createElement("canvas");
        canvas.width = 300;
        canvas.height = 150;
        canvas.getContext("2d")!.fillRect(0, 0, 300, 150);
        const blob: Blob = await new Promise((done) =>
          canvas.toBlob((made) => done(made!), "image/png"),
        );
        const bytes = new Uint8Array(await blob.arrayBuffer());
        return window.scope.canvasBlobPut({ tabId, cardId, bytes, mime: "image/png" });
      },
      { tabId, cardId: cardId! },
    );

    const say = (text: string) => [{ type: "text", text }];
    const picture = (extra: object) => ({ kind: "image", imageId: "$img", caption: "", ...extra });
    const blocks: object[] = [
      { kind: "h1", inlines: say("Heading one") },
      {
        kind: "paragraph",
        inlines: [
          { type: "text", text: "Plain, " },
          { type: "text", text: "bold", bold: true },
          { type: "text", text: ", " },
          { type: "text", text: "italic", italic: true },
          { type: "text", text: " and a " },
          { type: "text", text: "link", href: "https://example.com/" },
          { type: "text", text: " to " },
          { type: "pageLink", pageId: "$page" },
        ],
      },
      { kind: "h2", inlines: say("Heading two") },
      { kind: "bullet", inlines: say("First bullet") },
      { kind: "bullet", inlines: say("Second bullet") },
      { kind: "ordered", inlines: say("Step one") },
      { kind: "ordered", inlines: say("Step two") },
      { kind: "ordered", inlines: say("Step three") },
      { kind: "quote", inlines: say("A quoted line") },
      { kind: "code", lang: "ts", text: "const answer = 42;\nconsole.log(answer);" },
      { kind: "divider" },
      picture({ width: 40, float: "left", caption: "Left picture" }),
      { kind: "paragraph", inlines: say(LONG) },
      picture({ width: 30, float: "right" }),
      { kind: "paragraph", inlines: say(LONG) },
      picture({}),
      { kind: "h3", inlines: say("Heading three") },
    ];
    await seedContent(page, tabId, cardId!, "Seed page", [
      { op: "put", id: "$page", value: { type: "page", order: "V", title: "Everything" } },
      { op: "put", id: "$img", value: { type: "image", ...stored } },
      ...blocks.map((block, index) => ({
        op: "put" as const,
        id: `$b${index}`,
        value: {
          type: "block",
          page: "$page",
          order: `a${String(index).padStart(2, "0")}`,
          ...block,
        },
      })),
    ]);

    await openCard(page, (await board(page, tabId))[cardId!]!.title);
    const node = pane(page).locator("[data-page-id]").first();
    await node.locator("figure img").first().waitFor();
    await expect
      .poll(() =>
        node.evaluate((el) =>
          [...el.querySelectorAll("img")].every((img) => img.complete && img.naturalWidth > 0),
        ),
      )
      .toBe(true);
    const inTree = await node.locator(".nb-node-read-body").evaluate(measure);

    await node.getByRole("heading", { name: "Everything" }).dblclick();
    const editor = pane(page).getByRole("textbox", { name: "Page text", exact: true });
    await editor.locator("figure img").first().waitFor();
    await expect
      .poll(() =>
        editor.evaluate((el) =>
          [...el.querySelectorAll("img")].every((img) => img.complete && img.naturalWidth > 0),
        ),
      )
      .toBe(true);
    const inEditor = await editor.evaluate(measure);

    for (const [where, seen] of [
      ["tree", inTree],
      ["editor", inEditor],
    ] as const) {
      // Every block is drawn, in order, and none runs past the right edge of the text.
      expect(seen.tags, where).toEqual([
        ...["h1", "p", "h2", "li", "li", "li", "li", "li", "blockquote", "pre", "hr"],
        ...["figure", "p", "figure", "p", "figure", "h3"],
      ]);
      expect(seen.pastEdge, where).toEqual([]);
      // Bullets and numbers are drawn, with room for them left of the text.
      expect(
        seen.lists.map((list) => [list.tag, list.marker]),
        where,
      ).toEqual([
        ["ul", "disc"],
        ["ol", "decimal"],
      ]);
      for (const list of seen.lists) expect(list.room, `${where} ${list.tag}`).toBeGreaterThan(12);
      // A picture keeps its proportions, sits where it was put, and is not under the text.
      expect(
        seen.pictures.map((item) => item.float),
        where,
      ).toEqual(["left", "right", "none"]);
      for (const item of seen.pictures) {
        expect(item.ratio, where).toBeCloseTo(2, 1);
        expect(item.onTop, where).toBe(true);
      }
      expect(seen.pictures[0]!.share, where).toBeCloseTo(0.4, 1);
      expect(seen.pictures[1]!.share, where).toBeCloseTo(0.3, 1);
      // All text can be read against what is behind it.
      for (const item of seen.text)
        expect(item.contrast, `${where} ${item.tag} "${item.words}"`).toBeGreaterThanOrEqual(4.5);
      // Selected text can be read too, and the selection stands out from the block it is in.
      for (const item of seen.selected) {
        const what = `${where} selected ${item.tag} "${item.words}"`;
        expect(item.reads, what).toBeGreaterThanOrEqual(4.5);
        expect(item.shows, what).toBeGreaterThanOrEqual(3);
      }
    }
    // A sized picture takes the same part of the text width in both views.
    for (const index of [0, 1])
      expect(inEditor.pictures[index]!.share).toBeCloseTo(inTree.pictures[index]!.share, 1);

    // The page is all text, so typing in it draws no ring round it.
    await editor.getByText("Heading one").click();
    expect(
      await editor.evaluate((el) => ({
        typing: el.matches(":focus-visible"),
        ring: getComputedStyle(el).outlineStyle,
      })),
    ).toEqual({ typing: true, ring: "none" });

    // Selected text gets no floating buttons. A selected picture gets its own, inside the window.
    await editor.getByText("Heading one").dblclick();
    await editor.locator("figure img").first().click();
    const bar = page.getByRole("toolbar", { name: "Image layout" });
    await bar.waitFor();
    expect(await pane(page).getByRole("toolbar", { name: "Selection formatting" }).count()).toBe(0);
    const box = (await bar.boundingBox())!;
    const view = await page.evaluate(() => ({ w: innerWidth, h: innerHeight }));
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(view.w);
    expect(box.y + box.height).toBeLessThanOrEqual(view.h);
  } finally {
    await app.close().catch(() => {});
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 60_000);
