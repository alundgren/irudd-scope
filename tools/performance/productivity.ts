import { randomUUID } from "node:crypto";
import { Session, check, until } from "./session.ts";
import { rows } from "./report.ts";
import type { RetroReport } from "@irudd-scope/protocol/retro";

export async function pullRequests(s: Session, knownDelay = false) {
  s.feature = knownDelay
    ? "external-delay-attribution"
    : "pull-requests.inventory-detail-state-windows";
  const client = await s.client();
  await s.run(knownDelay ? "known-delay-sync" : "inventory-sync", "interaction", async () => {
    await s.open("Performance inbox");
    const back = s.page
      .frameLocator(".pull-requests-document")
      .getByRole("button", { name: "← Back to inbox", exact: true });
    if (await back.isVisible()) await back.click();
    const reply = await client.pullRequests({ action: "read", name: "performance-pr" });
    check(reply.type === "snapshot", "Expected PR snapshot");
    await client.pullRequests({
      action: "sync",
      name: "performance-pr",
      tabId: reply.snapshot.tabId,
      requestId: randomUUID(),
    });
    await s.page
      .frameLocator(".pull-requests-document")
      .getByRole("button", { name: "View changed files for #1", exact: true })
      .waitFor();
  });
  if (knownDelay) {
    const externalRows = rows(s.report.directory, "external.jsonl");
    const operations = rows(s.report.directory, "events.jsonl").filter(
      (row) => row.operation === "known-delay-sync" && row.type === "operation",
    );
    const external = externalRows.filter(
      (row) => row.id === operations.at(-1)?.id && row.type === "external-end",
    );
    check(
      external.some((row) => Number(row.injectedDelayMs) === 250 && Number(row.durationMs) >= 250),
      "Injected external delay missing from attribution",
    );
    check(Number(operations.at(-1)?.durationMs) >= 250, "End-to-end timing did not include delay");
    s.report.event("attribution", {
      feature: s.feature,
      externalIntervals: external.map((row) => ({
        id: row.externalId,
        start: row.invokedAt,
        end: row.completedAt,
        durationMs: row.durationMs,
        injectedDelayMs: row.injectedDelayMs,
      })),
      interactionMs: operations.at(-1)?.durationMs,
      conclusion:
        "Known delay observed in external command intervals; remaining interaction time is unattributed",
    });
    s.status(
      s.feature,
      "measured",
      "250ms per-command injected GitHub delay appears separately from interaction duration",
    );
    return;
  }
  const frame = s.page.frameLocator(".pull-requests-document");
  const before = await client.pullRequests({ action: "read", name: "performance-pr" });
  check(before.type === "snapshot", "Expected PR snapshot before note edit");
  const previous = before.snapshot.prs.find((pr) => pr.number === 1);
  check(previous, "Expected performance PR before note edit");
  const note = `Synthetic performance note ${randomUUID()}`;
  const noteVersion = previous.local.noteVersion + 1;
  await s.run("detail-note-state", "interaction", async () => {
    await frame.getByRole("button", { name: "Performance review", exact: true }).click();
    await frame.getByText("Synthetic performance details", { exact: true }).waitFor();
    const editor = frame.getByLabel("Your notes");
    await editor.fill(note);
    await editor.press("Tab");
    await until(
      () => client.pullRequests({ action: "read", name: "performance-pr" }),
      (reply) =>
        reply.type === "snapshot" &&
        reply.snapshot.prs.some(
          (pr) =>
            pr.nodeId === previous.nodeId &&
            pr.local.noteVersion === noteVersion &&
            pr.local.note === note,
        ),
    );
    await frame.getByText("Saved", { exact: true }).waitFor();
    check((await editor.inputValue()) === note, "Visible PR note differs from saved edit");
  });
  await s.run("open-diff-window", "interaction", async () => {
    await frame.getByRole("button", { name: "Diff", exact: true }).click();
    await s.page.frameLocator(".scope-content-document").getByText("new value").waitFor();
    const dialog = s.page.getByRole("dialog", { name: "Changes in #1" });
    await dialog.getByRole("button", { name: "Maximize content window" }).click();
    await dialog.getByRole("button", { name: "Restore content window" }).click();
    await dialog.getByRole("button", { name: "Close content window" }).click();
    await frame.getByRole("button", { name: "← Back to inbox", exact: true }).click();
  });
  s.status(
    s.feature,
    "measured",
    "Real inbox inventory/detail/local note and diff window with deterministic synthetic gh",
  );
}
export async function sketchpad(s: Session) {
  s.feature = "sketchpad.edit-autosave-present";
  await s.open("Sketchpad");
  await s.page.getByTestId("main-menu-trigger").waitFor();
  const id = (await s.page
    .getByRole("tab", { name: "Sketchpad", exact: true })
    .getAttribute("id"))!.slice(4);
  const previous = await s.page.evaluate((id) => window.scope.sketchpadDraft(id), id);
  const previousIds = new Set<string>(
    previous
      ? JSON.parse(previous.content).elements.map((element: { id: string }) => element.id)
      : [],
  );
  await s.page.getByTestId("main-menu-trigger").click();
  await s.page.getByRole("button", { name: "Reset canvas", exact: true }).click();
  await s.open("Performance text");
  await until(
    () => s.page.evaluate((id) => window.scope.sketchpadDraft(id), id),
    (value) => value === null,
  );
  await s.open("Sketchpad");
  await s.page.getByTestId("main-menu-trigger").waitFor();
  await s.run("draw-autosave", "interaction", async () => {
    await s.page.locator(".excalidraw canvas.interactive").click({ position: { x: 300, y: 250 } });
    await s.page.keyboard.press("r");
    await s.page.mouse.move(300, 250);
    await s.page.mouse.down();
    await s.page.mouse.move(460, 360);
    await s.page.mouse.up();
    await until(
      () => s.page.evaluate((id) => window.scope.sketchpadDraft(id), id),
      (draft) => {
        if (!draft) return false;
        const elements = JSON.parse(draft.content).elements as {
          id: string;
          type: string;
          isDeleted?: boolean;
          width: number;
          height: number;
        }[];
        const active = elements.filter((element) => !element.isDeleted);
        return (
          active.length === 1 &&
          active[0].type === "rectangle" &&
          !previousIds.has(active[0].id) &&
          active[0].width > 0 &&
          active[0].height > 0
        );
      },
    );
  });
  await s.run("present-and-return", "interaction", async () => {
    await s.page.getByRole("button", { name: "Search and controls" }).click();
    await s.page.getByRole("option", { name: "Fullscreen", exact: true }).click();
    const mode = s.page.getByRole("combobox", { name: "Fullscreen Sketchpad mode" });
    const pickMode = async (label: string) => {
      await mode.click();
      await s.page.getByRole("option", { name: label, exact: true }).click();
    };
    await pickMode("View");
    await pickMode("Present");
    await s.page.mouse.move(250, 250, { steps: 5 });
    await until(
      () => s.page.locator(".presentation-pointer").evaluate((element) => element.style.opacity),
      (value) => value === "1",
    );
    await s.page.keyboard.press("Escape");
    await pickMode("Show tabs");
  });
  s.status(
    s.feature,
    "measured",
    "Real canvas pointer edit, persisted draft and fullscreen view/present",
  );
}
export async function retro(s: Session) {
  s.feature = "retro.reports";
  const client = await s.client();
  const report: RetroReport = {
    summary: "Synthetic performance retrospective",
    agent: { sourceId: "local", runtime: "codex", sessionId: "synthetic" },
    sources: [],
    destinations: [],
    findings: [
      {
        id: "synthetic",
        category: "efficiency",
        title: "Synthetic finding",
        text: "Generated performance fixture",
        evidence: ["Synthetic input"],
        sessions: [],
      },
    ],
    metrics: [],
  };
  await s.run("publish-visible-report", "interaction", async () => {
    await s.open("Performance retro");
    const reply = await client.retro({ action: "read", name: "performance-retro" });
    check(reply.type === "snapshot", "Expected retro snapshot");
    await client.retro({
      action: "publish",
      name: "performance-retro",
      tabId: reply.snapshot.tabId,
      requestId: randomUUID(),
      expectedVersion: reply.snapshot.version,
      report,
    });
    await s.page
      .frameLocator(".retro-document")
      .getByRole("heading", { name: "Synthetic finding", exact: true })
      .waitFor();
  });
  s.status(
    s.feature,
    "measured",
    "Real report API publication and visible report. Real session discovery/SSH excluded.",
  );
}
