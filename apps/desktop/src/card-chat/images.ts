import { decode } from "@irudd-scope/protocol";
import { validateImageBytes } from "../library/image-validation.ts";
import {
  ChatImageUploadMeta,
  ChatSendMeta,
  isChatImageMediaType,
  MAX_CHAT_IMAGE_BYTES,
  MAX_CHAT_IMAGE_NAME,
  MAX_CHAT_IMAGES_PER_MESSAGE,
  MAX_CHAT_MESSAGE_IMAGE_BYTES,
  type ChatImageMediaType,
  type ChatImageUpload,
  type ChatSendInput,
} from "./contract.ts";

const MAX_CHAT_IMAGE_DIMENSION = 16_384;

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

export type ValidatedChatImage = {
  mediaType: ChatImageMediaType;
  bytes: Uint8Array;
  width: number;
  height: number;
  name?: string;
};

function matchesBytes(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  if (bytes.byteLength < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i++) {
    if (bytes[offset + i] !== expected[i]) return false;
  }
  return true;
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (bytes.byteLength < offset + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** Checks leading container magic bytes against the claimed image media type. */
export function hasValidChatImageMagic(bytes: Uint8Array, mediaType: ChatImageMediaType): boolean {
  switch (mediaType) {
    case "image/png":
      return matchesBytes(bytes, 0, PNG_MAGIC);
    case "image/jpeg":
      return matchesBytes(bytes, 0, [0xff, 0xd8, 0xff]);
    case "image/webp":
      return (
        bytes.byteLength >= 12 && matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")
      );
    case "image/gif":
      return matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a");
  }
}

function toUint8Array(raw: unknown): Uint8Array | null {
  if (raw instanceof Uint8Array) return raw;
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  return null;
}

function normalizeImageName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const trimmed = name.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, MAX_CHAT_IMAGE_NAME);
}

function decodeImageUpload(entry: unknown): ChatImageUpload {
  if (!entry || typeof entry !== "object") {
    throw new Error("Each attached image must be an object.");
  }
  const item = entry as Record<string, unknown>;
  const meta = decode(ChatImageUploadMeta, {
    mediaType: item.mediaType,
    ...(item.name !== undefined ? { name: item.name } : {}),
  });
  const bytes = toUint8Array(item.bytes);
  if (!bytes) throw new Error("Image bytes must be a Uint8Array.");
  return {
    mediaType: meta.mediaType,
    bytes,
    ...(meta.name !== undefined ? { name: meta.name } : {}),
  };
}

/** Validates an untrusted `scope-chat:send` payload before handing it to `CardChats.send`. */
export function decodeChatSend(input: unknown): ChatSendInput {
  if (!input || typeof input !== "object") {
    throw new Error("Message payload is required.");
  }
  const record = input as Record<string, unknown>;
  const { text } = decode(ChatSendMeta, { text: record.text });
  const rawImages = record.images;
  if (rawImages !== undefined && !Array.isArray(rawImages)) {
    throw new Error("Attached images must be a list.");
  }
  const rawList = rawImages ?? [];
  if (rawList.length > MAX_CHAT_IMAGES_PER_MESSAGE) {
    throw new Error(`You can attach at most ${MAX_CHAT_IMAGES_PER_MESSAGE} images per message.`);
  }
  const images = rawList.map(decodeImageUpload);
  if (!text.trim() && images.length === 0) {
    throw new Error("Enter a message or attach an image.");
  }
  return images.length > 0 ? { text, images } : { text };
}

/** Validates image count, per-image and total byte limits, magic bytes, and image dimensions. */
export function validateChatImages(images: readonly ChatImageUpload[]): ValidatedChatImage[] {
  if (images.length > MAX_CHAT_IMAGES_PER_MESSAGE) {
    throw new Error(`You can attach at most ${MAX_CHAT_IMAGES_PER_MESSAGE} images per message.`);
  }
  let totalBytes = 0;
  const validated: ValidatedChatImage[] = [];
  for (const image of images) {
    if (!isChatImageMediaType(image.mediaType)) {
      throw new Error("Only PNG, JPEG, WebP, and GIF images are supported.");
    }
    const bytes = toUint8Array(image.bytes);
    if (!bytes || bytes.byteLength === 0) {
      throw new Error("Image is empty.");
    }
    if (bytes.byteLength > MAX_CHAT_IMAGE_BYTES) {
      throw new Error("Each image must be 5 MiB or smaller.");
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_CHAT_MESSAGE_IMAGE_BYTES) {
      throw new Error("Attached images exceed the 12 MiB message limit.");
    }
    if (!hasValidChatImageMagic(bytes, image.mediaType)) {
      throw new Error("Image bytes do not match its media type.");
    }
    const { width, height } = validateImageBytes(bytes, image.mediaType, {
      maxBytes: MAX_CHAT_IMAGE_BYTES,
      maxDimension: MAX_CHAT_IMAGE_DIMENSION,
      label: "Image",
    });
    const name = normalizeImageName(image.name);
    validated.push({
      mediaType: image.mediaType,
      bytes,
      width,
      height,
      ...(name ? { name } : {}),
    });
  }
  return validated;
}
