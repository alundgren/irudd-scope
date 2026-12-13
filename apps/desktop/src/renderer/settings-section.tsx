import { useId, useState, type ReactNode } from "react";
import { cn } from "cn";
import { ChevronDown } from "lucide-react";
import { buttonVariants } from "./components/ui/button.tsx";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "./components/ui/collapsible.tsx";

const settingsSections = [
  {
    id: "retros",
    title: "Retrospectives",
    description: "Session locations, repository choices, memory, and history",
    terms:
      "retro sources machines locations remotes codex claude SSH sessions runtime roots directories include exclude memory instructions rules agent history",
  },
  {
    id: "memory",
    title: "Memory",
    description: "Sync a personal irudd-okf memory repository",
    terms:
      "okf irudd-okf memory personal knowledge github repository sync conflicts bundle remotes",
  },
  {
    id: "voice",
    title: "Voice generation",
    description: "Let coding agents generate narration audio",
    terms: "speech tts text audio gemini aoede leda kore conversational podcast openrouter",
  },
  {
    id: "app-models",
    title: "App AI models",
    description: "Let apps run OpenRouter models with role defaults and daily spend cap",
    terms: "ai models app openrouter fast smart spend cap budget daily limit cost tools",
  },
  {
    id: "chat",
    title: "Card chat",
    description: "Chat with your own Claude Code or Codex inside a canvas card",
    terms:
      "canvas card chat assistant agent claude codex harness plan subscription model reasoning effort speed fast",
  },
  {
    id: "credentials",
    title: "OpenRouter",
    description: "Save, replace, or remove the shared API key",
    terms: "provider credentials key keychain windows dpapi gemini voice speech tts ai models app",
  },
  {
    id: "remotes",
    title: "Remotes",
    description: "Pair remotes and manage connections and updates",
    terms: "hub pairing tailnet tailscale disconnect cli skill version retry",
  },
  {
    id: "updates",
    title: "App updates",
    description: "Check for updates and restart",
    terms: "install installation version main commit build",
  },
  {
    id: "tools",
    title: "Agent tools",
    description: "Install the CLI and publishing skill",
    terms: "installation command global codex claude npx",
  },
  {
    id: "signing",
    title: "Signing certificate",
    description: "Reduce Keychain permission prompts",
    terms: "permission nag identity name fingerprint connect certificate cert local sign",
  },
] as const;

export function matchingSettings(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/);
  return settingsSections.filter(
    (section) =>
      (section.id !== "signing" || window.scope.platform === "darwin") &&
      words.every((word) =>
        `${section.title} ${section.description} ${section.terms}`.toLowerCase().includes(word),
      ),
  );
}

export function SettingsSection({
  id,
  query,
  children,
}: {
  id: (typeof settingsSections)[number]["id"];
  query: string;
  children: ReactNode | ((active: boolean) => ReactNode);
}) {
  const labelId = useId();
  const [disclosure, setDisclosure] = useState({ query, expanded: Boolean(query.trim()) });
  if (disclosure.query !== query) {
    setDisclosure({ query, expanded: Boolean(query.trim()) });
  }
  const section = settingsSections.find((entry) => entry.id === id)!;
  const visible = matchingSettings(query).some((entry) => entry.id === id);
  return (
    <Collapsible
      render={<section />}
      className="settings-section"
      hidden={!visible}
      open={disclosure.expanded}
      onOpenChange={(expanded) => setDisclosure({ query, expanded })}
    >
      <h2>
        <CollapsibleTrigger
          className={cn(buttonVariants({ variant: "ghost" }), "settings-section-toggle")}
          aria-describedby={`${labelId}-description`}
        >
          <span className="settings-section-heading">
            <span>{section.title}</span>
            <span id={`${labelId}-description`} className="secondary" aria-hidden="true">
              {section.description}
            </span>
          </span>
          <ChevronDown aria-hidden="true" />
        </CollapsibleTrigger>
      </h2>
      <CollapsiblePanel keepMounted className="settings-section-content settings-form">
        {typeof children === "function" ? children(visible && disclosure.expanded) : children}
      </CollapsiblePanel>
    </Collapsible>
  );
}
