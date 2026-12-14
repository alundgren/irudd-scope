import {
  ArrowLeft,
  Bold,
  Code,
  Heading1,
  Heading2,
  Heading3,
  Italic,
  Link2,
  List,
  ListOrdered,
  Minus,
  PanelLeftClose,
  PanelLeftOpen,
  Quote,
  type LucideIcon,
} from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from "../../../../renderer/components/ui/tooltip.tsx";
import { HistoryButtons } from "../../board-toolbar.tsx";
import type { CanvasHistoryState } from "../../../../canvas-records/contract.ts";
import type { ActiveFormatState, BlockTargetKind } from "./editor/commands.ts";

/** A press on a formatting button must not take the caret out of the page text. */
const keepCaret = (event: React.MouseEvent) => event.preventDefault();

function FormatButton({
  label,
  shortcut,
  pressed,
  icon: Icon,
  onPress,
}: {
  label: string;
  shortcut?: string;
  pressed?: boolean;
  icon: LucideIcon;
  onPress: () => void;
}) {
  return (
    <Tooltip type="label" shortcut={shortcut}>
      <TooltipTrigger
        className="nb-fmt-btn"
        aria-pressed={pressed}
        onMouseDown={keepCaret}
        onClick={onPress}
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {label}
        {shortcut && <TooltipShortcut />}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Full-width 40 px aluminium header shown while a Notebook page is open.
 * Replaces the bottom-right CanvasDock and keeps 1.8 px formatting controls centered.
 */
export function NotebookPageHeader({
  sidebarHidden,
  editable,
  history,
  format,
  onBackToTree,
  onToggleSidebar,
  onToggleMark,
  onSetBlock,
  onOpenLink,
  onStep,
}: {
  sidebarHidden: boolean;
  editable: boolean;
  history: CanvasHistoryState | undefined;
  format: ActiveFormatState;
  onBackToTree: () => void;
  onToggleSidebar: () => void;
  onToggleMark: (mark: "bold" | "italic") => void;
  onSetBlock: (kind: BlockTargetKind) => void;
  onOpenLink: () => void;
  onStep: (direction: "undo" | "redo") => void;
}) {
  const heading = (level: 1 | 2 | 3) =>
    format.blockType === "heading" && format.headingLevel === level;

  return (
    <header className="nb-page-header fm-light" role="toolbar" aria-label="Page formatting">
      <div className="nb-page-header-left">
        <Button size="xs" variant="ghost" onClick={onBackToTree}>
          <ArrowLeft /> Tree
        </Button>
        <Tooltip type="label" shortcut="mod+\">
          <TooltipTrigger
            render={<Button size="icon-xs" variant="ghost" />}
            aria-pressed={!sidebarHidden}
            onClick={onToggleSidebar}
          >
            {sidebarHidden ? <PanelLeftOpen /> : <PanelLeftClose />}
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {sidebarHidden ? "Show pages" : "Hide pages"}
            <TooltipShortcut />
          </TooltipContent>
        </Tooltip>
      </div>

      {editable && (
        <div className="nb-page-header-center" role="group" aria-label="Text formatting">
          <FormatButton
            label="Bold"
            shortcut="mod+b"
            pressed={format.bold}
            icon={Bold}
            onPress={() => onToggleMark("bold")}
          />
          <FormatButton
            label="Italic"
            shortcut="mod+i"
            pressed={format.italic}
            icon={Italic}
            onPress={() => onToggleMark("italic")}
          />
          <FormatButton
            label="Link"
            shortcut="mod+k"
            pressed={Boolean(format.href)}
            icon={Link2}
            onPress={onOpenLink}
          />

          <span className="nb-fmt-sep" aria-hidden="true" />

          <FormatButton
            label="Heading 1"
            pressed={heading(1)}
            icon={Heading1}
            onPress={() => onSetBlock("h1")}
          />
          <FormatButton
            label="Heading 2"
            pressed={heading(2)}
            icon={Heading2}
            onPress={() => onSetBlock("h2")}
          />
          <FormatButton
            label="Heading 3"
            pressed={heading(3)}
            icon={Heading3}
            onPress={() => onSetBlock("h3")}
          />

          <span className="nb-fmt-sep" aria-hidden="true" />

          <FormatButton
            label="Bulleted list"
            pressed={format.blockType === "bulletList"}
            icon={List}
            onPress={() => onSetBlock("bulletList")}
          />
          <FormatButton
            label="Numbered list"
            pressed={format.blockType === "orderedList"}
            icon={ListOrdered}
            onPress={() => onSetBlock("orderedList")}
          />
          <FormatButton
            label="Quote"
            pressed={format.blockType === "blockquote"}
            icon={Quote}
            onPress={() => onSetBlock("blockquote")}
          />
          <FormatButton
            label="Code block"
            pressed={format.blockType === "codeBlock"}
            icon={Code}
            onPress={() => onSetBlock("codeBlock")}
          />
          <FormatButton label="Divider" icon={Minus} onPress={() => onSetBlock("divider")} />
        </div>
      )}

      <div className="nb-page-header-right">
        {editable && <HistoryButtons history={history} onStep={onStep} />}
        <span className="nb-esc-hint fm-mono">Esc · Tree</span>
      </div>
    </header>
  );
}
