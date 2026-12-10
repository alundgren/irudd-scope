import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Copy } from "lucide-react";
import { decode } from "@irudd-scope/protocol";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Checkbox } from "../../renderer/components/ui/checkbox.tsx";
import { Field, FieldLabel } from "../../renderer/components/ui/field.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "../../renderer/components/ui/segmented-control.tsx";
import { localMachineName, useRemotes } from "../../renderer/remote-names.ts";
import type { TabContext } from "../api.ts";
import type { Tab } from "../../workspace/contract.ts";
import { FolderTabState, folderAncestors, type FolderTabData } from "./contract.ts";
import { useFolder, type FolderStatus } from "./use-folder.ts";
import { FolderTree, filteredRows, folderRows } from "./tree.tsx";
import { FolderSearch, filterStatus, useFolderFilter } from "./find-panel.tsx";
import { FolderPreview } from "./preview.tsx";
import { useFolderEdits } from "./editor.tsx";
import { ClashQuestion, FolderTransfers, useFolderDrop } from "./transfers.tsx";
import "./style.css";

function Unavailable({
  status,
  machine,
  path,
  onClose,
}: {
  status: FolderStatus;
  machine: string;
  path: string;
  onClose: () => void;
}) {
  if (status.kind === "loading")
    return (
      <p className="folder-state" role="status">
        Reading folder…
      </p>
    );
  const message =
    status.kind === "gone"
      ? "This folder no longer exists"
      : status.kind === "offline"
        ? `${machine} is offline`
        : status.kind === "update"
          ? `Update Scope on ${machine} to view this folder`
          : (status.message ?? "Could not read this folder.");
  return (
    <div className="folder-state" role={status.kind === "error" ? "alert" : "status"}>
      <p>{message}</p>
      <code>{path}</code>
      {status.kind === "gone" && (
        <Button variant="secondary" size="sm" onClick={onClose}>
          Close
        </Button>
      )}
    </div>
  );
}

export function FolderView({
  tab,
  context,
  active,
}: {
  tab: Tab;
  context: TabContext;
  active: boolean;
}) {
  const data = decode(FolderTabState, tab.state).data;
  const updateReading = (next: FolderTabData) => context.updateState({ version: 1, data: next });
  const remotes = useRemotes();
  const remote = data.machineId === "local" ? undefined : data.machineId;
  const localMachine = localMachineName(window.scope.platform);
  const machine = remote ? (remotes.get(remote)?.name ?? "The remote") : localMachine;
  const { listings, failed, status, live, load, retry } = useFolder(tab.id, data, active);
  const filter = useFolderFilter(tab.id, data.filter, data.showIgnored, status.kind === "ok");
  const [mode, setMode] = useState<"files" | "search">("files");
  const [target, setTarget] = useState<{ path: string; line: number } | undefined>();
  // Folders closed while filtering; a new filter text opens them again.
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => setCollapsed(new Set()), [data.filter]);
  const expanded = useMemo(() => new Set(data.expanded), [data.expanded]);
  // A file selected by an agent, a drop, or a search match, rather than in the tree, is
  // revealed: its folders open in the tree shown, and if the filter would hide it the tree
  // shows every file until the person edits the filter or chooses Filter again. The filter
  // text stays. A tab opened after restart reveals its saved selection, which an agent may
  // have made while the tab was not shown.
  const [reveal, setReveal] = useState(data.selectedPath);
  const [paused, setPaused] = useState(false);
  const [revealCount, setRevealCount] = useState(0);
  const filterInput = useRef<HTMLInputElement>(null);
  if (reveal !== null && data.filter === "") setReveal(null);
  else if (reveal !== null && filter.text === data.filter && filter.matches !== undefined) {
    setReveal(null);
    if (!filter.matches.some((match) => match.path === reveal)) setPaused(true);
  }
  const revealFile = useCallback((path: string) => {
    setReveal(path);
    setRevealCount((count) => count + 1);
    const above = folderAncestors(path);
    setCollapsed((current) =>
      above.some((folder) => current.has(folder))
        ? new Set([...current].filter((folder) => !above.includes(folder)))
        : current,
    );
  }, []);
  // The workspace applies the agent's selection to the tab state; a repeated selection of
  // the same file changes nothing there but is still revealed.
  useEffect(
    () =>
      window.scope.onFolderTabOpened(({ tab: opened, selected }) => {
        if (opened.id !== tab.id || !selected) return;
        setTarget(undefined);
        revealFile(selected.file);
      }),
    [tab.id, revealFile],
  );
  const resumeFilter = (focus: boolean) => {
    setReveal(null);
    setPaused(false);
    if (focus) filterInput.current?.focus();
  };
  // While a new filter text is answered, the previous matches stay shown.
  const filtering = data.filter !== "" && filter.matches !== undefined && !paused;
  const selectedName = data.selectedPath?.slice(data.selectedPath.lastIndexOf("/") + 1);
  const rows = useMemo(
    () =>
      filtering
        ? filteredRows(filter.matches ?? [], collapsed)
        : folderRows(listings, expanded, data.selectedPath, failed),
    [filtering, filter.matches, collapsed, listings, expanded, data.selectedPath, failed],
  );
  const [copied, setCopied] = useState(false);
  const [fullPreview, setFullPreview] = useState(false);
  const edits = useFolderEdits(tab.id);
  const unsaved = edits.unsaved();
  const unsavedPaths = useMemo(() => new Set(edits.unsaved()), [edits.edits]);
  const [closeNotice, setCloseNotice] = useState("");
  if (closeNotice && !unsaved.length) setCloseNotice("");
  const unsavedRef = useRef(edits.unsaved);
  unsavedRef.current = edits.unsaved;
  // Closing this tab or quitting waits until unsaved edits are saved or discarded, since
  // Scope keeps them nowhere else.
  useEffect(
    () =>
      context.onBeforeClose(async (purpose) => {
        const paths = unsavedRef.current();
        if (purpose !== "close" || !paths.length) return;
        const names = paths.map((path) => path.slice(path.lastIndexOf("/") + 1)).join(", ");
        setCloseNotice(`Save or discard your changes to ${names} before closing.`);
        throw new Error("This Folder tab has unsaved changes.");
      }),
    [tab.id],
  );
  const update = (patch: Partial<FolderTabData>) => updateReading({ ...data, ...patch });
  /** Selects a file from outside the tree, opening its folders, and reveals it. */
  const selectAndReveal = (path: string, current: FolderTabData) => {
    updateReading({
      ...current,
      expanded: [...new Set([...current.expanded, ...folderAncestors(path)])],
      selectedPath: path,
      selectedLines: null,
    });
    revealFile(path);
  };
  const latest = useRef(data);
  latest.current = data;
  // The tree shows dropped files and selects the first one, opening its folders. Their
  // folders are read now, as the change feed reports the files only after its next batch.
  const dropping = useFolderDrop(tab.id, (paths) => {
    const first = paths[0]!;
    const current = latest.current;
    void load(new Set(paths.map((path) => path.slice(0, Math.max(0, path.lastIndexOf("/"))))));
    selectAndReveal(first, current);
  });

  function toggle(path: string, open: boolean) {
    if (filtering) {
      setCollapsed((current) => {
        const next = new Set(current);
        if (open) next.delete(path);
        else next.add(path);
        return next;
      });
      return;
    }
    update({
      expanded: open
        ? [...data.expanded.filter((entry) => entry !== path), path]
        : data.expanded.filter((entry) => entry !== path),
    });
  }
  async function copyPath() {
    try {
      await window.scope.copyFolderPath(tab.id);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  }

  return (
    <section
      className="folder-tab"
      data-full-preview={fullPreview || undefined}
      aria-label={`${tab.title} folder`}
      onKeyDown={(event) => {
        const target = event.target as HTMLElement;
        if (event.key !== "Escape" || !fullPreview || target.closest("input, textarea")) return;
        event.preventDefault();
        setFullPreview(false);
      }}
    >
      {closeNotice && (
        <p className="folder-notice folder-edit-notice" role="alert">
          {closeNotice}
        </p>
      )}
      <header className="folder-bar" hidden={fullPreview}>
        {remote && <span className="fm-dymo">{machine}</span>}
        <code className="folder-path" title={data.path}>
          {data.path}
        </code>
        <Field className="folder-ignored">
          <Checkbox
            checked={data.showIgnored}
            onCheckedChange={(checked) => update({ showIgnored: checked === true })}
          />
          <FieldLabel>Show ignored files</FieldLabel>
        </Field>
        <Button variant="ghost" size="sm" onClick={() => void copyPath()}>
          <Copy /> {copied ? "Copied" : "Copy path"}
        </Button>
      </header>
      {!live && status.kind === "ok" && (
        <p className="folder-notice" role="status">
          Live updates are slower on {machine}. Scope checks for changes every few seconds.
        </p>
      )}
      <FolderTransfers
        tabId={tab.id}
        notice={dropping.notice}
        onDismissNotice={dropping.dismissNotice}
      />
      <ClashQuestion question={dropping.question} />
      {status.kind === "ok" ? (
        <div className="folder-body">
          <div className="folder-side" hidden={fullPreview}>
            <SegmentedControl
              variant="choice"
              className="folder-find-modes"
              aria-label="Find in folder"
              value={mode}
              onValueChange={(next) => {
                if (next === "files" || next === "search") setMode(next);
              }}
            >
              <SegmentedControlItem value="files">Files</SegmentedControlItem>
              <SegmentedControlItem value="search">Search</SegmentedControlItem>
            </SegmentedControl>
            <div className="folder-find" hidden={mode !== "files"}>
              <Input
                className="folder-find-input"
                type="search"
                aria-label="Filter by file name"
                placeholder="Filter by file name"
                ref={filterInput}
                value={data.filter}
                onValueChange={(next) => {
                  resumeFilter(false);
                  update({ filter: next.slice(0, 1024) });
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  resumeFilter(false);
                  update({ filter: "" });
                }}
              />
              {data.filter && (
                <div className="folder-find-status" role="status">
                  {paused ? (
                    <>
                      <span>
                        {selectedName
                          ? `Showing all files so ${selectedName} is visible.`
                          : "Showing all files."}
                      </span>
                      <Button variant="ghost" size="sm" onClick={() => resumeFilter(true)}>
                        Filter again
                      </Button>
                    </>
                  ) : (
                    filterStatus(filter, machine)
                  )}
                </div>
              )}
              <FolderTree
                tabId={tab.id}
                rows={rows}
                selected={data.selectedPath}
                unsaved={unsavedPaths}
                revealCount={revealCount}
                onToggle={toggle}
                onSelect={(path) => {
                  setTarget(undefined);
                  update({ selectedPath: path, selectedLines: null });
                }}
                onRetry={retry}
                onDropFiles={(folder, files) => void dropping.drop(folder, files)}
              />
            </div>
            <div className="folder-find" hidden={mode !== "search"}>
              <FolderSearch
                tabId={tab.id}
                showIgnored={data.showIgnored}
                selected={target}
                onOpen={(path, line) => {
                  setTarget({ path, line });
                  selectAndReveal(path, data);
                }}
              />
            </div>
          </div>
          {data.selectedPath ? (
            <FolderPreview
              key={data.selectedPath}
              tabId={tab.id}
              path={data.selectedPath}
              lines={
                target?.path === data.selectedPath
                  ? { start: target.line, end: target.line }
                  : (data.selectedLines ?? undefined)
              }
              edits={edits}
              expanded={fullPreview}
              onExpand={setFullPreview}
            />
          ) : (
            <p className="folder-preview folder-state">Select a file to preview it.</p>
          )}
        </div>
      ) : (
        <Unavailable status={status} machine={machine} path={data.path} onClose={context.close} />
      )}
    </section>
  );
}
