import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import {
  MAX_CHAT_IMAGE_BYTES,
  type ChatSendInput,
  type ChatState,
  type ScopeChatBridge,
} from "../../apps/desktop/src/card-chat/contract.ts";
import { ChatPanel } from "../../apps/desktop/src/card-chat/panel.tsx";

const TAB_ID = "00000000-0000-4000-8000-000000000042";
const CARD_ID = "card1234";
const PNG_BYTES = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function makeImageFile(
  bytes: Uint8Array = PNG_BYTES,
  name = "screenshot.png",
  type = "image/png",
): File {
  return new File([bytes.slice()], name, { type });
}

function makePasteData(files: File[], plainText = ""): DataTransfer {
  const items = files.map((file) => ({
    kind: "file",
    type: file.type,
    getAsFile: () => file,
  }));
  return {
    items: Object.assign(items, { item: (i: number) => items[i] ?? null }),
    files: Object.assign(files, { item: (i: number) => files[i] ?? null }),
    types: plainText ? ["text/plain", "Files"] : ["Files"],
    getData: (type: string) => (type === "text/plain" ? plainText : ""),
  } as unknown as DataTransfer;
}

describe("ChatPanel image paste, attachment, validation, and lightbox", () => {
  let stateListener: ((state: ChatState) => void) | undefined;
  let sendMock: ReturnType<typeof vi.fn<(input: ChatSendInput) => Promise<void>>>;
  let imageMock: ReturnType<typeof vi.fn<ScopeChatBridge["image"]>>;
  let createdUrls: string[];
  let revokedUrls: string[];
  let originalCreateObjectURL: typeof URL.createObjectURL;
  let originalRevokeObjectURL: typeof URL.revokeObjectURL;

  beforeEach(() => {
    createdUrls = [];
    revokedUrls = [];
    originalCreateObjectURL = URL.createObjectURL;
    originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:chat-test-${createdUrls.length + 1}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    sendMock = vi.fn<(input: ChatSendInput) => Promise<void>>().mockResolvedValue(undefined);
    imageMock = vi.fn<ScopeChatBridge["image"]>().mockResolvedValue({
      mediaType: "image/png",
      bytes: PNG_BYTES,
    });
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  async function mountPanel(initialState?: Partial<ChatState>) {
    const state: ChatState = {
      target: { tabId: TAB_ID, cardId: CARD_ID },
      harness: "claude",
      running: false,
      items: [],
      ...initialState,
    };
    const bridge: ScopeChatBridge = {
      state: vi.fn().mockResolvedValue(state),
      send: sendMock,
      image: imageMock,
      approve: vi.fn().mockResolvedValue(undefined),
      stop: vi.fn().mockResolvedValue(undefined),
      undoTurn: vi.fn().mockResolvedValue(undefined),
      unpair: vi.fn().mockResolvedValue(undefined),
      hide: vi.fn().mockResolvedValue(undefined),
      onState: vi.fn((listener: (next: ChatState) => void) => {
        stateListener = listener;
        return () => {
          stateListener = undefined;
        };
      }),
      onDraft: vi.fn(() => () => {}),
    };
    Object.assign(window, { scopeChat: bridge });
    const rendered = render(<ChatPanel />);
    await act(settle);
    return rendered;
  }

  test("pastes screenshot into composer, removes queued thumbnail, and submits image-only and text+image messages", async () => {
    const user = userEvent.setup();
    const { unmount } = await mountPanel();

    const textbox = screen.getByRole("textbox", { name: "Message" });
    const sendButton = screen.getByRole("button", { name: "Send" });
    expect((sendButton as HTMLButtonElement).disabled).toBe(true);

    // Pasting an image queues a thumbnail preview and enables Send even without text.
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: makePasteData([makeImageFile(PNG_BYTES, "markup.png")]),
    });
    act(() => {
      textbox.dispatchEvent(pasteEvent);
    });
    expect(pasteEvent.defaultPrevented).toBe(true);

    await waitFor(() => {
      expect(screen.getByAltText("markup.png")).toBeTruthy();
    });
    expect((sendButton as HTMLButtonElement).disabled).toBe(false);

    // Removing the queued thumbnail revokes its object URL and disables Send again.
    await user.click(screen.getByRole("button", { name: "Remove markup.png" }));
    expect(screen.queryByAltText("markup.png")).toBeNull();
    expect(revokedUrls).toEqual(["blob:chat-test-1"]);
    expect((sendButton as HTMLButtonElement).disabled).toBe(true);

    // Pasting again and submitting image-only with Enter sends empty text + image bytes.
    const pasteAgain = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteAgain, "clipboardData", {
      value: makePasteData([makeImageFile(PNG_BYTES, "only.png")]),
    });
    act(() => {
      textbox.dispatchEvent(pasteAgain);
    });
    await waitFor(() => {
      expect(screen.getByAltText("only.png")).toBeTruthy();
    });
    fireEvent.keyDown(textbox, { key: "Enter" });
    expect(sendMock).toHaveBeenCalledTimes(1);
    const firstPayload = sendMock.mock.calls[0]![0];
    expect(firstPayload.text).toBe("");
    expect(firstPayload.images).toHaveLength(1);
    expect(firstPayload.images![0]!.mediaType).toBe("image/png");
    expect(Buffer.from(firstPayload.images![0]!.bytes).equals(PNG_BYTES)).toBe(true);
    await waitFor(() => {
      expect(revokedUrls).toContain("blob:chat-test-2");
    });

    // Plain text paste without images is not intercepted.
    const textPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(textPaste, "clipboardData", {
      value: { items: [], files: [], types: ["text/plain"] },
    });
    act(() => {
      textbox.dispatchEvent(textPaste);
    });
    expect(textPaste.defaultPrevented).toBe(false);

    // Drag & drop + text submission.
    const form = textbox.closest("form")!;
    const dropFile = makeImageFile(PNG_BYTES, "dropped.png");
    fireEvent.dragEnter(form, { dataTransfer: makePasteData([dropFile]) });
    expect(form.getAttribute("data-dragging")).toBe("true");
    fireEvent.drop(form, { dataTransfer: makePasteData([dropFile]) });
    expect(form.getAttribute("data-dragging")).toBeNull();
    await waitFor(() => {
      expect(screen.getByAltText("dropped.png")).toBeTruthy();
    });
    await user.type(textbox, "Tighten header spacing");
    await user.click(screen.getByRole("button", { name: "Send" }));

    expect(sendMock).toHaveBeenCalledTimes(2);
    expect(sendMock.mock.calls[1]![0].text).toBe("Tighten header spacing");
    expect(sendMock.mock.calls[1]![0].images).toHaveLength(1);

    unmount();
    expect(new Set(revokedUrls)).toEqual(new Set(createdUrls));
  });

  test("shows inline alerts for unsupported format, >5 MiB image, and >4 image limit", async () => {
    await mountPanel();
    const textbox = screen.getByRole("textbox", { name: "Message" });

    // Unsupported format
    const badFormat = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(badFormat, "clipboardData", {
      value: makePasteData([makeImageFile(PNG_BYTES, "vector.svg", "image/svg+xml")]),
    });
    act(() => {
      textbox.dispatchEvent(badFormat);
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/PNG, JPEG, WebP, and GIF/i);
    });

    // Oversized image (>5 MiB)
    const oversized = new Uint8Array(MAX_CHAT_IMAGE_BYTES + 10);
    const bigPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(bigPaste, "clipboardData", {
      value: makePasteData([makeImageFile(oversized, "huge.png", "image/png")]),
    });
    act(() => {
      textbox.dispatchEvent(bigPaste);
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/5 MiB/i);
    });

    // Exceeding 12 MiB total across images (3 x 4.5 MiB = 13.5 MiB)
    const fourPointFiveMiB = new Uint8Array(4.5 * 1024 * 1024);
    const totalPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(totalPaste, "clipboardData", {
      value: makePasteData([
        makeImageFile(fourPointFiveMiB, "a.png"),
        makeImageFile(fourPointFiveMiB, "b.png"),
        makeImageFile(fourPointFiveMiB, "c.png"),
      ]),
    });
    act(() => {
      textbox.dispatchEvent(totalPaste);
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/12 MiB/i);
    });
    // First two (9 MiB) attached, third rejected -> remove both before testing >4 images.
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove a.png" }));
    await userEvent.setup().click(screen.getByRole("button", { name: "Remove b.png" }));

    // Exceeding 4 images per message
    const fiveFiles = Array.from({ length: 5 }, (_, i) =>
      makeImageFile(PNG_BYTES, `shot-${i}.png`),
    );
    const fivePaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(fivePaste, "clipboardData", {
      value: makePasteData(fiveFiles),
    });
    act(() => {
      textbox.dispatchEvent(fivePaste);
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toMatch(/at most 4 images/i);
    });
    expect(screen.getAllByRole("img")).toHaveLength(4);
    expect(
      (screen.getByRole("button", { name: "Attach image" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("renders sent screenshots via window.scopeChat.image, opens lightbox dialog, and revokes URLs on unmount", async () => {
    const user = userEvent.setup();
    const imgId = "00000000-0000-4000-8000-000000000099";
    const { unmount } = await mountPanel({
      items: [
        {
          kind: "message",
          id: "person-1",
          role: "person",
          text: "Look at this button",
          images: [{ id: imgId, mediaType: "image/png", width: 1, height: 1, name: "button.png" }],
        },
      ],
    });

    await waitFor(() => {
      expect(imageMock).toHaveBeenCalledWith({ id: imgId });
      expect(screen.getByRole("button", { name: "View button.png" })).toBeTruthy();
    });

    // Clicking opens the accessible lightbox dialog.
    await user.click(screen.getByRole("button", { name: "View button.png" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("button.png");

    // Closing with Escape dismisses the dialog.
    await user.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Reopen and close via Close button.
    await user.click(screen.getByRole("button", { name: "View button.png" }));
    await screen.findByRole("dialog");
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });

    // Failed image read shows fallback text instead of looking empty.
    const missingId = "00000000-0000-4000-8000-000000000098";
    imageMock.mockResolvedValueOnce(null);
    act(() => {
      stateListener?.({
        target: { tabId: TAB_ID, cardId: CARD_ID },
        harness: "claude",
        running: false,
        items: [
          {
            kind: "message",
            id: "person-missing",
            role: "person",
            text: "",
            images: [{ id: missingId, mediaType: "image/png", name: "missing.png" }],
          },
        ],
      });
    });
    await waitFor(() => {
      expect(screen.getByText("Image unavailable")).toBeTruthy();
    });

    // Updating state to drop the image revokes its object URL.
    act(() => {
      stateListener?.({
        target: { tabId: TAB_ID, cardId: CARD_ID },
        harness: "claude",
        running: false,
        items: [],
      });
    });
    expect(revokedUrls).toEqual(createdUrls);

    unmount();
  });

  test("lets plain-text paste win over companion bitmap, finishes in-flight image loads across updates, and preserves attachments on failed send", async () => {
    const user = userEvent.setup();
    const imgId = "00000000-0000-4000-8000-000000000077";
    let resolveImage!: (value: { mediaType: "image/png"; bytes: Uint8Array } | null) => void;
    imageMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveImage = resolve;
        }),
    );

    const { unmount } = await mountPanel({
      items: [
        {
          kind: "message",
          id: "person-stream",
          role: "person",
          text: "Check layout",
          images: [{ id: imgId, mediaType: "image/png", width: 1, height: 1, name: "stream.png" }],
        },
      ],
    });

    await waitFor(() => {
      expect(imageMock).toHaveBeenCalledWith({ id: imgId });
    });

    // Simulate streaming state updates arriving while the image fetch is still in flight.
    act(() => {
      stateListener?.({
        target: { tabId: TAB_ID, cardId: CARD_ID },
        harness: "claude",
        running: true,
        items: [
          {
            kind: "message",
            id: "person-stream",
            role: "person",
            text: "Check layout",
            images: [
              { id: imgId, mediaType: "image/png", width: 1, height: 1, name: "stream.png" },
            ],
          },
          { kind: "message", id: "agent-1", role: "agent", text: "Looking at it..." },
        ],
      });
    });

    // Resolving the original in-flight load must still populate the thumbnail (not stay stuck).
    await act(async () => {
      resolveImage({ mediaType: "image/png", bytes: PNG_BYTES });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "View stream.png" })).toBeTruthy();
    });

    // Clear running state so composer is enabled.
    act(() => {
      stateListener?.({
        target: { tabId: TAB_ID, cardId: CARD_ID },
        harness: "claude",
        running: false,
        items: [],
      });
    });

    const textbox = screen.getByRole("textbox", { name: "Message" });

    // Clipboard with both text/plain and a bitmap (e.g. Excel/Word) must NOT block text paste or attach the bitmap.
    const richPaste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(richPaste, "clipboardData", {
      value: makePasteData([makeImageFile(PNG_BYTES, "cells.png")], "A1\tB1"),
    });
    act(() => {
      textbox.dispatchEvent(richPaste);
    });
    expect(richPaste.defaultPrevented).toBe(false);
    expect(screen.queryByAltText("cells.png")).toBeNull();

    // Failed send clears composer immediately while pending, then restores draft & attachments on rejection.
    const pasteEvent = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvent, "clipboardData", {
      value: makePasteData([makeImageFile(PNG_BYTES, "keep.png")]),
    });
    act(() => {
      textbox.dispatchEvent(pasteEvent);
    });
    await waitFor(() => {
      expect(screen.getByAltText("keep.png")).toBeTruthy();
    });
    await user.type(textbox, "Keep me on error");
    let rejectSend!: (reason: Error) => void;
    sendMock.mockImplementationOnce(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSend = reject;
        }),
    );
    await user.click(screen.getByRole("button", { name: "Send" }));

    // Immediately cleared while send is in flight.
    expect((textbox as HTMLTextAreaElement).value).toBe("");
    expect(screen.queryByAltText("keep.png")).toBeNull();

    await act(async () => {
      rejectSend(new Error("Temporary failure"));
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Temporary failure");
    });
    expect((textbox as HTMLTextAreaElement).value).toBe("Keep me on error");
    expect(screen.getByAltText("keep.png")).toBeTruthy();

    // Typing a follow-up while a slow send succeeds must NOT be wiped when send resolves.
    let resolveSlowSend!: () => void;
    sendMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSlowSend = resolve;
        }),
    );
    await user.click(screen.getByRole("button", { name: "Send" }));
    expect((textbox as HTMLTextAreaElement).value).toBe("");
    await user.type(textbox, "Next message");
    await act(async () => {
      resolveSlowSend();
      await Promise.resolve();
    });
    expect((textbox as HTMLTextAreaElement).value).toBe("Next message");

    unmount();
    expect(new Set(revokedUrls)).toEqual(new Set(createdUrls));
  });
});
