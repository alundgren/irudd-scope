import { Schema } from "effect";
import { decode } from "@irudd-scope/protocol";
import {
  AppModelRolesSchema,
  SpendCapUsdSchema,
  type AppModelRoles,
} from "./capabilities/ai/config.ts";
import { ChatProgramChoice } from "./plugins/canvas/chat/contract.ts";

export const SettingsUpdate = Schema.Struct({
  voiceGenerationEnabled: Schema.optionalKey(Schema.Boolean),
  appModelsEnabled: Schema.optionalKey(Schema.Boolean),
  appModelRoles: Schema.optionalKey(AppModelRolesSchema),
  appModelsDailyCapUsd: Schema.optionalKey(SpendCapUsdSchema),
  cardChatEnabled: Schema.optionalKey(Schema.Boolean),
  cardChatProgram: Schema.optionalKey(ChatProgramChoice),
  apiKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096))),
  removeApiKey: Schema.optionalKey(Schema.Boolean),
});
export type SettingsUpdate = typeof SettingsUpdate.Type;
export function decodeSettingsUpdate(value: unknown): SettingsUpdate {
  try {
    return decode(SettingsUpdate, value);
  } catch {
    throw new Error("Invalid settings. Check the model, spend cap, or API key fields.");
  }
}
export type SettingsView = {
  voiceGenerationEnabled: boolean;
  appModelsEnabled: boolean;
  appModelRoles: AppModelRoles;
  appModelsDailyCapUsd: number;
  cardChatEnabled: boolean;
  /** The program, model, reasoning and speed for card chat; null until Settings saves one. */
  cardChatProgram: ChatProgramChoice | null;
  hasApiKey: boolean | null;
  keyStorage: "keychain" | "windows" | "session";
  credentialError?: string;
};
