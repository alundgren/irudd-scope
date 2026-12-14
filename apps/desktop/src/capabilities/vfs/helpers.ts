import { FileError } from "./paths.ts";
import type { VfsRef } from "./types.ts";

export function parseVfsRef(value: unknown): VfsRef {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (typeof obj.path === "string") return { path: obj.path };
    if (typeof obj.id === "number" && Number.isInteger(obj.id) && obj.id >= 0) {
      return { id: obj.id };
    }
  }
  throw new FileError("InvalidPath", "", "VFS reference must be a path string or { id }.");
}

export function concatChunks(chunks: readonly Uint8Array[], totalSize: number): Uint8Array {
  if (chunks.length === 1 && chunks[0]!.byteLength === totalSize) {
    return new Uint8Array(chunks[0]!);
  }
  const out = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
