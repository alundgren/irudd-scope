import type { VfsDiff, VfsDiffEntry } from "./contract.ts";

export type VolumeDiffItem = {
  readonly path: string;
  readonly folder: boolean;
  readonly contentId: number | null;
  readonly size: number;
  readonly version: number;
  readonly sha256: string | null;
};

function filesEqual(prev: VolumeDiffItem, next: VolumeDiffItem): boolean {
  if (prev.contentId !== null && prev.contentId === next.contentId) return true;
  if (prev.size === 0 && next.size === 0) return true;
  if (prev.size !== next.size) return false;
  return prev.sha256 !== null && prev.sha256 === next.sha256;
}

/**
 * Computes a deterministic file/folder diff between two SQLite volume trees (`before` vs `after`)
 * using entry metadata and content hashes without reading blob chunk bytes.
 */
export function computeVolumeDiff(
  before: readonly VolumeDiffItem[],
  after: readonly VolumeDiffItem[],
): VfsDiff {
  const beforeMap = new Map<string, VolumeDiffItem>();
  for (const entry of before) beforeMap.set(entry.path, entry);

  const afterMap = new Map<string, VolumeDiffItem>();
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
        afterSize: next.folder ? 0 : next.size,
        afterVersion: next.version,
      });
      continue;
    }
    if (prev.folder !== next.folder) {
      modified.push({
        path,
        folder: next.folder,
        beforeSize: prev.folder ? 0 : prev.size,
        afterSize: next.folder ? 0 : next.size,
        beforeVersion: prev.version,
        afterVersion: next.version,
      });
      continue;
    }
    if (next.folder) {
      unchangedCount += 1;
      continue;
    }
    if (!filesEqual(prev, next)) {
      modified.push({
        path,
        folder: false,
        beforeSize: prev.size,
        afterSize: next.size,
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
        beforeSize: prev.folder ? 0 : prev.size,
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
