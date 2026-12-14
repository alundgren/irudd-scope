import {
  ArrowDownToLine,
  ArrowUpRight,
  ArrowUpToLine,
  Plus,
  Redo2,
  SquarePen,
  Trash2,
  Undo2,
} from "lucide-react";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Input } from "../../renderer/components/ui/input.tsx";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "../../renderer/components/ui/menu.tsx";
import { cardTypes } from "./cards/registry.ts";
import type { CanvasHistoryState } from "../../canvas-records/contract.ts";
import { HintButton } from "./hint-button.tsx";

function CanvasName({ name, onRename }: { name: string; onRename: (name: string) => void }) {
  return (
    <Input
      key={name}
      className="canvas-name"
      aria-label="Canvas name"
      defaultValue={name}
      maxLength={160}
      onKeyDown={(event) => {
        if (event.key === "Enter") event.currentTarget.blur();
        if (event.key === "Escape") {
          event.currentTarget.value = name;
          event.currentTarget.blur();
        }
      }}
      onBlur={(event) => {
        const next = event.currentTarget.value.trim();
        if (next && next !== name) onRename(next);
        else event.currentTarget.value = name;
      }}
    />
  );
}

function AddCard({ onAdd }: { onAdd: (type: string, label: string) => void }) {
  return (
    <Menu
      onAction={(value) => {
        const chosen = cardTypes.find((type) => type.type === value);
        if (chosen) onAdd(chosen.type, chosen.label);
      }}
    >
      <MenuTrigger render={<Button size="xs" />}>
        <Plus aria-hidden="true" /> Add card
      </MenuTrigger>
      <MenuContent align="start" aria-label="Card types">
        {cardTypes.map((type) => (
          <MenuItem key={type.type} value={type.type}>
            {type.label}
          </MenuItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

/** Undo and Redo for one history: the board's or one card's. */
export function HistoryButtons({
  history,
  onStep,
}: {
  history: CanvasHistoryState | undefined;
  onStep: (direction: "undo" | "redo") => void;
}) {
  return (
    <>
      <HintButton
        size="icon-xs"
        variant="ghost"
        hint="Undo"
        label={history?.undoLabel ? `Undo ${history.undoLabel}` : undefined}
        shortcut="mod+z"
        disabled={!history?.canUndo}
        onClick={() => onStep("undo")}
      >
        <Undo2 />
      </HintButton>
      <HintButton
        size="icon-xs"
        variant="ghost"
        hint="Redo"
        label={history?.redoLabel ? `Redo ${history.redoLabel}` : undefined}
        shortcut="mod+shift+z"
        disabled={!history?.canRedo}
        onClick={() => onStep("redo")}
      >
        <Redo2 />
      </HintButton>
    </>
  );
}

export function BoardToolbar({
  name,
  onRename,
  history,
  selected,
  onAdd,
  onStep,
  onOpen,
  promoting = false,
  onPromote,
  onRestack,
  onDelete,
}: {
  name: string;
  onRename: (name: string) => void;
  history: CanvasHistoryState | undefined;
  /** How many cards are selected. */
  selected: number;
  onAdd: (type: string, label: string) => void;
  onStep: (direction: "undo" | "redo") => void;
  onOpen: () => void;
  promoting?: boolean;
  onPromote?: () => void;
  onRestack: (front: boolean) => void;
  onDelete: () => void;
}) {
  return (
    <>
      <CanvasName name={name} onRename={onRename} />
      <AddCard onAdd={onAdd} />
      <HistoryButtons history={history} onStep={onStep} />
      {selected === 1 && (
        <Button size="xs" variant="ghost" title="Open · Enter" onClick={onOpen}>
          <SquarePen /> Open card
        </Button>
      )}
      {selected === 1 && onPromote && (
        <Button
          size="xs"
          variant="ghost"
          title="Promote to standalone app tab"
          disabled={promoting}
          onClick={onPromote}
        >
          <ArrowUpRight /> Promote to App
        </Button>
      )}
      {selected > 0 && (
        <>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Bring to front"
            title="Bring to front"
            onClick={() => onRestack(true)}
          >
            <ArrowUpToLine />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Send to back"
            title="Send to back"
            onClick={() => onRestack(false)}
          >
            <ArrowDownToLine />
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Delete card"
            title="Delete card"
            onClick={onDelete}
          >
            <Trash2 />
          </Button>
        </>
      )}
    </>
  );
}
