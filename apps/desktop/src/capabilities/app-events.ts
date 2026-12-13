import type { BrowserWindow } from "electron";
import { APP_EVENT_CHANNEL, type AppEvent } from "./contract.ts";

export function sendAppEvent(window: BrowserWindow | undefined, event: AppEvent): void {
  if (window && !window.isDestroyed()) {
    window.webContents.send(APP_EVENT_CHANNEL, event);
  }
}
