import { useLayoutEffect, useRef, useState } from "react";
import {
  FileText,
  Folder,
  GitPullRequest,
  History,
  LayoutDashboard,
  ListChecks,
  Wrench,
} from "lucide-react";
import { Story, StoryRow } from "./story.tsx";

/** A token's colour with its name and the value the page resolves it to. */
function Swatch({ token, name }: { token: string; name: string }) {
  const chip = useRef<HTMLSpanElement>(null);
  const [value, setValue] = useState("");
  useLayoutEffect(() => {
    if (chip.current) setValue(getComputedStyle(chip.current).getPropertyValue(token).trim());
  }, [token]);
  return (
    <span className="story-swatch">
      <span ref={chip} className="story-swatch-chip" style={{ background: `var(${token})` }} />
      <span>{name}</span>
      <code>{/^#|^rgb/.test(value) ? value : token}</code>
    </span>
  );
}

const KINDS = [
  { kind: "canvas", name: "Canvas", Icon: LayoutDashboard },
  { kind: "plan", name: "Plan", Icon: ListChecks },
  { kind: "retro", name: "Retrospective", Icon: History },
  { kind: "folder", name: "Folder", Icon: Folder },
  { kind: "document", name: "Markdown", Icon: FileText },
  { kind: "pulls", name: "Pull requests", Icon: GitPullRequest },
  { kind: "tool", name: "Tool", Icon: Wrench },
] as const;

function KindTiles() {
  return (
    <StoryRow>
      {KINDS.map(({ kind, name, Icon }) => (
        <span key={kind} className="story-kind" data-kind={kind}>
          <span className="tab-kind">
            <Icon aria-hidden="true" />
          </span>
          <small className="tab-drawer-detail">{name}</small>
        </span>
      ))}
    </StoryRow>
  );
}

export function PaletteStories() {
  return (
    <>
      <Story title="Aluminium" note="The tab strip and floating tool plates" surface="aluminium">
        <StoryRow>
          <Swatch token="--fm-alu-hi" name="Highlight" />
          <Swatch token="--fm-alu" name="Face" />
          <Swatch token="--fm-alu-lo" name="Shade" />
          <Swatch token="--fm-alu-line" name="Scribed line" />
          <Swatch token="--fm-ink" name="Lettering" />
        </StoryRow>
      </Story>
      <Story title="Putty" note="The drawer, dialog heads and Settings rows" surface="putty">
        <StoryRow>
          <Swatch token="--fm-putty-hi" name="Highlight" />
          <Swatch token="--fm-putty" name="Face" />
          <Swatch token="--fm-putty-lo" name="Shade" />
          <Swatch token="--fm-putty-line" name="Row line" />
          <Swatch token="--fm-parchment" name="Field well" />
          <Swatch token="--fm-ink" name="Lettering" />
          <Swatch token="--fm-ink-dim" name="Second line" />
        </StoryRow>
      </Story>
      <Story title="Cutting mat" note="The canvas board, with its grid" surface="mat">
        <StoryRow>
          <Swatch token="--fm-board" name="Board" />
          <Swatch token="--fm-board-deep" name="Card shadow" />
          <Swatch token="--fm-bone" name="Lettering" />
        </StoryRow>
      </Story>
      <Story title="Bench" note="Tool views: calmer, deeper and without a grid" surface="bench">
        <StoryRow>
          <Swatch token="--fm-bench" name="Bench" />
          <Swatch token="--fm-bench-raised" name="Raised" />
          <Swatch token="--fm-bench-well" name="Well" />
          <Swatch token="--fm-bench-line" name="Line" />
          <Swatch token="--fm-sketch-mat" name="Sketchpad mat" />
          <Swatch token="--fm-bone" name="Lettering" />
          <Swatch token="--fm-bone-dim" name="Second line" />
        </StoryRow>
      </Story>
      <Story title="Cast iron" note="Dialog bodies, notices, toolbars and cards" surface="iron">
        <StoryRow>
          <Swatch token="--fm-steel-700" name="Selected head" />
          <Swatch token="--fm-steel-850" name="Selected foot" />
          <Swatch token="--fm-steel-800" name="Plate" />
          <Swatch token="--fm-steel-950" name="Strip line" />
          <Swatch token="--fm-bone" name="Lettering" />
          <Swatch token="--fm-bone-dim" name="Second line" />
        </StoryRow>
      </Story>
      <Story title="Reading paper" note="Markdown and plans" surface="paper">
        <StoryRow>
          <Swatch token="--fm-paper" name="Page" />
          <Swatch token="--fm-paper-shade" name="Inline code" />
          <Swatch token="--fm-paper-line" name="Rule" />
          <Swatch token="--fm-ink" name="Ink" />
          <Swatch token="--fm-ink-link" name="Link" />
        </StoryRow>
      </Story>
      <Story title="Kind tiles on putty" note="Drawer rows lead with these" surface="putty">
        <KindTiles />
      </Story>
      <Story title="Kind names on a selected row" surface="plain">
        <div className="tab-drawer-row selected story-plate">
          <KindTiles />
        </div>
      </Story>
      <Story title="Dymo tags on putty" note="The machine a remote tab comes from" surface="putty">
        <StoryRow>
          <span className="fm-dymo">build-box</span>
          <span className="fm-dymo">studio-mac</span>
          <span className="fm-dymo">gpu-rig-02.tail5db861.ts.net</span>
        </StoryRow>
      </Story>
      <Story title="Dymo tags on black iron" note="The light rim keeps the outline" surface="plain">
        <div className="tab-drawer-row selected story-plate">
          <StoryRow>
            <span className="fm-dymo">build-box</span>
            <span className="fm-dymo">studio-mac</span>
            <span className="fm-dymo">gpu-rig-02.tail5db861.ts.net</span>
          </StoryRow>
        </div>
      </Story>
      <Story title="Signal colours" note="Primary yellow appears on dark iron only" surface="iron">
        <StoryRow>
          <Swatch token="--fm-primary" name="Primary" />
          <Swatch token="--fm-unread" name="Unread" />
          <Swatch token="--fm-working" name="Working" />
          <Swatch token="--fm-success" name="Success" />
          <Swatch token="--fm-warning" name="Warning" />
          <Swatch token="--fm-failure" name="Failure" />
          <Swatch token="--fm-brass" name="Brass grip" />
        </StoryRow>
      </Story>
    </>
  );
}
