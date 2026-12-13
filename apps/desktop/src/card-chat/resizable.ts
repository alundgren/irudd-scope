import { CHAT_PANEL_MAX_WIDTH, CHAT_PANEL_MIN_WIDTH } from "./contract.ts";

export const MIN_EDITOR_WIDTH = 280;

export function clampChatWidth(width: number, containerWidth: number): number {
  const max = Math.min(
    CHAT_PANEL_MAX_WIDTH,
    Math.max(CHAT_PANEL_MIN_WIDTH, Math.floor(containerWidth - MIN_EDITOR_WIDTH)),
  );
  return Math.min(max, Math.max(CHAT_PANEL_MIN_WIDTH, Math.round(width)));
}

export function measureChatWidth(
  editor: HTMLDivElement | null,
  layout: readonly number[],
  fallbackWidth: number,
): number | null {
  const slotEl = editor?.querySelector<HTMLElement>(".canvas-chat-slot");
  if (!slotEl) return null;
  const containerWidth = editor?.getBoundingClientRect().width || 1200;
  const slotWidth = slotEl.getBoundingClientRect().width;
  const measured =
    slotWidth > 0
      ? slotWidth
      : layout[1] !== undefined
        ? (layout[1] / 100) * containerWidth
        : fallbackWidth;
  return clampChatWidth(measured, containerWidth);
}

export function isPlainHomeKey(event: {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}) {
  return (
    event.key === "Home" && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
  );
}
