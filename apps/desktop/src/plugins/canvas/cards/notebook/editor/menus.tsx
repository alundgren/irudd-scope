"use client";

import { Toolbar, ToolbarButton, ToolbarSeparator } from "@ui-sdk/react/toolbar";
import { usePart } from "@ui-sdk/react/primitive";
import { useMemo, useState } from "react";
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
  type LucideIcon,
} from "lucide-react";
import { Button } from "../../../../../renderer/components/ui/button.tsx";
import { Input } from "../../../../../renderer/components/ui/input.tsx";
import { Popover, PopoverContent } from "../../../../../renderer/components/ui/popover.tsx";
import { useEditorApi } from "./api-context.ts";
import type { ActiveFormatState, BlockTargetKind } from "./commands.ts";
import { notebookEditor, type NotebookEditorState, type SlashItem } from "./editor.ts";
import { caret, selRange } from "./lines.ts";

function BubbleButton({
  label,
  title,
  pressed,
  icon: Icon,
  onPress,
}: {
  label: string;
  title: string;
  pressed: boolean;
  icon: LucideIcon;
  onPress: () => void;
}) {
  return (
    <ToolbarButton
      className="nb-bubble-btn"
      aria-label={label}
      aria-pressed={pressed}
      title={title}
      onClick={onPress}
    >
      <Icon aria-hidden="true" />
    </ToolbarButton>
  );
}

/** The formatting buttons that float over selected text. */
export function NotebookBubbleMenu() {
  const api = useEditorApi();
  return usePart(
    notebookEditor,
    "bubble",
    {},
    {
      className: "nb-bubble",
      children: ({ format }: { format: ActiveFormatState }) => (
        <Toolbar className="nb-bubble-menu" aria-label="Selection formatting">
          <BubbleButton
            label="Bold"
            title="Bold · Ctrl+B"
            pressed={format.bold}
            icon={Bold}
            onPress={() => api.toggleMark("bold")}
          />
          <BubbleButton
            label="Italic"
            title="Italic · Ctrl+I"
            pressed={format.italic}
            icon={Italic}
            onPress={() => api.toggleMark("italic")}
          />
          <BubbleButton
            label="Inline code"
            title="Inline code · Ctrl+E"
            pressed={format.code}
            icon={Code}
            onPress={() => api.toggleMark("code")}
          />
          <BubbleButton
            label="Link"
            title="Link · Ctrl+K"
            pressed={Boolean(format.href)}
            icon={Link2}
            onPress={() => api.openLink()}
          />
          <ToolbarSeparator className="nb-bubble-sep" />
          <BubbleButton
            label="Heading 2"
            title="Heading 2"
            pressed={format.blockType === "heading" && format.headingLevel === 2}
            icon={Heading2}
            onPress={() => api.setBlock("h2")}
          />
          <BubbleButton
            label="Quote"
            title="Quote"
            pressed={format.blockType === "blockquote"}
            icon={Quote}
            onPress={() => api.setBlock("blockquote")}
          />
        </Toolbar>
      ),
    },
    "div",
  );
}

const SLASH_ICONS: Record<BlockTargetKind, LucideIcon | null> = {
  paragraph: null,
  h1: Heading1,
  h2: Heading2,
  h3: Heading3,
  bulletList: List,
  orderedList: ListOrdered,
  blockquote: Quote,
  codeBlock: FileCode,
  divider: Minus,
};

function SlashOption({ item }: { item: SlashItem }) {
  const Icon = SLASH_ICONS[item.value];
  return usePart(
    notebookEditor,
    "slash-option",
    { value: item.value },
    {
      className: "nb-slash-item",
      children: (
        <>
          {Icon && <Icon className="nb-slash-icon" aria-hidden="true" />}
          <span className="nb-slash-label">{item.label}</span>
          <span className="nb-slash-hint fm-mono" aria-hidden="true">
            {item.hint}
          </span>
        </>
      ),
    },
    "div",
  );
}

/** The list of blocks that opens when someone types `/` in a line. */
export function NotebookSlashMenu() {
  return usePart(
    notebookEditor,
    "slash-menu",
    {},
    {
      className: "nb-slash-menu",
      "aria-label": "Insert block",
      children: ({ items }: { items: SlashItem[] }) =>
        items.length === 0 ? (
          <div className="nb-slash-empty">No matching blocks</div>
        ) : (
          items.map((item) => <SlashOption key={item.value} item={item} />)
        ),
    },
    "div",
  );
}

function LinkForm({ href }: { href: string }) {
  const api = useEditorApi();
  const [value, setValue] = useState(href);
  return (
    <form
      className="nb-link-form"
      onSubmit={(event) => {
        event.preventDefault();
        api.applyLink(value.trim() || null);
      }}
    >
      <Input
        type="url"
        className="nb-link-input"
        placeholder="https://example.com"
        aria-label="Link URL"
        value={value}
        onChange={(event) => setValue(event.target.value)}
      />
      <Button type="submit" size="xs">
        Apply
      </Button>
      {href && (
        <Button type="button" size="xs" variant="ghost" onClick={() => api.applyLink(null)}>
          Remove
        </Button>
      )}
    </form>
  );
}

/** The small form that sets or removes the link on the selected text. */
export function NotebookLinkPopover({ link }: { link: NotebookEditorState["link"] }) {
  const api = useEditorApi();
  const anchor = useMemo(
    () => ({
      getBoundingClientRect: () =>
        (link ? api.rectOf(caret(selRange(link.sel).from)) : null) ?? new DOMRect(),
    }),
    [api, link],
  );
  return (
    <Popover
      open={link !== null}
      onOpenChange={(open, details) => {
        // A press elsewhere chose its own place; any other way out returns to the text.
        if (!open) api.closeLink(details.reason !== "outside-press");
      }}
    >
      <PopoverContent anchor={anchor} side="bottom" align="start" aria-label="Link">
        {link && <LinkForm href={link.href} />}
      </PopoverContent>
    </Popover>
  );
}
