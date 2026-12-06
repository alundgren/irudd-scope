import { useLayoutEffect, useRef } from "react";
import type { ChatBounds } from "./contract.ts";

// Dialogs in the workspace page sit below the chat view, so the panel steps aside while one is open.
const COVERING = '[role="dialog"], [role="alertdialog"]';
// The chat view is drawn above the page, so it leaves room for the fullscreen controls, which hold
// the only visible way out of fullscreen.
const FULLSCREEN_CONTROLS = ".workspace > .focus-controls";
const CONTROLS_GAP = 8;

/** The part of the room the chat view can cover without hiding the fullscreen controls. */
function uncovered(room: DOMRect, controls: DOMRect | undefined) {
  let { top, bottom } = room;
  if (
    controls &&
    controls.right > room.left &&
    controls.left < room.right &&
    controls.bottom > top &&
    controls.top < bottom
  ) {
    if (controls.top - top < bottom - controls.bottom) top = controls.bottom + CONTROLS_GAP;
    else bottom = controls.top - CONTROLS_GAP;
  }
  return { x: room.left, y: top, width: room.width, height: bottom - top };
}

/** Keeps room beside the card editor and tells main where to show the chat view. */
export function ChatSlot({
  tabId,
  cardId,
  width,
}: {
  tabId: string;
  cardId: string;
  width: number;
}) {
  const slot = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = slot.current!;
    const target = { tabId, cardId };
    let sent = "";
    let frame = 0;
    const report = () => {
      frame = 0;
      const room = uncovered(
        element.getBoundingClientRect(),
        document.querySelector(FULLSCREEN_CONTROLS)?.getBoundingClientRect(),
      );
      const bounds: ChatBounds | null =
        room.width < 1 || room.height < 1 || document.querySelector(COVERING) ? null : room;
      const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
      const key = JSON.stringify([bounds, theme]);
      if (key === sent) return;
      sent = key;
      void window.scope.chatLayout({ target, bounds, theme }).catch(() => {});
    };
    const schedule = () => {
      frame ||= requestAnimationFrame(report);
    };
    const sizes = new ResizeObserver(schedule);
    sizes.observe(element);
    sizes.observe(document.documentElement);
    const portals = new MutationObserver(schedule);
    portals.observe(document.body, { childList: true });
    portals.observe(document.documentElement, { attributeFilter: ["data-theme"] });
    const controlsMoves = new MutationObserver(schedule);
    const watchControls = () => {
      controlsMoves.disconnect();
      const controls = document.querySelector(FULLSCREEN_CONTROLS);
      if (controls) controlsMoves.observe(controls, { attributeFilter: ["style"] });
      schedule();
    };
    const workspace = element.closest(".workspace");
    const controlsMounts = new MutationObserver(watchControls);
    if (workspace) controlsMounts.observe(workspace, { childList: true });
    window.addEventListener("resize", schedule);
    document.addEventListener("focusin", schedule);
    watchControls();
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      portals.disconnect();
      controlsMoves.disconnect();
      controlsMounts.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("focusin", schedule);
      void window.scope.chatLayout({ target, bounds: null, theme: "light" }).catch(() => {});
    };
  }, [tabId, cardId]);
  return <div ref={slot} className="canvas-chat-slot" style={{ width }} aria-hidden />;
}
