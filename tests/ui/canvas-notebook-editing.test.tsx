import { act, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, test, vi } from "vite-plus/test";
import type { CardContent } from "../../apps/desktop/src/plugins/canvas/contract.ts";
import type { Block } from "../../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import { NotebookEditorSurface } from "../../apps/desktop/src/plugins/canvas/cards/notebook/editor/surface.tsx";
import { blocks, show } from "../notebook-fixture.ts";

const content: CardContent = {
  saturn01: { type: "page", order: "V", title: "Saturn Flyby" },
  img00001: { type: "image", blobId: "a".repeat(64), mime: "image/png", w: 4, h: 4 },
};

let saved: Block[];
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
  saved = page;
  return (
    <NotebookEditorSurface
      blocks={page}
      content={cardContent}
      blobUrls={{}}
      editable
      draggingPageId={null}
      onChange={setPage}
      newId={newId}
      onPasteImage={async () => false}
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

test("copy and cut put the selected lines on the clipboard as plain text only", () => {
  open("# Title\n\nSome **bold** text");
  select(0, 2, 1, 4);
  const copied = new Map<string, string>();
  const clipboardData = { setData: (type: string, value: string) => copied.set(type, value) };
  fireEvent.copy(editor(), { clipboardData });
  expect([...copied]).toEqual([["text/plain", "tle\nSome"]]);
  expect(body()).toBe("# Title\n\nSome **bold** text");

  fireEvent.cut(editor(), { clipboardData });
  expect(body()).toBe("# Ti **bold** text");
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
