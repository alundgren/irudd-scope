import {
  ArrowLeft,
  Bold,
  Code,
  FileCode,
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
} from "lucide-react";
import { Button } from "../../../../renderer/components/ui/button.tsx";
import { HistoryButtons } from "../../board-toolbar.tsx";
import type { CanvasHistoryState } from "../../contract.ts";
import type { ActiveFormatState, BlockTargetKind } from "./editor/commands.ts";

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
  onToggleMark: (mark: "bold" | "italic" | "code") => void;
  onSetBlock: (kind: BlockTargetKind) => void;
  onOpenLink: () => void;
  onStep: (direction: "undo" | "redo") => void;
}) {
  const preventFocusSteal = (event: React.MouseEvent) => event.preventDefault();

  return (
    <header className="nb-page-header fm-light" role="toolbar" aria-label="Page formatting">
      <div className="nb-page-header-left">
        <Button size="xs" variant="ghost" title="Back to tree · Escape" onClick={onBackToTree}>
          <ArrowLeft /> Tree
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={sidebarHidden ? "Show pages" : "Hide pages"}
          aria-pressed={!sidebarHidden}
          title={sidebarHidden ? "Show pages · Ctrl+\\" : "Hide pages · Ctrl+\\"}
          onClick={onToggleSidebar}
        >
          {sidebarHidden ? <PanelLeftOpen /> : <PanelLeftClose />}
        </Button>
      </div>

      {editable && (
        <div className="nb-page-header-center" role="group" aria-label="Text formatting">
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Bold"
            aria-pressed={format.bold}
            title="Bold · Ctrl+B"
            onMouseDown={preventFocusSteal}
            onClick={() => onToggleMark("bold")}
          >
            <Bold />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Italic"
            aria-pressed={format.italic}
            title="Italic · Ctrl+I"
            onMouseDown={preventFocusSteal}
            onClick={() => onToggleMark("italic")}
          >
            <Italic />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Inline code"
            aria-pressed={format.code}
            title="Inline code · Ctrl+E"
            onMouseDown={preventFocusSteal}
            onClick={() => onToggleMark("code")}
          >
            <Code />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Link"
            aria-pressed={Boolean(format.href)}
            title="Link · Ctrl+K"
            onMouseDown={preventFocusSteal}
            onClick={onOpenLink}
          >
            <Link2 />
          </button>

          <span className="nb-fmt-sep" aria-hidden="true" />

          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Heading 1"
            aria-pressed={format.blockType === "heading" && format.headingLevel === 1}
            title="Heading 1"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("h1")}
          >
            <Heading1 />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Heading 2"
            aria-pressed={format.blockType === "heading" && format.headingLevel === 2}
            title="Heading 2"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("h2")}
          >
            <Heading2 />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Heading 3"
            aria-pressed={format.blockType === "heading" && format.headingLevel === 3}
            title="Heading 3"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("h3")}
          >
            <Heading3 />
          </button>

          <span className="nb-fmt-sep" aria-hidden="true" />

          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Bulleted list"
            aria-pressed={format.blockType === "bulletList"}
            title="Bulleted list"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("bulletList")}
          >
            <List />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Numbered list"
            aria-pressed={format.blockType === "orderedList"}
            title="Numbered list"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("orderedList")}
          >
            <ListOrdered />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Quote"
            aria-pressed={format.blockType === "blockquote"}
            title="Quote"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("blockquote")}
          >
            <Quote />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Code block"
            aria-pressed={format.blockType === "codeBlock"}
            title="Code block"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("codeBlock")}
          >
            <FileCode />
          </button>
          <button
            type="button"
            className="nb-fmt-btn"
            aria-label="Divider"
            title="Divider"
            onMouseDown={preventFocusSteal}
            onClick={() => onSetBlock("divider")}
          >
            <Minus />
          </button>
        </div>
      )}

      <div className="nb-page-header-right">
        {editable && <HistoryButtons history={history} onStep={onStep} />}
        <span className="nb-esc-hint fm-mono">Esc · Tree</span>
      </div>
    </header>
  );
}
