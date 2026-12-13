import { useEffect, useState } from "react";
import { X } from "lucide-react";
import { Button } from "../../renderer/components/ui/button.tsx";
import { Tabs, TabsList, TabsPanel, TabsTab } from "../../renderer/components/ui/tabs.tsx";
import type { AppLiveDriveTraceEntry } from "../../capabilities/contract.ts";
import { ConsoleActivityTab } from "./console-activity-tab.tsx";
import { ConsoleFilesTab } from "./console-files-tab.tsx";
import { ConsoleUiTab } from "./console-ui-tab.tsx";
import type { AppRuntimeError, AppUiSnapshotItem } from "./debug-console-model.ts";

export type DebugConsoleSection = "activity" | "files" | "ui";

export function AppDebugConsole({
  tabId,
  vfsGranted,
  currentScreen,
  frameKey,
  frameReadyVersion,
  driveCompleteVersion,
  errors,
  driveTrace = [],
  initialSection = "activity",
  onClearErrors,
  onClearDriveTrace,
  onRequestSnapshot,
  onClose,
}: {
  tabId: string;
  vfsGranted: boolean;
  currentScreen: string | undefined;
  frameKey?: string;
  frameReadyVersion?: number;
  driveCompleteVersion?: number;
  errors: readonly AppRuntimeError[];
  driveTrace?: readonly AppLiveDriveTraceEntry[];
  initialSection?: DebugConsoleSection;
  onClearErrors: () => void;
  onClearDriveTrace?: () => void;
  onRequestSnapshot: () => Promise<AppUiSnapshotItem[]>;
  onClose: () => void;
}) {
  const [section, setSection] = useState<DebugConsoleSection>(
    initialSection === "files" && !vfsGranted ? "activity" : initialSection,
  );

  useEffect(() => {
    if (!vfsGranted && section === "files") {
      setSection("activity");
    }
  }, [vfsGranted, section]);

  return (
    <section className="app-console" aria-label="Debug Console">
      <Tabs
        value={section}
        onValueChange={(next) => {
          if (next === "activity" || next === "ui" || (next === "files" && vfsGranted)) {
            setSection(next);
          }
        }}
        className="app-console-tabs-root"
      >
        <header className="app-console-header">
          <TabsList className="app-console-tabs" aria-label="Debug Console tabs">
            <TabsTab value="activity">Activity</TabsTab>
            {vfsGranted && <TabsTab value="files">Files</TabsTab>}
            <TabsTab value="ui">
              {errors.length > 0 ? `UI & Errors (${errors.length})` : "UI & Errors"}
            </TabsTab>
          </TabsList>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Close Console"
            title="Close Console"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        </header>

        <TabsPanel value="activity" className="app-console-panel">
          <ConsoleActivityTab tabId={tabId} />
        </TabsPanel>

        {vfsGranted && (
          <TabsPanel value="files" className="app-console-panel">
            <ConsoleFilesTab tabId={tabId} />
          </TabsPanel>
        )}

        <TabsPanel value="ui" className="app-console-panel">
          <ConsoleUiTab
            currentScreen={currentScreen}
            frameKey={frameKey}
            frameReadyVersion={frameReadyVersion}
            driveCompleteVersion={driveCompleteVersion}
            errors={errors}
            driveTrace={driveTrace}
            onClearErrors={onClearErrors}
            onClearDriveTrace={onClearDriveTrace}
            onRequestSnapshot={onRequestSnapshot}
          />
        </TabsPanel>
      </Tabs>
    </section>
  );
}
