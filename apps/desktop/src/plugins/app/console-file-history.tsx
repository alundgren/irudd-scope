import { useEffect, useState } from "react";
import type { VfsRevision } from "../../capabilities/vfs/types.ts";
import { formatActorLabel, formatTimestamp } from "./debug-console-model.ts";
import { appIpc } from "./ipc-client.ts";

export function ConsoleFileHistory({
  tabId,
  entryId,
  refreshVersion,
}: {
  tabId: string;
  entryId: number;
  refreshVersion: number;
}) {
  const [items, setItems] = useState<VfsRevision[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void appIpc
      .vfsHistory({ tabId, ref: { id: entryId } })
      .then((result) => {
        if (!active) return;
        setLoading(false);
        if (result.ok) setItems([...result.result].reverse());
      })
      .catch(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tabId, entryId, refreshVersion]);

  return (
    <aside className="app-console-vfs-history" aria-label="File revision history">
      <header className="app-console-section-head">
        <span className="app-console-section-title">Revision history</span>
      </header>
      {loading ? (
        <p className="app-console-empty" role="status">
          Loading history…
        </p>
      ) : items.length === 0 ? (
        <p className="app-console-empty">No revisions recorded.</p>
      ) : (
        <ol className="app-console-history-list">
          {items.map((rev) => (
            <li key={rev.id} className="app-console-history-row">
              <div className="app-console-history-top">
                <span className="app-console-history-action">{rev.action}</span>
                <span className="app-console-history-author">{formatActorLabel(rev.author)}</span>
                <span className="app-console-time fm-mono">{formatTimestamp(rev.createdAt)}</span>
              </div>
              <div className="app-console-history-path fm-mono">
                {rev.fromPath ? `${rev.fromPath} → ${rev.path}` : rev.path}
              </div>
            </li>
          ))}
        </ol>
      )}
    </aside>
  );
}
