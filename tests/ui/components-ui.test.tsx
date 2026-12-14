import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { createAgent } from "@ui-sdk/react/agent";
import { useState } from "react";
import { describe, expect, test } from "vite-plus/test";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../../apps/desktop/src/renderer/components/ui/alert-dialog.tsx";
import { Button } from "../../apps/desktop/src/renderer/components/ui/button.tsx";
import { Checkbox } from "../../apps/desktop/src/renderer/components/ui/checkbox.tsx";
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from "../../apps/desktop/src/renderer/components/ui/collapsible.tsx";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "../../apps/desktop/src/renderer/components/ui/command.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "../../apps/desktop/src/renderer/components/ui/dialog.tsx";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "../../apps/desktop/src/renderer/components/ui/field.tsx";
import { Input } from "../../apps/desktop/src/renderer/components/ui/input.tsx";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
} from "../../apps/desktop/src/renderer/components/ui/menu.tsx";
import {
  Popover,
  PopoverClose,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "../../apps/desktop/src/renderer/components/ui/popover.tsx";
import { Progress } from "../../apps/desktop/src/renderer/components/ui/progress.tsx";
import {
  Resizable,
  ResizableHandle,
  ResizablePanel,
} from "../../apps/desktop/src/renderer/components/ui/resizable.tsx";
import {
  SegmentedControl,
  SegmentedControlItem,
} from "../../apps/desktop/src/renderer/components/ui/segmented-control.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "../../apps/desktop/src/renderer/components/ui/select.tsx";
import {
  Slider,
  SliderControl,
  SliderIndicator,
  SliderThumb,
  SliderTrack,
  SliderValue,
} from "../../apps/desktop/src/renderer/components/ui/slider.tsx";
import { Switch } from "../../apps/desktop/src/renderer/components/ui/switch.tsx";
import {
  Tabs,
  TabsList,
  TabsPanel,
  TabsTab,
} from "../../apps/desktop/src/renderer/components/ui/tabs.tsx";
import { Textarea } from "../../apps/desktop/src/renderer/components/ui/textarea.tsx";

let approveConfirm = false;
const agent = createAgent({
  allow: (step) => !step.confirm || approveConfirm,
});

const MODE_ITEMS = [
  { value: "fit", label: "Fit" },
  { value: "desktop", label: "Desktop" },
  { value: "mobile", label: "Mobile" },
];

function FormControls({
  title,
  setTitle,
  notes,
  setNotes,
  cardChat,
  setCardChat,
  viewport,
  setViewport,
  agree,
  setAgree,
  gain,
  setGain,
}: {
  title: string;
  setTitle: (value: string) => void;
  notes: string;
  setNotes: (value: string) => void;
  cardChat: boolean;
  setCardChat: (value: boolean) => void;
  viewport: string;
  setViewport: (value: string) => void;
  agree: boolean;
  setAgree: (value: boolean) => void;
  gain: number;
  setGain: (value: number) => void;
}) {
  return (
    <>
      <Button variant="primary" onClick={() => setTitle("Saved")}>
        Save project
      </Button>

      <Field name="project-title">
        <FieldLabel>Project title</FieldLabel>
        <Input value={title} onValueChange={setTitle} required />
        <FieldDescription>Shown in the strip.</FieldDescription>
        <FieldError match="valueMissing">Enter a title.</FieldError>
      </Field>

      <Field name="notes">
        <FieldLabel>Bench notes</FieldLabel>
        <Textarea value={notes} onValueChange={setNotes} />
      </Field>

      <Switch label="Card chat" checked={cardChat} onCheckedChange={setCardChat} />

      <Field>
        <FieldLabel>Viewport size</FieldLabel>
        <Select
          items={MODE_ITEMS}
          value={viewport}
          onValueChange={(next) => {
            if (next) setViewport(next);
          }}
        >
          <SelectTrigger size="sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {MODE_ITEMS.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>

      <Field>
        <Checkbox checked={agree} onCheckedChange={(next) => setAgree(next === true)} />
        <FieldLabel>Keep logs</FieldLabel>
      </Field>

      <Field>
        <FieldLabel>Output volume</FieldLabel>
        <Slider value={gain} min={0} max={100} step={5} onValueChange={setGain}>
          <SliderValue />
          <SliderControl>
            <SliderTrack>
              <SliderIndicator />
              <SliderThumb />
            </SliderTrack>
          </SliderControl>
        </Slider>
      </Field>
    </>
  );
}

function WorkbenchShowcase({ onDeleted }: { onDeleted: () => void }) {
  const [cardChat, setCardChat] = useState(false);
  const [viewport, setViewport] = useState<string>("fit");
  const [title, setTitle] = useState("Scope");
  const [notes, setNotes] = useState("Ready");
  const [tab, setTab] = useState<string>("threads");
  const [density, setDensity] = useState<string>("compact");
  const [gain, setGain] = useState(40);
  const [agree, setAgree] = useState(false);
  const [lastCommand, setLastCommand] = useState("");
  const [lastMenu, setLastMenu] = useState("");

  return (
    <div>
      <FormControls
        title={title}
        setTitle={setTitle}
        notes={notes}
        setNotes={setNotes}
        cardChat={cardChat}
        setCardChat={setCardChat}
        viewport={viewport}
        setViewport={setViewport}
        agree={agree}
        setAgree={setAgree}
        gain={gain}
        setGain={setGain}
      />

      <Tabs
        value={tab}
        onValueChange={(next) => {
          if (next) setTab(next);
        }}
      >
        <TabsList aria-label="Session views">
          <TabsTab value="threads">Threads</TabsTab>
          <TabsTab value="calls">Tool calls</TabsTab>
        </TabsList>
        <TabsPanel value="threads">Threads body</TabsPanel>
        <TabsPanel value="calls">Calls body</TabsPanel>
      </Tabs>

      <Field>
        <FieldLabel>Layout density</FieldLabel>
        <SegmentedControl
          value={density}
          onValueChange={(next) => {
            if (next) setDensity(next);
          }}
        >
          <SegmentedControlItem value="compact">Compact</SegmentedControlItem>
          <SegmentedControlItem value="wide">Wide</SegmentedControlItem>
        </SegmentedControl>
      </Field>

      <Progress value={60} aria-label="Copy progress" />

      <Collapsible>
        <CollapsibleTrigger>Runtime directories</CollapsibleTrigger>
        <CollapsiblePanel>Custom folder details</CollapsiblePanel>
      </Collapsible>

      <Popover>
        <PopoverTrigger>Scope filters</PopoverTrigger>
        <PopoverContent>
          <PopoverTitle>Filter options</PopoverTitle>
          <PopoverClose>Done filtering</PopoverClose>
        </PopoverContent>
      </Popover>

      <Menu onAction={setLastMenu}>
        <MenuTrigger>Card actions</MenuTrigger>
        <MenuContent>
          <MenuItem value="duplicate">Duplicate card</MenuItem>
          <MenuItem value="rename">Rename card</MenuItem>
        </MenuContent>
      </Menu>

      <Command onAction={setLastCommand}>
        <CommandInput aria-label="Search commands" placeholder="Search commands…" />
        <CommandEmpty>No matching commands.</CommandEmpty>
        <CommandList>
          <CommandItem value="open-settings">Open settings</CommandItem>
          <CommandItem value="open-sketchpad">Open sketchpad</CommandItem>
        </CommandList>
      </Command>

      <Resizable>
        <ResizablePanel defaultSize={40} minSize={20}>
          Files pane
        </ResizablePanel>
        <ResizableHandle aria-label="Resize files pane" />
        <ResizablePanel defaultSize={60} minSize={20}>
          Preview pane
        </ResizablePanel>
      </Resizable>

      <Dialog>
        <DialogTrigger>Open artifact details</DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Artifact details</DialogTitle>
            <DialogDescription>Metadata for this artifact.</DialogDescription>
          </DialogHeader>
          <DialogFooter showCloseButton />
        </DialogContent>
      </Dialog>

      <AlertDialog
        onOpenChange={(open, details) => {
          if (!open && details.returnValue === "confirm") onDeleted();
        }}
      >
        <AlertDialogTrigger>Remove workspace</AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this workspace?</AlertDialogTitle>
            <AlertDialogDescription>Removes saved tabs from this machine.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep workspace</AlertDialogCancel>
            <AlertDialogAction
              variant="stop"
              data-agent-confirm="Permanently removes this workspace"
            >
              Confirm removal
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <output data-testid="state">
        {JSON.stringify({
          cardChat,
          viewport,
          title,
          notes,
          tab,
          density,
          gain,
          agree,
          lastCommand,
          lastMenu,
        })}
      </output>
    </div>
  );
}

describe("Workshop Bench @ui-sdk/react shared controls", () => {
  test("every control works via keyboard and pointer interaction", async () => {
    const user = userEvent.setup();
    let deleted = 0;
    render(<WorkbenchShowcase onDeleted={() => deleted++} />);

    // Button & Input & Textarea
    await user.click(screen.getByRole("button", { name: "Save project" }));
    expect(screen.getByLabelText<HTMLInputElement>("Project title").value).toBe("Saved");
    await user.type(screen.getByLabelText("Bench notes"), " now");
    expect(screen.getByLabelText<HTMLTextAreaElement>("Bench notes").value).toBe("Ready now");

    // Switch
    const toggle = screen.getByRole("switch", { name: "Card chat" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    toggle.focus();
    await user.keyboard(" ");
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("On")).toBeTruthy();

    // Checkbox
    const checkbox = screen.getByRole("checkbox", { name: "Keep logs" });
    checkbox.focus();
    await user.keyboard(" ");
    expect(checkbox.getAttribute("aria-checked")).toBe("true");

    // Select
    const viewport = screen.getByRole("combobox", { name: "Viewport size" });
    expect(viewport.textContent).toBe("Fit");
    await user.click(viewport);
    await user.click(screen.getByRole("option", { name: "Mobile" }));
    expect(viewport.textContent).toBe("Mobile");

    // Tabs
    await user.click(screen.getByRole("tab", { name: "Tool calls" }));
    expect(screen.getByText("Calls body")).toBeTruthy();

    // SegmentedControl
    await user.click(screen.getByRole("radio", { name: "Wide" }));
    expect(screen.getByRole("radio", { name: "Wide" }).getAttribute("aria-checked")).toBe("true");

    // Collapsible
    await user.click(screen.getByRole("button", { name: "Runtime directories" }));
    expect(screen.getByText("Custom folder details")).toBeTruthy();

    // Popover
    const popoverTrigger = screen.getByRole("button", { name: "Scope filters" });
    await user.click(popoverTrigger);
    expect(screen.getByRole("heading", { name: "Filter options" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Done filtering" }));
    expect(document.activeElement).toBe(popoverTrigger);

    // Menu
    const menuTrigger = screen.getByRole("button", { name: "Card actions" });
    menuTrigger.focus();
    await user.keyboard("{Enter}");
    await act(async () => {
      await settle();
    });
    await user.click(screen.getByRole("menuitem", { name: "Duplicate card" }));
    expect(JSON.parse(screen.getByTestId("state").textContent!).lastMenu).toBe("duplicate");
    expect(document.activeElement).toBe(menuTrigger);

    // Command
    await user.type(screen.getByRole("combobox", { name: "Search commands" }), "sketchpad");
    await user.click(screen.getByRole("option", { name: "Open sketchpad" }));
    expect(JSON.parse(screen.getByTestId("state").textContent!).lastCommand).toBe("open-sketchpad");

    // Resizable & Progress
    expect(screen.getByRole("separator", { name: "Resize files pane" })).toBeTruthy();
    expect(
      screen.getByRole("progressbar", { name: "Copy progress" }).getAttribute("aria-valuenow"),
    ).toBe("60");

    // Dialog (with corner bolts)
    const dialogTrigger = screen.getByRole("button", { name: "Open artifact details" });
    await user.click(dialogTrigger);
    const dialog = screen.getByRole("dialog", { name: "Artifact details" });
    expect(dialog.querySelectorAll(".fm-bolt")).toHaveLength(4);
    await user.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(document.activeElement).toBe(dialogTrigger);

    // AlertDialog: cancel then confirm
    const alertTrigger = screen.getByRole("button", { name: "Remove workspace" });
    await user.click(alertTrigger);
    await user.click(screen.getByRole("button", { name: "Keep workspace" }));
    expect(deleted).toBe(0);
    await user.click(alertTrigger);
    await user.click(screen.getByRole("button", { name: "Confirm removal" }));
    expect(deleted).toBe(1);
  });

  test("agent bridge finds every control by unique name and acts across widgets", async () => {
    approveConfirm = false;
    let deleted = 0;
    render(<WorkbenchShowcase onDeleted={() => deleted++} />);

    const components = agent
      .snapshot()
      .filter(
        (entry) => !entry.offPage && entry.component !== "more" && entry.component !== "closed",
      );
    for (const entry of components) {
      expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
    }

    const labels = components.map((entry) => entry.label);
    for (const expected of [
      "Save project",
      "Project title",
      "Bench notes",
      "Card chat",
      "Viewport size",
      "Keep logs",
      "Session views",
      "Layout density",
      "Output volume",
      "Runtime directories",
      "Scope filters",
      "Card actions",
      "Search commands",
      "Resize files pane",
      "Open artifact details",
      "Remove workspace",
    ]) {
      expect(labels, `${expected} missing from snapshot`).toContain(expected);
    }

    const acted = await agent.act({
      steps: [
        { ref: "Project title", action: "setValue", args: ["Atlas"] },
        { ref: "Card chat", action: "setChecked", args: [true] },
        { ref: "Viewport size", action: "setValue", args: ["Desktop"] },
        { ref: "Session views", action: "setValue", args: ["Tool calls"] },
        { ref: "Layout density", action: "setValue", args: ["Wide"] },
        { ref: "Output volume", action: "setValue", args: [75] },
        { ref: "Open artifact details", action: "setOpen", args: [true] },
      ],
    });
    expect(acted.ok, acted.error?.message).toBe(true);

    const state = JSON.parse(screen.getByTestId("state").textContent!);
    expect(state).toMatchObject({
      title: "Atlas",
      cardChat: true,
      viewport: "desktop",
      tab: "calls",
      density: "wide",
      gain: 75,
    });
    expect(screen.getByRole("dialog", { name: "Artifact details" })).toBeTruthy();

    const closed = await agent.act({
      steps: [{ ref: "Artifact details", action: "setOpen", args: [false] }],
    });
    expect(closed.ok, closed.error?.message).toBe(true);

    // data-agent-confirm refuses until approved, then runs.
    const remove = {
      steps: [{ ref: "Remove workspace", action: "press", args: ["Confirm removal"] }],
    };
    const refused = await agent.act(remove);
    expect(refused.ok).toBe(false);
    expect(deleted).toBe(0);

    approveConfirm = true;
    const confirmed = await agent.act(remove);
    expect(confirmed.ok, confirmed.error?.message).toBe(true);
    expect(deleted).toBe(1);
  });
});
