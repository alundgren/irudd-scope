"use client";

import { Toolbar, ToolbarButton, ToolbarSeparator } from "@ui-sdk/react/toolbar";
import { usePart } from "@ui-sdk/react/primitive";
import { useMemo, useState } from "react";
import {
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
  PanelLeft,
  PanelRight,
  PanelTop,
  Plus,
  Quote,
  RotateCcw,
  type LucideIcon,
} from "lucide-react";
import { Button } from "../../../../../renderer/components/ui/button.tsx";
import { Input } from "../../../../../renderer/components/ui/input.tsx";
import { Popover, PopoverContent } from "../../../../../renderer/components/ui/popover.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipShortcut,
  TooltipTrigger,
} from "../../../../../renderer/components/ui/tooltip.tsx";
import { useEditorApi } from "./api-context.ts";
import type { ActiveFormatState, BlockTargetKind } from "./commands.ts";
import {
  notebookEditor,
  type NotebookEditorState,
  type ImageButtonsState,
  type SlashItem,
} from "./editor.ts";
import { caret, selRange } from "./lines.ts";

function BubbleButton({
  label,
  shortcut,
  pressed,
  disabled,
  icon: Icon,
  onPress,
}: {
  label: string;
  shortcut?: string;
  pressed?: boolean;
  disabled?: boolean;
  icon: LucideIcon;
  onPress: () => void;
}) {
  return (
    <Tooltip type="label" shortcut={shortcut}>
      <TooltipTrigger
        render={<ToolbarButton className="nb-bubble-btn" />}
        aria-pressed={pressed}
        aria-disabled={disabled || undefined}
        onClick={() => {
          if (!disabled) onPress();
        }}
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>
        {label}
        {shortcut && <TooltipShortcut />}
      </TooltipContent>
    </Tooltip>
  );
}

function TextButtons({ format }: { format: ActiveFormatState }) {
  const api = useEditorApi();
  return (
    <Toolbar className="nb-bubble-menu" aria-label="Selection formatting">
      <BubbleButton
        label="Bold"
        shortcut="mod+b"
        pressed={format.bold}
        icon={Bold}
        onPress={() => api.toggleMark("bold")}
      />
      <BubbleButton
        label="Italic"
        shortcut="mod+i"
        pressed={format.italic}
        icon={Italic}
        onPress={() => api.toggleMark("italic")}
      />
      <BubbleButton
        label="Link"
        shortcut="mod+k"
        pressed={Boolean(format.href)}
        icon={Link2}
        onPress={() => api.openLink()}
      />
      <ToolbarSeparator className="nb-bubble-sep" />
      <BubbleButton
        label="Heading 2"
        pressed={format.blockType === "heading" && format.headingLevel === 2}
        icon={Heading2}
        onPress={() => api.setBlock("h2")}
      />
      <BubbleButton
        label="Quote"
        pressed={format.blockType === "blockquote"}
        icon={Quote}
        onPress={() => api.setBlock("blockquote")}
      />
    </Toolbar>
  );
}

/** Where a selected image sits and how wide it is. */
function ImageButtons({ image }: { image: ImageButtonsState }) {
  const api = useEditorApi();
  const { line, width, float, canShrink, canEnlarge } = image;
  return (
    <Toolbar className="nb-bubble-menu" aria-label="Image layout">
      <BubbleButton
        label="Float left"
        pressed={float === "left"}
        icon={PanelLeft}
        onPress={() => api.setImageLayout(line, { float: "left" })}
      />
      <BubbleButton
        label="Place on own row"
        pressed={float === undefined}
        icon={PanelTop}
        onPress={() => api.setImageLayout(line, { float: null })}
      />
      <BubbleButton
        label="Float right"
        pressed={float === "right"}
        icon={PanelRight}
        onPress={() => api.setImageLayout(line, { float: "right" })}
      />
      <ToolbarSeparator className="nb-bubble-sep" />
      <BubbleButton
        label="Shrink"
        disabled={!canShrink}
        icon={Minus}
        onPress={() => api.stepImageWidth(line, -1)}
      />
      <BubbleButton
        label="Enlarge"
        disabled={!canEnlarge}
        icon={Plus}
        onPress={() => api.stepImageWidth(line, 1)}
      />
      <BubbleButton
        label="Reset size"
        disabled={width === undefined}
        icon={RotateCcw}
        onPress={() => api.setImageLayout(line, { width: null })}
      />
    </Toolbar>
  );
}

/** The buttons that float over selected text or a selected image. */
export function NotebookBubbleMenu() {
  return usePart(
    notebookEditor,
    "bubble",
    {},
    {
      className: "nb-bubble",
      children: ({
        format,
        image,
      }: {
        format: ActiveFormatState;
        image: ImageButtonsState | null;
      }) => (image ? <ImageButtons image={image} /> : <TextButtons format={format} />),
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
  codeBlock: Code,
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
