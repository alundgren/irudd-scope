import { useMemo } from "react";
import { ContentWindow } from "../../renderer/components/ui/content-window.tsx";
import { pullRequestsDocument } from "./frame-sdk.ts";
import type { ContentWindow as ContentWindowData } from "./window-content.ts";
import type { PullRequestsFrameHost } from "./frame-host.ts";
import "./content-window.css";

export function ContentWindowView({
  content,
  host,
  onError,
}: {
  content: ContentWindowData;
  host: PullRequestsFrameHost;
  onError: (error: string) => void;
}) {
  const document = useMemo(
    () => pullRequestsDocument(content.html, content.identity, content.environment),
    [content.html, content.identity, content.environment],
  );
  return (
    <ContentWindow
      title={content.title}
      srcDoc={document}
      frameName={`scope-pull-requests-${content.identity.tabId}-${content.identity.channel}`}
      zIndex={content.z}
      attach={(element) => host.attach(content.environment.id, element)}
      onActivate={() => host.focus(content.environment.id)}
      onClose={() => host.close(content.environment.id)}
      onError={onError}
      label="content window"
      className="scope-content-window"
      maximizedClassName="scope-content-maximized"
      toolbarClassName="scope-content-toolbar"
      documentClassName="scope-content-document"
      resizeClassName="scope-content-resize"
    />
  );
}
