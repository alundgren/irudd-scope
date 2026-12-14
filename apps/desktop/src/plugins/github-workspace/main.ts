import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import { ArtifactName, decode } from "@irudd-scope/protocol";
import {
  WorkspaceBoardRef,
  WorkspaceCommand,
  WorkspaceRepository,
} from "@irudd-scope/protocol/github-workspace";
import type { GitHubWorkspaceSync } from "../../capabilities/github-workspace/sync.ts";
import type { MainPluginContext } from "../main-api.ts";
import { WorkspaceCancelReads, WorkspaceInterestPayload } from "./contract.ts";
import { registerGitHubWorkspaceExternalLinks } from "./external-links.ts";

export function registerGitHubWorkspaceIpc(
  context: MainPluginContext,
  syncing: GitHubWorkspaceSync,
) {
  const { handle, artifacts, client } = context;
  const links = registerGitHubWorkspaceExternalLinks(context);

  handle("scope:github-workspace-interest", (value) =>
    syncing.interest(decode(WorkspaceInterestPayload, value)),
  );
  handle("scope:github-workspace-cancel-reads", (value) => {
    const { tabId, requestIds } = decode(WorkspaceCancelReads, value);
    artifacts.githubWorkspaces.cancelReads(tabId, requestIds);
  });
  handle("scope:create-github-workspace", async (value) => {
    const input = decode(
      Schema.Struct({
        name: ArtifactName,
        title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
        html: Schema.String.check(Schema.isMaxLength(32 * 1024 * 1024)),
        repository: Schema.optionalKey(WorkspaceRepository),
        board: Schema.optionalKey(Schema.NullOr(WorkspaceBoardRef)),
      }),
      value,
    );
    const artifact = await client.publish(
      randomUUID(),
      {
        name: input.name,
        title: input.title,
        kind: "github-workspace",
        mediaType: "text/html",
        fileName: `${input.name}.html`,
        expectedRevision: 0,
      },
      Buffer.from(input.html),
    );
    if (input.repository) {
      const owner = await artifacts.githubWorkspaces.snapshot(input.name);
      await artifacts.githubWorkspaces.command({
        action: "configure",
        name: input.name,
        tabId: owner.tabId,
        requestId: randomUUID(),
        repository: input.repository,
        ...(input.board !== undefined ? { board: input.board } : {}),
      });
    }
    return artifact;
  });
  handle("scope:github-workspace-command", (value) =>
    artifacts.githubWorkspaces.command(decode(WorkspaceCommand, value)),
  );

  return {
    dispose: () => {
      links.dispose();
    },
  };
}
