import { useState } from "react";
import { Copy, Pencil, Plus, RotateCw, Trash2 } from "lucide-react";
import { Button } from "../components/ui/button.tsx";
import { Input } from "../components/ui/input.tsx";
import { NativeSelect, NativeSelectOption } from "../components/ui/native-select.tsx";
import { Switch } from "../components/ui/switch.tsx";
import { Textarea } from "../components/ui/textarea.tsx";
import { Hold, Story, StoryRow, type Surface } from "./story.tsx";

/** One button variant at rest, under the pointer, focused, pressed and disabled. */
function ButtonStates({
  variant,
  label,
}: {
  variant: "default" | "primary" | "outline" | "ghost" | "destructive" | "stop";
  label: string;
}) {
  return (
    <StoryRow>
      <Button variant={variant}>{label}</Button>
      <Hold hover="button">
        <Button variant={variant}>Hover</Button>
      </Hold>
      <Hold focus="button">
        <Button variant={variant}>Focus</Button>
      </Hold>
      <Hold active="button">
        <Button variant={variant}>Pressed</Button>
      </Hold>
      <Button variant={variant} disabled>
        Disabled
      </Button>
    </StoryRow>
  );
}

function ToolButtons() {
  return (
    <StoryRow>
      <Button variant="ghost" size="sm">
        <Pencil /> Edit
      </Button>
      <Hold hover="button">
        <Button variant="ghost" size="sm">
          <Copy /> Hover
        </Button>
      </Hold>
      <Button variant="ghost" size="sm" aria-pressed="true">
        Held
      </Button>
      <Button variant="ghost" size="sm" disabled>
        <Trash2 /> Disabled
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Reload" title="Reload">
        <RotateCw />
      </Button>
      <Button size="sm">
        <Plus /> Add card
      </Button>
    </StoryRow>
  );
}

function Segmented() {
  const [value, setValue] = useState("All");
  return (
    <div className="fm-seg">
      {["All", "Permanent", "Temporary"].map((name) => (
        <Button
          key={name}
          variant="ghost"
          size="sm"
          aria-pressed={value === name}
          onClick={() => setValue(name)}
        >
          {name}
        </Button>
      ))}
    </div>
  );
}

function Switches() {
  const [on, setOn] = useState(true);
  const [off, setOff] = useState(false);
  return (
    <div className="story-stack">
      <Switch label="Card chat" checked={on} onCheckedChange={setOn} />
      <Switch label="Voice generation" checked={off} onCheckedChange={setOff} />
      <Switch
        label="Unavailable while saving"
        checked={false}
        disabled
        onCheckedChange={() => {}}
      />
      <Switch label="Locked on" checked disabled onCheckedChange={() => {}} />
    </div>
  );
}

function Fields() {
  return (
    <div className="story-fields">
      <label>
        <span>Normal</span>
        <Input placeholder="Search memory…" />
      </label>
      <label>
        <span>Filled</span>
        <Input defaultValue="pairing link expiry" />
      </label>
      <label>
        <span>Focus</span>
        <Hold focus="input">
          <Input defaultValue="pairing link expiry" />
        </Hold>
      </label>
      <label>
        <span>Error</span>
        <Input defaultValue="not a key" aria-invalid="true" />
      </label>
      <label>
        <span>Disabled</span>
        <Input defaultValue="Saving…" disabled />
      </label>
      <label>
        <span>Select</span>
        <NativeSelect defaultValue="week" aria-label="Period">
          <NativeSelectOption value="day">Last day</NativeSelectOption>
          <NativeSelectOption value="week">Last 7 days</NativeSelectOption>
          <NativeSelectOption value="month">Last 30 days</NativeSelectOption>
        </NativeSelect>
      </label>
      <label>
        <span>Select, disabled</span>
        <NativeSelect defaultValue="day" aria-label="Period" disabled>
          <NativeSelectOption value="day">Last day</NativeSelectOption>
        </NativeSelect>
      </label>
      <label className="story-check">
        <input type="checkbox" defaultChecked /> <span>Show ignored files</span>
      </label>
      <label className="story-check">
        <input type="checkbox" /> <span>Failed only</span>
      </label>
      <label className="story-check">
        <input type="checkbox" disabled /> <span>Disabled</span>
      </label>
      <label data-wide>
        <span>Textarea</span>
        <Textarea
          defaultValue={"A low sun over wet cobblestones,\nlong shadows, 35 mm."}
          rows={3}
        />
      </label>
      <label data-wide>
        <span>Textarea, focus</span>
        <Hold focus="textarea">
          <Textarea defaultValue="Describe the subject." rows={3} />
        </Hold>
      </label>
      <label data-wide>
        <span>Textarea, error</span>
        <Textarea defaultValue="Too long for this field." rows={2} aria-invalid="true" />
      </label>
      <label data-wide>
        <span>Textarea, disabled</span>
        <Textarea defaultValue="Waiting for the remote." rows={2} disabled />
      </label>
    </div>
  );
}

/** The slide that unlocks a deletion and the red cap it unlocks. Nothing is deleted here. */
function Interlock() {
  const [unlocked, setUnlocked] = useState(0);
  return (
    <div className="empty-trash story-interlock">
      <p>Permanently delete 3 tabs. Content and drafts cannot be recovered.</p>
      <label className="trash-unlock">
        <span>{unlocked === 100 ? "Ready to delete" : "Slide to enable deletion"}</span>
        <input
          type="range"
          min="0"
          max="100"
          step="1"
          value={unlocked}
          aria-label="Slide to enable deletion"
          onChange={(event) => setUnlocked(Number(event.target.value))}
        />
      </label>
      <div className="trash-confirm-actions">
        <Button variant="ghost" size="sm" onClick={() => setUnlocked(0)}>
          Cancel
        </Button>
        <Button variant="stop" size="sm" disabled={unlocked !== 100} onClick={() => setUnlocked(0)}>
          Delete 3 tabs forever
        </Button>
      </div>
    </div>
  );
}

const SURFACES: readonly Surface[] = ["iron", "putty", "aluminium"];

export function ControlStories() {
  return (
    <>
      <Story title="Primary" note="Yellow enamel, one per window, on dark iron only" wide>
        <ButtonStates variant="primary" label="Save key" />
      </Story>
      {SURFACES.map((surface) => (
        <Story key={surface} title={`Secondary on ${surface}`} surface={surface} wide>
          <ButtonStates variant="default" label="Retry" />
        </Story>
      ))}
      {SURFACES.map((surface) => (
        <Story key={surface} title={`Quiet and cancel on ${surface}`} surface={surface} wide>
          <ButtonStates variant="outline" label="Cancel" />
        </Story>
      ))}
      {SURFACES.map((surface) => (
        <Story key={surface} title={`Flush tools on ${surface}`} surface={surface} wide>
          <ToolButtons />
        </Story>
      ))}
      <Story title="Danger" note="Red lettering opens a confirmation" wide>
        <ButtonStates variant="destructive" label="Empty Trashcan…" />
      </Story>
      <Story title="Red enamel confirm" note="Only behind an interlock" wide>
        <ButtonStates variant="stop" label="Delete forever" />
      </Story>
      <Story title="Interlock slider" note="Slide fully to arm the red cap">
        <Interlock />
      </Story>
      <Story title="Segmented keys on putty" surface="putty">
        <Segmented />
      </Story>
      <Story title="Segmented keys on iron">
        <Segmented />
      </Story>
      <Story title="Toggles" note="On, off and both disabled">
        <Switches />
      </Story>
      <Story title="Fields on iron" wide>
        <Fields />
      </Story>
      <Story title="Fields on putty" surface="putty" wide>
        <Fields />
      </Story>
      <Story title="Fields on the bench" surface="bench" wide>
        <Fields />
      </Story>
    </>
  );
}
