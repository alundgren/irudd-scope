import { useMemo } from "react";
import { ContentWindow } from "../../capabilities/content-window.tsx";
import { githubWorkspaceDocument } from "./frame-sdk.ts";
import type { ContentWindow as ContentWindowData } from "./window-content.ts";
import type { WorkspaceFrameHost } from "./frame-host.ts";

export function WorkspaceContentWindow({
  content,
  host,
  onError,
}: {
  content: ContentWindowData;
  host: WorkspaceFrameHost;
  onError: (error: string) => void;
}) {
  const document = useMemo(
    () => githubWorkspaceDocument(content.html, content.identity, content.environment),
    [content.html, content.identity, content.environment],
  );
  return (
    <ContentWindow
      title={content.title}
      srcDoc={document}
      frameName={`scope-github-workspace-${content.identity.tabId}-${content.identity.channel}`}
      zIndex={content.z}
      attach={(element) => host.attach(content.environment.id, element)}
      onActivate={() => host.focus(content.environment.id)}
      onClose={() => host.close(content.environment.id)}
      onError={onError}
      label="window"
      className="scope-content-window scope-github-workspace-window"
    />
  );
}
