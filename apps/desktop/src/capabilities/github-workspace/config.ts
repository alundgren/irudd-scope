import { decode } from "@irudd-scope/protocol";
import { WorkspaceBoardRef, WorkspaceRepository } from "@irudd-scope/protocol/github-workspace";
import type { AppGitHubWorkspaceConfig } from "./types.ts";

const ALLOWED_KEYS = new Set(["repository", "board"]);

/** Parses an `owner/name` repository string entered by a person in the Capabilities UI. */
export function parseRepositorySlug(raw: string): WorkspaceRepository {
  const trimmed = raw.trim();
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || slash !== trimmed.lastIndexOf("/") || slash === trimmed.length - 1) {
    throw new Error("Enter a repository as owner/name.");
  }
  const owner = trimmed.slice(0, slash).trim();
  const name = trimmed.slice(slash + 1).trim();
  try {
    return decode(WorkspaceRepository, { owner, name });
  } catch {
    throw new Error("Enter a valid GitHub repository as owner/name.");
  }
}

/** Validates host-owned `github-workspace` capability config stored in `app_capabilities.config`. */
export function parseAppGitHubWorkspaceConfig(
  raw: Record<string, unknown>,
): AppGitHubWorkspaceConfig {
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_KEYS.has(key)) {
      throw new Error(`Unknown GitHub workspace config field: ${key}.`);
    }
  }
  const rawRepo = raw.repository;
  const rawBoard = raw.board;
  if (rawRepo === undefined || rawRepo === null) {
    if (rawBoard !== undefined && rawBoard !== null) {
      throw new Error("Configure a repository before attaching a Project v2 board.");
    }
    return {};
  }
  let repository: WorkspaceRepository;
  try {
    repository = decode(WorkspaceRepository, rawRepo);
  } catch {
    throw new Error("Invalid GitHub repository configuration.");
  }
  if (rawBoard === undefined || rawBoard === null) {
    return { repository };
  }
  let board: WorkspaceBoardRef;
  try {
    board = decode(WorkspaceBoardRef, rawBoard);
  } catch {
    throw new Error("Invalid Project v2 board configuration.");
  }
  return { repository, board };
}

/** Reads stored `github-workspace` capability config safely, falling back to unconfigured `{}`. */
export function readAppGitHubWorkspaceConfig(
  raw: Record<string, unknown> | undefined,
): AppGitHubWorkspaceConfig {
  if (!raw) return {};
  try {
    return parseAppGitHubWorkspaceConfig(raw);
  } catch {
    return {};
  }
}
