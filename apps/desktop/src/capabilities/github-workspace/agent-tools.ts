import { z } from "zod";
import { APP_TAB_TYPE } from "../../canvas-records/contract.ts";
import type { ArtifactStore } from "../../library/store.ts";
import type { Workspace } from "../../workspace/contract.ts";
import {
  toAppGitHubWorkspaceSnapshot,
  type AppGitHubWorkspaceSnapshot,
  type WorkspaceIssueDetail,
  type WorkspaceIssueFacts,
  type WorkspacePullRequestDetail,
  type WorkspacePullRequestFacts,
} from "./types.ts";

export const MAX_GITHUB_TOOL_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_SNAPSHOT_LIMIT = 50;
const MAX_SNAPSHOT_LIMIT = 200;
const RESERVATION_BYTES = 384;

export type GitHubToolAnswer = {
  readonly ok: boolean;
  readonly text: string;
};

export type GitHubAgentTool = {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly input: z.ZodRawShape;
  readonly call: (input: Record<string, unknown>) => Promise<GitHubToolAnswer>;
};

export type GitHubToolsProviderContext = {
  readonly target: { readonly tabId: string; readonly cardId: string };
  readonly harness: string;
  readonly getTurnId: () => string | undefined;
};

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function jsonUtf8Bytes(value: unknown): number {
  return utf8Bytes(JSON.stringify(value));
}

function safeSliceEnd(text: string, end: number): number {
  if (end > 0 && end < text.length) {
    const prev = text.charCodeAt(end - 1);
    const next = text.charCodeAt(end);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      return end - 1;
    }
  }
  return end;
}

/**
 * Truncates `text` so that its JSON-encoded representation (including surrounding quotes
 * and escape sequences such as `\u0001`) fits within `maxJsonBytes` UTF-8 bytes.
 */
function truncateJsonUtf8(
  text: string,
  maxJsonBytes: number,
): { value: string; truncated: boolean } {
  if (maxJsonBytes < 2) return { value: "", truncated: text.length > 0 };
  if (jsonUtf8Bytes(text) <= maxJsonBytes) return { value: text, truncated: false };
  const suffix = "…";
  if (jsonUtf8Bytes(suffix) > maxJsonBytes) return { value: "", truncated: text.length > 0 };
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const end = safeSliceEnd(text, mid);
    if (jsonUtf8Bytes(`${text.slice(0, end)}${suffix}`) <= maxJsonBytes) lo = mid;
    else hi = mid - 1;
  }
  return { value: `${text.slice(0, safeSliceEnd(text, lo))}${suffix}`, truncated: true };
}

function matchesFilter(
  item: {
    readonly number: number;
    readonly title: string;
    readonly author: string | null;
    readonly labels: readonly string[];
    readonly state: string;
  },
  filter: { state: "open" | "closed" | "merged" | "all"; search?: string; label?: string },
): boolean {
  if (filter.state !== "all" && item.state !== filter.state) return false;
  if (filter.label) {
    const target = filter.label.toLowerCase();
    if (!item.labels.some((l) => l.toLowerCase() === target)) return false;
  }
  if (filter.search) {
    const needle = filter.search.toLowerCase();
    const haystack = [
      `#${item.number}`,
      String(item.number),
      item.title,
      item.author ?? "",
      ...item.labels,
    ]
      .join(" ")
      .toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  return true;
}

function compactPr(pr: WorkspacePullRequestFacts) {
  return {
    nodeId: pr.nodeId,
    number: pr.number,
    title: pr.title,
    state: pr.state,
    draft: pr.draft,
    author: pr.author,
    labels: pr.labels,
    headRefName: pr.headRefName,
    headOid: pr.headOid,
    baseOid: pr.baseOid,
    checks: pr.checks.status,
    merge: pr.merge.status,
    review: pr.review?.decision ?? null,
    additions: pr.additions,
    deletions: pr.deletions,
    changedFiles: pr.changedFiles,
    milestoneId: pr.milestoneId,
    closingIssueIds: pr.closingIssueIds,
    url: pr.url,
    updatedAt: pr.updatedAt,
  };
}

function compactIssue(issue: WorkspaceIssueFacts) {
  return {
    nodeId: issue.nodeId,
    number: issue.number,
    title: issue.title,
    state: issue.state,
    stateReason: issue.stateReason,
    author: issue.author,
    assignees: issue.assignees,
    labels: issue.labels,
    milestoneId: issue.milestoneId,
    parentIssueId: issue.parentIssueId,
    subIssuesSummary: issue.subIssuesSummary,
    dependenciesSummary: issue.dependenciesSummary,
    blockedByIds: issue.blockedByIds,
    blockingIds: issue.blockingIds,
    linkedPrIds: issue.linkedPrIds,
    url: issue.url,
    updatedAt: issue.updatedAt,
  };
}

/**
 * Formats a bounded JSON summary of a workspace snapshot guaranteed to stay
 * within `MAX_GITHUB_TOOL_OUTPUT_BYTES` (64 KiB).
 */
export function formatBoundedGitHubSnapshot(
  snapshot: AppGitHubWorkspaceSnapshot,
  options: {
    include?: readonly ("pullRequests" | "issues" | "milestones" | "board" | "transitions")[];
    state?: "open" | "closed" | "merged" | "all";
    limit?: number;
    search?: string;
    label?: string;
  } = {},
): string {
  const sections = new Set(options.include ?? ["pullRequests", "issues", "milestones", "board"]);
  const state = options.state ?? "open";
  const limit = Math.max(1, Math.min(MAX_SNAPSHOT_LIMIT, options.limit ?? DEFAULT_SNAPSHOT_LIMIT));

  const payload: Record<string, unknown> = {
    repository: snapshot.repository,
    boardRef: snapshot.boardRef,
    viewer: snapshot.viewer,
    sync: snapshot.sync,
    counts: {
      openPullRequests: snapshot.pullRequests.filter((pr) => pr.state === "open").length,
      totalPullRequests: snapshot.pullRequests.length,
      openIssues: snapshot.issues.filter((issue) => issue.state === "open").length,
      totalIssues: snapshot.issues.length,
      milestones: snapshot.milestones.length,
      boardItems: snapshot.board?.items.length ?? 0,
      transitions: snapshot.transitions.length,
    },
  };

  let truncated = false;
  const maxBytes = MAX_GITHUB_TOOL_OUTPUT_BYTES - RESERVATION_BYTES;
  let currentBytes = utf8Bytes(JSON.stringify(payload));

  function tryAppend<T>(target: T[], item: T): boolean {
    const serialized = JSON.stringify(item);
    const addedBytes = utf8Bytes(serialized) + (target.length > 0 ? 1 : 0);
    if (currentBytes + addedBytes > maxBytes) {
      truncated = true;
      return false;
    }
    target.push(item);
    currentBytes += addedBytes;
    return true;
  }

  if (sections.has("pullRequests")) {
    const filtered = snapshot.pullRequests.filter((pr) =>
      matchesFilter(pr, { state, search: options.search, label: options.label }),
    );
    const list: ReturnType<typeof compactPr>[] = [];
    payload.pullRequests = list;
    currentBytes = utf8Bytes(JSON.stringify(payload));
    if (filtered.length > limit) truncated = true;
    for (const pr of filtered.slice(0, limit)) {
      if (!tryAppend(list, compactPr(pr))) break;
    }
  }

  if (sections.has("issues")) {
    const filtered = snapshot.issues.filter((issue) =>
      matchesFilter(issue, { state, search: options.search, label: options.label }),
    );
    const list: ReturnType<typeof compactIssue>[] = [];
    payload.issues = list;
    currentBytes = utf8Bytes(JSON.stringify(payload));
    if (filtered.length > limit) truncated = true;
    for (const issue of filtered.slice(0, limit)) {
      if (!tryAppend(list, compactIssue(issue))) break;
    }
  }

  if (sections.has("milestones")) {
    const filtered = snapshot.milestones.filter(
      (m) => state === "all" || (state === "open" ? m.state === "open" : m.state === "closed"),
    );
    const list: Record<string, unknown>[] = [];
    payload.milestones = list;
    currentBytes = utf8Bytes(JSON.stringify(payload));
    if (filtered.length > limit) truncated = true;
    for (const milestone of filtered.slice(0, limit)) {
      const compact = {
        nodeId: milestone.nodeId,
        number: milestone.number,
        title: milestone.title,
        state: milestone.state,
        dueOn: milestone.dueOn,
        openIssues: milestone.openIssues,
        closedIssues: milestone.closedIssues,
        updatedAt: milestone.updatedAt,
      };
      if (!tryAppend(list, compact)) break;
    }
  }

  if (sections.has("board")) {
    if (!snapshot.board) {
      payload.board = null;
    } else {
      const items: Record<string, unknown>[] = [];
      payload.board = {
        nodeId: snapshot.board.nodeId,
        owner: snapshot.board.owner,
        ownerType: snapshot.board.ownerType,
        number: snapshot.board.number,
        title: snapshot.board.title,
        url: snapshot.board.url,
        updatedAt: snapshot.board.updatedAt,
        fields: snapshot.board.fields.slice(0, 50).map((f) => ({
          id: f.id,
          name: f.name,
          dataType: f.dataType,
        })),
        items,
      };
      currentBytes = utf8Bytes(JSON.stringify(payload));
      if (snapshot.board.items.length > limit) truncated = true;
      for (const item of snapshot.board.items.slice(0, limit)) {
        const compact = {
          itemId: item.itemId,
          position: item.position,
          contentType: item.contentType,
          contentNodeId: item.contentNodeId,
          draftTitle: item.draftTitle,
          fieldValues: item.fieldValues.map((fv) => ({
            fieldName: fv.fieldName,
            text: fv.text,
            number: fv.number,
          })),
        };
        if (!tryAppend(items, compact)) break;
      }
    }
  }

  if (sections.has("transitions")) {
    const list: Record<string, unknown>[] = [];
    payload.transitions = list;
    currentBytes = utf8Bytes(JSON.stringify(payload));
    if (snapshot.transitions.length > limit) truncated = true;
    for (const entry of snapshot.transitions.slice(0, limit)) {
      const compact = {
        id: entry.id,
        at: entry.at,
        entityType: entry.entityType,
        nodeId: entry.nodeId,
        kind: entry.kind,
        summary: entry.summary,
      };
      if (!tryAppend(list, compact)) break;
    }
  }

  if (truncated) {
    payload.truncated = true;
    payload.note =
      "Output was bounded to stay within 64 KiB. Narrow results with include, state, label, search, or limit.";
  }

  const finalJson = JSON.stringify(payload);
  if (utf8Bytes(finalJson) <= MAX_GITHUB_TOOL_OUTPUT_BYTES) return finalJson;
  return JSON.stringify({
    repository: snapshot.repository,
    boardRef: snapshot.boardRef,
    viewer: snapshot.viewer,
    counts: payload.counts,
    truncated: true,
    note: "Snapshot exceeded 64 KiB; request narrower sections with include/limit/search.",
  });
}

/** Formats PR detail JSON strictly bounded to `MAX_GITHUB_TOOL_OUTPUT_BYTES` (64 KiB). */
export function formatBoundedPrDetail(
  nodeId: string,
  detail: WorkspacePullRequestDetail,
  includeDiff = true,
): string {
  let truncated = false;
  const bodyCap = truncateJsonUtf8(detail.body, 12 * 1024);
  if (bodyCap.truncated) truncated = true;

  const files: WorkspacePullRequestDetail["files"][number][] = [];
  const reviews: Record<string, unknown>[] = [];
  const payload: Record<string, unknown> = {
    nodeId,
    headOid: detail.headOid,
    fetchedAt: detail.fetchedAt,
    body: bodyCap.value,
    totalFiles: detail.files.length,
    files,
    totalReviews: detail.reviews.length,
    reviews,
  };

  const metadataBudget = Math.floor(MAX_GITHUB_TOOL_OUTPUT_BYTES * 0.55);
  let usedBytes = utf8Bytes(JSON.stringify(payload));

  for (const file of detail.files) {
    const added = utf8Bytes(JSON.stringify(file)) + (files.length > 0 ? 1 : 0);
    if (usedBytes + added > metadataBudget) {
      truncated = true;
      break;
    }
    files.push(file);
    usedBytes += added;
  }

  for (const review of detail.reviews) {
    const reviewBody = truncateJsonUtf8(review.body, 2048);
    if (reviewBody.truncated) truncated = true;
    const compact = {
      id: review.id,
      author: review.author,
      state: review.state,
      body: reviewBody.value,
      submittedAt: review.submittedAt,
      headOid: review.headOid,
    };
    const added = utf8Bytes(JSON.stringify(compact)) + (reviews.length > 0 ? 1 : 0);
    if (usedBytes + added > metadataBudget) {
      truncated = true;
      break;
    }
    reviews.push(compact);
    usedBytes += added;
  }

  if (includeDiff) {
    const emptyDiffBytes = utf8Bytes(JSON.stringify({ ...payload, diff: "", truncated: true }));
    // Subtract 2 for the empty `""` already counted so `truncateJsonUtf8` budgets the full JSON string.
    const diffJsonBudget = Math.max(2, MAX_GITHUB_TOOL_OUTPUT_BYTES - (emptyDiffBytes - 2));
    const diffSlice = truncateJsonUtf8(detail.diff, diffJsonBudget);
    if (diffSlice.truncated) truncated = true;
    payload.diff = diffSlice.value;
  }

  if (truncated) payload.truncated = true;
  const serialized = JSON.stringify(payload);
  if (utf8Bytes(serialized) <= MAX_GITHUB_TOOL_OUTPUT_BYTES) return serialized;

  const fallback = {
    nodeId: truncateJsonUtf8(nodeId, 512).value,
    headOid: truncateJsonUtf8(detail.headOid, 256).value,
    fetchedAt: truncateJsonUtf8(detail.fetchedAt, 128).value,
    body: "",
    totalFiles: detail.files.length,
    files: [],
    totalReviews: detail.reviews.length,
    reviews: [],
    ...(includeDiff ? { diff: "" } : {}),
    truncated: true,
    note: "Pull request detail exceeded 64 KiB and was truncated.",
  };
  const fallbackOverhead = utf8Bytes(JSON.stringify(fallback)) - 2;
  fallback.body = truncateJsonUtf8(
    detail.body,
    Math.max(2, MAX_GITHUB_TOOL_OUTPUT_BYTES - fallbackOverhead),
  ).value;
  return JSON.stringify(fallback);
}

/** Formats issue detail JSON strictly bounded to `MAX_GITHUB_TOOL_OUTPUT_BYTES` (64 KiB). */
export function formatBoundedIssueDetail(detail: WorkspaceIssueDetail): string {
  let truncated = false;
  const bodyCap = truncateJsonUtf8(detail.body, 20 * 1024);
  if (bodyCap.truncated) truncated = true;

  const comments: Record<string, unknown>[] = [];
  const timeline: WorkspaceIssueDetail["timeline"][number][] = [];
  const payload: Record<string, unknown> = {
    nodeId: detail.nodeId,
    fetchedAt: detail.fetchedAt,
    body: bodyCap.value,
    totalComments: detail.comments.length,
    comments,
    totalTimeline: detail.timeline.length,
    timeline,
  };

  const maxBytes = MAX_GITHUB_TOOL_OUTPUT_BYTES - RESERVATION_BYTES;
  let usedBytes = utf8Bytes(JSON.stringify(payload));

  for (const comment of detail.comments) {
    const commentBody = truncateJsonUtf8(comment.body, 4096);
    if (commentBody.truncated) truncated = true;
    const compact = {
      id: comment.id,
      author: comment.author,
      body: commentBody.value,
      createdAt: comment.createdAt,
    };
    const added = utf8Bytes(JSON.stringify(compact)) + (comments.length > 0 ? 1 : 0);
    if (usedBytes + added > maxBytes) {
      truncated = true;
      break;
    }
    comments.push(compact);
    usedBytes += added;
  }

  for (const event of detail.timeline) {
    const added = utf8Bytes(JSON.stringify(event)) + (timeline.length > 0 ? 1 : 0);
    if (usedBytes + added > maxBytes) {
      truncated = true;
      break;
    }
    timeline.push(event);
    usedBytes += added;
  }

  if (truncated) payload.truncated = true;
  const serialized = JSON.stringify(payload);
  if (utf8Bytes(serialized) <= MAX_GITHUB_TOOL_OUTPUT_BYTES) return serialized;

  const fallback = {
    nodeId: truncateJsonUtf8(detail.nodeId, 512).value,
    fetchedAt: truncateJsonUtf8(detail.fetchedAt, 128).value,
    body: "",
    totalComments: detail.comments.length,
    comments: [],
    totalTimeline: detail.timeline.length,
    timeline: [],
    truncated: true,
    note: "Issue detail exceeded 64 KiB and was truncated.",
  };
  const fallbackOverhead = utf8Bytes(JSON.stringify(fallback)) - 2;
  fallback.body = truncateJsonUtf8(
    detail.body,
    Math.max(2, MAX_GITHUB_TOOL_OUTPUT_BYTES - fallbackOverhead),
  ).value;
  return JSON.stringify(fallback);
}

function parseInput<T extends z.ZodRawShape>(
  params: T,
  raw: Record<string, unknown>,
): z.infer<z.ZodObject<T>> | string {
  const parsed = z.object(params).safeParse(raw);
  return parsed.success
    ? parsed.data
    : `Invalid input: ${z.prettifyError(parsed.error).slice(0, 600)}`;
}

/**
 * Builds the read-only `github_*` agent tools scoped strictly to one app tab's
 * connected GitHub workspace. Every call checks the `github-workspace` grant
 * dynamically at execution time and logs to `app_capability_log`.
 */
export function buildAppGitHubWorkspaceAgentTools({
  artifacts,
  tabId,
  harness,
  actor: explicitActor,
  getTurnId,
}: {
  artifacts: ArtifactStore;
  tabId: string;
  harness: string;
  actor?: string;
  getTurnId: () => string | undefined;
}): GitHubAgentTool[] {
  const actor = explicitActor ?? `agent:${harness}`;

  function makeTool<T extends z.ZodRawShape>({
    name,
    label,
    description,
    input,
    run,
  }: {
    name: string;
    label: string;
    description: string;
    input: T;
    run: (args: z.infer<z.ZodObject<T>>) => Promise<GitHubToolAnswer>;
  }): GitHubAgentTool {
    return {
      name,
      label,
      description,
      input,
      async call(rawInput) {
        const started = Date.now();
        const causeId = getTurnId() ?? null;
        const enabled = await artifacts.appCapabilities.isEnabled(tabId, "github-workspace");
        if (!enabled) {
          const detail = 'Capability "github-workspace" is turned off for this app.';
          await artifacts.appCapabilities.recordLog({
            tabId,
            actor,
            capability: "github-workspace",
            method: name,
            args: rawInput,
            durationMs: Date.now() - started,
            status: "denied",
            detail,
            causeId,
          });
          return { ok: false, text: detail };
        }
        const parsed = parseInput(input, rawInput);
        if (typeof parsed === "string") {
          await artifacts.appCapabilities.recordLog({
            tabId,
            actor,
            capability: "github-workspace",
            method: name,
            args: rawInput,
            durationMs: Date.now() - started,
            status: "error",
            detail: parsed,
            causeId,
          });
          return { ok: false, text: parsed };
        }
        try {
          const answer = await run(parsed);
          await artifacts.appCapabilities.recordLog({
            tabId,
            actor,
            capability: "github-workspace",
            method: name,
            args: rawInput,
            durationMs: Date.now() - started,
            status: answer.ok ? "ok" : "error",
            detail: answer.ok ? null : answer.text.slice(0, 512),
            causeId,
          });
          return answer;
        } catch (error) {
          const detail = error instanceof Error ? error.message : String(error);
          await artifacts.appCapabilities.recordLog({
            tabId,
            actor,
            capability: "github-workspace",
            method: name,
            args: rawInput,
            durationMs: Date.now() - started,
            status: "error",
            detail,
            causeId,
          });
          return { ok: false, text: detail };
        }
      },
    };
  }

  return [
    makeTool({
      name: "github_snapshot",
      label: "Read GitHub workspace",
      description:
        "Read a bounded read-only summary of this app's connected GitHub repository: sync status, open or filtered pull requests, issues, milestones, and optional Project v2 board items. Output is capped at 64 KiB.",
      input: {
        include: z
          .array(z.enum(["pullRequests", "issues", "milestones", "board", "transitions"]))
          .max(5)
          .optional(),
        state: z.enum(["open", "closed", "merged", "all"]).optional(),
        limit: z.number().int().min(1).max(MAX_SNAPSHOT_LIMIT).optional(),
        search: z.string().max(200).optional(),
        label: z.string().max(100).optional(),
      },
      async run(args) {
        const stored = await artifacts.githubWorkspaces.snapshotByTab(tabId);
        const projected = toAppGitHubWorkspaceSnapshot(stored);
        return {
          ok: true,
          text: formatBoundedGitHubSnapshot(projected, args),
        };
      },
    }),

    makeTool({
      name: "github_pr_detail",
      label: "Read pull request detail",
      description:
        "Read the description, changed files, reviews, and diff of one pull request in this app's connected GitHub repository by GraphQL nodeId. Output is capped at 64 KiB.",
      input: {
        nodeId: z.string().min(1).max(256),
        includeDiff: z.boolean().optional(),
      },
      async run({ nodeId, includeDiff }) {
        const detail = await artifacts.githubWorkspaces.prDetailByTab(tabId, nodeId);
        return {
          ok: true,
          text: formatBoundedPrDetail(nodeId, detail, includeDiff ?? true),
        };
      },
    }),

    makeTool({
      name: "github_issue_detail",
      label: "Read issue detail",
      description:
        "Read the body, comments, and timeline events of one issue in this app's connected GitHub repository by GraphQL nodeId. Output is capped at 64 KiB.",
      input: {
        nodeId: z.string().min(1).max(256),
      },
      async run({ nodeId }) {
        const detail = await artifacts.githubWorkspaces.issueDetailByTab(tabId, nodeId);
        return {
          ok: true,
          text: formatBoundedIssueDetail(detail),
        };
      },
    }),
  ];
}

/**
 * Creates a generic extra-tools provider for CardChats that offers `github_*` tools
 * whenever the target belongs to an `app` tab with `github-workspace` granted.
 */
export function createAppGitHubWorkspaceToolsProvider({
  artifacts,
  workspace,
}: {
  artifacts: ArtifactStore;
  workspace: () => Promise<Workspace>;
}): (context: GitHubToolsProviderContext) => Promise<GitHubAgentTool[]> {
  return async ({ target, harness, getTurnId }) => {
    const ws = await workspace();
    const tab = ws.tabs.find((entry) => entry.id === target.tabId);
    if (!tab || tab.type !== APP_TAB_TYPE) return [];
    const enabled = await artifacts.appCapabilities.isEnabled(target.tabId, "github-workspace");
    if (!enabled) return [];
    return buildAppGitHubWorkspaceAgentTools({
      artifacts,
      tabId: target.tabId,
      harness,
      getTurnId,
    });
  };
}
