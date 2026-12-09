import { useLayoutEffect, useRef, useState } from "react";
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
import type { TrashEntry } from "./retention.ts";

export function EmptyTrash({ entries }: { entries: readonly TrashEntry[] }) {
  const [expanded, setExpanded] = useState(false);
  const [unlocked, setUnlocked] = useState(0);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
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
          <p>
            Empty Trashcan and permanently delete {entries.length}{" "}
            {entries.length === 1 ? "tab" : "tabs"}. Content and drafts cannot be recovered.
          </p>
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
