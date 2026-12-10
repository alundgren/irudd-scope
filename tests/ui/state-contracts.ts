import { fireEvent, waitFor } from "@testing-library/react";
import type { UserEvent } from "@testing-library/user-event";
import { expect } from "vite-plus/test";

export function syntheticPointerEvent(type: string, clientX = 0, clientY = 0): PointerEvent {
  const Ctor = typeof PointerEvent !== "undefined" ? PointerEvent : MouseEvent;
  const event = new Ctor(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    buttons: type === "pointerup" || type === "pointercancel" ? 0 : 1,
    clientX,
    clientY,
  }) as PointerEvent;
  return Object.defineProperties(event, {
    pointerId: { configurable: true, value: 1 },
    pointerType: { configurable: true, value: "mouse" },
    isPrimary: { configurable: true, value: true },
    movementX: { configurable: true, value: 0 },
    movementY: { configurable: true, value: 0 },
  });
}

export async function assertDialogFocusRoundTrip(options: {
  user: UserEvent;
  trigger: HTMLElement;
  dialogSelector: string;
  expectedFocus: () => HTMLElement;
  forbiddenFocusSelector?: string;
}) {
  const { user, trigger, dialogSelector, expectedFocus, forbiddenFocusSelector } = options;
  trigger.focus();
  await user.click(trigger);

  await waitFor(() => {
    const dialog = document.querySelector<HTMLElement>(dialogSelector);
    expect(dialog).not.toBeNull();
    const target = expectedFocus();
    expect(dialog!.contains(target)).toBe(true);
    expect(document.activeElement).toBe(target);
    if (forbiddenFocusSelector) {
      expect(document.activeElement?.matches(forbiddenFocusSelector)).toBe(false);
    }
  });

  await user.keyboard("{Escape}");

  await waitFor(() => {
    expect(document.querySelector(dialogSelector)).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
}

export async function assertPointerKeyboardModality(options: {
  user: UserEvent;
  commandRoot: HTMLElement;
  input: HTMLElement;
  pointerTarget: HTMLElement;
}) {
  const { user, commandRoot, input, pointerTarget } = options;
  expect(commandRoot.getAttribute("data-highlight-mode")).toBe("pointer");

  input.focus();
  await user.keyboard("{ArrowDown}");
  await waitFor(() => expect(commandRoot.getAttribute("data-highlight-mode")).toBe("keyboard"));

  fireEvent.pointerMove(pointerTarget);
  await waitFor(() => expect(commandRoot.getAttribute("data-highlight-mode")).toBe("pointer"));
}

export async function assertDragReleaseCleanup(options: {
  handle: HTMLElement;
  surface: HTMLElement;
  activeAttr?: string;
}) {
  const { handle, surface, activeAttr = "data-dragging" } = options;
  fireEvent(handle, syntheticPointerEvent("pointerdown", 100, 100));
  fireEvent(handle, syntheticPointerEvent("pointermove", 140, 130));
  await waitFor(() => expect(surface.hasAttribute(activeAttr)).toBe(true));

  fireEvent(handle, syntheticPointerEvent("pointercancel", 140, 130));
  await waitFor(() => expect(surface.hasAttribute(activeAttr)).toBe(false));
}
