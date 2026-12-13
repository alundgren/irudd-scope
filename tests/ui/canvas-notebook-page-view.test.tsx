import { act, render, screen } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { expect, test, vi } from "vite-plus/test";
import type { CanvasOp, CardContent } from "../../apps/desktop/src/plugins/canvas/contract.ts";
import type { PageRecord } from "../../apps/desktop/src/plugins/canvas/cards/notebook/contract.ts";
import { NotebookPageView } from "../../apps/desktop/src/plugins/canvas/cards/notebook/page-view.tsx";
import { pageBlockRecords } from "../notebook-fixture.ts";

const page: PageRecord = { type: "page", order: "V", title: "Voyager" };

let flush = () => {};
let whileDrawing: (() => void) | null = null;
const writes: CanvasOp[][] = [];

function Harness({ content }: { content: CardContent }) {
  // Runs while new content is drawn, before the page view has compared it with its save.
  useLayoutEffect(() => {
    whileDrawing?.();
  }, [content]);
  return (
    <NotebookPageView
      tabId="00000000-0000-4000-8000-000000000001"
      cardId="card0001"
      pageId="root0001"
      page={page}
      content={content}
      history={undefined}
      blobs={{ urls: {}, register: () => "" }}
      editable
      active
      sidebarHidden
      onToggleSidebar={() => {}}
      onBackToTree={() => {}}
      onSelectPage={() => {}}
      onOpenLightbox={() => {}}
      write={(_label, ops) => {
        writes.push(ops);
      }}
      step={vi.fn()}
      newId={() => "new00001"}
      onFlush={(next) => {
        flush = next;
        return () => {};
      }}
      onRegisterClosePopovers={() => () => {}}
    />
  );
}

test("typing saved while older content is being drawn stays on the page", () => {
  const content: CardContent = { root0001: page, ...pageBlockRecords("root0001", "Hello") };
  const view = render(<Harness content={content} />);
  const editor = screen.getByRole("textbox", { name: "Page text" });
  editor.focus();
  const text = editor.querySelector("[data-line]")!.firstChild!;
  document.getSelection()!.setBaseAndExtent(text, 5, text, 5);
  act(() => {
    editor.dispatchEvent(
      new InputEvent("beforeinput", {
        inputType: "insertText",
        data: "!",
        bubbles: true,
        cancelable: true,
      }),
    );
  });
  expect(editor.textContent).toBe("Hello!");
  expect(writes).toHaveLength(0);

  // The same records arrive again, as after a reload, and the typing is saved before the
  // page view has looked at them.
  whileDrawing = () => flush();
  view.rerender(<Harness content={{ ...content }} />);
  whileDrawing = null;

  expect(writes).toHaveLength(1);
  expect(editor.textContent).toBe("Hello!");
});
