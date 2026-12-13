import { Bolt, LockKeyhole } from "lucide-react";
import { Button } from "../renderer/components/ui/button.tsx";
import { isAlwaysPermanentTab, isSingletonTab } from "../plugins/registry.ts";
import type { Tab } from "./contract.ts";

/** A permanent tab's bolt: the filled head. The outline bolt offers it on a temporary tab. */
function BoltHead() {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
      <path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5z" />
    </svg>
  );
}

export function TabPermanence({
  tab,
  title,
  permanent,
  onPermanent,
}: {
  tab: Tab;
  title: string;
  permanent: boolean;
  onPermanent: (id: string, permanent: boolean) => Promise<void>;
}) {
  if (isAlwaysPermanentTab(tab)) {
    const singleton = isSingletonTab(tab);
    return (
      <span
        className="tab-permanent is-permanent"
        role="img"
        aria-label={singleton ? `Built-in tab: ${title}` : `Always permanent: ${title}`}
        title={singleton ? "Built-in · Always permanent" : "Always permanent"}
        data-tab-drag-ignore
      >
        <LockKeyhole aria-hidden="true" />
      </span>
    );
  }
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className={`tab-permanent${permanent ? " is-permanent" : ""}`}
      data-tab-drag-ignore
      aria-label={`${permanent ? "Make temporary" : "Keep permanently"}: ${title}`}
      aria-pressed={permanent}
      title={permanent ? "Permanent · Make temporary" : "Keep permanently"}
      onClick={() => void onPermanent(tab.id, !permanent)}
    >
      {permanent ? <BoltHead /> : <Bolt />}
    </Button>
  );
}
