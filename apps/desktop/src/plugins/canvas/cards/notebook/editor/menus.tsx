"use client";

import { Toolbar, ToolbarButton } from "@ui-sdk/react/toolbar";
import { usePart } from "@ui-sdk/react/primitive";
import { useMemo, useState } from "react";
import {
  Code,
  Heading1,
  Heading2,
  Heading3,
  List,
  ListOrdered,
  Minus,
  PanelLeft,
  PanelRight,
  PanelTop,
  Quote,
  type LucideIcon,
} from "lucide-react";
import { Button } from "../../../../../renderer/components/ui/button.tsx";
import { Input } from "../../../../../renderer/components/ui/input.tsx";
import { Popover, PopoverContent } from "../../../../../renderer/components/ui/popover.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "../../../../../renderer/components/ui/tooltip.tsx";
import { useEditorApi } from "./api-context.ts";
import type { BlockTargetKind } from "./commands.ts";
import {
  notebookEditor,
  type NotebookEditorState,
  type SelectedImage,
  type SlashItem,
} from "./editor.ts";
import { caret, selRange } from "./lines.ts";

function ImageButton({
  label,
  pressed,
  icon: Icon,
  onPress,
}: {
  label: string;
  pressed: boolean;
  icon: LucideIcon;
  onPress: () => void;
}) {
  return (
    <Tooltip type="label">
      <TooltipTrigger
        render={<ToolbarButton className="nb-image-menu-btn" />}
        aria-pressed={pressed}
        onClick={onPress}
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

/** The buttons over a selected image that put it beside the text or on a row of its own. */
export function NotebookImageMenu() {
  const api = useEditorApi();
  return usePart(
    notebookEditor,
    "image-menu",
    {},
    {
      className: "nb-image-menu",
      children: ({ image }: { image: SelectedImage | null }) =>
        image && (
          <Toolbar className="nb-image-menu-bar" aria-label="Image layout">
            <ImageButton
              label="Float left"
              pressed={image.float === "left"}
              icon={PanelLeft}
              onPress={() => api.setImageLayout(image.line, { float: "left" })}
            />
            <ImageButton
              label="Place on own row"
              pressed={image.float === undefined}
              icon={PanelTop}
              onPress={() => api.setImageLayout(image.line, { float: null })}
            />
            <ImageButton
              label="Float right"
              pressed={image.float === "right"}
              icon={PanelRight}
              onPress={() => api.setImageLayout(image.line, { float: "right" })}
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
