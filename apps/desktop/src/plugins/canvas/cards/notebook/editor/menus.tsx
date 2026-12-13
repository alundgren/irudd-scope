import { useEffect, useState } from "react";
import {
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
  Quote,
} from "lucide-react";
import { Button } from "../../../../../renderer/components/ui/button.tsx";
import { Input } from "../../../../../renderer/components/ui/input.tsx";
import type { ActiveFormatState, BlockTargetKind } from "./commands.ts";

export type SlashItem = {
  id: BlockTargetKind;
  label: string;
  hint: string;
  keywords: string;
};

export const SLASH_ITEMS: readonly SlashItem[] = [
  { id: "h1", label: "Heading 1", hint: "#", keywords: "h1 heading title" },
  { id: "h2", label: "Heading 2", hint: "##", keywords: "h2 heading section" },
  { id: "h3", label: "Heading 3", hint: "###", keywords: "h3 heading subheading" },
  { id: "bulletList", label: "Bulleted list", hint: "-", keywords: "ul bullet list" },
  { id: "orderedList", label: "Numbered list", hint: "1.", keywords: "ol numbered ordered list" },
  { id: "blockquote", label: "Quote", hint: ">", keywords: "quote blockquote callout" },
  { id: "codeBlock", label: "Code block", hint: "```", keywords: "code pre snippet" },
  { id: "divider", label: "Divider", hint: "---", keywords: "hr divider rule line" },
];

export function filterSlashItems(query: string): SlashItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...SLASH_ITEMS];
  return SLASH_ITEMS.filter(
    (item) => item.label.toLowerCase().includes(q) || item.keywords.includes(q),
  );
}

function slashIcon(id: BlockTargetKind) {
  switch (id) {
    case "h1":
      return <Heading1 className="nb-slash-icon" aria-hidden="true" />;
    case "h2":
      return <Heading2 className="nb-slash-icon" aria-hidden="true" />;
    case "h3":
      return <Heading3 className="nb-slash-icon" aria-hidden="true" />;
    case "bulletList":
      return <List className="nb-slash-icon" aria-hidden="true" />;
    case "orderedList":
      return <ListOrdered className="nb-slash-icon" aria-hidden="true" />;
    case "blockquote":
      return <Quote className="nb-slash-icon" aria-hidden="true" />;
    case "codeBlock":
      return <FileCode className="nb-slash-icon" aria-hidden="true" />;
    case "divider":
      return <Minus className="nb-slash-icon" aria-hidden="true" />;
    default:
      return null;
  }
}

/** Floating cast-iron selection bubble menu over non-collapsed text selections. */
export function NotebookBubbleMenu({
  rect,
  format,
  onToggleMark,
  onSetBlock,
  onRequestLink,
}: {
  rect: { left: number; top: number };
  format: ActiveFormatState;
  onToggleMark: (mark: "bold" | "italic" | "code") => void;
  onSetBlock: (kind: BlockTargetKind) => void;
  onRequestLink: () => void;
}) {
  return (
    <div
      className="nb-bubble-menu"
      role="toolbar"
      aria-label="Selection formatting"
      style={{ left: rect.left, top: rect.top }}
      onMouseDown={(event) => event.preventDefault()}
    >
      <button
        type="button"
        className="nb-bubble-btn"
        aria-label="Bold"
        aria-pressed={format.bold}
        title="Bold · Ctrl+B"
        onClick={() => onToggleMark("bold")}
      >
        <Bold />
      </button>
      <button
        type="button"
        className="nb-bubble-btn"
        aria-label="Italic"
        aria-pressed={format.italic}
        title="Italic · Ctrl+I"
        onClick={() => onToggleMark("italic")}
      >
        <Italic />
      </button>
      <button
        type="button"
        className="nb-bubble-btn"
        aria-label="Inline code"
        aria-pressed={format.code}
        title="Inline code · Ctrl+E"
        onClick={() => onToggleMark("code")}
      >
        <Code />
      </button>
      <button
        type="button"
        className="nb-bubble-btn"
        aria-label="Link"
        aria-pressed={Boolean(format.href)}
        title="Link · Ctrl+K"
        onClick={onRequestLink}
      >
        <Link2 />
      </button>
      <span className="nb-bubble-sep" aria-hidden="true" />
      <button
        type="button"
        className="nb-bubble-btn"
        aria-label="Heading 2"
        aria-pressed={format.blockType === "heading" && format.headingLevel === 2}
        title="Heading 2"
        onClick={() => onSetBlock("h2")}
      >
        <Heading2 />
      </button>
      <button
        type="button"
        className="nb-bubble-btn"
        aria-label="Quote"
        aria-pressed={format.blockType === "blockquote"}
        title="Quote"
        onClick={() => onSetBlock("blockquote")}
      >
        <Quote />
      </button>
    </div>
  );
}

/** Slash command menu triggered by typing `/` in an editable block. */
export function NotebookSlashMenu({
  rect,
  items,
  activeIndex,
  onSelect,
  onHover,
}: {
  rect: { left: number; top: number };
  items: readonly SlashItem[];
  activeIndex: number;
  onSelect: (kind: BlockTargetKind) => void;
  onHover: (index: number) => void;
}) {
  return (
    <div
      className="nb-slash-menu"
      role="listbox"
      aria-label="Insert block"
      style={{ left: rect.left, top: rect.top }}
      onMouseDown={(event) => event.preventDefault()}
    >
      {items.length === 0 ? (
        <div className="nb-slash-empty">No matching blocks</div>
      ) : (
        items.map((item, index) => (
          <button
            key={item.id}
            type="button"
            role="option"
            aria-selected={index === activeIndex}
            className="nb-slash-item"
            data-active={index === activeIndex ? "true" : undefined}
            onMouseEnter={() => onHover(index)}
            onClick={() => onSelect(item.id)}
          >
            {slashIcon(item.id)}
            <span className="nb-slash-label">{item.label}</span>
            <span className="nb-slash-hint fm-mono">{item.hint}</span>
          </button>
        ))
      )}
    </div>
  );
}

/** Small cast-iron link URL popover for setting or clearing an external link mark. */
export function NotebookLinkPopover({
  rect,
  initialHref,
  onApply,
  onClose,
}: {
  rect: { left: number; top: number };
  initialHref: string;
  onApply: (href: string | null) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initialHref);
  useEffect(() => setValue(initialHref), [initialHref]);

  return (
    <form
      className="nb-link-popover"
      style={{ left: rect.left, top: rect.top }}
      onSubmit={(event) => {
        event.preventDefault();
        onApply(value.trim() || null);
      }}
    >
      <Input
        type="url"
        className="nb-link-input"
        placeholder="https://example.com"
        aria-label="Link URL"
        value={value}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            onClose();
          }
        }}
      />
      <Button type="submit" size="xs">
        Apply
      </Button>
      {initialHref && (
        <Button type="button" size="xs" variant="ghost" onClick={() => onApply(null)}>
          Remove
        </Button>
      )}
    </form>
  );
}
