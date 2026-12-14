import { useEffect, useRef, useState } from "react";
import type { SettingsUpdate, SettingsView } from "../settings.ts";
import { Button } from "./components/ui/button.tsx";
import { Input } from "./components/ui/input.tsx";
import { Switch } from "./components/ui/switch.tsx";
import { AppModelsSettings } from "./app-models-settings.tsx";
import { CardChatSettings } from "./card-chat-settings.tsx";
import { InstallationSettings } from "./installation-settings.tsx";
import { RemoteSettings } from "./remote-settings.tsx";
import { RetroSettings } from "./retro-settings.tsx";
import { ProviderSettings } from "./provider-settings.tsx";
import { matchingSettings, SettingsSection } from "./settings-section.tsx";

export function SettingsViewPanel({
  onSettingsChange,
  initialQuery = "",
}: {
  onSettingsChange: (settings: SettingsView) => void;
  initialQuery?: string;
}) {
  const [settings, setSettings] = useState<SettingsView>();
  const [query, setQuery] = useState(initialQuery);
  const [apiKey, setApiKey] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const matches = matchingSettings(query);
  async function load() {
    setNotice("");
    try {
      const value = await window.scope.settings();
      setSettings(value);
      onSettingsChange(value);
    } catch {
      setNotice("Could not load settings. Try again.");
    }
  }
  useEffect(() => {
    void load();
  }, []);
  async function save(input: SettingsUpdate) {
    setBusy(true);
    setNotice("");
    try {
      const saved = await window.scope.saveSettings(input);
      setSettings(saved);
      onSettingsChange(saved);
      if (input.apiKey || input.removeApiKey) setApiKey("");
      setNotice("Settings saved.");
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Could not save settings.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <div className="settings-search">
        <Input
          ref={searchInput}
          type="search"
          aria-label="Search settings"
          placeholder="Search settings…"
          value={query}
          onValueChange={(next) => {
            setQuery(next);
            setNotice("");
          }}
          autoFocus
          data-autofocus=""
        />
      </div>
      {notice && (
        <div className="settings-notice">
          <p role="status">{notice}</p>
          {!settings && (
            <Button type="button" variant="secondary" onClick={() => void load()}>
              Retry
            </Button>
          )}
        </div>
      )}
      <div className="settings-sections">
        {matches.length === 0 && (
          <div className="settings-empty" role="status">
            <p>No settings match "{query}".</p>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setQuery("");
                searchInput.current?.focus();
              }}
            >
              Clear search
            </Button>
          </div>
        )}
        <SettingsSection id="chat" query={query}>
          {(active) => (
            <>
              <Switch
                label="Card chat"
                checked={settings?.cardChatEnabled ?? false}
                disabled={busy || !settings}
                describedBy="card-chat-description"
                onCheckedChange={(enabled) => void save({ cardChatEnabled: enabled })}
              />
              <p className="secondary" id="card-chat-description">
                Shows a chat beside each card's or app's editor. It runs your own installed Claude
                Code or Codex with your login, settings and tools, and can change the open card or
                app. Chat uses your plan, never an API key.
              </p>
              <CardChatSettings active={active} settings={settings} busy={busy} onSave={save} />
            </>
          )}
        </SettingsSection>
        <SettingsSection id="app-models" query={query}>
          {(active) => (
            <AppModelsSettings active={active} settings={settings} busy={busy} onSave={save} />
          )}
        </SettingsSection>
        <SettingsSection id="credentials" query={query}>
          {(active) => (
            <ProviderSettings
              active={active}
              settings={settings}
              busy={busy}
              apiKey={apiKey}
              onApiKeyChange={setApiKey}
              onSave={save}
              onLoaded={setSettings}
            />
          )}
        </SettingsSection>
        <RemoteSettings query={query} />
        <RetroSettings query={query} />
        <InstallationSettings query={query} />
      </div>
    </>
  );
}
