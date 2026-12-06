import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const GITHUB_WORKSPACE_SCHEMA_VERSION = 21;

export const githubWorkspaceV21Step = {
  id: "github-workspace-v21",
  domain: "github-workspace",
  version: GITHUB_WORKSPACE_SCHEMA_VERSION,
  sqlBefore: [
    `CREATE TABLE IF NOT EXISTS github_workspace_state(
  tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL CHECK(generation >= 0),
  repository TEXT CHECK(repository IS NULL OR json_valid(repository)),
  board_ref TEXT CHECK(board_ref IS NULL OR json_valid(board_ref)),
  viewer TEXT,
  sync TEXT NOT NULL CHECK(json_valid(sync)),
  board TEXT CHECK(board IS NULL OR json_valid(board)),
  last_issue_updated_at TEXT,
  app_state TEXT NOT NULL DEFAULT '{"version":0,"value":{}}' CHECK(json_valid(app_state))
) STRICT`,
    `CREATE TABLE IF NOT EXISTS github_workspace_milestones(
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  facts TEXT NOT NULL CHECK(json_valid(facts)),
  PRIMARY KEY(tab_id, node_id)
) STRICT`,
    `CREATE TABLE IF NOT EXISTS github_workspace_issues(
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  facts TEXT NOT NULL CHECK(json_valid(facts)),
  local TEXT NOT NULL CHECK(json_valid(local)),
  agent TEXT NOT NULL CHECK(json_valid(agent)),
  PRIMARY KEY(tab_id, node_id)
) STRICT`,
    `CREATE TABLE IF NOT EXISTS github_workspace_prs(
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  facts TEXT NOT NULL CHECK(json_valid(facts)),
  local TEXT NOT NULL CHECK(json_valid(local)),
  agent TEXT NOT NULL CHECK(json_valid(agent)),
  PRIMARY KEY(tab_id, node_id)
) STRICT`,
    `CREATE TABLE IF NOT EXISTS github_workspace_node_state(
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
  node_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(json_valid(state)),
  PRIMARY KEY(tab_id, node_id)
) STRICT`,
    `CREATE TABLE IF NOT EXISTS github_workspace_transitions(
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
  id TEXT NOT NULL,
  at TEXT NOT NULL,
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  PRIMARY KEY(tab_id, id)
) STRICT`,
    `CREATE TABLE IF NOT EXISTS github_workspace_receipts(
  tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE,
  request_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  PRIMARY KEY(tab_id, request_id)
) STRICT`,
  ],
  dataHook: "initializeExistingGitHubWorkspaceTabs",
  sqlAfter: [`PRAGMA user_version = ${GITHUB_WORKSPACE_SCHEMA_VERSION}`],
} as const;

export const githubWorkspaceSteps = defineSchemaFragment([githubWorkspaceV21Step]);

export const githubWorkspaceJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "github_workspace_state",
    column: "repository",
    contract: "WorkspaceRepository",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_state",
    column: "board_ref",
    contract: "WorkspaceBoardRef",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_state",
    column: "sync",
    contract: "WorkspaceSyncStatus",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_state",
    column: "board",
    contract: "WorkspaceBoard",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_state",
    column: "app_state",
    contract: "WorkspaceAppState",
    source: "packages/protocol/src/github-workspace-state.ts",
  },
  {
    table: "github_workspace_milestones",
    column: "facts",
    contract: "WorkspaceMilestone",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_issues",
    column: "facts",
    contract: "WorkspaceIssueFacts",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_issues",
    column: "local",
    contract: "WorkspaceNodeLocal",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_issues",
    column: "agent",
    contract: "WorkspaceNodeAgent",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_prs",
    column: "facts",
    contract: "WorkspacePullRequestFacts",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_prs",
    column: "local",
    contract: "WorkspaceNodeLocal",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_prs",
    column: "agent",
    contract: "WorkspaceNodeAgent",
    source: "packages/protocol/src/github-workspace.ts",
  },
  {
    table: "github_workspace_node_state",
    column: "state",
    contract: "WorkspaceNodeAppState",
    source: "packages/protocol/src/github-workspace-state.ts",
  },
  {
    table: "github_workspace_transitions",
    column: "payload",
    contract: "WorkspaceTransition",
    source: "packages/protocol/src/github-workspace.ts",
  },
];
