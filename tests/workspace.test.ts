import { expect, test } from "vite-plus/test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { desktopFixture } from "./desktop-fixture.ts";

test(
  "new CLI publications open visible tabs and preserve reading and saved selection while closing retains content in Trashcan",
  { timeout: 60_000 },
  async () => {
    const { directory, launch, cli } = await desktopFixture({ hideInitialPrompts: true });
    let application = await launch();
    try {
      let page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      await expect
        .poll(() => page.evaluate(async () => (await window.scope.artifactLibrary()).connection))
        .toBe("connected");
      const first = join(directory, "first.md");
      await writeFile(first, `# First publication\n\n${"Reading stays here.\n\n".repeat(80)}`);
      await cli("add", first, "--id", "first", "--title", "First publication");
      await page.getByRole("heading", { name: "First publication", exact: true }).waitFor();
      expect(await page.getByRole("tab", { selected: true }).textContent()).toBe(
        "First publication",
      );
      expect(await page.getByRole("img", { name: "Updated artifact" }).count()).toBe(0);
      const pane = page.getByRole("tabpanel", { name: "First publication" });
      await pane.evaluate((element) => {
        element.scrollTop = 500;
      });
      const scroll = await pane.evaluate((element) => element.scrollTop);
      const article = await pane.locator("article").elementHandle();

      const second = join(directory, "second.txt");
      const title = "Second publication: an overview with a long title for the workspace";
      await writeFile(second, "The background publication is ready to inspect.");
      await cli("add", second, "--id", "second", "--title", title);
      await page.getByRole("tab", { name: title, exact: true }).waitFor();
      await page.getByRole("img", { name: "Updated artifact" }).waitFor();
      expect(await page.getByRole("tab", { selected: true }).textContent()).toBe(
        "First publication",
      );
      expect(await pane.evaluate((element) => element.scrollTop)).toBe(scroll);
      expect(await article!.evaluate((element) => element.isConnected)).toBe(true);

      await page.getByRole("tab", { name: title, exact: true }).click();
      await page
        .getByText("The background publication is ready to inspect.", { exact: true })
        .waitFor();
      expect(await page.getByRole("img", { name: "Updated artifact" }).count()).toBe(0);
      await page.keyboard.press("ControlOrMeta+w");
      await expect.poll(() => page.getByRole("tab").count()).toBe(1);
      expect(await pane.evaluate((element) => element.scrollTop)).toBe(scroll);
      expect(JSON.parse((await cli("get", "second")).stdout).id).toBe("second");
      await expect(cli("update", "second", second)).rejects.toThrow("Trashcan");
      await page.getByRole("button", { name: "Search and controls" }).click();
      expect(
        await page.getByRole("option", { name: "Reopen closed tab", exact: true }).count(),
      ).toBe(0);
      await page.getByLabel("Search artifacts", { exact: true }).fill(title);
      expect(await page.getByRole("option", { name: `${title} text`, exact: true }).count()).toBe(
        0,
      );
      await page.keyboard.press("Escape");
      await page.keyboard.press("ControlOrMeta+w");
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      expect(JSON.parse((await cli("list")).stdout)).toHaveLength(2);
      const third = join(directory, "third.md");
      await writeFile(third, "# Publication after restart");
      await cli("add", third, "--id", "third", "--title", "Publication after restart");
      await page.getByRole("heading", { name: "Publication after restart" }).waitFor();
      expect(await page.getByRole("tab").count()).toBe(1);
      await application.close();

      application = await launch();
      page = await application.firstWindow();
      await page.getByRole("heading", { name: "Publication after restart" }).waitFor();
      expect(await page.getByRole("tab", { selected: true }).textContent()).toBe(
        "Publication after restart",
      );
      expect(await page.getByRole("tab").count()).toBe(1);
    } finally {
      await application.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);

test(
  "tab drawer stays outside macOS titlebar drag regions and closes from trigger, outside click, and Escape",
  { timeout: 60_000 },
  async () => {
    const { directory, launch } = await desktopFixture({ hideInitialPrompts: true });
    const application = await launch();
    try {
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();

      const trigger = page.locator(".tab-overflow-trigger");
      const popup = page.locator(".tab-overflow-popup");

      await trigger.click();
      await popup.waitFor({ state: "visible" });

      const appRegions = await page.evaluate(() => {
        const root = document.documentElement;
        const previous = root.dataset.platform;
        root.dataset.platform = "darwin";
        try {
          const pop = document.querySelector<HTMLElement>(".tab-overflow-popup")!;
          const input = pop.querySelector<HTMLElement>("input")!;
          const bar = document.querySelector<HTMLElement>(".workspace-bar")!;
          const probe = document.createElement("div");
          probe.setAttribute("popover", "manual");
          bar.appendChild(probe);
          probe.showPopover();
          const inBarPopup = getComputedStyle(probe).getPropertyValue("-webkit-app-region");
          const inBarBackdrop = getComputedStyle(probe, "::backdrop").getPropertyValue(
            "-webkit-app-region",
          );
          probe.hidePopover();
          probe.remove();
          return {
            insideBar: bar.contains(pop),
            popup: getComputedStyle(pop).getPropertyValue("-webkit-app-region"),
            backdrop: getComputedStyle(pop, "::backdrop").getPropertyValue("-webkit-app-region"),
            input: getComputedStyle(input).getPropertyValue("-webkit-app-region"),
            inBarPopup,
            inBarBackdrop,
          };
        } finally {
          if (previous === undefined) delete root.dataset.platform;
          else root.dataset.platform = previous;
        }
      });

      expect(appRegions.insideBar).toBe(false);
      expect(appRegions.popup).not.toBe("drag");
      expect(appRegions.backdrop).not.toBe("drag");
      expect(appRegions.input).not.toBe("drag");
      expect(appRegions.inBarPopup).not.toBe("drag");
      expect(appRegions.inBarBackdrop).not.toBe("drag");

      // Clicking the trigger closes the open drawer.
      await trigger.click();
      await popup.waitFor({ state: "detached" });

      // Clicking outside closes the drawer and reaches the rest of the UI.
      await trigger.click();
      await popup.waitFor({ state: "visible" });
      await page.getByRole("button", { name: "Search and controls" }).click();
      await popup.waitFor({ state: "detached" });
      await page.getByLabel("Search artifacts", { exact: true }).waitFor();
      await page.keyboard.press("Escape");

      // Escape closes the drawer.
      await trigger.click();
      await popup.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await popup.waitFor({ state: "detached" });
    } finally {
      await application.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
