import {
  defineSchemaFragment,
  type JsonContractBinding,
} from "../../../../packages/sqlite/src/schema.ts";

export const pullRequestsV7Step = {
  id: "pull-requests-v7",
  domain: "pull-requests",
  version: 7,
  sqlBefore: [
    "CREATE TABLE pull_requests_state(tab_id TEXT PRIMARY KEY REFERENCES live_tabs(id) ON DELETE CASCADE, generation INTEGER NOT NULL CHECK(generation >= 0), repository TEXT CHECK(repository IS NULL OR json_valid(repository)), viewer TEXT, sync TEXT NOT NULL CHECK(json_valid(sync))) STRICT",
    "CREATE TABLE pull_requests_current(tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, node_id TEXT NOT NULL, facts TEXT NOT NULL CHECK(json_valid(facts)), local TEXT NOT NULL CHECK(json_valid(local)), agent TEXT NOT NULL CHECK(json_valid(agent)), PRIMARY KEY(tab_id, node_id)) STRICT",
    "CREATE TABLE pull_requests_receipts(tab_id TEXT NOT NULL REFERENCES live_tabs(id) ON DELETE CASCADE, request_id TEXT NOT NULL, node_id TEXT, payload TEXT NOT NULL, PRIMARY KEY(tab_id, request_id), FOREIGN KEY(tab_id, node_id) REFERENCES pull_requests_current(tab_id, node_id) ON DELETE CASCADE) STRICT",
  ],
  dataHook: "initializeExistingPullRequestsTabs",
  sqlAfter: ["PRAGMA user_version = 7"],
} as const;

export const pullRequestsAppStateV9Step = {
  id: "pull-requests-v9",
  domain: "pull-requests",
  version: 9,
  sqlBefore: [
    `ALTER TABLE pull_requests_state ADD COLUMN app_state TEXT NOT NULL DEFAULT '{"version":0,"value":{}}' CHECK(json_valid(app_state))`,
    "PRAGMA user_version = 9",
  ],
} as const;

export const pullRequestAppStateV10Step = {
  id: "pull-requests-v10",
  domain: "pull-requests",
  version: 10,
  sqlBefore: [
    "CREATE TABLE pull_requests_pr_state(tab_id TEXT NOT NULL, node_id TEXT NOT NULL, state TEXT NOT NULL CHECK(json_valid(state)), PRIMARY KEY(tab_id, node_id), FOREIGN KEY(tab_id, node_id) REFERENCES pull_requests_current(tab_id, node_id) ON DELETE CASCADE) STRICT",
    "PRAGMA user_version = 10",
  ],
} as const;

export const pullRequestsBuiltinV13Step = {
  id: "pull-requests-v13",
  domain: "pull-requests",
  version: 13,
  dataHook: "initializeBuiltinPullRequests",
  sqlAfter: ["PRAGMA user_version = 13"],
} as const;

export const pullRequestSteps = defineSchemaFragment([
  pullRequestsV7Step,
  pullRequestsAppStateV9Step,
  pullRequestAppStateV10Step,
  pullRequestsBuiltinV13Step,
]);

export const pullRequestJsonContracts: readonly JsonContractBinding[] = [
  {
    table: "pull_requests_state",
    column: "repository",
    contract: "PullRequestsRepository",
    source: "packages/protocol/src/pull-requests.ts",
  },
  {
    table: "pull_requests_state",
    column: "sync",
    contract: "PullRequestsSync",
    source: "packages/protocol/src/pull-requests.ts",
  },
  {
    table: "pull_requests_state",
    column: "app_state",
    contract: "PullRequestsAppState",
    source: "packages/protocol/src/pull-requests-state.ts",
  },
  {
    table: "pull_requests_current",
    column: "facts",
    contract: "PullRequestFacts",
    source: "packages/protocol/src/pull-requests.ts",
  },
  {
    table: "pull_requests_current",
    column: "local",
    contract: "PullRequestLocal",
    source: "packages/protocol/src/pull-requests.ts",
  },
  {
    table: "pull_requests_current",
    column: "agent",
    contract: "PullRequestAgent",
    source: "packages/protocol/src/pull-requests.ts",
  },
  {
    table: "pull_requests_pr_state",
    column: "state",
    contract: "PullRequestAppState",
    source: "packages/protocol/src/pull-requests-state.ts",
  },
];
