import { lazy, Suspense, useContext, useState } from "react";
import { Maximize2, Minimize2 } from "lucide-react";
import { Button } from "./components/ui/button.tsx";
import { SettingsDialogSize } from "./settings-dialog.tsx";
import type { StoryChapter } from "./storybook/story.tsx";

const Storybook = lazy(() =>
  import("./storybook/storybook.tsx").then((module) => ({ default: module.Storybook })),
);

/** The tools of Settings → Debug. Each is a tab; add a tool here and render it below. */
const DEBUG_TOOLS = [{ id: "storybook", title: "Storybook" }] as const;
type DebugTool = (typeof DEBUG_TOOLS)[number]["id"];

/** Developer tools for looking at Scope itself. They open only while the section is. */
export function DebugSettings({
  active,
  stories,
}: {
  active: boolean;
  stories: readonly StoryChapter[];
}) {
  const [tool, setTool] = useState<DebugTool>("storybook");
  const size = useContext(SettingsDialogSize);
  if (!active) return null;
  return (
    <div className="debug-tools">
      <div className="debug-toolbar">
        <div className="fm-seg" role="tablist" aria-label="Debug tools">
          {DEBUG_TOOLS.map((entry) => (
            <Button
              key={entry.id}
              variant="ghost"
              size="sm"
              role="tab"
              id={`debug-tab-${entry.id}`}
              aria-selected={tool === entry.id}
              aria-pressed={tool === entry.id}
              aria-controls={`debug-panel-${entry.id}`}
              onClick={() => setTool(entry.id)}
            >
              {entry.title}
            </Button>
          ))}
        </div>
        {size && (
          <Button
            variant="ghost"
            size="sm"
            aria-pressed={size.filled}
            onClick={() => size.setFilled(!size.filled)}
          >
            {size.filled ? <Minimize2 /> : <Maximize2 />}
            {size.filled ? "Restore size" : "Fill window"}
          </Button>
        )}
      </div>
      <div role="tabpanel" id={`debug-panel-${tool}`} aria-labelledby={`debug-tab-${tool}`}>
        {tool === "storybook" && (
          <Suspense
            fallback={
              <p className="secondary" role="status">
                Opening Storybook…
              </p>
            }
          >
            <Storybook chapters={stories} />
          </Suspense>
        )}
      </div>
    </div>
  );
}
