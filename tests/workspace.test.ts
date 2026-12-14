import { expect, test } from "vite-plus/test";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { desktopFixture } from "./desktop-fixture.ts";

test(
  "new CLI publications open visible tabs and preserve reading and saved selection while closing retains content in Trashcan",
  { timeout: 60_000 },
  async () => {
    const { directory, launch, cli } = await desktopFixture();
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
    const { directory, launch } = await desktopFixture();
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

test(
  "pull-requests and github-workspace tabs hide on close, move to Trashcan via explicit actions, survive restart, restore, and show local data counts on Empty Trashcan",
  { timeout: 90_000 },
  async () => {
    const { directory, settingsDirectory, launch, connect } = await desktopFixture();
    let application = await launch();
    try {
      let page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      await expect
        .poll(() => page.evaluate(async () => (await window.scope.artifactLibrary()).connection))
        .toBe("connected");

      // Built-in Sketchpad tab: Cmd+K offers Close tab (not Move to Trashcan) and Delete hides it.
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("option", { name: "Sketchpad", exact: true }).click();
      await page.getByRole("tab", { name: "Sketchpad", exact: true }).waitFor();
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("option", { name: /^Close tab/ }).waitFor();
      expect(await page.getByRole("option", { name: /Move to Trashcan/ }).count()).toBe(0);
      await page.keyboard.press("Escape");
      await page.getByRole("tab", { name: "Sketchpad", exact: true }).focus();
      await page.keyboard.press("Delete");
      await page.getByRole("tab", { name: "Sketchpad", exact: true }).waitFor({ state: "hidden" });

      // Publish a pull-requests inbox and a github-workspace tab.
      const client = await connect();
      await client.publish(
        "pr-inbox-e2e",
        {
          name: "pr-inbox-e2e",
          title: "Scope PRs",
          kind: "pull-requests",
          mediaType: "text/html",
          fileName: "inbox.html",
          expectedRevision: 0,
        },
        Buffer.from("<!doctype html><html><body><h1>Inbox</h1></body></html>"),
      );
      await client.publish(
        "gh-ws-e2e",
        {
          name: "gh-ws-e2e",
          title: "Scope Board",
          kind: "github-workspace",
          mediaType: "text/html",
          fileName: "workspace.html",
          expectedRevision: 0,
        },
        Buffer.from("<!doctype html><html><body><h1>Workspace</h1></body></html>"),
      );

      await page.getByRole("tab", { name: "Scope PRs", exact: true }).waitFor();
      await page.getByRole("tab", { name: "Scope Board", exact: true }).waitFor();
      await page.getByRole("img", { name: "Always permanent: Scope PRs" }).waitFor();
      await page.getByRole("img", { name: "Always permanent: Scope Board" }).waitFor();

      const originalPrTabId = await page.evaluate(
        async () =>
          (await window.scope.tabRetention()).tabs.find(
            (entry) => entry.tab.type === "pull-requests",
          )?.tab.id,
      );
      expect(originalPrTabId).toBeTruthy();

      // Seed one local note and one snooze on the PR inbox so Empty Trashcan reports them.
      const dbPath = join(settingsDirectory, "artifacts", "scope.db");
      const seedDb = new DatabaseSync(dbPath);
      try {
        const stamp = "2026-10-02T00:00:00.000Z";
        const headOid = "a".repeat(40);
        const baseOid = "b".repeat(40);
        seedDb
          .prepare(
            "INSERT INTO pull_requests_current(tab_id, node_id, facts, local, agent) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            originalPrTabId!,
            "PR_1",
            JSON.stringify({
              nodeId: "PR_1",
              number: 1,
              title: "PR 1",
              author: "alice",
              labels: [],
              headOid,
              headRefName: "feat",
              baseOid,
              draft: false,
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              url: "https://github.com/example/project/pull/1",
              merge: { status: "clear", headOid, baseOid, observedAt: stamp },
              checks: { status: "passing", headOid, observedAt: stamp },
              hasUnresolvedConversations: false,
              createdAt: stamp,
              requestedReviewers: [],
              updatedAt: stamp,
            }),
            JSON.stringify({
              note: "Keep this review note",
              noteVersion: 1,
              snooze: { until: "2026-10-03T00:00:00.000Z", wakeOnNewCommit: false, headOid },
              snoozeVersion: 1,
              inspected: null,
              reviewed: null,
              reviewVersion: 0,
            }),
            JSON.stringify({ version: 0, assessment: null, customFields: [] }),
          );
      } finally {
        seedDb.close();
      }

      // Normal close (Cmd+W) hides Scope PRs to the drawer instead of trashing it.
      await page.getByRole("tab", { name: "Scope PRs", exact: true }).click();
      await page.keyboard.press("ControlOrMeta+w");
      await page.getByRole("tab", { name: "Scope PRs", exact: true }).waitFor({ state: "hidden" });
      await page.locator(".tab-overflow-trigger").click();
      const drawer = page.getByRole("dialog", { name: "Active tabs" });
      await drawer.getByRole("button", { name: /^Scope PRs/ }).click();
      await page.getByRole("tab", { name: "Scope PRs", exact: true }).waitFor();

      // Explicit Move to Trashcan via Cmd+K moves Scope PRs to Trashcan (no Make temporary toggle).
      await page.keyboard.press("ControlOrMeta+k");
      expect(await page.getByRole("option", { name: /Make temporary/ }).count()).toBe(0);
      await page.getByRole("option", { name: "Move to Trashcan", exact: true }).click();
      await page.getByRole("tab", { name: "Scope PRs", exact: true }).waitFor({ state: "hidden" });

      // Drawer Delete key moves Scope Board to Trashcan.
      await page.locator(".tab-overflow-trigger").click();
      const wsRow = page.getByRole("dialog", { name: "Active tabs" }).getByRole("button", {
        name: /^Scope Board/,
      });
      await wsRow.focus();
      await page.keyboard.press("Delete");
      await wsRow.waitFor({ state: "hidden" });
      await page.keyboard.press("Escape");

      // Both trashed tabs stay in Trashcan across restart.
      await application.close();
      application = await launch();
      page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();

      await page.locator(".tab-overflow-trigger").click();
      await page.getByRole("button", { name: "Trashcan", exact: true }).click();
      await page.getByRole("button", { name: /Scope PRs/ }).waitFor();
      await page.getByRole("button", { name: /Scope Board/ }).waitFor();

      // Restoring Scope PRs returns it to the strip with its original UUID.
      await page.getByRole("button", { name: /Scope PRs/ }).click();
      await page.getByRole("tab", { name: "Scope PRs", exact: true }).waitFor();
      const restoredPrTabId = await page.evaluate(
        async () =>
          (await window.scope.tabRetention()).tabs.find(
            (entry) => entry.tab.type === "pull-requests" && entry.trashedAt === null,
          )?.tab.id,
      );
      expect(restoredPrTabId).toBe(originalPrTabId);

      // Move Scope PRs back to Trashcan, then verify Empty Trashcan shows concrete local data counts.
      await page.keyboard.press("ControlOrMeta+k");
      await page.getByRole("option", { name: "Move to Trashcan", exact: true }).click();
      await page.getByRole("tab", { name: "Scope PRs", exact: true }).waitFor({ state: "hidden" });

      await page.locator(".tab-overflow-trigger").click();
      await page.getByRole("button", { name: "Trashcan", exact: true }).click();
      await page.getByRole("button", { name: /Empty Trashcan…/ }).click();
      await page
        .getByText(
          "Empty Trashcan and permanently delete 2 tabs. Includes 1 local note and 1 snooze. Content and drafts cannot be recovered.",
          { exact: true },
        )
        .waitFor();

      // Slide the interlock to 100 and confirm permanent deletion.
      const slider = page.getByRole("slider", { name: "Slide to enable emptying Trashcan" });
      await slider.focus();
      await page.keyboard.press("End");
      await page.getByRole("button", { name: "Empty Trashcan", exact: true }).click();
      await page.getByText("Trashcan is empty.", { exact: true }).waitFor();

      await application.close();
      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        expect(verifyDb.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        for (const table of [
          "artifacts",
          "pull_requests_state",
          "pull_requests_current",
          "github_workspace_state",
        ])
          expect(
            verifyDb.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count,
            table,
          ).toBe(0);
      } finally {
        verifyDb.close();
      }
    } finally {
      await application.close().catch(() => {});
      await rm(directory, { recursive: true, force: true });
    }
  },
);
