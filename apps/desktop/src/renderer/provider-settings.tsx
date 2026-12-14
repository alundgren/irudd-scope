import { useEffect, useRef, useState, type FormEvent } from "react";
import type { SettingsUpdate, SettingsView } from "../settings.ts";
import { Button } from "./components/ui/button.tsx";
import { Field, FieldLabel } from "./components/ui/field.tsx";
import { Input } from "./components/ui/input.tsx";
import { Working } from "./components/ui/working.tsx";

export function ProviderSettings({
  active,
  settings,
  busy,
  apiKey,
  onApiKeyChange,
  onSave,
  onLoaded,
}: {
  active: boolean;
  settings: SettingsView | undefined;
  busy: boolean;
  apiKey: string;
  onApiKeyChange: (value: string) => void;
  onSave: (input: SettingsUpdate) => Promise<void>;
  onLoaded: (settings: SettingsView) => void;
}) {
  const [checking, setChecking] = useState(false);
  const [checkError, setCheckError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const statusRequest = useRef<Promise<SettingsView> | null>(null);
  useEffect(() => {
    if (!active) {
      setChecking(false);
      return;
    }
    let canceled = false;
    setChecking(true);
    setCheckError("");
    const pending = (statusRequest.current ??= window.scope.providerSettings());
    void pending
      .then(
        (value) => {
          if (!canceled) onLoaded(value);
        },
        () => {
          if (!canceled) setCheckError("Could not check the API key. Try again.");
        },
      )
      .finally(() => {
        if (statusRequest.current === pending) statusRequest.current = null;
        if (!canceled) setChecking(false);
      });
    return () => {
      canceled = true;
    };
  }, [active, attempt, onLoaded]);
  const disabled = busy || checking || !settings;
  const hasApiKey = settings?.hasApiKey;
  const credentialError = checkError || settings?.credentialError;
  const keyStatus = checking
    ? "Checking key…"
    : credentialError
      ? "Key status unavailable"
      : hasApiKey === null || hasApiKey === undefined
        ? "Key status not checked"
        : hasApiKey
          ? "Key saved"
          : "No key saved";
  function submit(event: FormEvent) {
    event.preventDefault();
    if (!disabled && apiKey.trim()) void onSave({ apiKey });
  }
  return (
    <>
      <p className="secondary">Used by voice generation and app AI models.</p>
      <form onSubmit={submit} className="settings-key-form">
        <Field>
          <FieldLabel>OpenRouter API key</FieldLabel>
          <Input
            type="password"
            autoComplete="off"
            spellCheck={false}
            disabled={disabled}
            value={apiKey}
            onValueChange={onApiKeyChange}
            placeholder={
              credentialError
                ? "Key status unavailable"
                : hasApiKey
                  ? "Key saved. Enter a replacement."
                  : "Enter API key"
            }
          />
        </Field>
        <p className="secondary" role="status">
          {keyStatus}
        </p>
        <div className="installation-actions">
          <Button type="submit" disabled={disabled || !apiKey.trim()}>
            Save key
          </Button>
          {hasApiKey && (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={disabled}
              data-agent-confirm="Removes the saved OpenRouter API key used by voice generation"
              onClick={() => void onSave({ removeApiKey: true })}
            >
              Remove key
            </Button>
          )}
          {busy && (
            <span className="secondary fm-working" role="status">
              <Working label="Saving key" />
              Saving…
            </span>
          )}
        </div>
      </form>
      {settings && (
        <p className="secondary">
          {settings.keyStorage === "keychain"
            ? "Scope accesses your key for generation, billing lookup, key changes, or when this section opens. Keys are stored in macOS Keychain."
            : settings.keyStorage === "windows"
              ? "Scope accesses your key for generation, billing lookup, key changes, or when this section opens. Keys are encrypted on this device with Windows DPAPI for your Windows account."
              : "This development session keeps keys in memory. They are not saved to disk."}
        </p>
      )}
      {credentialError && !checking && (
        <div>
          <p role="alert">{credentialError}</p>
          <Button
            type="button"
            variant="secondary"
            disabled={busy}
            onClick={() => setAttempt((value) => value + 1)}
          >
            Retry key access
          </Button>
        </div>
      )}
    </>
  );
}
