import type { MemoryVfsSerializedEntry } from "../vfs/memory.ts";
import type { VfsDiff, VfsDiffEntry } from "./contract.ts";

function bytesEqual(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  const left = a ?? new Uint8Array(0);
  const right = b ?? new Uint8Array(0);
  if (left.byteLength !== right.byteLength) return false;
  for (let i = 0; i < left.byteLength; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

/**
 * Computes a deterministic file/folder diff between two VFS snapshots (`before` vs `after`).
 * Folders present in both snapshots are treated as unchanged; files are compared by exact bytes.
 */
export function computeVfsDiff(
  before: readonly MemoryVfsSerializedEntry[],
  after: readonly MemoryVfsSerializedEntry[],
): VfsDiff {
  const beforeMap = new Map<string, MemoryVfsSerializedEntry>();
  for (const entry of before) beforeMap.set(entry.path, entry);

  const afterMap = new Map<string, MemoryVfsSerializedEntry>();
  for (const entry of after) afterMap.set(entry.path, entry);

  const added: VfsDiffEntry[] = [];
  const modified: VfsDiffEntry[] = [];
  const deleted: VfsDiffEntry[] = [];
  let unchangedCount = 0;

  for (const [path, next] of afterMap) {
    const prev = beforeMap.get(path);
    if (!prev) {
      added.push({
        path,
        folder: next.folder,
        afterSize: next.folder ? 0 : (next.bytes?.byteLength ?? 0),
        afterVersion: next.version,
      });
      continue;
    }
    if (prev.folder !== next.folder) {
      modified.push({
        path,
        folder: next.folder,
        beforeSize: prev.folder ? 0 : (prev.bytes?.byteLength ?? 0),
        afterSize: next.folder ? 0 : (next.bytes?.byteLength ?? 0),
        beforeVersion: prev.version,
        afterVersion: next.version,
      });
      continue;
    }
    if (next.folder) {
      unchangedCount += 1;
      continue;
    }
    if (!bytesEqual(prev.bytes, next.bytes)) {
      modified.push({
        path,
        folder: false,
        beforeSize: prev.bytes?.byteLength ?? 0,
        afterSize: next.bytes?.byteLength ?? 0,
        beforeVersion: prev.version,
        afterVersion: next.version,
      });
    } else {
      unchangedCount += 1;
    }
  }

  for (const [path, prev] of beforeMap) {
    if (!afterMap.has(path)) {
      deleted.push({
        path,
        folder: prev.folder,
        beforeSize: prev.folder ? 0 : (prev.bytes?.byteLength ?? 0),
        beforeVersion: prev.version,
      });
    }
  }

  const byPath = (a: VfsDiffEntry, b: VfsDiffEntry) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
  added.sort(byPath);
  modified.sort(byPath);
  deleted.sort(byPath);

  return { added, modified, deleted, unchangedCount };
}
