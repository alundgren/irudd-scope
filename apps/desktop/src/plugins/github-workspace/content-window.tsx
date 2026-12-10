import { useMemo } from "react";
import { ContentWindow } from "../../renderer/components/ui/content-window.tsx";
import { githubWorkspaceDocument } from "./frame-sdk.ts";
import type { ContentWindow as ContentWindowData } from "./window-content.ts";
import type { WorkspaceFrameHost } from "./frame-host.ts";
import "./content-window.css";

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
      className="scope-github-workspace-window"
      maximizedClassName="scope-github-workspace-maximized"
      toolbarClassName="scope-github-workspace-toolbar"
      documentClassName="scope-github-workspace-document"
      resizeClassName="scope-github-workspace-resize"
    />
  );
}
