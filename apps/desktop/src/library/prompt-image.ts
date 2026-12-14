import { createHash } from "node:crypto";
import { ScopeError, decode } from "@irudd-scope/protocol";
import {
  MAX_PROMPT_IMAGE_BYTES,
  PromptImage,
  PromptImageInput,
} from "@irudd-scope/protocol/prompts";
import { validateImageBytes } from "./image-validation.ts";

export function validatePromptImage(input: typeof PromptImageInput.Type): {
  image: PromptImage;
  bytes: Buffer;
} {
  const { base64, mediaType } = decode(PromptImageInput, input);
  if (base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64))
    throw new ScopeError(400, "Example image must use canonical base64.");
  const bytes = Buffer.from(base64, "base64");
  if (!bytes.length || bytes.toString("base64") !== base64)
    throw new ScopeError(400, "Example image must use canonical base64.");
  const { width, height } = validateImageBytes(bytes, mediaType, {
    maxBytes: MAX_PROMPT_IMAGE_BYTES,
    maxDimension: 4096,
    strictContainer: true,
    label: "Example image",
  });
  return {
    bytes,
    image: decode(PromptImage, {
      id: createHash("sha256").update(bytes).digest("hex"),
      mediaType,
      size: bytes.length,
      width,
      height,
    }),
  };
}
export function promptImageFile(image: PromptImage): string {
  const extension = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" }[
    image.mediaType
  ];
  return `images/${image.id}.${extension}`;
}
