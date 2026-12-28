import { expect, test } from "vite-plus/test";
import { rm } from "node:fs/promises";
import { desktopFixture } from "./desktop-fixture.ts";
import { board, cardContent, newCanvas, openCard, pane, records } from "./canvas-fixture.ts";
import { chatSeen, chatTurn, scriptChat, type ChatStep } from "./canvas-prototype-fixture.ts";
import { pageBlocks } from "../apps/desktop/src/plugins/canvas/cards/notebook/blocks.ts";
import { show } from "./notebook-fixture.ts";

// Valid 1x1 red PNG (68 bytes).
const PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const turns: Record<string, ChatStep[]> = {
  "add a mission summary subpage": [
    { call: "read_notebook" },
    {
      call: "edit_notebook",
      input: {
        changes: [
          {
            action: "add_page",
            ref: "summary",
            title: "Agent Summary",
            blocks: [
              { kind: "h1", text: "Takeaways" },
              { kind: "paragraph", text: "Summarized by Card Chat." },
            ],
          },
        ],
      },
    },
    { say: "Added Agent Summary to the notebook." },
  ],
};

test("notebook card supports tree skimming, always-editable page with clipboard PNG paste, drag-to-link, spatial search, persistence, and Card Chat", async () => {
  const fixture = await desktopFixture({ env: { SCOPE_TEST_SCRIPTED_CHAT: "1" } });
  const app = await fixture.launch();
  try {
    const page = await app.firstWindow();
    const tabId = await newCanvas(page, "Voyager Notebook");

    // Enable Card Chat through Settings so SettingsContext updates live.
    await page.keyboard.press("ControlOrMeta+,");
    await page.getByLabel("Search settings").waitFor();
    await page.getByLabel("Search settings").fill("card chat");
    const toggle = page.getByRole("switch", { name: "Card chat", exact: true });
    await toggle.focus();
    await page.keyboard.press("Space");
    await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
    await page.keyboard.press("Escape");
    await page.getByLabel("Search settings").waitFor({ state: "detached" });

    // Add a Notebook card via the board toolbar's Add card menu.
    const boardToolbar = pane(page).getByRole("toolbar", { name: "Board" });
    await boardToolbar.getByRole("button", { name: /add card/i }).click();
    await page.getByRole("menuitem", { name: "Notebook", exact: true }).click();

    await expect.poll(async () => Object.keys(await board(page, tabId)).length).toBe(1);
    const [cardId] = Object.keys(await board(page, tabId));
    const cardTitle = (await board(page, tabId))[cardId!]!.title;

    // Open the Notebook card.
    await openCard(page, cardTitle);

    // Empty state offers Create first page; clicking opens the always-editable page view.
    await pane(page)
      .getByRole("button", { name: /create first page/i })
      .click();
    const titleInput = pane(page).getByLabel("Page title", { exact: true });
    await titleInput.waitFor();

    // Open page view hides the bottom-right CanvasDock and shifts ChatLatch below the 40 px header.
    expect(await pane(page).locator(".canvas-dock").count()).toBe(0);
    const latchTop = await pane(page)
      .locator(".canvas-chat-latch")
      .evaluate((el) => getComputedStyle(el).top);
    expect(latchTop).toBe("50px");

    // Rename root page and type body prose.
    await titleInput.fill("Voyager Program");
    await titleInput.press("Enter");

    const firstParagraph = pane(page).locator('[data-slot="notebook-editor-content"]').first();
    await firstParagraph.click();
    await page.keyboard.type("Twin spacecraft exploring the outer planets.");

    // Paste a real PNG image directly inline at the caret via ClipboardEvent.
    await page.evaluate(
      ({ base64 }) => {
        const bin = atob(base64);
        const bytes = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        const file = new File([bytes], "voyager.png", { type: "image/png" });
        const dt = new DataTransfer();
        dt.items.add(file);
        const target = document.querySelector<HTMLElement>(
          '[role="tabpanel"]:not([hidden]) [data-slot="notebook-editor-content"]',
        )!;
        target.focus();
        target.dispatchEvent(
          new ClipboardEvent("paste", {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          }),
        );
      },
      { base64: PNG_BASE64 },
    );

    // Wait for the inline pasted image to render from SQLite blob storage.
    const pastedImg = pane(page).locator(".nb-editor-img").first();
    await pastedImg.waitFor();
    await expect
      .poll(() => pastedImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0))
      .toBe(true);

    // Add a subpage via + Subpage in the putty Pages sidebar.
    await pane(page).getByRole("button", { name: "Subpage", exact: true }).click();
    await titleInput.fill("Saturn Flyby");
    await titleInput.press("Enter");
    await pane(page).locator('[data-slot="notebook-editor-content"]').first().click();
    await page.keyboard.type("Ring spokes and Titan nitrogen haze.");

    // Switch back to Voyager Program in sidebar, then drag Saturn Flyby onto the document to insert a live link chip.
    await pane(page)
      .getByLabel("Notebook pages", { exact: true })
      .getByRole("button", { name: "Voyager Program" })
      .click();
    await expect.poll(() => titleInput.inputValue()).toBe("Voyager Program");

    const saturnId = await page.evaluate(
      async ({ tabId, cardId }) => {
        const snap = await window.scope.canvasRead(tabId);
        const entries = Object.entries(snap!.cards[cardId!]!.content);
        return entries.find(([, r]) => r.type === "page" && r.title === "Saturn Flyby")![0];
      },
      { tabId, cardId: cardId! },
    );

    // Real pointer drag from the sidebar page row onto the document sheet drops a live link chip.
    const saturnRow = pane(page)
      .getByLabel("Notebook pages", { exact: true })
      .getByRole("button", { name: "Saturn Flyby" });
    const targetPara = pane(page).locator('[data-slot="notebook-editor-content"]').first();
    await saturnRow.dragTo(targetPara);

    const chip = pane(page).locator(`[data-page-link="${saturnId}"]`).first();
    await chip.waitFor();
    expect(await chip.textContent()).toBe("Saturn Flyby");

    // A double click on the pasted image opens it larger, and Escape closes that without leaving
    // the page. The test picture is one pixel, too small to aim at, so the event is sent to it.
    await pane(page).locator(".nb-editor-img").first().dispatchEvent("dblclick");
    await page.getByRole("dialog").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog").waitFor({ state: "detached" });
    expect(await titleInput.inputValue()).toBe("Voyager Program");

    // Click the chip -> navigates to Saturn Flyby; rename it -> chip updates dynamically.
    await chip.click();
    await expect.poll(() => titleInput.inputValue()).toBe("Saturn Flyby");
    await titleInput.fill("Saturn & Rings");
    await titleInput.blur();

    await pane(page)
      .getByLabel("Notebook pages", { exact: true })
      .getByRole("button", { name: "Voyager Program" })
      .click();
    await expect.poll(() => chip.textContent()).toBe("Saturn & Rings");

    // Return to Tree view via Escape; bottom-right CanvasDock returns.
    await page.keyboard.press("Escape");
    await pane(page).locator(".nb-tree-host").waitFor();
    await pane(page).getByRole("toolbar", { name: "Card" }).waitFor();

    // Search across the notebook in Tree view.
    const searchInput = pane(page).getByLabel("Search notebook pages", { exact: true });
    await searchInput.fill("nitrogen haze");
    await expect
      .poll(() => pane(page).locator(`[data-page-id="${saturnId}"]`).getAttribute("data-match"))
      .toBe("true");

    // Clear search via Escape, then return to Board via Escape and verify SVG NotebookPicture renders.
    await page.keyboard.press("Escape");
    await expect.poll(() => searchInput.inputValue()).toBe("");
    await page.keyboard.press("Escape");
    await pane(page).locator("svg.notebook-picture").waitFor();

    // Reopen Notebook card and exercise Card Chat read_notebook + edit_notebook + Undo turn.
    await openCard(page, cardTitle);
    await scriptChat(app, turns);
    const chatPage = await expect
      .poll(() => app.windows().find((win) => win.url() === "scope://app/chat.html"), {
        timeout: 10_000,
      })
      .toBeTruthy()
      .then(() => app.windows().find((win) => win.url() === "scope://app/chat.html")!);

    const turn = await chatTurn(chatPage, "add a mission summary subpage");
    expect(await turn.getAttribute("data-state")).toBe("done");
    await chatPage
      .locator(".chat-message-agent")
      .filter({ hasText: "Added Agent Summary" })
      .waitFor();

    const seen = await chatSeen(app);
    expect(seen.tools).toEqual(expect.arrayContaining(["read_notebook", "edit_notebook"]));

    await expect
      .poll(async () => {
        const content = await cardContent(page, tabId, cardId!);
        const summary = records(content, "page").find(([, r]) => r.title === "Agent Summary");
        return summary ? show(pageBlocks(content, summary[0])) : null;
      })
      .toBe("# Takeaways\n\nSummarized by Card Chat.");
    const blocksWithSummary = records(await cardContent(page, tabId, cardId!), "block").length;

    // Undo turn removes the agent-added page cleanly.
    await turn.getByRole("button", { name: "Undo turn" }).click();
    await expect
      .poll(async () => {
        const content = await cardContent(page, tabId, cardId!);
        return Object.values(content).some((r) => r.type === "page" && r.title === "Agent Summary");
      })
      .toBe(false);
    // The page's two blocks went with it.
    expect(records(await cardContent(page, tabId, cardId!), "block")).toHaveLength(
      blocksWithSummary - 2,
    );
  } finally {
    await app.close().catch(() => {});
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 90_000);

test("notebook page text is edited across lines with a real keyboard", async () => {
  const fixture = await desktopFixture();
  const app = await fixture.launch();
  try {
    const page = await app.firstWindow();
    const tabId = await newCanvas(page, "Keyboard Notebook");
    const boardToolbar = pane(page).getByRole("toolbar", { name: "Board" });
    await boardToolbar.getByRole("button", { name: /add card/i }).click();
    await page.getByRole("menuitem", { name: "Notebook", exact: true }).click();
    await expect.poll(async () => Object.keys(await board(page, tabId)).length).toBe(1);
    const [cardId] = Object.keys(await board(page, tabId));
    await openCard(page, (await board(page, tabId))[cardId!]!.title);
    await pane(page)
      .getByRole("button", { name: /create first page/i })
      .click();
    const titleInput = pane(page).getByLabel("Page title", { exact: true });
    await titleInput.fill("Keys");
    await titleInput.press("Enter");

    const editor = pane(page).getByRole("textbox", { name: "Page text", exact: true });
    const saved = async () => {
      const content = await cardContent(page, tabId, cardId!);
      const [pageId] = records(content, "page")[0]!;
      return show(pageBlocks(content, pageId));
    };
    const shown = () =>
      editor.evaluate((el) =>
        Array.from(el.querySelectorAll("[data-line]"), (line) => line.textContent).join("|"),
      );

    // The title's Enter put the caret in the page, which is one editable element.
    await page.keyboard.type("Alpha");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Beta");
    await expect.poll(saved).toBe("Alpha\n\nBeta");
    expect(await editor.locator("[contenteditable]").count()).toBe(0);

    // Select everything across both lines and make it bold.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+b");
    await expect.poll(saved).toBe("**Alpha**\n\n**Beta**");

    // Typing after bold text stays bold until bold is switched off at the caret.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("!");
    await page.keyboard.press("ControlOrMeta+b");
    await page.keyboard.type("?");
    await expect.poll(saved).toBe("**Alpha**\n\n**Beta!**?");

    // One Backspace removes a whole emoji, not half of it.
    await page.keyboard.insertText("👍");
    await expect.poll(saved).toBe("**Alpha**\n\n**Beta!**?👍");
    await page.keyboard.press("Backspace");
    await expect.poll(saved).toBe("**Alpha**\n\n**Beta!**?");

    // Backspace at the start of a line joins it to the line above.
    await page.keyboard.press("Backspace");
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Backspace");
    await expect.poll(saved).toBe("**AlphaBeta!**");
    expect(await shown()).toBe("AlphaBeta!");

    // The slash menu turns a new line into a heading.
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/h1");
    await pane(page).getByRole("option", { name: "Heading 1" }).waitFor();
    await page.keyboard.press("Enter");
    await page.keyboard.type("Head");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head");

    // "- " starts a list, Enter continues it, and Enter on an empty item leaves it.
    await page.keyboard.press("Enter");
    await page.keyboard.type("- one");
    await page.keyboard.press("Enter");
    await page.keyboard.type("two");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head\n\n- one\n- two");

    // "---" makes a divider. Backspace selects it first and removes it second.
    await page.keyboard.type("---");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head\n\n- one\n- two\n\n---");
    await page.keyboard.press("Backspace");
    await editor.locator('[data-atom][data-selected="true"]').waitFor();
    await page.keyboard.press("Backspace");
    await page.keyboard.type("!");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head\n\n- one\n- two!");
    expect(await shown()).toBe("AlphaBeta!|Head|one|two!");

    // Undo steps back through the notebook's own history.
    await page.keyboard.press("ControlOrMeta+z");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head\n\n- one\n- two");
    await expect.poll(shown).toBe("AlphaBeta!|Head|one|two");

    // A selection made with Shift and the arrow keys crosses the line break; typing replaces it.
    for (let i = 0; i < 4; i++) await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.type("X big word");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head\n\n- oneX big word");

    // Deleting a word removes what the browser says a word is.
    await page.keyboard.press(
      process.platform === "darwin" ? "Alt+Backspace" : "Control+Backspace",
    );
    await page.keyboard.press("Backspace");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head\n\n- oneX big");

    // A code block takes Enter and Tab as text, and Enter on an empty last row leaves it.
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.keyboard.type("``` a");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.type("b");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# Head\n\n- oneX big\n\n```\na\n  b\n```");

    // A triple click selects one line; deleting it leaves the next line where it is.
    await editor.locator("h1").click({ clickCount: 3 });
    await page.keyboard.press("Backspace");
    await page.keyboard.type("New");
    await expect.poll(saved).toBe("**AlphaBeta!**\n\n# New\n\n- oneX big\n\n```\na\n  b\n```");
    await expect.poll(shown).toBe("AlphaBeta!|New|oneX big|a\n  b|");

    // A line cut here and pasted here keeps its bold, while the clipboard itself gets
    // plain text and no HTML.
    await editor.locator("p").first().click({ clickCount: 3 });
    const cut = await editor.evaluate((el) => {
      const data = new DataTransfer();
      el.dispatchEvent(
        new ClipboardEvent("cut", { bubbles: true, cancelable: true, clipboardData: data }),
      );
      (window as unknown as { cutData: DataTransfer }).cutData = data;
      return { types: [...data.types], text: data.getData("text/plain") };
    });
    expect(cut.text).toBe("AlphaBeta!");
    expect(cut.types).not.toContain("text/html");
    await expect.poll(shown).toBe("|New|oneX big|a\n  b|");
    await editor.locator("h1").click();
    await editor.evaluate((el) => {
      const selection = document.getSelection()!;
      selection.selectAllChildren(el.querySelector("h1")!);
      selection.collapseToEnd();
      const data = (window as unknown as { cutData: DataTransfer }).cutData;
      el.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
      );
    });
    await expect.poll(saved).toContain("# New**AlphaBeta!**\n\n- oneX big");

    // Eighty pasted lines are more new blocks than there are reserved IDs, so main names
    // most of them. Text typed right after the paste still lands in the last one.
    await editor.locator("[data-line]").last().click();
    const pasted = Array.from({ length: 80 }, (_, i) => `row ${i + 1}`);
    await editor.evaluate((el, text) => {
      const data = new DataTransfer();
      data.setData("text/plain", text);
      el.dispatchEvent(
        new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
      );
    }, pasted.join("\n"));
    await page.keyboard.type("!");
    const tail = async () => (await saved()).split("\n\n").slice(-2).join("|");
    await expect.poll(tail).toBe("row 79|row 80!");
    await page.keyboard.type("?");
    await expect.poll(tail).toBe("row 79|row 80!?");
    const blockIds = records(await cardContent(page, tabId, cardId!), "block").map(([id]) => id);
    expect(blockIds).toHaveLength(84);
    expect(new Set(blockIds).size).toBe(84);
    expect(await editor.locator("[data-line]").count()).toBe(84);
  } finally {
    await app.close().catch(() => {});
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 90_000);

test("the Pages sidebar adds a top-level page and deletes a page with its subpages", async () => {
  const fixture = await desktopFixture();
  const app = await fixture.launch();
  try {
    const page = await app.firstWindow();
    const tabId = await newCanvas(page, "Pages Notebook");
    const boardToolbar = pane(page).getByRole("toolbar", { name: "Board" });
    await boardToolbar.getByRole("button", { name: /add card/i }).click();
    await page.getByRole("menuitem", { name: "Notebook", exact: true }).click();
    await expect.poll(async () => Object.keys(await board(page, tabId)).length).toBe(1);
    const [cardId] = Object.keys(await board(page, tabId));
    await openCard(page, (await board(page, tabId))[cardId!]!.title);
    await pane(page)
      .getByRole("button", { name: /create first page/i })
      .click();
    const titleInput = pane(page).getByLabel("Page title", { exact: true });
    const sidebar = pane(page).getByLabel("Pages", { exact: true });
    const rows = sidebar.getByLabel("Notebook pages", { exact: true }).getByRole("button");
    const titles = async () =>
      records(await cardContent(page, tabId, cardId!), "page")
        .map(([, record]) => record.title)
        .toSorted();
    const name = async (title: string) => {
      await titleInput.fill(title);
      await titleInput.press("Enter");
    };

    // The only page cannot be deleted.
    await name("Voyager");
    const deletePage = sidebar.getByRole("button", { name: /^Delete page/ });
    expect(await deletePage.isDisabled()).toBe(true);

    await sidebar.getByRole("button", { name: "Subpage", exact: true }).click();
    await name("Saturn");
    await sidebar.getByRole("button", { name: "Subpage", exact: true }).click();
    await name("Rings");
    await expect.poll(titles).toEqual(["Rings", "Saturn", "Voyager"]);
    // The title's Enter put the caret in the page text.
    await page.keyboard.type("Spokes");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Gaps");
    const blockCount = async () => records(await cardContent(page, tabId, cardId!), "block").length;
    await expect.poll(blockCount).toBe(2);

    // A page added with Page sits at the top level, after the other top-level pages.
    await sidebar.getByRole("button", { name: "Page", exact: true }).click();
    await name("Appendix");
    await expect
      .poll(() => rows.allTextContents())
      .toEqual(["Voyager", "Saturn", "Rings", "Appendix"]);
    const appendix = records(await cardContent(page, tabId, cardId!), "page").find(
      ([, record]) => record.title === "Appendix",
    )!;
    expect(appendix[1].parentId).toBeUndefined();

    // Deleting a page takes its subpages with it and opens its parent.
    await rows.filter({ hasText: "Saturn" }).click();
    await sidebar.getByRole("button", { name: "Delete page and 1 subpage", exact: true }).click();
    await expect.poll(titles).toEqual(["Appendix", "Voyager"]);
    await expect.poll(() => titleInput.inputValue()).toBe("Voyager");
    // A deleted page takes its blocks with it.
    await expect.poll(blockCount).toBe(0);

    // The notice names what went, and its Undo brings both pages back.
    const notice = pane(page).getByRole("status").filter({ hasText: "Deleted" });
    await expect
      .poll(() => notice.locator("span").textContent())
      .toBe("Deleted Saturn and 1 subpage");
    if (process.env.SHOT_OUT) await page.screenshot({ path: process.env.SHOT_OUT });
    await notice.getByRole("button", { name: "Undo", exact: true }).click();
    await expect.poll(titles).toEqual(["Appendix", "Rings", "Saturn", "Voyager"]);
    expect(await notice.count()).toBe(0);
    await expect.poll(blockCount).toBe(2);

    // Deleting a top-level page opens the page listed before it.
    await rows.filter({ hasText: "Appendix" }).click();
    await sidebar.getByRole("button", { name: "Delete page", exact: true }).click();
    await expect.poll(titles).toEqual(["Rings", "Saturn", "Voyager"]);
    await expect.poll(() => titleInput.inputValue()).toBe("Voyager");

    // Deleting the first top-level page opens the next top-level page, not a subpage.
    await sidebar.getByRole("button", { name: "Page", exact: true }).click();
    await name("Appendix");
    await rows.filter({ hasText: "Voyager" }).click();
    await sidebar.getByRole("button", { name: "Delete page and 2 subpages", exact: true }).click();
    await expect.poll(titles).toEqual(["Appendix"]);
    await expect.poll(() => titleInput.inputValue()).toBe("Appendix");

    // Typing puts a newer change on top, so the notice and its Undo go away.
    await expect.poll(() => notice.count()).toBe(1);
    await pane(page).getByRole("textbox", { name: "Page text", exact: true }).click();
    await page.keyboard.type("x");
    await expect.poll(() => notice.count()).toBe(0);
  } finally {
    await app.close().catch(() => {});
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 90_000);

async function verifyExternalLinkCursor(
  app: Awaited<ReturnType<Awaited<ReturnType<typeof desktopFixture>>["launch"]>>,
  page: Awaited<ReturnType<typeof app.firstWindow>>,
  editor: ReturnType<ReturnType<typeof pane>["getByRole"]>,
) {
  await editor.evaluate((el) => {
    const text = el.querySelectorAll("li")[1]!.firstChild as Text;
    document.getSelection()!.setBaseAndExtent(text, 0, text, text.data.length);
  });
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Link URL", { exact: true }).fill("https://example.com");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  const extLink = editor.locator("a.nb-ext-link").first();
  await extLink.waitFor();
  expect(await extLink.evaluate((el) => getComputedStyle(el).cursor)).toBe("pointer");

  await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0]!;
    const state = { cursor: "" };
    (globalThis as unknown as { __notebookCursor: { cursor: string } }).__notebookCursor = state;
    win.webContents.on("cursor-changed", (_event, type) => {
      state.cursor = type;
    });
  });
  const currentCursor = () =>
    app.evaluate(
      () =>
        (globalThis as unknown as { __notebookCursor: { cursor: string } }).__notebookCursor.cursor,
    );
  const plainBox = (await editor.locator("li").first().boundingBox())!;
  const linkBoxBefore = (await extLink.boundingBox())!;
  await page.mouse.move(5, 400);
  await page.mouse.move(
    linkBoxBefore.x + linkBoxBefore.width / 2,
    linkBoxBefore.y + linkBoxBefore.height / 2,
  );
  await expect.poll(currentCursor).toBe("hand");
  expect(await extLink.evaluate((el) => getComputedStyle(el).textDecorationThickness)).toBe("2px");
  expect(await extLink.boundingBox()).toEqual(linkBoxBefore);
  await page.mouse.move(plainBox.x + 12, plainBox.y + plainBox.height / 2);
  await expect.poll(currentCursor).toBe("text");
  await editor.evaluate((el) => {
    const li = el.querySelectorAll("li")[1]!;
    const sel = document.getSelection()!;
    sel.selectAllChildren(li);
    sel.collapseToEnd();
  });
}

test("a notebook page shows list numbers and hints, and sizes and floats a pasted image", async () => {
  const fixture = await desktopFixture();
  const app = await fixture.launch();
  try {
    const page = await app.firstWindow();
    const tabId = await newCanvas(page, "Layout Notebook");
    const boardToolbar = pane(page).getByRole("toolbar", { name: "Board" });
    await boardToolbar.getByRole("button", { name: /add card/i }).click();
    await page.getByRole("menuitem", { name: "Notebook", exact: true }).click();
    await expect.poll(async () => Object.keys(await board(page, tabId)).length).toBe(1);
    const [cardId] = Object.keys(await board(page, tabId));
    await openCard(page, (await board(page, tabId))[cardId!]!.title);
    await pane(page)
      .getByRole("button", { name: /create first page/i })
      .click();
    const titleInput = pane(page).getByLabel("Page title", { exact: true });
    await titleInput.fill("Layout");
    await titleInput.press("Enter");
    const editor = pane(page).getByRole("textbox", { name: "Page text", exact: true });
    const image = async () => {
      const content = await cardContent(page, tabId, cardId!);
      const [pageId] = records(content, "page")[0]!;
      return pageBlocks(content, pageId).find((block) => block.kind === "image");
    };

    // The caret of an empty page sits at the start of the line, before the hint text.
    const empty = await editor.evaluate((el) => {
      const line = el.querySelector("[data-line]")!;
      const range = document.createRange();
      range.selectNode(line.querySelector("br")!);
      return { line: line.getBoundingClientRect().left, caret: range.getBoundingClientRect().left };
    });
    expect(empty.caret).toBe(empty.line);

    await page.keyboard.type("1. first");
    await page.keyboard.press("Enter");
    await page.keyboard.type("second");
    expect(
      await editor.evaluate((el) => getComputedStyle(el.querySelector("ol")!).listStyleType),
    ).toBe("decimal");

    // A formatting button names itself and its keys once the pointer rests on it.
    await pane(page).getByRole("button", { name: "Bold", exact: true }).hover();
    const hint = page.locator('[role="tooltip"][data-open]');
    await hint.waitFor();
    expect(await hint.textContent()).toMatch(/^Bold.?(⌘B|Ctrl\+B).?$/u);
    await page.mouse.move(5, 400);

    // An external link inside the always-editable page shows a pointer cursor and thickens
    // its underline on hover without shifting layout.
    await verifyExternalLinkCursor(app, page, editor);

    // A pasted picture is drawn at its own size, not stretched to the width of the text.
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await page.evaluate(async () => {
      const canvas = document.createElement("canvas");
      canvas.width = 300;
      canvas.height = 150;
      canvas.getContext("2d")!.fillRect(0, 0, 300, 150);
      const blob: Blob = await new Promise((done) =>
        canvas.toBlob((made) => done(made!), "image/png"),
      );
      const data = new DataTransfer();
      data.items.add(new File([blob], "picture.png", { type: "image/png" }));
      document
        .querySelector<HTMLElement>(
          '[role="tabpanel"]:not([hidden]) [data-slot="notebook-editor-content"]',
        )!
        .dispatchEvent(
          new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
        );
    });
    const figure = editor.locator("figure");
    const picture = figure.locator("img");
    await picture.waitFor();
    await page.keyboard.type("Text that runs beside the picture once it floats. ".repeat(4));
    const width = async () => Math.round((await picture.boundingBox())!.width);
    const text = (await editor.boundingBox())!;
    expect(await width()).toBeLessThan(310);
    expect((await picture.boundingBox())!.height).toBeCloseTo((await width()) / 2, -1);

    // A click selects the picture and shows its buttons. Floating it lets the text run beside it.
    await picture.click();
    const bar = page.getByRole("toolbar", { name: "Image layout" });
    await bar.getByRole("button", { name: "Float left" }).click();
    await expect.poll(image).toMatchObject({ float: "left" });
    const beside = await editor.evaluate((el) => {
      const picture = el.querySelector("figure")!.getBoundingClientRect();
      const line = el.querySelector("figure + p")!.getBoundingClientRect();
      return line.top < picture.bottom;
    });
    expect(beside).toBe(true);

    // Dragging the corner makes the picture wider and keeps its proportions.
    const handle = figure.locator(".nb-editor-img-resize");
    const grip = (await handle.boundingBox())!;
    await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
    await page.mouse.down();
    await page.mouse.move(text.x + text.width * 0.6, grip.y + 20, { steps: 5 });
    await page.mouse.up();
    await expect.poll(async () => (await image())?.width).toBe(60);
    await expect.poll(width).toBeGreaterThan(text.width * 0.58);
    expect((await picture.boundingBox())!.height).toBeCloseTo((await width()) / 2, -1);

    // Escape during a drag puts the width back and does not leave the page.
    const again = (await handle.boundingBox())!;
    await page.mouse.move(again.x + 4, again.y + 4);
    await page.mouse.down();
    await page.mouse.move(text.x + text.width * 0.3, again.y, { steps: 5 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    expect(await titleInput.isVisible()).toBe(true);
    expect((await image())?.width).toBe(60);

    // From the keyboard, the corner takes the arrow keys again and again without losing its place.
    const corner = figure.getByRole("slider", { name: "Image width" });
    await corner.focus();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await image())?.width).toBe(40);
    expect(await corner.evaluate((el) => document.activeElement === el)).toBe(true);

    // A double click on the corner gives the picture back its own size.
    await handle.dblclick();
    await picture.click();
    await bar.getByRole("button", { name: "Place on own row" }).click();
    await expect
      .poll(async () => Object.keys((await image()) ?? {}).sort())
      .toEqual(["caption", "id", "imageId", "kind", "order"]);
    await expect.poll(width).toBeLessThan(310);
  } finally {
    await app.close().catch(() => {});
    await rm(fixture.directory, { recursive: true, force: true });
  }
}, 90_000);
