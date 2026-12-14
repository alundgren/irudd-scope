import { afterEach, expect, test } from "vite-plus/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { startArtifactServer } from "../apps/desktop/src/library/server.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { DesktopStore } from "../apps/desktop/src/desktop-store.ts";
import { DesktopLifecycle } from "../apps/desktop/src/lifecycle.ts";
import {
  EMPTY_TRASH_SUMMARY,
  TEMPORARY_RETENTION_MS as DAY,
  TRASH_RETENTION_MS,
  type RetentionSnapshot,
} from "../apps/desktop/src/workspace/retention.ts";
import {
  canTrashTab,
  createsPermanentTab,
  isAlwaysPermanentTab,
  isBuiltinTab,
  tabCategory,
} from "../apps/desktop/src/plugins/registry.ts";
import { PullRequestSync } from "../apps/desktop/src/plugins/pull-requests/sync.ts";
import { GitHubPullRequests } from "../apps/desktop/src/plugins/pull-requests/gh.ts";
import { GitHubWorkspaceSync } from "../apps/desktop/src/capabilities/github-workspace/sync.ts";
import { WorkspaceGitHubClient } from "../apps/desktop/src/capabilities/github-workspace/gh.ts";
import type { GitHubTransport } from "../apps/desktop/src/capabilities/github-workspace/transport.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "scope-retention-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const desktop = new DesktopStore(directory);
  await desktop.load();
  cleanup.push(() => desktop.close());
  let lifecycle!: DesktopLifecycle;
  const server = await startArtifactServer({
    directory: join(directory, "artifacts"),
    port: 0,
    token: "synthetic-retention-token",
    initialize: async (artifacts) => {
      lifecycle = new DesktopLifecycle(artifacts, desktop);
      await lifecycle.recover();
    },
    deleteArtifact: (id) => lifecycle.deleteArtifact(id),
  });
  cleanup.push(server.close);
  const client = new ScopeClient(server.url, "synthetic-retention-token");
  const publish = async (id: string) => {
    const artifact = await client.publish(
      id,
      {
        title: id,
        name: id,
        kind: "text",
        mediaType: "text/plain",
        fileName: "note.txt",
        expectedRevision: 0,
      },
      Buffer.from("Shared content"),
    );
    const workspace = await lifecycle.workspace();
    const tab = await lifecycle.openTab(
      {
        id: crypto.randomUUID(),
        groupId: workspace.groups[0].id,
        title: id,
        type: "file",
        state: { version: 1, data: { artifactId: id } },
      },
      artifact.revision,
    );
    if (!tab) throw new Error("Publication did not open.");
    return tab;
  };
  return { directory, server, client, lifecycle, publish };
}
const draft = { version: 1, content: "Keep this prompt" };
function saveDraft(store: ArtifactStore, tabId: string) {
  const db = new DatabaseSync(store.filename);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000");
    db.prepare("INSERT INTO tab_drafts SELECT id, ? FROM live_tabs WHERE id = ?").run(
      JSON.stringify(draft),
      tabId,
    );
  } finally {
    db.close();
  }
}
function savedDraft(store: ArtifactStore, tabId: string) {
  const db = new DatabaseSync(store.filename);
  try {
    const row = db.prepare("SELECT document FROM tab_drafts WHERE tab_id = ?").get(tabId);
    return row ? JSON.parse(String(row.document)) : null;
  } finally {
    db.close();
  }
}

test("hidden temporary tabs get a day, visible and permanent tabs survive, and trash retains content for seven days", async () => {
  const f = await fixture();
  const hidden = await f.publish("hidden");
  const visible = await f.publish("visible");
  const permanent = await f.publish("permanent");
  const store = f.server.store;
  const now = Date.now();
  await store.markTabsVisible([hidden.id, visible.id, permanent.id], now);
  await store.setTabPermanent(permanent.id, true, now);
  saveDraft(store, hidden.id);
  const saved = await f.lifecycle.workspace();
  await f.lifecycle.checkRetention([visible.id], now + DAY - 1);
  expect((await f.lifecycle.workspace()).tabs).toHaveLength(3);
  await f.lifecycle.checkRetention([visible.id], now + DAY);
  expect((await f.lifecycle.workspace()).tabs.map((tab) => tab.id)).toEqual([
    visible.id,
    permanent.id,
  ]);
  const trash = (await store.retainedTabs()).find((entry) => entry.tab.id === hidden.id)!;
  expect(trash.trashedAt).toBe(now + DAY);
  expect(savedDraft(store, hidden.id)).toEqual(draft);
  expect(Buffer.from(await f.client.content("hidden")).toString()).toBe("Shared content");
  await f.lifecycle.saveWorkspace(saved);
  expect(await f.lifecycle.openTab(hidden)).toBeNull();
  await expect(
    f.client.publish(
      "hidden",
      {
        title: "Late update",
        kind: "text",
        mediaType: "text/plain",
        fileName: "note.txt",
        expectedRevision: 1,
      },
      Buffer.from("Late"),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(
    store.replaceContent("hidden", 1, "Late editor", Buffer.from("Late")),
  ).rejects.toMatchObject({ status: 404 });
  await f.lifecycle.checkRetention([visible.id], now + DAY + TRASH_RETENTION_MS - 1);
  expect(await f.client.get("hidden")).toMatchObject({ name: "hidden" });
  await f.lifecycle.checkRetention([visible.id], now + DAY + TRASH_RETENTION_MS);
  await expect(f.client.get("hidden")).rejects.toMatchObject({ status: 404 });
  expect(savedDraft(store, hidden.id)).toBeNull();
  expect(Buffer.from(await f.client.content("visible")).toString()).toBe("Shared content");
  const db = new DatabaseSync(store.filename);
  try {
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(db.prepare("SELECT count(*) AS n FROM blobs").get()?.n).toBe(1);
  } finally {
    db.close();
  }
});

test("restore keeps permanence and drafts, resets the day, and stale empty-trash confirmation cannot delete a restored tab", async () => {
  const f = await fixture();
  const first = await f.publish("first");
  const second = await f.publish("second");
  await f.lifecycle.setTabPermanent(first.id, true);
  saveDraft(f.server.store, first.id);
  await f.lifecycle.closeTab(first.id);
  const entry = (await f.server.store.retainedTabs()).find((entry) => entry.tab.id === first.id)!;
  const confirmation = [{ id: first.id, trashedAt: entry.trashedAt! }];
  const restored = await f.lifecycle.restoreTab(first.id);
  expect(restored.id).toBe(first.id);
  expect((await f.lifecycle.workspace()).tabs.map((tab) => tab.id)).toEqual([second.id, first.id]);
  expect((await f.server.store.retainedTabs()).at(-1)).toMatchObject({
    permanent: true,
    trashedAt: null,
  });
  expect(savedDraft(f.server.store, first.id)).toEqual(draft);
  await f.lifecycle.emptyTrash(confirmation);
  expect(await f.client.get("first")).toMatchObject({ name: "first" });
  await f.server.store.trashTab(first.id, entry.trashedAt! + 1000);
  await f.lifecycle.emptyTrash(confirmation);
  expect(await f.client.get("first")).toMatchObject({ name: "first" });
  await f.lifecycle.emptyTrash([{ id: first.id, trashedAt: entry.trashedAt! + 1000 }]);
  await expect(f.client.get("first")).rejects.toMatchObject({ status: 404 });
  await f.lifecycle.closeTab(second.id);
  const now = Date.now();
  await f.server.store.restoreTab(second.id, now);
  await f.lifecycle.checkRetention([], now + DAY - 1);
  expect((await f.lifecycle.workspace()).tabs).toHaveLength(1);
  await f.lifecycle.checkRetention([], now + DAY);
  expect((await f.lifecycle.workspace()).tabs).toEqual([]);
});

test("a long absence starts a full trash interval when cleanup runs", async () => {
  const f = await fixture();
  const tab = await f.publish("away");
  const now = Date.now();
  await f.server.store.markTabsVisible([tab.id], now);
  await f.lifecycle.checkRetention([], now + 30 * DAY);
  expect((await f.server.store.retainedTabs())[0].trashedAt).toBe(now + 30 * DAY);
  expect(await f.client.get("away")).toBeDefined();
});

test("built-in tabs stay permanent, reopen once with saved state, and reject retention and type changes", async () => {
  const f = await fixture();
  const workspace = await f.lifecycle.workspace();
  const first = (await f.lifecycle.openTab({
    id: crypto.randomUUID(),
    groupId: workspace.groups[0].id,
    type: "memory",
    title: "Personal memory",
    state: { version: 1, data: {} },
  }))!;
  await f.lifecycle.saveWorkspace({
    ...workspace,
    tabs: [{ ...first, hidden: true, state: { version: 1, data: { path: "workflow/index.md" } } }],
    selected: null,
  });
  expect((await f.lifecycle.workspace()).selected).toBeNull();
  expect((await f.lifecycle.workspace()).tabs[0].hidden).toBe(true);
  await expect(f.lifecycle.setTabPermanent(first.id, false)).rejects.toThrow("always permanent");
  await expect(f.lifecycle.closeTab(first.id)).rejects.toThrow("cannot move to Trashcan");
  const rewritten = { ...first, type: "unavailable-plugin" };
  await expect(f.lifecycle.openTab(rewritten)).rejects.toThrow(
    "type of a built-in or app tab cannot change",
  );
  await expect(
    f.lifecycle.saveWorkspace({ ...workspace, tabs: [rewritten], selected: null }),
  ).rejects.toThrow("type of a built-in or app tab cannot change");
  const reopened = await Promise.all(
    Array.from({ length: 3 }, () => f.lifecycle.openTab({ ...first, id: crypto.randomUUID() })),
  );
  expect(reopened.every((tab) => tab?.id === first.id)).toBe(true);
  expect(reopened[0]).toMatchObject({
    hidden: false,
    state: { version: 1, data: { path: "workflow/index.md" } },
  });
  await f.lifecycle.checkRetention([], Date.now() + 30 * DAY);
  expect((await f.lifecycle.workspace()).tabs).toHaveLength(1);
  expect((await f.server.store.retainedTabs())[0]).toMatchObject({
    permanent: true,
    trashedAt: null,
  });
  const db = new DatabaseSync(f.server.store.filename);
  const now = Date.now();
  try {
    db.prepare("UPDATE live_tabs SET permanent = 0, last_visible_at = 0 WHERE id = ?").run(
      first.id,
    );
    expect(await f.server.store.expireTemporaryTabs(now + DAY)).toEqual([]);
    db.prepare("UPDATE live_tabs SET trashed_at = ? WHERE id = ?").run(now, first.id);
    await f.lifecycle.emptyTrash([{ id: first.id, trashedAt: now }]);
    expect((await f.server.store.retainedTabs())[0].tab.id).toBe(first.id);
  } finally {
    db.close();
  }
});

test("always-permanent pull-requests and github-workspace tabs trash, cancel sync, stay trashed across restart, restore, summarize local data, and cascade on empty", async () => {
  const f = await fixture();
  const groupId = (await f.lifecycle.workspace()).groups[0].id;
  const now = Date.now();
  const stamp = "2026-10-02T00:00:00.000Z";
  const headOid = "a".repeat(40);
  const baseOid = "b".repeat(40);
  const repo = { owner: "example", name: "project" };

  // 1. Publish and populate a pull-requests tab with a local note and snooze.
  const prArtifact = await f.client.publish(
    "pr-inbox",
    {
      name: "pr-inbox",
      title: "PR Inbox",
      kind: "pull-requests",
      mediaType: "text/html",
      fileName: "inbox.html",
      expectedRevision: 0,
    },
    Buffer.from("<h1>Inbox</h1>"),
  );
  const prSnapshot = await f.server.store.pullRequests.snapshot("pr-inbox");
  const prTab = (await f.lifecycle.openTab(
    {
      id: prSnapshot.tabId,
      groupId,
      type: "pull-requests",
      title: "PR Inbox",
      state: { version: 1, data: { artifactId: prArtifact.id } },
    },
    prArtifact.revision,
  ))!;
  await f.server.store.pullRequests.command({
    name: "pr-inbox",
    tabId: prTab.id,
    requestId: crypto.randomUUID(),
    action: "configure",
    repository: repo,
  });
  await f.server.store.pullRequests.commitInventory(prTab.id, {
    repository: repo,
    viewer: "viewer",
    completedAt: stamp,
    prs: [
      {
        nodeId: "PR_1",
        number: 1,
        title: "First PR",
        author: "alice",
        labels: [],
        headOid,
        headRefName: "feat",
        baseOid,
        draft: false,
        additions: 10,
        deletions: 2,
        changedFiles: 1,
        url: "https://github.com/example/project/pull/1",
        merge: { status: "clear", headOid, baseOid, observedAt: stamp },
        checks: { status: "passing", headOid, observedAt: stamp },
        hasUnresolvedConversations: false,
        createdAt: stamp,
        requestedReviewers: [],
        updatedAt: stamp,
      },
    ],
  });
  await f.server.store.pullRequests.command({
    name: "pr-inbox",
    tabId: prTab.id,
    requestId: crypto.randomUUID(),
    action: "note",
    nodeId: "PR_1",
    expectedVersion: 0,
    text: "Check edge cases before merging.",
  });
  await f.server.store.pullRequests.command({
    name: "pr-inbox",
    tabId: prTab.id,
    requestId: crypto.randomUUID(),
    action: "snooze",
    nodeId: "PR_1",
    expectedVersion: 0,
    snooze: { until: "2026-10-03T00:00:00.000Z", wakeOnNewCommit: true, headOid },
  });

  // 2. Publish and populate a github-workspace tab with an issue note and PR snooze.
  const wsArtifact = await f.client.publish(
    "gh-ws",
    {
      name: "gh-ws",
      title: "Project Workspace",
      kind: "github-workspace",
      mediaType: "text/html",
      fileName: "workspace.html",
      expectedRevision: 0,
    },
    Buffer.from("<h1>Workspace</h1>"),
  );
  const wsSnapshot = await f.server.store.githubWorkspaces.snapshot("gh-ws");
  const wsTab = (await f.lifecycle.openTab(
    {
      id: wsSnapshot.tabId,
      groupId,
      type: "github-workspace",
      title: "Project Workspace",
      state: { version: 1, data: { artifactId: wsArtifact.id } },
    },
    wsArtifact.revision,
  ))!;
  await f.server.store.githubWorkspaces.command({
    name: "gh-ws",
    tabId: wsTab.id,
    requestId: crypto.randomUUID(),
    action: "configure",
    repository: repo,
  });
  await f.server.store.githubWorkspaces.commitSync(wsTab.id, {
    repository: repo,
    boardRef: null,
    viewer: "viewer",
    milestones: [],
    issues: [
      {
        nodeId: "ISSUE_1",
        number: 10,
        title: "Track work",
        state: "open",
        stateReason: null,
        author: "alice",
        assignees: [],
        labels: [],
        issueType: null,
        milestoneId: null,
        parentIssueId: null,
        subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
        dependenciesSummary: { blockedBy: 0, blocking: 0 },
        blockedByIds: [],
        blockingIds: [],
        linkedPrIds: [],
        url: "https://github.com/example/project/issues/10",
        createdAt: stamp,
        updatedAt: stamp,
        closedAt: null,
      },
    ],
    prs: [
      {
        nodeId: "WS_PR_1",
        number: 11,
        title: "Workspace PR",
        state: "open",
        author: "bob",
        labels: [],
        requestedReviewers: [],
        headOid,
        headRefName: "fix",
        baseOid,
        draft: false,
        additions: 5,
        deletions: 1,
        changedFiles: 1,
        milestoneId: null,
        closingIssueIds: [],
        merge: { status: "clear", headOid, baseOid, observedAt: stamp },
        checks: { status: "passing", headOid, observedAt: stamp },
        hasUnresolvedConversations: false,
        url: "https://github.com/example/project/pull/11",
        createdAt: stamp,
        updatedAt: stamp,
        mergedAt: null,
        closedAt: null,
      },
    ],
    board: null,
    lastIssueUpdatedAt: stamp,
    completedAt: stamp,
  });
  await f.server.store.githubWorkspaces.command({
    name: "gh-ws",
    tabId: wsTab.id,
    requestId: crypto.randomUUID(),
    action: "note",
    nodeId: "ISSUE_1",
    expectedVersion: 0,
    text: "Follow up on design.",
  });
  await f.server.store.githubWorkspaces.command({
    name: "gh-ws",
    tabId: wsTab.id,
    requestId: crypto.randomUUID(),
    action: "snooze",
    nodeId: "WS_PR_1",
    expectedVersion: 0,
    snooze: { until: "2026-10-03T00:00:00.000Z", wakeOnNewCommit: false, headOid: null },
  });

  // 3. Open a canvas tab with 2 cards.
  const canvasTab = (await f.lifecycle.openTab({
    id: crypto.randomUUID(),
    groupId,
    type: "canvas",
    title: "Architecture Canvas",
    state: { version: 1, data: {} },
  }))!;
  await f.server.store.canvases.change(
    {
      tabId: canvasTab.id,
      requestId: "req-add-two-cards",
      target: { board: true },
      base: 0,
      label: "Add cards",
      ops: [
        {
          op: "put",
          id: "$a",
          value: { type: "boxes", title: "One", x: 0, y: 0, w: 200, h: 160, z: "a" },
        },
        {
          op: "put",
          id: "$b",
          value: { type: "boxes", title: "Two", x: 240, y: 0, w: 200, h: 160, z: "b" },
        },
      ],
    },
    "person",
  );

  // Always-permanent tabs cannot toggle to temporary and never expire after 24h.
  await expect(f.lifecycle.setTabPermanent(prTab.id, false)).rejects.toThrow("always permanent");
  await expect(f.lifecycle.setTabPermanent(wsTab.id, false)).rejects.toThrow("always permanent");
  await f.lifecycle.checkRetention([], now + 30 * DAY);
  expect((await f.lifecycle.workspace()).tabs.map((tab) => tab.id)).toEqual([
    prTab.id,
    wsTab.id,
    canvasTab.id,
  ]);

  // Set up sync schedulers to verify trashing cancels in-flight sync and restoring resumes cleanly.
  let prAborted = false;
  let prInventoryCalls = 0;
  let releasePr!: () => void;
  const prStarted = new Promise<void>((resolve) => {
    releasePr = resolve;
  });
  const prGithub = new GitHubPullRequests();
  prGithub.account = async () => "VIEWER";
  prGithub.inventory = async (_repo, signal) => {
    prInventoryCalls++;
    if (prInventoryCalls === 1) {
      releasePr();
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          prAborted = true;
          reject(new Error("aborted"));
        });
      });
    }
    return {
      repository: repo,
      queriedRepository: repo,
      viewer: "viewer",
      account: "VIEWER",
      startedAt: stamp,
      cost: 1,
      prs: [],
    };
  };
  prGithub.initialInventory = async (r, signal) => prGithub.inventory(r, signal);
  prGithub.enrichInventory = async () => ({
    repository: repo,
    queriedRepository: repo,
    viewer: "viewer",
    account: "VIEWER",
    startedAt: stamp,
    cost: 1,
    prs: [],
    closed: new Map(),
  });
  const prSync = new PullRequestSync(f.server.store.pullRequests, prGithub);
  let wsAborted = false;
  let wsCalls = 0;
  let releaseWs!: () => void;
  const wsStarted = new Promise<void>((resolve) => {
    releaseWs = resolve;
  });
  const wsTransport: GitHubTransport = {
    graphql: async (_query, _variables, signal) => {
      wsCalls++;
      if (wsCalls === 1) {
        releaseWs();
        await new Promise<void>((_resolve, reject) => {
          signal?.addEventListener("abort", () => {
            wsAborted = true;
            reject(new Error("aborted"));
          });
        });
      }
      throw new Error("unexpected");
    },
    rest: async () => {
      throw new Error("unused");
    },
    prDiff: async () => "",
    account: async () => "VIEWER",
    setHooks: () => {},
  };
  const wsSync = new GitHubWorkspaceSync(
    f.server.store.githubWorkspaces,
    new WorkspaceGitHubClient(wsTransport),
  );
  cleanup.push(async () => {
    prSync.cancelPending();
    wsSync.cancelPending();
  });

  const removedIds: string[] = [];
  f.lifecycle.onRemoved = (ids) => {
    removedIds.push(...ids);
    prSync.cancelTabs(ids);
    wsSync.cancelTabs(ids);
  };

  void prSync.sync(prTab.id).catch(() => {});
  void wsSync.sync(wsTab.id).catch(() => {});
  await Promise.all([prStarted, wsStarted]);

  // Hide PR tab to drawer first, then explicitly trash both tabs.
  await f.lifecycle.setTabHidden(prTab.id, true);
  await f.lifecycle.closeTab(prTab.id);
  await f.lifecycle.closeTab(wsTab.id);
  expect(removedIds).toEqual([prTab.id, wsTab.id]);
  expect(prAborted).toBe(true);
  expect(wsAborted).toBe(true);
  expect(await f.server.store.pullRequests.configuredTabs()).toEqual([]);
  expect(await f.server.store.githubWorkspaces.configuredTabs()).toEqual([]);

  // While trashed, names remain reserved and domain/publication writes are rejected.
  await expect(
    f.client.publish(
      "another-pr",
      {
        name: "pr-inbox",
        title: "Duplicate",
        kind: "pull-requests",
        mediaType: "text/html",
        fileName: "dup.html",
        expectedRevision: 0,
      },
      Buffer.from("<h1>Dup</h1>"),
    ),
  ).rejects.toMatchObject({ status: 409 });
  await expect(f.server.store.githubWorkspaces.snapshot("gh-ws")).rejects.toMatchObject({
    status: 409,
  });

  // Trashed pull-requests and github-workspace tabs stay trashed across restart.
  prSync.cancelPending();
  wsSync.cancelPending();
  await f.server.close();
  const restarted = await ArtifactStore.open(join(f.directory, "artifacts"));
  cleanup.push(() => restarted.close());
  const retainedAfterRestart = await restarted.retainedTabs();
  expect(retainedAfterRestart.find((entry) => entry.tab.id === prTab.id)?.trashedAt).not.toBeNull();
  expect(retainedAfterRestart.find((entry) => entry.tab.id === wsTab.id)?.trashedAt).not.toBeNull();

  // Restore the previously hidden PR tab: returns visible with UUID, permanence, and data intact.
  const restoredPr = await restarted.restoreTab(prTab.id);
  expect(restoredPr.id).toBe(prTab.id);
  expect(restoredPr.hidden).toBe(false);
  expect(retainedAfterRestart.find((entry) => entry.tab.id === prTab.id)?.permanent).toBe(true);
  const restoredSnapshot = await restarted.pullRequests.snapshot("pr-inbox");
  expect(restoredSnapshot.prs[0].local.note).toBe("Check edge cases before merging.");
  expect(restoredSnapshot.prs[0].local.snooze?.wakeOnNewCommit).toBe(true);
  expect((await restarted.pullRequests.configuredTabs()).map((entry) => entry.tabId)).toEqual([
    prTab.id,
  ]);

  // Re-trash PR tab and trash canvas, then verify concrete local-only trashSummary counts
  // on the retention snapshot.
  await restarted.trashTab(prTab.id, now + 100);
  await restarted.trashTab(canvasTab.id, now + 200);
  const snapshot = await restarted.retentionSnapshot();
  const trashedEntries = snapshot.tabs
    .filter((entry) => entry.trashedAt !== null)
    .map((entry) => ({ id: entry.tab.id, trashedAt: entry.trashedAt! }));
  expect(snapshot.trashSummary).toEqual({
    tabs: 3,
    notes: 2,
    snoozes: 2,
    canvases: 1,
    cards: 2,
    apps: 0,
    vfsFiles: 0,
  });

  // Emptying Trashcan cascades cleanly through all backing SQLite tables.
  expect(await restarted.emptyTrash(trashedEntries)).toHaveLength(3);
  expect((await restarted.retentionSnapshot()).trashSummary).toEqual(EMPTY_TRASH_SUMMARY);
  const db = new DatabaseSync(restarted.filename, { readOnly: true });
  try {
    expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      db.prepare("SELECT count(*) AS count FROM live_tabs WHERE opened = 1").get()?.count,
    ).toBe(0);
    for (const table of [
      "artifacts",
      "pull_requests_state",
      "pull_requests_current",
      "pull_requests_receipts",
      "pull_requests_pr_state",
      "github_workspace_state",
      "github_workspace_issues",
      "github_workspace_prs",
      "canvas_boards",
      "canvas_cards",
    ])
      expect(db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count, table).toBe(0);
  } finally {
    db.close();
  }
});

test("trashing one shared-repo github-workspace tab mid-sync clears its syncing state atomically while the sibling finishes", async () => {
  const f = await fixture();
  const groupId = (await f.lifecycle.workspace()).groups[0].id;
  const repo = { owner: "example", name: "shared-repo" };
  const stamp = "2026-10-02T00:00:00.000Z";

  const openWorkspace = async (name: string) => {
    const artifact = await f.client.publish(
      name,
      {
        name,
        title: name,
        kind: "github-workspace",
        mediaType: "text/html",
        fileName: `${name}.html`,
        expectedRevision: 0,
      },
      Buffer.from(`<h1>${name}</h1>`),
    );
    const snapshot = await f.server.store.githubWorkspaces.snapshot(name);
    const tab = (await f.lifecycle.openTab(
      {
        id: snapshot.tabId,
        groupId,
        type: "github-workspace",
        title: name,
        state: { version: 1, data: { artifactId: artifact.id } },
      },
      artifact.revision,
    ))!;
    await f.server.store.githubWorkspaces.command({
      name,
      tabId: tab.id,
      requestId: crypto.randomUUID(),
      action: "configure",
      repository: repo,
    });
    return tab;
  };

  const tabA = await openWorkspace("shared-a");
  const tabB = await openWorkspace("shared-b");

  let inFlightStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    inFlightStarted = resolve;
  });
  let releaseSync!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseSync = resolve;
  });
  let aborted = false;

  const client = new WorkspaceGitHubClient({
    graphql: async () => {
      throw new Error("unused");
    },
    rest: async () => {
      throw new Error("unused");
    },
    prDiff: async () => "",
    account: async () => "VIEWER",
    setHooks: () => {},
  });
  client.readOpenPullRequests = async (repository, signal) => {
    signal.addEventListener("abort", () => {
      aborted = true;
    });
    inFlightStarted();
    await gate;
    signal.throwIfAborted();
    return { repository, viewer: "viewer", prs: [], cost: 1 };
  };
  client.readRepoDelta = async () => ({
    milestones: [],
    issues: [],
    boardUpdatedAt: null,
    boardError: null,
    cost: 1,
  });
  client.readOpenIssueSweep = async () => ({ issues: [], cost: 1 });

  const wsSync = new GitHubWorkspaceSync(f.server.store.githubWorkspaces, client);
  cleanup.push(async () => wsSync.cancelPending());
  f.lifecycle.onRemoved = (ids) => wsSync.cancelTabs(ids);

  const syncPromise = wsSync.sync(tabB.id);
  await started;

  // Both tabs entered syncing before Tab A is trashed.
  const beforeTrashA = await f.server.store.githubWorkspaces.snapshot("shared-a");
  const beforeTrashB = await f.server.store.githubWorkspaces.snapshot("shared-b");
  expect(beforeTrashA.sync.state).toBe("syncing");
  expect(beforeTrashB.sync.state).toBe("syncing");

  // Trash Tab A mid-sync while Tab B stays open; the shared group must not abort.
  await f.lifecycle.closeTab(tabA.id);
  expect(aborted).toBe(false);

  // Tab A's SQLite row was reset to idle atomically inside trashTab (with bumped generation).
  const db = new DatabaseSync(f.server.store.filename, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT sync, generation FROM github_workspace_state WHERE tab_id = ?")
      .get(tabA.id) as { sync: string; generation: number };
    expect(JSON.parse(row.sync)).toMatchObject({ state: "idle", error: null });
    expect(row.generation).toBe(beforeTrashA.generation + 1);
  } finally {
    db.close();
  }

  // Let Tab B's sync complete cleanly.
  releaseSync();
  const completedB = await syncPromise;
  expect(completedB.sync.state).toBe("idle");
  expect(completedB.viewer).toBe("viewer");

  // Restore Tab A: returns with sync.state === "idle" (never stuck in "syncing").
  await f.lifecycle.restoreTab(tabA.id);
  const restoredA = await f.server.store.githubWorkspaces.snapshot("shared-a");
  expect(restoredA.sync.state).toBe("idle");
  expect(restoredA.sync.error).toBeNull();

  // Restore also atomically clears a stale syncing row if one existed while trashed.
  await f.lifecycle.closeTab(tabA.id);
  const rw = new DatabaseSync(f.server.store.filename);
  try {
    rw.prepare(
      "UPDATE github_workspace_state SET sync = json_set(sync, '$.state', 'syncing', '$.updatedAt', ?, '$.error', 'stale') WHERE tab_id = ?",
    ).run(stamp, tabA.id);
  } finally {
    rw.close();
  }
  await f.lifecycle.restoreTab(tabA.id);
  const restoredAgain = await f.server.store.githubWorkspaces.snapshot("shared-a");
  expect(restoredAgain.sync.state).toBe("idle");
  expect(restoredAgain.sync.error).toBeNull();
});

test("tab categories classify all 13 plugins and enforce app type-locking and retention snapshots", async () => {
  for (const type of ["prompts", "memory", "harnesses", "sessions", "sketchpad"]) {
    expect(tabCategory({ type }), type).toBe("builtin");
    expect(isBuiltinTab({ type }), type).toBe(true);
    expect(isAlwaysPermanentTab({ type }), type).toBe(true);
    expect(canTrashTab({ type }), type).toBe(false);
    expect(createsPermanentTab({ type }), type).toBe(true);
  }
  for (const type of ["app", "github-workspace", "pull-requests"]) {
    expect(tabCategory({ type }), type).toBe("app");
    expect(isBuiltinTab({ type }), type).toBe(false);
    expect(isAlwaysPermanentTab({ type }), type).toBe(true);
    expect(canTrashTab({ type }), type).toBe(true);
    expect(createsPermanentTab({ type }), type).toBe(true);
  }
  for (const type of ["file", "folder", "plan", "retro", "canvas"]) {
    expect(tabCategory({ type }), type).toBe("document");
    expect(isBuiltinTab({ type }), type).toBe(false);
    expect(isAlwaysPermanentTab({ type }), type).toBe(false);
    expect(canTrashTab({ type }), type).toBe(true);
    expect(createsPermanentTab({ type }), type).toBe(type === "canvas");
  }

  const f = await fixture();
  const groupId = (await f.lifecycle.workspace()).groups[0].id;
  const snapshots: RetentionSnapshot[] = [];
  f.lifecycle.onRetentionChanged = (snapshot) => snapshots.push(snapshot);

  const prArtifact = await f.client.publish(
    "locked-pr",
    {
      name: "locked-pr",
      title: "Locked PRs",
      kind: "pull-requests",
      mediaType: "text/html",
      fileName: "inbox.html",
      expectedRevision: 0,
    },
    Buffer.from("<h1>PRs</h1>"),
  );
  const prTabId = (await f.server.store.pullRequests.snapshot("locked-pr")).tabId;

  // App-category artifacts cannot open in another tab type.
  await expect(
    f.lifecycle.openTab(
      {
        id: prTabId,
        groupId,
        type: "file",
        title: "Locked PRs",
        state: { version: 1, data: { artifactId: prArtifact.id } },
      },
      prArtifact.revision,
    ),
  ).rejects.toThrow("Built-in and app artifacts open only in their own tab type.");

  const prTab = (await f.lifecycle.openTab(
    {
      id: prTabId,
      groupId,
      type: "pull-requests",
      title: "Locked PRs",
      state: { version: 1, data: { artifactId: prArtifact.id } },
    },
    prArtifact.revision,
  ))!;

  // Opening a non-trashed tab emits a retention snapshot with empty TrashSummary.
  expect(snapshots.at(-1)?.trashSummary).toEqual(EMPTY_TRASH_SUMMARY);

  // App-category tabs reject type changes on openTab and saveWorkspace.
  const rewrittenPr = { ...prTab, type: "file" };
  await expect(f.lifecycle.openTab(rewrittenPr)).rejects.toThrow(
    "Built-in and app artifacts open only in their own tab type.",
  );
  await expect(
    f.lifecycle.saveWorkspace({
      ...(await f.lifecycle.workspace()),
      tabs: [rewrittenPr],
      selected: null,
    }),
  ).rejects.toThrow("type of a built-in or app tab cannot change");

  const appTab = await f.lifecycle.createAppTab({ groupId, title: "Locked App" });
  const rewrittenApp = { ...appTab, type: "canvas", state: { version: 1, data: {} } };
  await expect(f.lifecycle.openTab(rewrittenApp)).rejects.toThrow(
    "type of a built-in or app tab cannot change",
  );
  await expect(
    f.lifecycle.saveWorkspace({
      ...(await f.lifecycle.workspace()),
      tabs: [prTab, rewrittenApp],
      selected: null,
    }),
  ).rejects.toThrow("type of a built-in or app tab cannot change");

  // Trashing the tab emits an updated TrashSummary on the retention snapshot.
  await f.lifecycle.closeTab(prTab.id);
  expect(snapshots.at(-1)?.trashSummary).toEqual({ ...EMPTY_TRASH_SUMMARY, tabs: 1 });
});
