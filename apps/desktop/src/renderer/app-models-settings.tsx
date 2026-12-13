import { useEffect, useState, type FormEvent } from "react";
import {
  DEFAULT_APP_MODEL_ROLES,
  DEFAULT_GLOBAL_DAILY_CAP_USD,
  normalizeOpenRouterModelId,
  normalizeSpendCapUsd,
} from "../capabilities/ai/config.ts";
import type { SettingsUpdate, SettingsView } from "../settings.ts";
import { Button } from "./components/ui/button.tsx";
import { Field, FieldLabel } from "./components/ui/field.tsx";
import { Input } from "./components/ui/input.tsx";
import { Switch } from "./components/ui/switch.tsx";

export function AppModelsSettings({
  active,
  settings,
  busy,
  onSave,
}: {
  active: boolean;
  settings: SettingsView | undefined;
  busy: boolean;
  onSave: (input: SettingsUpdate) => Promise<void>;
}) {
  const savedFast = settings?.appModelRoles?.fast ?? DEFAULT_APP_MODEL_ROLES.fast;
  const savedSmart = settings?.appModelRoles?.smart ?? DEFAULT_APP_MODEL_ROLES.smart;
  const savedCap = String(settings?.appModelsDailyCapUsd ?? DEFAULT_GLOBAL_DAILY_CAP_USD);

  const [fastModel, setFastModel] = useState(savedFast);
  const [smartModel, setSmartModel] = useState(savedSmart);
  const [dailyCap, setDailyCap] = useState(savedCap);
  const [error, setError] = useState("");

  useEffect(() => {
    setFastModel(savedFast);
    setSmartModel(savedSmart);
    setDailyCap(savedCap);
    setError("");
  }, [savedFast, savedSmart, savedCap]);

  const disabled = busy || !settings;

  function handleSubmit(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    setError("");
    try {
      const fast = normalizeOpenRouterModelId(fastModel, "Fast model");
      const smart = normalizeOpenRouterModelId(smartModel, "Smart model");
      const parsedCap = Number(dailyCap.trim());
      if (!dailyCap.trim() || !Number.isFinite(parsedCap)) {
        throw new Error("Global daily spend cap must be a dollar amount.");
      }
      const cap = normalizeSpendCapUsd(parsedCap, "Global daily spend cap");
      void onSave({
        appModelRoles: { fast, smart },
        appModelsDailyCapUsd: cap,
      });
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Invalid app model settings.");
    }
  }

  return (
    <>
      <Switch
        label="App AI models"
        checked={settings?.appModelsEnabled ?? false}
        disabled={disabled}
        describedBy="app-models-description"
        onCheckedChange={(enabled) => void onSave({ appModelsEnabled: enabled })}
      />
      <p className="secondary" id="app-models-description">
        Apps granted the AI models capability use your shared OpenRouter API key. Turning this off
        blocks new runs and stops active runs immediately.
      </p>
      {active && (
        <form onSubmit={handleSubmit} className="settings-key-form">
          <Field>
            <FieldLabel>Fast role (OpenRouter ID)</FieldLabel>
            <Input
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              value={fastModel}
              onValueChange={setFastModel}
              placeholder={DEFAULT_APP_MODEL_ROLES.fast}
            />
          </Field>
          <Field>
            <FieldLabel>Smart role (OpenRouter ID)</FieldLabel>
            <Input
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              value={smartModel}
              onValueChange={setSmartModel}
              placeholder={DEFAULT_APP_MODEL_ROLES.smart}
            />
          </Field>
          <Field>
            <FieldLabel>Global daily spend cap (USD)</FieldLabel>
            <Input
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              disabled={disabled}
              value={dailyCap}
              onValueChange={setDailyCap}
              placeholder={String(DEFAULT_GLOBAL_DAILY_CAP_USD)}
            />
          </Field>
          {error && <p role="alert">{error}</p>}
          <div className="installation-actions">
            <Button type="submit" disabled={disabled}>
              Save app AI settings
            </Button>
          </div>
        </form>
      )}
    </>
  );
}
