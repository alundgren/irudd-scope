import { useState, type CSSProperties } from "react";
import { Toolbar, ToolbarButton } from "@ui-sdk/react/toolbar";
import { ArrowLeft, ArrowRight } from "lucide-react";
import { Button, buttonVariants } from "../../../../renderer/components/ui/button.tsx";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "../../../../renderer/components/ui/command.tsx";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "../../../../renderer/components/ui/popover.tsx";
import type { AnchorConnectDraft } from "../../../../renderer/primitives/anchor-connect.ts";
import {
  BOX_KINDS,
  type Area,
  type BoxKind,
  type BoxesContent,
  type ConnectorRecord,
} from "./contract.ts";
import { resolve } from "./geometry.ts";
import { Outline } from "./outline.tsx";

const stop = (event: { stopPropagation: () => void }) => event.stopPropagation();

/** The button under a box being typed in, and the searchable list of box kinds it opens. */
export function KindPicker({
  style,
  current,
  onPick,
}: {
  style: CSSProperties;
  current: BoxKind;
  onPick: (kind: BoxKind) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="boxes-kinds" style={style} onPointerDown={stop}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger className={buttonVariants({ size: "sm", variant: "secondary" })}>
          Change kind
        </PopoverTrigger>
        <PopoverContent
          side="bottom"
          align="start"
          sideOffset={6}
          className="boxes-kind-popover"
          aria-label="Box kinds"
          onPointerDown={stop}
        >
          <Command
            filter="contains"
            onAction={(value) => {
              setOpen(false);
              onPick(value as BoxKind);
            }}
          >
            <CommandInput
              className="boxes-kind-search"
              aria-label="Find a box kind"
              placeholder="Find a box kind"
            />
            <CommandEmpty>No matching box kinds.</CommandEmpty>
            <CommandList aria-label="Box kinds">
              {BOX_KINDS.map((kind) => (
                <CommandItem
                  key={kind.id}
                  value={kind.id}
                  label={kind.label}
                  className="boxes-kind"
                  data-current={kind.id === current ? "" : undefined}
                >
                  <svg width="24" height="16" viewBox="-1 -1 26 18" aria-hidden="true">
                    <Outline
                      preview
                      box={{
                        type: "box",
                        kind: kind.id === "box" ? undefined : kind.id,
                        x: 0,
                        y: 0,
                        w: 24,
                        h: 16,
                        z: "0",
                      }}
                    />
                  </svg>
                  {kind.label}
                </CommandItem>
              ))}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** Arrowhead switches for the selected connector, one per end. */
export function ArrowControls({
  style,
  connector,
  onToggle,
}: {
  style: CSSProperties;
  connector: ConnectorRecord;
  onToggle: (end: "arrowStart" | "arrowEnd") => void;
}) {
  return (
    <Toolbar className="boxes-arrows" style={style} aria-label="Arrowheads" onPointerDown={stop}>
      <ToolbarButton
        className={buttonVariants({
          size: "icon-sm",
          variant: connector.arrowStart ? "secondary" : "ghost",
        })}
        aria-label="Arrow at start"
        aria-pressed={!!connector.arrowStart}
        onClick={() => onToggle("arrowStart")}
      >
        <ArrowLeft aria-hidden="true" />
      </ToolbarButton>
      <ToolbarButton
        className={buttonVariants({
          size: "icon-sm",
          variant: connector.arrowEnd !== false ? "secondary" : "ghost",
        })}
        aria-label="Arrow at end"
        aria-pressed={connector.arrowEnd !== false}
        onClick={() => onToggle("arrowEnd")}
      >
        <ArrowRight aria-hidden="true" />
      </ToolbarButton>
    </Toolbar>
  );
}

/** The bar that offers Undo right after a delete. */
export function UndoBar({
  text,
  onUndo,
  onClose,
}: {
  text: string;
  onUndo: () => void;
  onClose: () => void;
}) {
  return (
    <div className="boxes-undo-bar" role="status" onPointerDown={stop}>
      <span>{text}</span>
      <Button
        size="sm"
        variant="secondary"
        onClick={() => {
          onClose();
          onUndo();
        }}
      >
        Undo
      </Button>
    </div>
  );
}

export type HintState = {
  editable: boolean;
  drawingSection: boolean;
  connectDraft: AnchorConnectDraft | null;
  busy: boolean;
  typing: boolean;
  labeling: boolean;
  selected: string | undefined;
  content: BoxesContent;
};

/** What the next gesture does, shown as the diagram canvas's tooltip. */
export function hint(state: HintState) {
  const { connectDraft, content, selected } = state;
  const record = selected ? content[selected] : undefined;
  if (!state.editable) return "Scroll or drag with Space to look around";
  if (state.drawingSection) return "Drag on the canvas to draw a section";
  if (connectDraft?.mode === "reattach") return "Release on a box edge to reattach";
  if (connectDraft)
    return connectDraft.mode === "click"
      ? "Click a box to connect, or empty space to add a box · Esc cancels"
      : "Release on a box to connect, or on empty space to add a box";
  if (state.busy) return "Esc cancels";
  if (state.labeling) return "Type a connector label · Enter to finish";
  if (state.typing)
    return record?.type === "section"
      ? "Type a section title · Enter to finish"
      : "Type a label · Esc or Ctrl+Enter to finish";
  if (record?.type === "connector")
    return "Drag an end to reattach · Enter or double-click to label · Delete removes";
  if (record?.type === "section")
    return "Drag a side or bottom border to move · corners resize · drag the title along the top";
  if (record) return "Drag to move · drag from an edge to connect · Enter or double-click to type";
  return "Drag on the canvas to draw a box";
}

/** The arrowhead switches, placed under the middle of the connector in world coordinates. */
export function ArrowControlsAt({
  connector,
  view,
  onToggle,
}: {
  connector: ConnectorRecord;
  view: BoxesContent;
  onToggle: (end: "arrowStart" | "arrowEnd") => void;
}) {
  const from = view[connector.from.id] as Area & { type: "box" };
  const to = view[connector.to.id] as Area & { type: "box" };
  if (!from || !to) return null;
  const a = resolve(connector.from, from);
  const b = resolve(connector.to, to);
  return (
    <ArrowControls
      style={{ left: (a.x + b.x) / 2, top: (a.y + b.y) / 2 }}
      connector={connector}
      onToggle={onToggle}
    />
  );
}
