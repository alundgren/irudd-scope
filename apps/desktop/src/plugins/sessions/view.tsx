import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { SESSION_DAYS, type SessionDays, type SessionsReply } from "@irudd-scope/sessions/contract";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Field, FieldLabel } from "../../renderer/components/ui/field.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../renderer/components/ui/select.tsx";
import { Working } from "../../renderer/components/ui/working.tsx";
import { localMachineName } from "../../renderer/remote-names.ts";
import { operationError } from "../../renderer/operation-error.ts";
import { ToolCalls } from "./calls.tsx";
import { buildModel, descendants, type ThreadNode } from "./model.ts";
import { PageTabs } from "./parts.tsx";
import { ThreadPage } from "./thread-page.tsx";
import { ThreadsList } from "./threads.tsx";
import "./style.css";

const ALL = "";
const ALL_PROJECTS = "__all__";
const DAY_ITEMS = SESSION_DAYS.map((value) => ({
  value: String(value),
  label: `Last ${value} day${value > 1 ? "s" : ""}`,
}));
const PAGES = [
  ["threads", "Threads"],
  ["calls", "Tool calls"],
] as const;

function useSessions(days: SessionDays) {
  const [reply, setReply] = useState<SessionsReply | null>(null);
  const [reading, setReading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const latest = useRef(0);
  const read = useCallback(() => {
    const id = ++latest.current;
    setReading(true);
    setError(null);
    window.scope.readSessions({ days }).then(
      (next) => {
        if (id !== latest.current) return;
        setReply(next);
        setReading(false);
      },
      (failure: unknown) => {
        if (id !== latest.current) return;
        const machine = localMachineName(window.scope.platform);
        setError(operationError(failure, `Scope could not read agent sessions on ${machine}.`));
        setReading(false);
      },
    );
  }, [days]);
  useEffect(() => {
    read();
    return () => {
      latest.current++;
    };
  }, [read]);
  return { reply, reading, error, read };
}

/** Which machine, project and time span the tab shows. */
function ScopePicker({
  days,
  setDays,
  project,
  setProject,
  projects,
}: {
  days: SessionDays;
  setDays: (days: SessionDays) => void;
  project: string;
  setProject: (project: string) => void;
  projects: string[];
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (event: Event) => {
      if (
        event instanceof KeyboardEvent
          ? event.key === "Escape" && !event.defaultPrevented
          : !box.current?.contains(event.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", close);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", close);
    };
  }, [open]);
  const machine = localMachineName(window.scope.platform);
  const projectItems = [
    { value: ALL_PROJECTS, label: "All projects" },
    ...projects.map((name) => ({ value: name, label: name })),
  ];
  return (
    <div className="sessions-scope" ref={box}>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {machine} · {project || "All projects"} · last {days} day{days > 1 ? "s" : ""} ▾
      </button>
      {open && (
        <div className="sessions-pop">
          <div className="sessions-pop-field">
            <span>Machine</span>
            <span className="sessions-pop-value">{machine}</span>
          </div>
          <Field className="sessions-pop-field">
            <FieldLabel>Project</FieldLabel>
            <Select
              items={projectItems}
              value={project || ALL_PROJECTS}
              onValueChange={(next) => setProject(!next || next === ALL_PROJECTS ? ALL : next)}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {projectItems.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field className="sessions-pop-field">
            <FieldLabel>Time span</FieldLabel>
            <Select
              items={DAY_ITEMS}
              value={String(days)}
              onValueChange={(next) => {
                if (next) setDays(Number(next) as SessionDays);
              }}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {DAY_ITEMS.map((item) => (
                  <SelectItem key={item.value} value={item.value}>
                    {item.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
        </div>
      )}
    </div>
  );
}

export function SessionsView() {
  const [days, setDays] = useState<SessionDays>(3);
  const [project, setProject] = useState(ALL);
  const [view, setView] = useState<(typeof PAGES)[number][0]>("threads");
  const [openId, setOpenId] = useState<string | null>(null);
  const { reply, reading, error, read } = useSessions(days);
  const model = useMemo(() => (reply ? buildModel(reply) : null), [reply]);
  const roots = useMemo(
    () => model?.roots.filter((node) => !project || node.project === project) ?? [],
    [model, project],
  );
  const shown = useMemo(() => roots.flatMap(descendants), [roots]);
  const calls = useMemo(() => shown.flatMap((node) => node.calls), [shown]);
  const titles = useMemo(
    () => new Map(shown.map((node) => [node.id, node.title || "Untitled thread"])),
    [shown],
  );
  const opened = openId ? model?.byId.get(openId) : undefined;
  const scroller = useRef<HTMLDivElement>(null);
  const open = (node: ThreadNode | null) => {
    setOpenId(node?.id ?? null);
    scroller.current?.scrollTo(0, 0);
  };

  return (
    <div className="sessions-view" ref={scroller}>
      <div className="sessions-nav">
        {!opened && <PageTabs label="Show" pages={PAGES} page={view} onPage={setView} />}
        <span className="sessions-grow" />
        {reading && reply && (
          <span className="sessions-muted fm-working">
            <Working label="Reading agent sessions" />
            Reading…
          </span>
        )}
        <ScopePicker
          days={days}
          setDays={setDays}
          project={project}
          setProject={setProject}
          projects={model?.projects ?? []}
        />
        <Button variant="outline" size="sm" onClick={read} disabled={reading}>
          <RefreshCw />
          Reload
        </Button>
      </div>
      <main className="sessions-main">
        {error && (
          <div className="sessions-error" role="alert">
            {error}
            <Button variant="outline" size="sm" onClick={read}>
              Retry
            </Button>
          </div>
        )}
        {!reply && reading && (
          <p className="sessions-empty fm-working">
            <Working label="Reading agent sessions" />
            Reading T3 Code history on {localMachineName(window.scope.platform)}…
          </p>
        )}
        {model &&
          (opened ? (
            <ThreadPage node={opened} byId={model.byId} onOpen={open} onBack={() => open(null)} />
          ) : !roots.length ? (
            <p className="sessions-empty">
              No T3 Code threads {project ? `in ${project} ` : ""}in the last {days} day
              {days > 1 ? "s" : ""}.
            </p>
          ) : view === "threads" ? (
            <ThreadsList roots={roots} all={shown} onOpen={open} />
          ) : (
            <ToolCalls calls={calls} title={(call) => titles.get(call.threadId) ?? ""} />
          ))}
      </main>
    </div>
  );
}
