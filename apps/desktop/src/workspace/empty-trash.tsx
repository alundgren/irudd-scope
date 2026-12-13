import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Trash2 } from "lucide-react";
import { Button } from "../renderer/components/ui/button.tsx";
import {
  createSliderController,
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
} from "../renderer/components/ui/slider.tsx";
import type { TrashEntry, TrashSummary } from "./retention.ts";

function formatList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

function localDataDetails(summary: TrashSummary): string[] {
  const parts: string[] = [];
  if (summary.apps > 0) {
    const label = `${summary.apps} ${summary.apps === 1 ? "app" : "apps"}`;
    parts.push(
      summary.vfsFiles > 0
        ? `${label} (${summary.vfsFiles} ${summary.vfsFiles === 1 ? "file" : "files"})`
        : label,
    );
  }
  if (summary.canvases > 0) {
    const label = `${summary.canvases} ${summary.canvases === 1 ? "canvas" : "canvases"}`;
    parts.push(
      summary.cards > 0
        ? `${label} (${summary.cards} ${summary.cards === 1 ? "card" : "cards"})`
        : label,
    );
  }
  if (summary.notes > 0)
    parts.push(`${summary.notes} local ${summary.notes === 1 ? "note" : "notes"}`);
  if (summary.snoozes > 0)
    parts.push(`${summary.snoozes} ${summary.snoozes === 1 ? "snooze" : "snoozes"}`);
  return parts;
}

function confirmationCopy(
  entryCount: number,
  summary: TrashSummary | null,
  summaryError: boolean,
): string {
  const tabCount = summary?.tabs ?? entryCount;
  const details = summary ? localDataDetails(summary) : [];
  const parts = [
    `Empty Trashcan and permanently delete ${tabCount} ${tabCount === 1 ? "tab" : "tabs"}.`,
  ];
  if (details.length > 0) parts.push(`Includes ${formatList(details)}.`);
  if (summaryError) parts.push("Could not count local notes, apps, and canvases.");
  parts.push("Content and drafts cannot be recovered.");
  return parts.join(" ");
}

export function EmptyTrash({ entries }: { entries: readonly TrashEntry[] }) {
  const [expanded, setExpanded] = useState(false);
  const [unlocked, setUnlocked] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [summary, setSummary] = useState<TrashSummary | null>(null);
  const [summaryError, setSummaryError] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const [slider] = useState(() => createSliderController<number>());
  const previousExpanded = useRef(false);
  useLayoutEffect(() => {
    if (previousExpanded.current === expanded) return;
    previousExpanded.current = expanded;
    // Focus before the popover handles the removed button, or it can pull focus off the slider.
    if (expanded) slider.focus();
    else trigger.current?.focus();
  }, [expanded, slider]);
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  useEffect(() => {
    if (!expanded) {
      setSummary(null);
      setSummaryError(false);
      return;
    }
    let active = true;
    void window.scope
      .trashSummary(entriesRef.current)
      .then((result) => {
        if (active) {
          setSummary(result);
          setSummaryError(false);
        }
      })
      .catch(() => {
        if (active) setSummaryError(true);
      });
    return () => {
      active = false;
    };
  }, [expanded]);
  async function empty() {
    setPending(true);
    setError("");
    try {
      await window.scope.emptyTrash(entries);
      setExpanded(false);
    } catch {
      setError("Could not empty Trashcan. Slide again to retry.");
    } finally {
      setPending(false);
      setUnlocked(0);
    }
  }
  return (
    <div className="empty-trash">
      {!expanded ? (
        <Button
          ref={trigger}
          variant="destructive"
          size="sm"
          disabled={!entries.length}
          onClick={() => setExpanded(true)}
        >
          <Trash2 /> Empty Trashcan…
        </Button>
      ) : (
        <>
          <p>{confirmationCopy(entries.length, summary, summaryError)}</p>
          <div className="trash-unlock">
            <span>
              {unlocked === 100 ? "Ready to empty Trashcan" : "Slide to enable emptying Trashcan"}
            </span>
            <Slider
              aria-label="Slide to enable emptying Trashcan"
              controller={slider}
              min={0}
              max={100}
              step={1}
              value={unlocked}
              disabled={pending}
              onValueChange={setUnlocked}
            >
              <SliderControl>
                <SliderTrack>
                  <SliderIndicator />
                  <SliderThumb aria-label="Slide to enable emptying Trashcan" />
                </SliderTrack>
              </SliderControl>
            </Slider>
          </div>
          <div className="trash-confirm-actions">
            <Button
              variant="ghost"
              size="sm"
              disabled={pending}
              onClick={() => {
                setExpanded(false);
                setUnlocked(0);
              }}
            >
              Cancel
            </Button>
            <Button
              variant="stop"
              size="sm"
              disabled={unlocked !== 100 || pending}
              data-agent-confirm="Permanently deletes all trashed tabs and drafts"
              onClick={() => void empty()}
            >
              Empty Trashcan
            </Button>
          </div>
          {error && <p role="alert">{error}</p>}
        </>
      )}
    </div>
  );
}
