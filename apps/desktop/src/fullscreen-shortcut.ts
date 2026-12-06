import type { BrowserWindow, Event, Input, WebContents } from "electron";

/**
 * Leaves fullscreen on Ctrl+Shift+F, or Command-Shift-F on macOS, wherever focus is. Keys pressed
 * in the card chat view or in a sandboxed frame at another origin never reach the workspace
 * page's own shortcut handler, which would otherwise leave no keyboard way out.
 */
export function leaveFullscreenOnShortcut(window: BrowserWindow, contents: WebContents) {
  const listener = (event: Event, input: Input) => {
    if (input.type !== "keyDown" || input.alt || !input.shift) return;
    const primary =
      process.platform === "darwin" ? input.meta && !input.control : input.control && !input.meta;
    if (!primary || input.key.toLowerCase() !== "f" || !window.isFullScreen()) return;
    event.preventDefault();
    window.setFullScreen(false);
  };
  contents.on("before-input-event", listener);
  return () => {
    if (!contents.isDestroyed()) contents.removeListener("before-input-event", listener);
  };
}
