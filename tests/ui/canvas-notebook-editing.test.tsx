import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { createAgent } from "@ui-sdk/react/agent";
import { createRef, useState } from "react";
import { expect, test, vi } from "vite-plus/test";
import type { CardContent } from "../../apps/desktop/src/plugins/canvas/contract.ts";
import type { Block } from "../../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import { NOTEBOOK_COPY_MIME } from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/clipboard.ts";
import {
  NotebookEditorSurface,
  type NotebookEditorHandle,
} from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/surface.tsx";
import { blocks, show } from "../notebook-fixture.ts";

const content: CardContent = {
  saturn01: { type: "page", order: "V", title: "Saturn Flyby" },
  img00001: { type: "image", blobId: "a".repeat(64), mime: "image/png", w: 4, h: 4 },
};

let saved: Block[];
let steps: { label: string; immediate: boolean }[] = [];
let setExternal: (next: Block[]) => void = () => {};
const onPasteImage = vi.fn(async () => false);
const surface = createRef<NotebookEditorHandle>();
let made = 0;
const newId = () => `new${String(++made).padStart(5, "0")}`;

function Page({
  body,
  onStep = () => {},
  cardContent = content,
}: {
  body: string;
  onStep?: (d: string) => void;
  cardContent?: CardContent;
}) {
  const [page, setPage] = useState(() => blocks(body));
  setExternal = setPage;
  saved = page;
  return (
    <NotebookEditorSurface
      ref={surface}
      blocks={page}
      content={cardContent}
      blobUrls={{ ["a".repeat(64)]: "blob:rings" }}
      editable
      draggingPageId={null}
      onChange={(next, immediate, label) => {
        steps.push({ label, immediate });
        setPage(next);
      }}
      newId={newId}
      onPasteImage={onPasteImage}
      onFormatChange={() => {}}
      onNavigatePage={() => {}}
      onOpenLightbox={() => {}}
      onEndDragPage={() => {}}
      onStep={onStep}
    />
  );
}

const editor = () => screen.getByRole("textbox", { name: "Page text" });
const body = () => show(saved);

function open(text: string, onStep?: (d: string) => void) {
  steps = [];
  render(<Page body={text} onStep={onStep} />);
  editor().focus();
}

function textIn(line: number): Text {
  const el = editor().querySelector(`[data-line="${line}"]`)!;
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  return (walker.nextNode() as Text | null) ?? (el as unknown as Text);
}

/** Selects from one offset to another, counted inside each line's first text node. */
function select(fromLine: number, from: number, toLine = fromLine, to = from) {
  document.getSelection()!.setBaseAndExtent(textIn(fromLine), from, textIn(toLine), to);
}

/** What the browser sends before it would change the page. */
function input(inputType: string, data: string | null = null) {
  const event = new InputEvent("beforeinput", { inputType, data, bubbles: true, cancelable: true });
  act(() => {
    editor().dispatchEvent(event);
  });
  return event;
}

function caretAt() {
  const sel = document.getSelection()!;
  return {
    text: sel.anchorNode?.textContent,
    offset: sel.anchorOffset,
    collapsed: sel.isCollapsed,
  };
}

test("the page is one editable element, so typing replaces a selection that crosses lines", () => {
  open("First\n\nSecond\n\n- item");
  expect(editor().querySelectorAll("[contenteditable]")).toHaveLength(0);
  expect(editor().isContentEditable || editor().getAttribute("contenteditable")).toBeTruthy();

  select(0, 2, 2, 2);
  const event = input("insertText", "X");
  expect(event.defaultPrevented).toBe(true);
  expect(body()).toBe("FiXem");
  expect(caretAt()).toEqual({ text: "FiXem", offset: 3, collapsed: true });
});

test("Backspace deletes a character, joins lines at a line start, and deletes a selection", () => {
  open("One\n\nTwo");
  select(1, 3);
  input("deleteContentBackward");
  expect(body()).toBe("One\n\nTw");

  select(1, 0);
  input("deleteContentBackward");
  expect(body()).toBe("OneTw");
  expect(caretAt()).toEqual({ text: "OneTw", offset: 3, collapsed: true });

  select(0, 1, 0, 4);
  input("deleteContentBackward");
  expect(body()).toBe("Ow");
});

test("Enter splits the line at the caret and leaves the caret on the new line", () => {
  open("HelloWorld");
  select(0, 5);
  fireEvent.keyDown(editor(), { key: "Enter" });
  expect(body()).toBe("Hello\n\nWorld");
  expect(caretAt()).toEqual({ text: "World", offset: 0, collapsed: true });
});

test("bold switched on at a caret applies to the next typed text, and to a selection across lines", () => {
  open("Hello\n\nWorld");
  select(0, 5);
  fireEvent.keyDown(editor(), { key: "b", ctrlKey: true });
  input("insertText", "!");
  input("insertText", "?");
  expect(body()).toBe("Hello**!?**\n\nWorld");

  select(0, 0, 1, 5);
  fireEvent.keyDown(editor(), { key: "b", ctrlKey: true });
  expect(body()).toBe("**Hello!?**\n\n**World**");
});

test("the first Backspace selects a divider and the second removes it", () => {
  open("One\n\n---\n\nTwo");
  select(2, 0);
  input("deleteContentBackward");
  expect(editor().querySelector("[data-atom]")?.getAttribute("data-selected")).toBe("true");
  expect(body()).toBe("One\n\n---\n\nTwo");

  input("deleteContentBackward");
  expect(body()).toBe("One\n\nTwo");
  expect(caretAt()).toEqual({ text: "Two", offset: 0, collapsed: true });
});

test("copy and cut put plain text and a name for the copy on the clipboard, never HTML", () => {
  open("# Title\n\nSome **bold** text");
  select(0, 2, 1, 4);
  const copied = new Map<string, string>();
  const clipboardData = { setData: (type: string, value: string) => copied.set(type, value) };
  fireEvent.copy(editor(), { clipboardData });
  expect([...copied.keys()]).toEqual(["text/plain", NOTEBOOK_COPY_MIME]);
  expect(copied.get("text/plain")).toBe("tle\nSome");
  expect(body()).toBe("# Title\n\nSome **bold** text");

  fireEvent.cut(editor(), { clipboardData });
  expect(body()).toBe("# Ti **bold** text");
});

/** A clipboard that keeps what copy and cut put on it, as the system clipboard does. */
function clipboard() {
  const data = new Map<string, string>();
  return {
    data,
    clipboardData: {
      items: [],
      files: [],
      setData: (type: string, value: string) => data.set(type, value),
      getData: (type: string) => data.get(type) ?? "",
    },
  };
}

test("lines cut in the notebook paste back with their formatting, link and image", () => {
  open(
    "Top\n\nSome **bold** [site](https://example.com)\n\n![Rings](canvas-image:img00001)\n\nEnd",
  );
  const { clipboardData } = clipboard();
  // The selection ends before "End", so the image is inside it.
  select(1, 0, 3, 0);
  fireEvent.cut(editor(), { clipboardData });
  // The line the selection started in stays, empty.
  expect(saved.map((block) => block.kind)).toEqual(["paragraph", "paragraph", "paragraph"]);
  expect(editor().textContent).toBe("TopEnd");

  select(1, 0);
  fireEvent.paste(editor(), { clipboardData });
  expect(show(saved.slice(1, 3))).toBe(
    "Some **bold** [site](https://example.com)\n\n![Rings](canvas-image:img00001)",
  );
  expect(editor().querySelector("strong")?.textContent).toBe("bold");
  expect(editor().querySelector("figure")).toBeTruthy();
  // Pasted lines are new blocks: no two share an ID.
  expect(new Set(saved.map((block) => block.id)).size).toBe(saved.length);
});

test("text that another program put on the clipboard pastes as plain text", () => {
  open("Some **bold** text\n\nEnd");
  const { data, clipboardData } = clipboard();
  document.getSelection()!.selectAllChildren(editor().querySelector('[data-line="0"]')!);
  fireEvent.copy(editor(), { clipboardData });
  // Something else is copied afterwards: the name of the notebook's copy is gone.
  data.clear();
  data.set("text/plain", "Some bold text");
  select(1, 3);
  fireEvent.paste(editor(), { clipboardData });
  expect(body()).toBe("Some **bold** text\n\nEndSome bold text");
});

test("part of a code block copies as text, so pasting it does not start a code block", () => {
  open("```\nlet a = 1\n```\n\nSee ");
  const { data, clipboardData } = clipboard();
  select(0, 0, 0, 5);
  fireEvent.copy(editor(), { clipboardData });
  expect([...data.keys()]).toEqual(["text/plain"]);
  select(1, 4);
  fireEvent.paste(editor(), { clipboardData });
  expect(body()).toBe("```\nlet a = 1\n```\n\nSee let a");
});

test("the caret stays in its line when someone else adds lines above it", () => {
  open("One\n\nTwo");
  select(1, 2);
  input("insertText", "!");
  expect(body()).toBe("One\n\nTw!o");

  // Card Chat puts two lines at the top of the page.
  act(() => setExternal([...blocks("New\n\nNewer", "ext"), ...saved]));
  expect(show(saved)).toBe("New\n\nNewer\n\nOne\n\nTw!o");
  input("insertText", "?");
  expect(body()).toBe("New\n\nNewer\n\nOne\n\nTw!?o");
});

test("each kind of edit says how it is saved", () => {
  open("Text");
  select(0, 4);
  input("insertText", "s");
  expect(steps.at(-1)).toEqual({ label: "Edit page", immediate: false });
  fireEvent.keyDown(editor(), { key: "Enter" });
  expect(steps.at(-1)).toEqual({ label: "Edit page", immediate: true });
  select(0, 0, 0, 4);
  fireEvent.keyDown(editor(), { key: "b", ctrlKey: true });
  expect(steps.at(-1)).toEqual({ label: "Format bold", immediate: true });
});

test("pasted text becomes plain lines, and formatting from the clipboard's HTML is ignored", () => {
  open("Start");
  select(0, 5);
  const html =
    '<p>, <b>here</b></p><ul><li>one</li></ul><figure data-nb-image="img00001"></figure>';
  const getData = (type: string) => (type === "text/html" ? html : ", here\n- one\n# two");
  fireEvent.paste(editor(), { clipboardData: { getData, items: [] } });
  expect(saved.map((block) => block.kind)).toEqual(["paragraph", "paragraph", "paragraph"]);
  expect(editor().textContent).toBe("Start, here- one# two");
  expect(editor().querySelector("strong, ul, h1, img")).toBeNull();

  // HTML with no text beside it pastes nothing.
  fireEvent.paste(editor(), {
    clipboardData: { getData: (type: string) => (type === "text/html" ? html : ""), items: [] },
  });
  expect(editor().textContent).toBe("Start, here- one# two");
});

test("undo from the browser's menu goes to the notebook's history, not the browser's", () => {
  const onStep = vi.fn();
  open("Text", onStep);
  select(0, 4);
  expect(input("historyUndo").defaultPrevented).toBe(true);
  expect(onStep).toHaveBeenCalledWith("undo");
  // Formatting the browser would apply by itself, such as underline, is refused.
  expect(input("formatUnderline").defaultPrevented).toBe(true);
  expect(body()).toBe("Text");
});

test("text composed with an input method is added once when composition ends", () => {
  open("ab");
  select(0, 1);
  fireEvent.compositionStart(editor());
  // The browser draws the text being composed straight into the page.
  textIn(0).data = "aにb";
  expect(input("insertCompositionText", "に").defaultPrevented).toBe(false);
  expect(body()).toBe("ab");
  fireEvent.compositionEnd(editor(), { data: "に" });
  expect(body()).toBe("aにb");
  expect(editor().textContent).toBe("aにb");
  expect(caretAt()).toEqual({ text: "aにb", offset: 2, collapsed: true });
});

test("a save that lands while text is being composed leaves the composed text alone", () => {
  const view = render(<Page body="ab" />);
  editor().focus();
  select(0, 1);
  fireEvent.compositionStart(editor());
  textIn(0).data = "aにb";
  // The saved card content comes back as a new object while the input method is open.
  view.rerender(<Page body="ab" cardContent={{ ...content }} />);
  expect(editor().textContent).toBe("aにb");
  fireEvent.compositionEnd(editor(), { data: "に" });
  expect(body()).toBe("aにb");
  expect(editor().textContent).toBe("aにb");
});

test("text pasted over a selection that starts in a code block stays plain", () => {
  open("```\ncode\n```\n\nAfter");
  select(0, 2, 1, 2);
  const clipboardData = {
    files: [],
    items: [],
    types: ["text/html", "text/plain"],
    getData: (type: string) => (type === "text/html" ? "<p><b>X</b></p>" : "X"),
  };
  fireEvent.paste(editor(), { clipboardData });
  expect(body()).toBe("```\ncoX\n```\n\nter");
});

test("typing a slash opens the block menu and Enter applies the chosen block", () => {
  open("Notes");
  select(0, 5);
  input("insertText", " ");
  input("insertText", "/");
  input("insertText", "q");
  expect(screen.getByRole("option", { name: /quote/i })).toBeTruthy();
  fireEvent.keyDown(editor(), { key: "Enter" });
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(body()).toBe("> Notes ");
});

test("a Markdown shortcut typed at the start of a line changes the line", () => {
  open("Title");
  select(0, 0);
  input("insertText", "#");
  input("insertText", " ");
  expect(body()).toBe("# Title");
});

test("every block has its own ID, and a page nobody wrote on starts with one empty line", () => {
  open("");
  expect(saved).toEqual([]);
  expect(editor().querySelectorAll("[data-line]")).toHaveLength(1);
  input("insertText", "a");
  fireEvent.keyDown(editor(), { key: "Enter" });
  input("insertText", "b");
  expect(body()).toBe("a\n\nb");
  expect(new Set(saved.map((block) => block.id)).size).toBe(2);

  // The first block keeps its ID while its text changes.
  const first = saved[0]!.id;
  select(0, 1);
  input("insertText", "!");
  expect(saved[0]).toEqual({
    id: first,
    kind: "paragraph",
    inlines: [{ type: "text", text: "a!" }],
  });
});

const kinds = () => saved.map((block) => block.kind);

test("the slash menu follows the arrow keys, and pressing an option applies its block", () => {
  open("Notes");
  select(0, 5);
  input("insertText", " ");
  input("insertText", "/");
  const list = screen.getByRole("listbox", { name: "Insert block" });
  expect(within(list).getAllByRole("option")).toHaveLength(8);
  const option = (name: RegExp) => screen.getByRole("option", { name });
  // Focus stays in the text, which points at the highlighted option.
  expect(document.activeElement).toBe(editor());
  expect(editor().getAttribute("aria-activedescendant")).toBe(option(/heading 1/i).id);
  expect(option(/heading 1/i).getAttribute("aria-selected")).toBe("true");

  fireEvent.keyDown(editor(), { key: "ArrowDown" });
  expect(editor().getAttribute("aria-activedescendant")).toBe(option(/heading 2/i).id);
  fireEvent.keyDown(editor(), { key: "ArrowUp" });
  fireEvent.keyDown(editor(), { key: "ArrowUp" });
  expect(option(/divider/i).getAttribute("aria-selected")).toBe("true");

  fireEvent.click(option(/code block/i));
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(editor().hasAttribute("aria-activedescendant")).toBe(false);
  expect(kinds()).toEqual(["code"]);
});

test("Escape closes the slash menu and nothing else, and unknown text shows no options", () => {
  open("");
  select(0, 0);
  input("insertText", "/");
  input("insertText", "z");
  input("insertText", "z");
  expect(screen.getByRole("listbox").textContent).toBe("No matching blocks");
  const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  const outside = vi.fn();
  document.addEventListener("keydown", outside);
  act(() => {
    editor().dispatchEvent(escape);
  });
  document.removeEventListener("keydown", outside);
  expect(escape.defaultPrevented).toBe(true);
  expect(outside).not.toHaveBeenCalled();
  expect(screen.queryByRole("listbox")).toBeNull();
  expect(body()).toBe("/zz");
});

function selectionMoved() {
  act(() => {
    document.dispatchEvent(new Event("selectionchange"));
  });
}

test("selected text gets no floating buttons", () => {
  open("Hello World");
  select(0, 0, 0, 5);
  selectionMoved();
  expect(screen.queryByRole("toolbar")).toBeNull();
});

test("the link form sets, shows and removes the link on the selected text", () => {
  open("Hello World");
  select(0, 0, 0, 5);
  fireEvent.keyDown(editor(), { key: "k", ctrlKey: true });
  const field = () => screen.getByRole("textbox", { name: "Link URL" }) as HTMLInputElement;
  fireEvent.change(field(), { target: { value: "https://example.com" } });
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  expect(body()).toBe("[Hello](https://example.com) World");
  expect(screen.queryByRole("textbox", { name: "Link URL" })).toBeNull();

  select(0, 2);
  fireEvent.keyDown(editor(), { key: "k", ctrlKey: true });
  expect(field().value).toBe("https://example.com");
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  expect(body()).toBe("Hello World");
});

test("an agent finds the page text by name and edits it as its own change", async () => {
  const agent = createAgent();
  open("Hello");
  select(0, 5);
  const entry = agent.snapshot().find((item) => item.component === "notebook-editor");
  expect(entry?.label).toBe("Page text");
  const typed = await agent.act({
    steps: [{ ref: "Page text", action: "type", args: [" there"] }],
  });
  expect(typed.ok).toBe(true);
  expect(body()).toBe("Hello there");
  expect(steps.at(-1)).toEqual({ label: "Edit page", immediate: false });
});

test("a paste is text or a picture, never both", async () => {
  open("Start");
  select(0, 5);
  onPasteImage.mockClear();
  const file = new File([new Uint8Array([1, 2, 3])], "shot.png", { type: "image/png" });
  const items = [{ kind: "file", type: "image/png", getAsFile: () => file }];

  // Cells copied from a spreadsheet come with a picture of them; the text wins.
  fireEvent.paste(editor(), {
    clipboardData: {
      items,
      files: [],
      getData: (type: string) => (type === "text/plain" ? "!" : ""),
    },
  });
  expect(body()).toBe("Start!");
  await Promise.resolve();
  expect(onPasteImage).not.toHaveBeenCalled();

  fireEvent.paste(editor(), { clipboardData: { items, files: [], getData: () => "" } });
  await vi.waitFor(() => expect(onPasteImage).toHaveBeenCalledTimes(1));
  expect(body()).toBe("Start!");
});

test("the link form takes focus, and Escape gives the selection back to the text", async () => {
  open("Hello World");
  select(0, 0, 0, 5);
  fireEvent.keyDown(editor(), { key: "k", ctrlKey: true });
  const field = () => screen.queryByRole("textbox", { name: "Link URL" });
  await vi.waitFor(() => expect(document.activeElement).toBe(field()));
  fireEvent.keyDown(field()!, { key: "Escape" });
  await vi.waitFor(() => expect(field()).toBeNull());
  expect(document.activeElement).toBe(editor());
  expect(document.getSelection()!.toString()).toBe("Hello");
  expect(body()).toBe("Hello World");
});

test("a selected image gets buttons that float it, and nothing else", () => {
  open("Before\n\n![Rings](canvas-image:img00001)\n\nAfter");
  const figure = () => editor().querySelector("figure")!;
  expect(screen.queryByRole("toolbar", { name: "Image layout" })).toBeNull();
  fireEvent.mouseDown(figure());
  const bar = () => screen.getByRole("toolbar", { name: "Image layout" });
  const button = (name: string) => within(bar()).getByRole("button", { name });
  expect(within(bar()).getAllByRole("button")).toHaveLength(3);
  expect(button("Place on own row").getAttribute("aria-pressed")).toBe("true");

  fireEvent.click(button("Float left"));
  expect(saved[1]).toMatchObject({ kind: "image", float: "left" });
  expect(figure().dataset.float).toBe("left");
  fireEvent.click(button("Float right"));
  expect(figure().dataset.float).toBe("right");
  fireEvent.click(button("Place on own row"));
  expect(saved[1]).toEqual({
    id: saved[1]!.id,
    kind: "image",
    imageId: "img00001",
    caption: "Rings",
  });
  expect(steps.map((step) => step.label)).toEqual(["Move image", "Move image", "Move image"]);
  // The image stays selected through all of it, so the buttons stay.
  expect(bar()).toBeTruthy();
  // The only buttons on the image itself remove it. There is none to open it larger.
  expect(within(figure()).getAllByRole("button")).toHaveLength(1);
  expect(within(figure()).getByRole("button", { name: "Remove image" })).toBeTruthy();
});

test("the corner of an image sizes it from the keyboard", () => {
  open("Before\n\n![Rings](canvas-image:img00001)\n\nAfter");
  const figure = () => editor().querySelector("figure")!;
  const grip = () => within(figure()).getByRole("slider", { name: "Image width" });
  expect(grip().getAttribute("aria-valuetext")).toBe("Own size");
  act(() => grip().focus());

  // Nothing has a size in this test page, so an image with no set width counts as full width.
  fireEvent.keyDown(grip(), { key: "ArrowLeft" });
  expect(saved[1]).toMatchObject({ width: 90 });
  expect(figure().style.width).toBe("90%");
  expect(grip().getAttribute("aria-valuenow")).toBe("90");
  expect(document.activeElement).toBe(grip());
  fireEvent.keyDown(grip(), { key: "ArrowRight" });
  expect(saved[1]).toMatchObject({ width: 100 });
  fireEvent.keyDown(grip(), { key: "ArrowRight" });
  fireEvent.keyDown(grip(), { key: "Home" });
  expect(saved[1]).toMatchObject({ width: 20 });
  fireEvent.keyDown(grip(), { key: "End" });
  expect(saved[1]).toMatchObject({ width: 100 });

  // Delete gives the image back its own size, and so does a double click.
  fireEvent.keyDown(grip(), { key: "Delete" });
  expect(saved[1]).not.toHaveProperty("width");
  fireEvent.keyDown(grip(), { key: "Home" });
  fireEvent.doubleClick(grip());
  expect(saved[1]).not.toHaveProperty("width");
  expect(steps.every((step) => step.label === "Resize image")).toBe(true);
  expect(steps).toHaveLength(7);
});

test("a picture drawn narrower than the narrowest width cannot be made narrower", () => {
  open("Before\n\n![Dot](canvas-image:img00001)");
  const figure = editor().querySelector("figure")!;
  const box = (width: number) => ({ width, left: 0, right: width }) as DOMRect;
  vi.spyOn(editor(), "getBoundingClientRect").mockReturnValue(box(700));
  vi.spyOn(figure, "getBoundingClientRect").mockReturnValue(box(60));
  const grip = within(figure).getByRole("slider", { name: "Image width" });

  fireEvent.keyDown(grip, { key: "ArrowLeft" });
  expect(saved[1]).not.toHaveProperty("width");
  fireEvent.keyDown(grip, { key: "ArrowRight" });
  expect(saved[1]).toMatchObject({ width: 20 });
});

test("closing the image buttons from one of them puts focus back in the text", () => {
  open("Before\n\n![Rings](canvas-image:img00001)\n\nAfter");
  fireEvent.mouseDown(editor().querySelector("figure")!);
  const float = within(screen.getByRole("toolbar", { name: "Image layout" })).getByRole("button", {
    name: "Float left",
  });
  act(() => float.focus());
  expect(document.activeElement).toBe(float);
  // The card's Escape key asks the editor to close its topmost menu.
  let closed = false;
  act(() => {
    closed = surface.current!.closePopovers();
  });
  expect(closed).toBe(true);
  expect(screen.queryByRole("toolbar", { name: "Image layout" })).toBeNull();
  expect(document.activeElement).toBe(editor());
  expect(surface.current!.closePopovers()).toBe(false);
});
