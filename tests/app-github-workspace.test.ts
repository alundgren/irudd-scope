import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { BrowserWindow } from "electron";
import type { ElectronApplication, Page } from "@playwright/test";
import { expect, test, vi } from "vite-plus/test";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { appFrameName } from "../apps/desktop/src/capabilities/contract.ts";
import { AppCapabilitiesService } from "../apps/desktop/src/capabilities/service.ts";
import {
  buildAppGitHubWorkspaceAgentTools,
  formatBoundedIssueDetail,
  formatBoundedPrDetail,
  MAX_GITHUB_TOOL_OUTPUT_BYTES,
} from "../apps/desktop/src/capabilities/github-workspace/agent-tools.ts";
import {
  parseAppGitHubWorkspaceConfig,
  parseRepositorySlug,
} from "../apps/desktop/src/capabilities/github-workspace/config.ts";
import { WorkspaceGitHubClient } from "../apps/desktop/src/capabilities/github-workspace/gh.ts";
import { GitHubWorkspaceSync } from "../apps/desktop/src/capabilities/github-workspace/sync.ts";
import type {
  GitHubRateObservation,
  GitHubTransport,
} from "../apps/desktop/src/capabilities/github-workspace/transport.ts";
import { DesktopLifecycle } from "../apps/desktop/src/lifecycle.ts";
import { DesktopStore } from "../apps/desktop/src/desktop-store.ts";
import { memoryCredentials } from "../apps/desktop/src/credentials.ts";
import { startArtifactServer } from "../apps/desktop/src/library/server.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { codexSchema } from "../apps/desktop/src/card-chat/codex.ts";
import { pane } from "./canvas-fixture.ts";
import { chatTurn, scriptChat, showing, type ChatStep } from "./canvas-prototype-fixture.ts";
import { writeNodeStub } from "./windows-stub.ts";
import { desktopFixture } from "./desktop-fixture.ts";

const GROUP_ID = "00000000-0000-4000-8000-000000000001";
const HEAD_OID = "a".repeat(40);
const BASE_OID = "b".repeat(40);
const NOW_ISO = "2026-12-13T12:00:00.000Z";

function queryDb<T>(settingsDir: string, sql: string, ...params: SQLInputValue[]): T[] {
  const db = new DatabaseSync(join(settingsDir, "artifacts/scope.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

function makeFakeTransport(options?: {
  onGraphql?: (
    query: string,
    vars: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<void> | void;
  prBody?: string;
  prDiffText?: string;
  issueBody?: string;
  issueComments?: { id: string; author: { login: string }; body: string; createdAt: string }[];
}): GitHubTransport & { calls: string[] } {
  const calls: string[] = [];
  let observe: ((obs: GitHubRateObservation) => void) | undefined;
  let beforeRead: ((signal: AbortSignal) => Promise<void> | void) | undefined;

  const rate: GitHubRateObservation = {
    account: "octocat",
    cost: 1,
    limit: 5000,
    remaining: 4990,
    resetAt: "2026-12-13T13:00:00.000Z",
  };

  return {
    calls,
    setHooks(obs, before) {
      observe = obs;
      beforeRead = before;
    },
    async account() {
      calls.push("account");
      return "octocat";
    },
    async graphql<T>(query: string, variables: Record<string, unknown>, signal: AbortSignal) {
      signal.throwIfAborted();
      await beforeRead?.(signal);
      await options?.onGraphql?.(query, variables, signal);
      observe?.(rate);

      if (query.includes("WorkspaceOpenPRs")) {
        calls.push("WorkspaceOpenPRs");
        const owner = String(variables.owner);
        const name = String(variables.name);
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            repository: {
              id: "R_1",
              owner: { login: owner },
              name,
              nameWithOwner: `${owner}/${name}`,
              pullRequests: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "PR_101",
                    number: 101,
                    title: "Add GitHub workspace capability",
                    state: "OPEN",
                    isDraft: false,
                    url: `https://github.com/${owner}/${name}/pull/101`,
                    createdAt: NOW_ISO,
                    updatedAt: NOW_ISO,
                    mergedAt: null,
                    closedAt: null,
                    headRefOid: HEAD_OID,
                    headRefName: "feat/gh-cap",
                    baseRefOid: BASE_OID,
                    additions: 42,
                    deletions: 7,
                    changedFiles: 3,
                    mergeable: "MERGEABLE",
                    author: { login: "alice" },
                    milestone: { id: "M_1" },
                    labels: { nodes: [{ name: "enhancement" }] },
                    reviewRequests: { nodes: [] },
                    reviewDecision: "APPROVED",
                    latestOpinionatedReviews: { nodes: [{ state: "APPROVED" }] },
                    reviewThreads: { nodes: [] },
                    commits: {
                      nodes: [
                        {
                          commit: {
                            oid: HEAD_OID,
                            statusCheckRollup: { state: "SUCCESS", commit: { oid: HEAD_OID } },
                          },
                        },
                      ],
                    },
                    closingIssuesReferences: { nodes: [{ id: "I_201" }] },
                    isMergeQueueEnabled: false,
                    mergeQueue: null,
                    mergeQueueEntry: null,
                  },
                ],
              },
            },
          } as unknown as T,
          observation: rate,
        };
      }

      if (query.includes("WorkspaceRepoDelta")) {
        calls.push("WorkspaceRepoDelta");
        const owner = String(variables.owner);
        const name = String(variables.name);
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            repository: {
              id: "R_1",
              owner: { login: owner },
              name,
              nameWithOwner: `${owner}/${name}`,
              milestones: {
                nodes: [
                  {
                    id: "M_1",
                    number: 1,
                    title: "v1.0",
                    description: "Initial release",
                    state: "OPEN",
                    dueOn: null,
                    updatedAt: NOW_ISO,
                    open: { totalCount: 1 },
                    closed: { totalCount: 0 },
                  },
                ],
              },
              issues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "I_201",
                    number: 201,
                    title: "Support read-only GitHub facts in app tabs",
                    state: "OPEN",
                    stateReason: null,
                    url: `https://github.com/${owner}/${name}/issues/201`,
                    createdAt: NOW_ISO,
                    updatedAt: NOW_ISO,
                    closedAt: null,
                    author: { login: "bob" },
                    issueType: null,
                    milestone: { id: "M_1" },
                    parent: null,
                    subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                    issueDependenciesSummary: { blockedBy: 0, blocking: 0 },
                  },
                ],
              },
            },
            ...(variables.boardOrg
              ? { orgBoard: { projectV2: { id: "PVT_7", updatedAt: NOW_ISO } } }
              : {}),
            ...(variables.boardUser
              ? { userBoard: { projectV2: { id: "PVT_7", updatedAt: NOW_ISO } } }
              : {}),
          } as unknown as T,
          observation: rate,
        };
      }

      if (query.includes("WorkspaceOpenIssuesSweep")) {
        calls.push("WorkspaceOpenIssuesSweep");
        const owner = String(variables.owner);
        const name = String(variables.name);
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            repository: {
              issues: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    id: "I_201",
                    number: 201,
                    title: "Support read-only GitHub facts in app tabs",
                    state: "OPEN",
                    stateReason: null,
                    url: `https://github.com/${owner}/${name}/issues/201`,
                    createdAt: NOW_ISO,
                    updatedAt: NOW_ISO,
                    closedAt: null,
                    author: { login: "bob" },
                    issueType: null,
                    milestone: { id: "M_1" },
                    parent: null,
                    subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                    issueDependenciesSummary: { blockedBy: 0, blocking: 0 },
                  },
                ],
              },
            },
          } as unknown as T,
          observation: rate,
        };
      }

      if (query.includes("WorkspaceHydrateIssues")) {
        calls.push("WorkspaceHydrateIssues");
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            nodes: [
              {
                id: "I_201",
                number: 201,
                title: "Support read-only GitHub facts in app tabs",
                state: "OPEN",
                stateReason: null,
                url: "https://github.com/example/project/issues/201",
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
                closedAt: null,
                author: { login: "bob" },
                issueType: null,
                milestone: { id: "M_1" },
                parent: null,
                subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                issueDependenciesSummary: { blockedBy: 0, blocking: 0 },
                assignees: { nodes: [{ login: "alice" }] },
                labels: { nodes: [{ name: "enhancement" }] },
                blockedBy: { nodes: [] },
                blocking: { nodes: [] },
                closedByPullRequestsReferences: { nodes: [] },
              },
            ],
          } as unknown as T,
          observation: rate,
        };
      }

      if (query.includes("WorkspaceBoardSchema")) {
        calls.push("WorkspaceBoardSchema");
        const boardOwner = String(variables.boardOwner);
        const boardNumber = Number(variables.boardNumber);
        const proj = {
          id: "PVT_7",
          number: boardNumber,
          title: "Delivery Board",
          url: `https://github.com/orgs/${boardOwner}/projects/${boardNumber}`,
          updatedAt: NOW_ISO,
          fields: {
            nodes: [
              {
                id: "F_STATUS",
                name: "Status",
                dataType: "SINGLE_SELECT",
                options: [{ id: "OPT_1", name: "In Progress", color: "BLUE", description: null }],
              },
            ],
          },
          views: {
            nodes: [{ id: "V_1", number: 1, name: "Board", layout: "BOARD_LAYOUT", filter: null }],
          },
        };
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            ...(variables.boardOrg
              ? { orgBoard: { projectV2: proj } }
              : { userBoard: { projectV2: proj } }),
          } as unknown as T,
          observation: rate,
        };
      }

      if (query.includes("WorkspaceBoardItems")) {
        calls.push("WorkspaceBoardItems");
        const proj = {
          id: "PVT_7",
          updatedAt: NOW_ISO,
          items: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "PVTI_1",
                type: "ISSUE",
                isArchived: false,
                createdAt: NOW_ISO,
                updatedAt: NOW_ISO,
                content: { __typename: "Issue", id: "I_201" },
                fieldValues: {
                  nodes: [
                    {
                      __typename: "ProjectV2ItemFieldSingleSelectValue",
                      name: "In Progress",
                      optionId: "OPT_1",
                      updatedAt: NOW_ISO,
                      field: { id: "F_STATUS", name: "Status" },
                    },
                  ],
                },
              },
            ],
          },
        };
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            ...(variables.boardOrg
              ? { orgBoard: { projectV2: proj } }
              : { userBoard: { projectV2: proj } }),
          } as unknown as T,
          observation: rate,
        };
      }

      if (query.includes("WorkspacePRView")) {
        calls.push("WorkspacePRView");
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            repository: {
              pullRequest: {
                id: "PR_101",
                state: "OPEN",
                headRefOid: HEAD_OID,
                baseRefOid: BASE_OID,
                body: options?.prBody ?? "Detailed PR summary for #101.",
              },
            },
          } as unknown as T,
          observation: rate,
        };
      }

      if (query.includes("WorkspaceIssueDetail")) {
        calls.push("WorkspaceIssueDetail");
        return {
          data: {
            viewer: { login: "octocat" },
            rateLimit: rate,
            node: {
              id: "I_201",
              body: options?.issueBody ?? "Detailed issue specification for #201.",
              comments: {
                nodes: options?.issueComments ?? [
                  {
                    id: "IC_1",
                    author: { login: "alice" },
                    body: "Working on this now.",
                    createdAt: NOW_ISO,
                  },
                ],
              },
              timelineItems: {
                nodes: [
                  {
                    __typename: "MilestonedEvent",
                    createdAt: NOW_ISO,
                    actor: { login: "bob" },
                    milestoneTitle: "v1.0",
                  },
                ],
              },
            },
          } as unknown as T,
          observation: rate,
        };
      }

      throw new Error(`Unexpected GraphQL query: ${query.slice(0, 80)}`);
    },
    async rest<T>(path: string, signal: AbortSignal) {
      signal.throwIfAborted();
      calls.push(`rest:${path}`);
      if (path.includes("/files")) {
        return [
          {
            filename: "apps/desktop/src/capabilities/registry.ts",
            sha: HEAD_OID,
            additions: 12,
            deletions: 2,
            status: "modified",
          },
        ] as unknown as T;
      }
      if (path.includes("/reviews")) {
        return [
          {
            id: 501,
            user: { login: "reviewer" },
            state: "APPROVED",
            body: "Looks great!",
            submitted_at: NOW_ISO,
            commit_id: HEAD_OID,
          },
        ] as unknown as T;
      }
      return [] as unknown as T;
    },
    async prDiff(_owner, _name, number, signal) {
      signal.throwIfAborted();
      calls.push(`prDiff:${number}`);
      return options?.prDiffText ?? "diff --git a/a.ts b/a.ts\n+export const ok = true;\n";
    },
  };
}

test("validates host-owned GitHub workspace config and repository slugs", () => {
  expect(parseRepositorySlug("acme/widgets")).toEqual({ owner: "acme", name: "widgets" });
  expect(() => parseRepositorySlug("acme")).toThrow(/owner\/name/);
  expect(() => parseRepositorySlug("acme/a/b")).toThrow(/owner\/name/);
  expect(() => parseRepositorySlug("bad owner/repo")).toThrow(/valid GitHub repository/);

  expect(parseAppGitHubWorkspaceConfig({})).toEqual({});
  expect(
    parseAppGitHubWorkspaceConfig({
      repository: { owner: "acme", name: "widgets" },
      board: { owner: "acme", ownerType: "organization", number: 7 },
    }),
  ).toEqual({
    repository: { owner: "acme", name: "widgets" },
    board: { owner: "acme", ownerType: "organization", number: 7 },
  });
  expect(() =>
    parseAppGitHubWorkspaceConfig({
      board: { owner: "acme", ownerType: "organization", number: 7 },
    }),
  ).toThrow(/Configure a repository/);
  expect(() => parseAppGitHubWorkspaceConfig({ extra: 1 })).toThrow(/Unknown GitHub workspace/);
});

test("shared GitHubWorkspaceStore and Sync enforce dependencies, serve standalone and app tabs together, cancel on revoke/trash, and cascade on empty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-gh-cap-unit-"));
  const server = await startArtifactServer({
    directory: join(dir, "artifacts"),
    token: "synthetic-github-workspace-token",
    port: 0,
  });
  const desktopStore = new DesktopStore(join(dir, "desktop"), memoryCredentials());
  await desktopStore.load();
  const lifecycle = new DesktopLifecycle(server.store, desktopStore);
  await lifecycle.recover();
  const transport = makeFakeTransport();
  const sync = new GitHubWorkspaceSync(
    server.store.githubWorkspaces,
    new WorkspaceGitHubClient(transport),
  );
  server.store.githubWorkspaces.setHandlers({
    sync: (tabId) => sync.sync(tabId),
    prDetail: (tabId, nodeId, captured, signal) => sync.prDetail(tabId, nodeId, captured, signal),
    issueDetail: (tabId, nodeId, signal) => sync.issueDetail(tabId, nodeId, signal),
  });

  try {
    // 1. Standalone github-workspace artifact tab + POST /v1/github-workspace still works identically.
    const client = new ScopeClient(server.url, "synthetic-github-workspace-token");
    await client.publish(
      "standalone-ws",
      {
        name: "standalone-ws",
        title: "Standalone Workspace",
        kind: "github-workspace",
        mediaType: "text/html",
        fileName: "ws.html",
        expectedRevision: 0,
      },
      Buffer.from("<h1>Standalone</h1>"),
    );
    const readStandalone = await client.githubWorkspace({ action: "read", name: "standalone-ws" });
    expect(readStandalone.type).toBe("snapshot");
    if (readStandalone.type !== "snapshot") throw new Error("Expected snapshot");
    const standaloneTabId = readStandalone.snapshot.tabId;
    await client.githubWorkspace({
      action: "configure",
      name: "standalone-ws",
      tabId: standaloneTabId,
      requestId: randomUUID(),
      repository: { owner: "example", name: "project" },
    });

    // 2. Create an app tab and verify dependency enforcement on github-workspace.
    const appTab = await server.store.createAppTab({ groupId: GROUP_ID, title: "GitHub App" });
    const initialGrants = await server.store.appCapabilities.readGrants(appTab.id);
    expect(initialGrants.grants["external-links"].enabled).toBe(true);
    expect(initialGrants.grants.vfs.enabled).toBe(false);
    expect(initialGrants.grants["github-workspace"].enabled).toBe(false);

    // Disable external-links first to prove BOTH external-links and vfs auto-enable together.
    await server.store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "external-links",
      enabled: false,
    });
    const enabledRes = await server.store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "github-workspace",
      enabled: true,
      config: {
        repository: { owner: "example", name: "project" },
        board: { owner: "example", ownerType: "organization", number: 7 },
      },
    });
    expect(enabledRes.ok).toBe(true);
    if (!enabledRes.ok) throw new Error("Expected ok");
    expect(enabledRes.autoEnabled).toEqual(["external-links", "vfs"]);
    expect(enabledRes.snapshot.grants["external-links"].enabled).toBe(true);
    expect(enabledRes.snapshot.grants.vfs.enabled).toBe(true);
    expect(enabledRes.snapshot.grants["github-workspace"].enabled).toBe(true);

    // Disabling external-links or vfs while github-workspace is enabled is blocked without cascade.
    const blockLinks = await server.store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "external-links",
      enabled: false,
    });
    expect(blockLinks.ok).toBe(false);
    if (!blockLinks.ok) expect(blockLinks.blockedBy).toEqual(["github-workspace"]);

    const blockVfs = await server.store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "vfs",
      enabled: false,
    });
    expect(blockVfs.ok).toBe(false);
    if (!blockVfs.ok) expect(blockVfs.blockedBy).toEqual(["github-workspace"]);

    // 3. Configure app tab backing row and sync both standalone and app tabs through one scheduler.
    const tabEvents: string[] = [];
    const stopWatch = server.store.githubWorkspaces.onTabChange((id) => tabEvents.push(id));
    await server.store.githubWorkspaces.configureTab(appTab.id, {
      repository: { owner: "example", name: "project" },
      board: { owner: "example", ownerType: "organization", number: 7 },
    });
    const configured = await server.store.githubWorkspaces.configuredTabs();
    expect(configured.map((row) => row.tabId).sort()).toEqual([standaloneTabId, appTab.id].sort());

    const syncedStandalone = await client.githubWorkspace({
      action: "sync",
      name: "standalone-ws",
      tabId: standaloneTabId,
      requestId: randomUUID(),
    });
    expect(syncedStandalone.type).toBe("snapshot");
    if (syncedStandalone.type === "snapshot") {
      expect(syncedStandalone.snapshot.prs).toHaveLength(1);
      expect(syncedStandalone.snapshot.issues).toHaveLength(1);
    }

    const syncedApp = await server.store.githubWorkspaces.syncTab(appTab.id);
    expect(syncedApp.repository).toEqual({ owner: "example", name: "project" });
    expect(syncedApp.board?.number).toBe(7);
    expect(syncedApp.prs).toHaveLength(1);
    expect(syncedApp.issues).toHaveLength(1);
    expect(syncedApp.milestones).toHaveLength(1);
    expect(tabEvents).toContain(appTab.id);
    stopWatch();

    // 4. Cascade-disabling vfs turns off github-workspace and excludes the app tab from configuredTabs.
    const cascaded = await server.store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "vfs",
      enabled: false,
      cascade: true,
    });
    expect(cascaded.ok).toBe(true);
    if (cascaded.ok) {
      expect(cascaded.disabled).toEqual(["github-workspace", "vfs"]);
    }
    sync.cancelTabs([appTab.id]);
    expect((await server.store.githubWorkspaces.configuredTabs()).map((row) => row.tabId)).toEqual([
      standaloneTabId,
    ]);

    // 5. Re-enable, trash the app tab, empty Trashcan, and confirm ON DELETE CASCADE clears rows.
    await server.store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "github-workspace",
      enabled: true,
    });
    await lifecycle.closeTab(appTab.id);
    sync.cancelTabs([appTab.id]);
    const retained = await server.store.retainedTabs();
    const trashedApp = retained.find((entry) => entry.tab.id === appTab.id);
    expect(trashedApp?.trashedAt).not.toBeNull();
    await server.store.emptyTrash([{ id: appTab.id, trashedAt: trashedApp!.trashedAt! }]);

    const db = new DatabaseSync(server.store.filename, { readOnly: true });
    try {
      const counts = db
        .prepare("SELECT count(*) AS n FROM github_workspace_state WHERE tab_id = ?")
        .get(appTab.id) as { n: number };
      expect(counts.n).toBe(0);
    } finally {
      db.close();
    }
  } finally {
    sync.cancelPending();
    server.store.githubWorkspaces.setHandlers(undefined);
    await desktopStore.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("github_* agent tools enforce 64 KiB output bounds, validate Codex schemas, and log denied calls when revoked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-gh-tools-unit-"));
  const store = await ArtifactStore.open(dir);
  const giantBody = "B".repeat(90_000);
  const giantDiff =
    "diff --git a/big.ts b/big.ts\n" + "+const line = 'x'.repeat(200);\n".repeat(4500);
  const transport = makeFakeTransport({
    prBody: giantBody,
    prDiffText: giantDiff,
    issueBody: giantBody,
    issueComments: Array.from({ length: 40 }, (_, i) => ({
      id: `IC_${i}`,
      author: { login: "alice" },
      body: `Comment ${i}: ` + "C".repeat(3000),
      createdAt: NOW_ISO,
    })),
  });
  const sync = new GitHubWorkspaceSync(
    store.githubWorkspaces,
    new WorkspaceGitHubClient(transport),
  );
  store.githubWorkspaces.setHandlers({
    sync: (tabId) => sync.sync(tabId),
    prDetail: (tabId, nodeId, captured, signal) => sync.prDetail(tabId, nodeId, captured, signal),
    issueDetail: (tabId, nodeId, signal) => sync.issueDetail(tabId, nodeId, signal),
  });

  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Tools App" });
    await store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "github-workspace",
      enabled: true,
      config: { repository: { owner: "example", name: "giant" } },
    });
    await store.githubWorkspaces.configureTab(appTab.id, {
      repository: { owner: "example", name: "giant" },
    });

    // Commit a giant snapshot (250 issues + 250 PRs) directly to verify 64 KiB cap.
    const issues = Array.from({ length: 250 }, (_, i) => ({
      nodeId: i === 0 ? "I_201" : `I_${i + 1000}`,
      number: i + 1,
      title: `Issue #${i + 1}: ${"long-description-".repeat(8)}`,
      state: (i % 5 === 0 ? "closed" : "open") as "open" | "closed",
      stateReason: null,
      author: "bob",
      assignees: ["alice"],
      labels: [i % 2 === 0 ? "bug" : "enhancement"],
      issueType: null,
      milestoneId: null,
      parentIssueId: null,
      subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
      dependenciesSummary: { blockedBy: 0, blocking: 0 },
      blockedByIds: [],
      blockingIds: [],
      linkedPrIds: [],
      url: `https://github.com/example/giant/issues/${i + 1}`,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      closedAt: i % 5 === 0 ? NOW_ISO : null,
    }));
    const prs = Array.from({ length: 250 }, (_, i) => ({
      nodeId: i === 0 ? "PR_101" : `PR_${i + 1000}`,
      number: i === 0 ? 101 : i + 1000,
      title: `PR #${i + 1}: ${"refactor-module-".repeat(8)}`,
      state: "open" as const,
      author: "alice",
      labels: ["enhancement"],
      requestedReviewers: [],
      headOid: HEAD_OID,
      headRefName: `branch-${i}`,
      baseOid: BASE_OID,
      draft: false,
      additions: 100,
      deletions: 20,
      changedFiles: 5,
      milestoneId: null,
      closingIssueIds: [],
      merge: {
        status: "clear" as const,
        headOid: HEAD_OID,
        baseOid: BASE_OID,
        observedAt: NOW_ISO,
      },
      checks: { status: "passing" as const, headOid: HEAD_OID, observedAt: NOW_ISO },
      hasUnresolvedConversations: false,
      url: `https://github.com/example/giant/pull/${i === 0 ? 101 : i + 1000}`,
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
      mergedAt: null,
      closedAt: null,
    }));
    await store.githubWorkspaces.commitSync(appTab.id, {
      repository: { owner: "example", name: "giant" },
      boardRef: null,
      viewer: "octocat",
      milestones: [],
      issues,
      prs,
      board: null,
      lastIssueUpdatedAt: NOW_ISO,
      completedAt: NOW_ISO,
    });

    const tools = buildAppGitHubWorkspaceAgentTools({
      artifacts: store,
      tabId: appTab.id,
      harness: "claude",
      getTurnId: () => "turn-gh-1",
    });
    expect(tools.map((t) => t.name)).toEqual([
      "github_snapshot",
      "github_pr_detail",
      "github_issue_detail",
    ]);
    for (const tool of tools) {
      expect(() => codexSchema(tool.input)).not.toThrow();
    }

    const byName = new Map(tools.map((t) => [t.name, t]));

    // Bounded snapshot stays <= 64 KiB and marks truncated.
    const snapRes = await byName.get("github_snapshot")!.call({ limit: 200 });
    expect(snapRes.ok).toBe(true);
    expect(Buffer.byteLength(snapRes.text, "utf8")).toBeLessThanOrEqual(
      MAX_GITHUB_TOOL_OUTPUT_BYTES,
    );
    const parsedSnap = JSON.parse(snapRes.text) as {
      counts: { openPullRequests: number; totalIssues: number };
      truncated?: boolean;
      pullRequests: unknown[];
      issues: unknown[];
    };
    expect(parsedSnap.counts.openPullRequests).toBe(250);
    expect(parsedSnap.counts.totalIssues).toBe(250);
    expect(parsedSnap.truncated).toBe(true);

    // Filtered snapshot narrows cleanly.
    const filteredRes = await byName.get("github_snapshot")!.call({
      include: ["issues"],
      label: "bug",
      search: "Issue #3:",
    });
    expect(filteredRes.ok).toBe(true);
    const parsedFiltered = JSON.parse(filteredRes.text) as { issues: { number: number }[] };
    expect(parsedFiltered.issues).toHaveLength(1);
    expect(parsedFiltered.issues[0]!.number).toBe(3);

    // Bounded PR detail stays <= 64 KiB even with 200 KiB diff + 90 KiB body.
    const prDetailRes = await byName.get("github_pr_detail")!.call({ nodeId: "PR_101" });
    expect(prDetailRes.ok).toBe(true);
    expect(Buffer.byteLength(prDetailRes.text, "utf8")).toBeLessThanOrEqual(
      MAX_GITHUB_TOOL_OUTPUT_BYTES,
    );
    expect(JSON.parse(prDetailRes.text).truncated).toBe(true);

    // Bounded issue detail stays <= 64 KiB even with huge body + 40 large comments.
    const issueDetailRes = await byName.get("github_issue_detail")!.call({ nodeId: "I_201" });
    expect(issueDetailRes.ok).toBe(true);
    expect(Buffer.byteLength(issueDetailRes.text, "utf8")).toBeLessThanOrEqual(
      MAX_GITHUB_TOOL_OUTPUT_BYTES,
    );
    expect(JSON.parse(issueDetailRes.text).truncated).toBe(true);

    // Regression: JSON-escaped control characters (\u0001 expands 1 byte -> 6 bytes) must still
    // stay strictly <= 64 KiB UTF-8 bytes in both github_pr_detail and github_issue_detail.
    const controlCharBody = "\u0001".repeat(30_000);
    const prControlJson = formatBoundedPrDetail("PR_101", {
      headOid: HEAD_OID,
      fetchedAt: NOW_ISO,
      body: controlCharBody,
      files: [],
      reviews: [
        {
          id: "R_1",
          author: "reviewer",
          state: "COMMENTED",
          body: "\u0001".repeat(5_000),
          submittedAt: NOW_ISO,
          headOid: HEAD_OID,
        },
      ],
      diff: "\u0001".repeat(30_000),
    });
    expect(Buffer.byteLength(prControlJson, "utf8")).toBeLessThanOrEqual(
      MAX_GITHUB_TOOL_OUTPUT_BYTES,
    );
    expect(JSON.parse(prControlJson).truncated).toBe(true);

    const issueControlJson = formatBoundedIssueDetail({
      nodeId: "I_201",
      fetchedAt: NOW_ISO,
      body: controlCharBody,
      comments: Array.from({ length: 10 }, (_, i) => ({
        id: `IC_CTRL_${i}`,
        author: "alice",
        body: "\u0001".repeat(5_000),
        createdAt: NOW_ISO,
      })),
      timeline: [],
    });
    expect(Buffer.byteLength(issueControlJson, "utf8")).toBeLessThanOrEqual(
      MAX_GITHUB_TOOL_OUTPUT_BYTES,
    );
    expect(JSON.parse(issueControlJson).truncated).toBe(true);

    // Revoking github-workspace dynamically denies all three tools and logs actor: "agent:claude".
    await store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "github-workspace",
      enabled: false,
    });
    const deniedSnap = await byName.get("github_snapshot")!.call({});
    const deniedPr = await byName.get("github_pr_detail")!.call({ nodeId: "PR_101" });
    const deniedIssue = await byName.get("github_issue_detail")!.call({ nodeId: "I_201" });
    expect(deniedSnap).toEqual({
      ok: false,
      text: 'Capability "github-workspace" is turned off for this app.',
    });
    expect(deniedPr.ok).toBe(false);
    expect(deniedIssue.ok).toBe(false);

    const log = await store.appCapabilities.readLog(appTab.id, 50);
    const deniedEntries = log.filter((entry) => entry.status === "denied");
    expect(deniedEntries).toHaveLength(3);
    expect(deniedEntries.every((entry) => entry.actor === "agent:claude")).toBe(true);
    expect(deniedEntries.every((entry) => entry.causeId === "turn-gh-1")).toBe(true);
    // Log entries never store huge snapshot payloads.
    for (const entry of log) {
      expect(Buffer.byteLength(JSON.stringify(entry.args), "utf8")).toBeLessThanOrEqual(2048);
    }
  } finally {
    sync.cancelPending();
    store.githubWorkspaces.setHandlers(undefined);
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("github_pr_detail and github_issue_detail tools stay strictly <= 64 KiB with \\u0001-filled bodies", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-gh-tools-ctrl-"));
  const store = await ArtifactStore.open(dir);
  const controlBody = "\u0001".repeat(25_000);
  const transport = makeFakeTransport({
    prBody: controlBody,
    prDiffText: "\u0001".repeat(25_000),
    issueBody: controlBody,
    issueComments: Array.from({ length: 10 }, (_, i) => ({
      id: `IC_CTRL_${i}`,
      author: { login: "alice" },
      body: "\u0001".repeat(5_000),
      createdAt: NOW_ISO,
    })),
  });
  const sync = new GitHubWorkspaceSync(
    store.githubWorkspaces,
    new WorkspaceGitHubClient(transport),
  );
  store.githubWorkspaces.setHandlers({
    sync: (tabId) => sync.sync(tabId),
    prDetail: (tabId, nodeId, captured, signal) => sync.prDetail(tabId, nodeId, captured, signal),
    issueDetail: (tabId, nodeId, signal) => sync.issueDetail(tabId, nodeId, signal),
  });

  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Control Chars App" });
    await store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "github-workspace",
      enabled: true,
      config: { repository: { owner: "example", name: "project" } },
    });
    await store.githubWorkspaces.configureTab(appTab.id, {
      repository: { owner: "example", name: "project" },
    });
    await store.githubWorkspaces.syncTab(appTab.id);

    const tools = buildAppGitHubWorkspaceAgentTools({
      artifacts: store,
      tabId: appTab.id,
      harness: "claude",
      getTurnId: () => "turn-ctrl-1",
    });
    const byName = new Map(tools.map((t) => [t.name, t]));

    const prRes = await byName.get("github_pr_detail")!.call({ nodeId: "PR_101" });
    expect(prRes.ok).toBe(true);
    expect(Buffer.byteLength(prRes.text, "utf8")).toBeLessThanOrEqual(MAX_GITHUB_TOOL_OUTPUT_BYTES);
    expect(JSON.parse(prRes.text).truncated).toBe(true);

    const issueRes = await byName.get("github_issue_detail")!.call({ nodeId: "I_201" });
    expect(issueRes.ok).toBe(true);
    expect(Buffer.byteLength(issueRes.text, "utf8")).toBeLessThanOrEqual(
      MAX_GITHUB_TOOL_OUTPUT_BYTES,
    );
    expect(JSON.parse(issueRes.text).truncated).toBe(true);
  } finally {
    sync.cancelPending();
    store.githubWorkspaces.setHandlers(undefined);
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AppCapabilitiesService enforces per-tab cooldown on rapid repeated githubWorkspace.sync() calls", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-gh-sync-cooldown-"));
  const store = await ArtifactStore.open(dir);
  const transport = makeFakeTransport();
  const sync = new GitHubWorkspaceSync(
    store.githubWorkspaces,
    new WorkspaceGitHubClient(transport),
  );
  let syncInvocations: string[] = [];
  store.githubWorkspaces.setHandlers({
    sync: async (tabId) => {
      syncInvocations.push(tabId);
      return sync.sync(tabId);
    },
    prDetail: (tabId, nodeId, captured, signal) => sync.prDetail(tabId, nodeId, captured, signal),
    issueDetail: (tabId, nodeId, signal) => sync.issueDetail(tabId, nodeId, signal),
  });

  let service: AppCapabilitiesService | undefined;
  try {
    const tab1 = await store.createAppTab({ groupId: GROUP_ID, title: "App One" });
    const tab2 = await store.createAppTab({ groupId: GROUP_ID, title: "App Two" });
    for (const tab of [tab1, tab2]) {
      await store.appCapabilities.setGrant({
        tabId: tab.id,
        capability: "github-workspace",
        enabled: true,
        config: { repository: { owner: "example", name: "project" } },
      });
      await store.githubWorkspaces.configureTab(tab.id, {
        repository: { owner: "example", name: "project" },
      });
    }

    const chan1 = "chan-sync-1";
    const chan2 = "chan-sync-2";
    const mainFrame: Record<string, unknown> = {
      frameTreeNodeId: 0,
      url: "scope://app/index.html",
      frames: [] as unknown[],
    };
    const frame1 = {
      frameTreeNodeId: 11,
      name: appFrameName(tab1.id, chan1),
      url: "about:srcdoc",
      isDestroyed: () => false,
      parent: mainFrame,
    };
    const frame2 = {
      frameTreeNodeId: 12,
      name: appFrameName(tab2.id, chan2),
      url: "about:srcdoc",
      isDestroyed: () => false,
      parent: mainFrame,
    };
    mainFrame.frames = [frame1, frame2];
    const fakeWindow = {
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        on: vi.fn(),
        once: vi.fn(),
        removeListener: vi.fn(),
        mainFrame,
      },
    };

    let clock = 100_000;
    const svc = new AppCapabilitiesService({
      window: fakeWindow as unknown as BrowserWindow,
      artifacts: store,
      workspace: async () => ({
        version: 3,
        groups: [{ id: GROUP_ID, owner: { kind: "workspace", id: GROUP_ID } }],
        tabs: [tab1, tab2],
        selected: tab1.id,
      }),
      githubWorkspaceSync: sync,
      openExternal: async () => {},
      now: () => clock,
      githubSyncCooldownMs: 30_000,
    });
    service = svc;

    await svc.registerFrame({ tabId: tab1.id, channel: chan1, windowId: "main" });
    await svc.registerFrame({ tabId: tab2.id, channel: chan2, windowId: "main" });

    // Rapid repeated sync calls on tab1 only invoke GitHub sync once.
    const first = await svc.invoke({
      tabId: tab1.id,
      channel: chan1,
      capability: "github-workspace",
      method: "sync",
      args: {},
    });
    expect(first.ok).toBe(true);
    expect(syncInvocations).toEqual([tab1.id]);

    clock += 1_000;
    const second = await svc.invoke({
      tabId: tab1.id,
      channel: chan1,
      capability: "github-workspace",
      method: "sync",
      args: {},
    });
    clock += 5_000;
    const third = await svc.invoke({
      tabId: tab1.id,
      channel: chan1,
      capability: "github-workspace",
      method: "sync",
      args: {},
    });
    expect(second.ok).toBe(true);
    expect(third.ok).toBe(true);
    expect(syncInvocations).toEqual([tab1.id]);
    if (first.ok && second.ok) {
      expect(second.result).toEqual(first.result);
    }

    // Cooldown is per-tab: tab2 is allowed to sync immediately.
    const tab2Sync = await svc.invoke({
      tabId: tab2.id,
      channel: chan2,
      capability: "github-workspace",
      method: "sync",
      args: {},
    });
    expect(tab2Sync.ok).toBe(true);
    expect(syncInvocations).toEqual([tab1.id, tab2.id]);

    // Activity log clearly records the skipped cooldown calls.
    const tab1Log = await store.appCapabilities.readLog(tab1.id, 20);
    const cooldownEntries = tab1Log.filter(
      (entry) => entry.method === "sync" && entry.detail?.includes("cooldown"),
    );
    expect(cooldownEntries).toHaveLength(2);

    // Once the 30s cooldown elapses, tab1 can trigger a fresh sync again.
    clock += 30_000;
    const afterCooldown = await svc.invoke({
      tabId: tab1.id,
      channel: chan1,
      capability: "github-workspace",
      method: "sync",
      args: {},
    });
    expect(afterCooldown.ok).toBe(true);
    expect(syncInvocations).toEqual([tab1.id, tab2.id, tab1.id]);
  } finally {
    service?.dispose();
    sync.cancelPending();
    store.githubWorkspaces.setHandlers(undefined);
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function createFakeGhExecutable(binDir: string, logPath: string) {
  mkdirSync(binDir, { recursive: true });
  const script = `import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = args.includes("-") ? readFileSync(0, "utf8") : "";
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + "\\n");

const NOW = ${JSON.stringify(NOW_ISO)};
const HEAD = ${JSON.stringify(HEAD_OID)};
const BASE = ${JSON.stringify(BASE_OID)};
const RATE = { cost: 1, limit: 5000, remaining: 4990, resetAt: "2026-12-13T13:00:00.000Z" };

function respondJson(obj) {
  process.stdout.write("HTTP/2.0 200 OK\\r\\nContent-Type: application/json\\r\\n\\r\\n" + JSON.stringify(obj));
}

if (args[0] === "api" && args[1] === "graphql") {
  const { query, variables } = JSON.parse(stdin);
  if (query.includes("WorkspaceOpenPRs")) {
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        repository: {
          id: "R_1",
          owner: { login: variables.owner },
          name: variables.name,
          nameWithOwner: variables.owner + "/" + variables.name,
          pullRequests: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "PR_101",
                number: 101,
                title: "Ship GitHub workspace capability",
                state: "OPEN",
                isDraft: false,
                url: "https://github.com/" + variables.owner + "/" + variables.name + "/pull/101",
                createdAt: NOW,
                updatedAt: NOW,
                mergedAt: null,
                closedAt: null,
                headRefOid: HEAD,
                headRefName: "feat/gh-cap",
                baseRefOid: BASE,
                additions: 55,
                deletions: 10,
                changedFiles: 4,
                mergeable: "MERGEABLE",
                author: { login: "alice" },
                milestone: { id: "M_1" },
                labels: { nodes: [{ name: "enhancement" }] },
                reviewRequests: { nodes: [] },
                reviewDecision: "APPROVED",
                latestOpinionatedReviews: { nodes: [{ state: "APPROVED" }] },
                reviewThreads: { nodes: [] },
                commits: {
                  nodes: [
                    { commit: { oid: HEAD, statusCheckRollup: { state: "SUCCESS", commit: { oid: HEAD } } } },
                  ],
                },
                closingIssuesReferences: { nodes: [{ id: "I_201" }] },
                isMergeQueueEnabled: false,
                mergeQueue: null,
                mergeQueueEntry: null,
              },
            ],
          },
        },
      },
    });
    process.exit(0);
  }
  if (query.includes("WorkspaceRepoDelta")) {
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        repository: {
          id: "R_1",
          owner: { login: variables.owner },
          name: variables.name,
          nameWithOwner: variables.owner + "/" + variables.name,
          milestones: {
            nodes: [
              {
                id: "M_1",
                number: 1,
                title: "v1.0",
                description: "Release 1",
                state: "OPEN",
                dueOn: null,
                updatedAt: NOW,
                open: { totalCount: 1 },
                closed: { totalCount: 0 },
              },
            ],
          },
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "I_201",
                number: 201,
                title: "Expose githubWorkspace on @scope/app",
                state: "OPEN",
                stateReason: null,
                url: "https://github.com/" + variables.owner + "/" + variables.name + "/issues/201",
                createdAt: NOW,
                updatedAt: NOW,
                closedAt: null,
                author: { login: "bob" },
                issueType: null,
                milestone: { id: "M_1" },
                parent: null,
                subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                issueDependenciesSummary: { blockedBy: 0, blocking: 0 },
              },
            ],
          },
        },
        ...(variables.boardOrg ? { orgBoard: { projectV2: { id: "PVT_7", updatedAt: NOW } } } : {}),
        ...(variables.boardUser ? { userBoard: { projectV2: { id: "PVT_7", updatedAt: NOW } } } : {}),
      },
    });
    process.exit(0);
  }
  if (query.includes("WorkspaceOpenIssuesSweep")) {
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        repository: {
          issues: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: "I_201",
                number: 201,
                title: "Expose githubWorkspace on @scope/app",
                state: "OPEN",
                stateReason: null,
                url: "https://github.com/" + variables.owner + "/" + variables.name + "/issues/201",
                createdAt: NOW,
                updatedAt: NOW,
                closedAt: null,
                author: { login: "bob" },
                issueType: null,
                milestone: { id: "M_1" },
                parent: null,
                subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
                issueDependenciesSummary: { blockedBy: 0, blocking: 0 },
              },
            ],
          },
        },
      },
    });
    process.exit(0);
  }
  if (query.includes("WorkspaceHydrateIssues")) {
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        nodes: [
          {
            id: "I_201",
            number: 201,
            title: "Expose githubWorkspace on @scope/app",
            state: "OPEN",
            stateReason: null,
            url: "https://github.com/example/project/issues/201",
            createdAt: NOW,
            updatedAt: NOW,
            closedAt: null,
            author: { login: "bob" },
            issueType: null,
            milestone: { id: "M_1" },
            parent: null,
            subIssuesSummary: { total: 0, completed: 0, percentCompleted: 0 },
            issueDependenciesSummary: { blockedBy: 0, blocking: 0 },
            assignees: { nodes: [{ login: "alice" }] },
            labels: { nodes: [{ name: "enhancement" }] },
            blockedBy: { nodes: [] },
            blocking: { nodes: [] },
            closedByPullRequestsReferences: { nodes: [] },
          },
        ],
      },
    });
    process.exit(0);
  }
  if (query.includes("WorkspaceBoardSchema")) {
    const proj = {
      id: "PVT_7",
      number: variables.boardNumber,
      title: "Delivery Board",
      url: "https://github.com/orgs/" + variables.boardOwner + "/projects/" + variables.boardNumber,
      updatedAt: NOW,
      fields: {
        nodes: [
          {
            id: "F_STATUS",
            name: "Status",
            dataType: "SINGLE_SELECT",
            options: [{ id: "OPT_1", name: "In Progress", color: "BLUE", description: null }],
          },
        ],
      },
      views: { nodes: [{ id: "V_1", number: 1, name: "Board", layout: "BOARD_LAYOUT", filter: null }] },
    };
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        ...(variables.boardOrg ? { orgBoard: { projectV2: proj } } : { userBoard: { projectV2: proj } }),
      },
    });
    process.exit(0);
  }
  if (query.includes("WorkspaceBoardItems")) {
    const proj = {
      id: "PVT_7",
      updatedAt: NOW,
      items: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: "PVTI_1",
            type: "ISSUE",
            isArchived: false,
            createdAt: NOW,
            updatedAt: NOW,
            content: { __typename: "Issue", id: "I_201" },
            fieldValues: {
              nodes: [
                {
                  __typename: "ProjectV2ItemFieldSingleSelectValue",
                  name: "In Progress",
                  optionId: "OPT_1",
                  updatedAt: NOW,
                  field: { id: "F_STATUS", name: "Status" },
                },
              ],
            },
          },
        ],
      },
    };
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        ...(variables.boardOrg ? { orgBoard: { projectV2: proj } } : { userBoard: { projectV2: proj } }),
      },
    });
    process.exit(0);
  }
  if (query.includes("WorkspacePRView")) {
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        repository: {
          pullRequest: {
            id: "PR_101",
            state: "OPEN",
            headRefOid: HEAD,
            baseRefOid: BASE,
            body: "Full PR body from fake gh.",
          },
        },
      },
    });
    process.exit(0);
  }
  if (query.includes("WorkspaceIssueDetail")) {
    respondJson({
      data: {
        viewer: { login: "octocat" },
        rateLimit: RATE,
        node: {
          id: "I_201",
          body: "Full issue body from fake gh.",
          comments: {
            nodes: [{ id: "IC_1", author: { login: "alice" }, body: "Shipped it!", createdAt: NOW }],
          },
          timelineItems: { nodes: [] },
        },
      },
    });
    process.exit(0);
  }
}

if (args[0] === "api" && args.includes("GET")) {
  const pathArg = args[args.length - 1] ?? "";
  if (pathArg.includes("/files")) {
    respondJson([{ filename: "registry.ts", sha: HEAD, additions: 10, deletions: 1, status: "modified" }]);
    process.exit(0);
  }
  if (pathArg.includes("/reviews")) {
    respondJson([{ id: 77, user: { login: "reviewer" }, state: "APPROVED", body: "LGTM", submitted_at: NOW, commit_id: HEAD }]);
    process.exit(0);
  }
}

if (args[0] === "pr" && args[1] === "diff") {
  process.stdout.write("diff --git a/registry.ts b/registry.ts\\n+github-workspace\\n");
  process.exit(0);
}

process.stderr.write("Unexpected fake gh args: " + JSON.stringify(args));
process.exit(1);
`;
  await writeNodeStub(join(binDir, "gh"), script);
  return {
    readCalls: () =>
      existsSync(logPath)
        ? readFileSync(logPath, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { args: string[]; stdin: string })
        : [],
  };
}

const ghDemoHtml = `
  <h1>GitHub Workspace App</h1>
  <div id="mode"></div>
  <div id="watched">waiting</div>
  <div id="status">idle</div>
  <button id="snap-btn" type="button">Snapshot</button>
  <button id="sync-btn" type="button">Sync</button>
  <button id="pr-detail-btn" type="button">PR Detail</button>
  <button id="pr-batch-btn" type="button">Load PR Details</button>
  <button id="issue-detail-btn" type="button">Issue Detail</button>
`;

const ghDemoScript = `
  import { githubWorkspace, isPreview } from "@scope/app";
  const set = (id, text) => {
    const el = document.getElementById(id);
    if (el) el.textContent = text;
  };
  set("mode", isPreview ? "preview" : "live");

  githubWorkspace.watch((snap) => {
    const repo = snap.repository ? snap.repository.owner + "/" + snap.repository.name : "none";
    const board = snap.board ? snap.board.title + "#" + snap.board.number : "no-board";
    set("watched", [
      snap.preview ? "preview" : "live",
      repo,
      board,
      "prs:" + snap.pullRequests.length,
      "issues:" + snap.issues.length,
      "sync:" + snap.sync.state,
    ].join("|"));
  });

  if (isPreview) {
    Promise.all([
      githubWorkspace.sync().then(() => "unexpected", (e) => e.message),
      githubWorkspace.prDetail("PR_101").then(() => "unexpected", (e) => e.message),
      githubWorkspace.issueDetail("I_201").then(() => "unexpected", (e) => e.message),
    ]).then(([syncErr, prErr, issueErr]) => {
      set("status", "preview-errs:" + [syncErr, prErr, issueErr].join(";"));
    });
  }

  document.getElementById("snap-btn")?.addEventListener("click", async () => {
    try {
      const snap = await githubWorkspace.snapshot();
      set("status", "snap:" + (snap.repository?.name ?? "none") + ":" + snap.pullRequests.length + ":" + snap.issues.length);
    } catch (error) {
      set("status", "snap-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("sync-btn")?.addEventListener("click", async () => {
    try {
      const snap = await githubWorkspace.sync();
      set("status", "sync:" + snap.pullRequests.length + ":" + snap.issues.length + ":" + (snap.board?.title ?? "none"));
    } catch (error) {
      set("status", "sync-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("pr-detail-btn")?.addEventListener("click", async () => {
    try {
      const detail = await githubWorkspace.prDetail("PR_101");
      set("status", "pr-detail:" + detail.body + ":" + detail.files.length + ":" + detail.reviews.length);
    } catch (error) {
      set("status", "pr-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("pr-batch-btn")?.addEventListener("click", async () => {
    try {
      const results = await githubWorkspace.loadPrDetails(["PR_101"]);
      set("status", "pr-batch:" + results.length + ":" + (results[0]?.detail?.body ?? results[0]?.error));
    } catch (error) {
      set("status", "batch-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
  document.getElementById("issue-detail-btn")?.addEventListener("click", async () => {
    try {
      const detail = await githubWorkspace.issueDetail("I_201");
      set("status", "issue-detail:" + detail.body + ":" + detail.comments.length);
    } catch (error) {
      set("status", "issue-err:" + (error instanceof Error ? error.message : String(error)));
    }
  });
`;

async function enableCardChat(page: Page) {
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByLabel("Search settings").waitFor();
  await page.getByLabel("Search settings").fill("card chat");
  const toggle = page.getByRole("switch", { name: "Card chat", exact: true });
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
  await page.keyboard.press("Escape");
  await page.getByLabel("Search settings").waitFor({ state: "detached" });
}

async function openNewApp(page: Page): Promise<string> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
  await page.getByRole("option", { name: "New app", exact: true }).click();
  await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
  return (await page
    .getByRole("tab", { name: "Untitled app", selected: true })
    .getAttribute("id"))!.slice(4);
}

test("Electron app tab enforces github-workspace dependencies, configures repo/board, streams live facts and details, isolates preview, runs github_* chat tools, and stops on revoke/trash", async () => {
  const fakeBinDir = mkdtempSync(join(tmpdir(), "scope-fake-gh-"));
  const ghLogPath = join(fakeBinDir, "gh-calls.jsonl");
  const fakeGh = await createFakeGhExecutable(fakeBinDir, ghLogPath);
  const fixture = await desktopFixture({
    env: { PATH: `${fakeBinDir}${delimiter}${process.env.PATH ?? ""}` },
  });
  let app: ElectronApplication | undefined;
  try {
    app = await fixture.launch();
    const page = await app.firstWindow();
    const tabId = await openNewApp(page);
    await enableCardChat(page);
    expect(await showing(app, page)).toEqual({ frame: true, chat: true });
    const chat = app.windows().find((w) => w.url() === "scope://app/chat.html")!;

    // 1. Build app requesting github-workspace and run offscreen inspect_prototype (preview mode).
    // Preview mode must return deterministic fixture, report preview error on sync/detail, and NEVER spawn gh!
    const buildTurns: Record<string, ChatStep[]> = {
      "build gh app": [
        {
          call: "edit_prototype",
          input: {
            changes: [
              {
                action: "upsert",
                kind: "meta",
                defaultScreen: "home",
                api: 1,
                capabilities: ["github-workspace"],
              },
              { action: "add", kind: "screen", name: "home", title: "Home", html: ghDemoHtml },
              { action: "add", kind: "script", name: "demo", js: ghDemoScript },
            ],
          },
        },
        {
          call: "inspect_prototype",
          input: { screen: "home", viewport: "desktop" },
        },
        { say: "Built GitHub app." },
      ],
    };
    await scriptChat(app, buildTurns);
    const buildTurn = await chatTurn(chat, "build gh app");
    expect(await buildTurn.getAttribute("data-state")).toBe("done");

    // Offscreen preview must NEVER spawn gh or write app_capability_log!
    expect(fakeGh.readCalls()).toEqual([]);
    expect(
      queryDb<{ n: number }>(
        fixture.settingsDirectory,
        "SELECT count(*) AS n FROM app_capability_log WHERE tab_id = ?",
        tabId,
      )[0]!.n,
    ).toBe(0);

    const frame = pane(page).frameLocator("iframe.prototype-frame");
    await frame.getByRole("heading", { name: "GitHub Workspace App" }).waitFor();
    await expect.poll(() => frame.locator("#mode").textContent()).toBe("live");

    // Before enabling github-workspace, snapshot call in live frame is denied.
    await frame.getByRole("button", { name: "Snapshot" }).click();
    await expect
      .poll(() => frame.locator("#status").textContent())
      .toContain('Capability "github-workspace" is turned off');

    // 2. Open Capabilities popover: enable github-workspace -> auto-enables vfs & external-links.
    await pane(page).getByRole("button", { name: "Capabilities" }).click();
    const popover = page.getByRole("dialog", { name: "App capabilities" });
    await popover.waitFor();
    expect(await popover.getByText("Requested by app").isVisible()).toBe(true);

    const ghSwitch = popover.getByRole("switch", { name: "GitHub workspace" });
    await ghSwitch.click();
    await expect.poll(() => ghSwitch.getAttribute("aria-checked")).toBe("true");
    expect(
      await popover.getByRole("switch", { name: "App files" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      await popover.getByRole("switch", { name: "External links" }).getAttribute("aria-checked"),
    ).toBe("true");

    // Attempting to disable App files while GitHub workspace is enabled shows warning and stays on after Cancel.
    await popover.getByRole("switch", { name: "App files" }).click();
    await popover.getByRole("button", { name: "Disable all" }).waitFor();
    await popover.getByRole("button", { name: "Cancel" }).click();
    expect(
      await popover.getByRole("switch", { name: "GitHub workspace" }).getAttribute("aria-checked"),
    ).toBe("true");

    // 3. Configure repository + Project v2 board in host Capabilities UI.
    const githubForm = popover.getByRole("form", { name: "GitHub workspace configuration" });
    await githubForm.getByLabel("GitHub repository").fill("example/project");
    await githubForm.getByLabel("Project board number").fill("7");
    await githubForm.getByRole("button", { name: "Save" }).click();
    await expect
      .poll(() => popover.getByText("Connected: example/project · Project #7").isVisible())
      .toBe(true);
    await page.keyboard.press("Escape");

    // 4. Live snapshot streams into sandboxed app frame via watch().
    await expect
      .poll(() => frame.locator("#watched").textContent(), { timeout: 10_000 })
      .toBe("live|example/project|Delivery Board#7|prs:1|issues:1|sync:idle");

    // Verify snapshot(), prDetail(), loadPrDetails(), issueDetail(), and sync() inside frame.
    await frame.getByRole("button", { name: "Snapshot", exact: true }).click();
    await expect.poll(() => frame.locator("#status").textContent()).toBe("snap:project:1:1");

    await frame.getByRole("button", { name: "PR Detail", exact: true }).click();
    await expect
      .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("pr-detail:Full PR body from fake gh.:1:1");

    await frame.getByRole("button", { name: "Load PR Details", exact: true }).click();
    await expect
      .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("pr-batch:1:Full PR body from fake gh.");

    await frame.getByRole("button", { name: "Issue Detail", exact: true }).click();
    await expect
      .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("issue-detail:Full issue body from fake gh.:1");

    await frame.getByRole("button", { name: "Sync", exact: true }).click();
    await expect
      .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
      .toBe("sync:1:1:Delivery Board");

    // Rapid repeated Sync click stays inside the 30s per-tab cooldown and skips spawning gh.
    const ghCallsAfterFirstSync = fakeGh.readCalls().length;
    await frame.getByRole("button", { name: "Sync", exact: true }).click();
    await expect
      .poll(
        () =>
          queryDb<{ detail: string | null }>(
            fixture.settingsDirectory,
            "SELECT detail FROM app_capability_log WHERE tab_id = ? AND capability = 'github-workspace' AND method = 'sync' AND detail LIKE '%cooldown%'",
            tabId,
          ).length,
      )
      .toBe(1);
    expect(fakeGh.readCalls().length).toBe(ghCallsAfterFirstSync);

    // 5. Card chat agent calls github_snapshot, github_pr_detail, github_issue_detail.
    const agentTurns: Record<string, ChatStep[]> = {
      "check github": [
        { call: "github_snapshot", input: { state: "open" } },
        { call: "github_pr_detail", input: { nodeId: "PR_101" } },
        { call: "github_issue_detail", input: { nodeId: "I_201" } },
        { say: "Checked GitHub workspace." },
      ],
    };
    await scriptChat(app, agentTurns);
    const agentTurn = await chatTurn(chat, "check github");
    expect(await agentTurn.getAttribute("data-state")).toBe("done");

    const agentLogs = queryDb<{
      actor: string;
      capability: string;
      method: string;
      status: string;
    }>(
      fixture.settingsDirectory,
      "SELECT actor, capability, method, status FROM app_capability_log WHERE tab_id = ? AND actor = 'agent:claude' ORDER BY id ASC",
      tabId,
    );
    expect(agentLogs).toEqual([
      {
        actor: "agent:claude",
        capability: "github-workspace",
        method: "github_snapshot",
        status: "ok",
      },
      {
        actor: "agent:claude",
        capability: "github-workspace",
        method: "github_pr_detail",
        status: "ok",
      },
      {
        actor: "agent:claude",
        capability: "github-workspace",
        method: "github_issue_detail",
        status: "ok",
      },
    ]);

    // 6. Revoke github-workspace: frame calls fail with denied and no more gh calls run.
    await pane(page).getByRole("button", { name: "Capabilities" }).click();
    await popover.waitFor();
    await popover.getByRole("switch", { name: "GitHub workspace" }).click();
    await expect
      .poll(() =>
        popover.getByRole("switch", { name: "GitHub workspace" }).getAttribute("aria-checked"),
      )
      .toBe("false");
    await page.keyboard.press("Escape");

    const callsAfterRevoke = fakeGh.readCalls().length;
    await frame.getByRole("button", { name: "Snapshot" }).click();
    await expect
      .poll(() => frame.locator("#status").textContent())
      .toContain('Capability "github-workspace" is turned off');
    expect(fakeGh.readCalls().length).toBe(callsAfterRevoke);

    // 7. Re-enable and trash the app tab: verify github_workspace_state row is retained in Trashcan
    // and removed via ON DELETE CASCADE when Trashcan is emptied.
    await pane(page).getByRole("button", { name: "Capabilities" }).click();
    await popover.waitFor();
    await popover.getByRole("switch", { name: "GitHub workspace" }).click();
    await expect
      .poll(() =>
        popover.getByRole("switch", { name: "GitHub workspace" }).getAttribute("aria-checked"),
      )
      .toBe("true");
    await page.keyboard.press("Escape");

    const beforeTrashRows = queryDb<{ n: number }>(
      fixture.settingsDirectory,
      "SELECT count(*) AS n FROM github_workspace_state WHERE tab_id = ?",
      tabId,
    )[0]!.n;
    expect(beforeTrashRows).toBe(1);

    const appTabEl = page.getByRole("tab", { name: "Untitled app", selected: true });
    await appTabEl.focus();
    await page.keyboard.press("Delete");
    await appTabEl.waitFor({ state: "detached" });

    // Empty Trashcan and verify ON DELETE CASCADE clears every github_workspace_* table.
    await page.evaluate(async () => {
      const { tabs: retained } = await window.scope.tabRetention();
      const trashed = retained
        .filter((entry) => entry.trashedAt !== null)
        .map((entry) => ({ id: entry.tab.id, trashedAt: entry.trashedAt! }));
      await window.scope.emptyTrash(trashed);
    });

    for (const table of [
      "github_workspace_state",
      "github_workspace_milestones",
      "github_workspace_issues",
      "github_workspace_prs",
    ]) {
      expect(
        queryDb<{ n: number }>(
          fixture.settingsDirectory,
          `SELECT count(*) AS n FROM ${table} WHERE tab_id = ?`,
          tabId,
        )[0]!.n,
        `Expected ${table} to cascade to 0`,
      ).toBe(0);
    }
  } finally {
    await app?.close();
    rmSync(fixture.directory, { recursive: true, force: true });
    rmSync(fakeBinDir, { recursive: true, force: true });
  }
}, 90_000);
