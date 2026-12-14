import { Effect } from "effect";
import { FileError, formatPath, parsePath } from "../../capabilities/vfs/paths.ts";
import {
  compareVfsEntries,
  rootVfsEntry,
  type VfsAction,
  type VfsAuthor,
  type VfsChange,
  type VfsChangeEvent,
  type VfsEntry,
  type VfsLimits,
  type VfsOp,
} from "../../capabilities/vfs/types.ts";
import { gcUnreferencedContentsInTx, storeContentWithQuotaInTx } from "./chunks.ts";
import {
  LIVE_VOLUME_ID,
  collectDescendantsBottomUp,
  isReadOnlyVolume,
  pathForRow,
  resolveLiveRowInTx,
  rowToEntry,
  tryParsePath,
  tryValidateSegment,
  walkFromRows,
  type EntryRow,
  type Sql,
  type StateRow,
  type VolumeRow,
} from "./schema.ts";

class ApplyContext {
  nextEntryId: number;
  nextContentId: number;
  nextRevisionId: number;
  seq: number;
  liveEntryCount: number;
  readonly isLive: boolean;
  readonly changes: VfsChangeEvent[] = [];
  deletesChanged = false;

  constructor(
    readonly sql: Sql,
    readonly tabId: string,
    readonly volumeId: string,
    readonly author: VfsAuthor,
    readonly limits: VfsLimits,
    readonly now: number,
    state: StateRow,
    volume: Pick<VolumeRow, "next_entry_id" | "seq">,
    liveEntryCount: number,
  ) {
    this.nextEntryId = volume.next_entry_id;
    this.nextContentId = state.next_content_id;
    this.nextRevisionId = state.next_revision_id;
    this.seq = volume.seq;
    this.liveEntryCount = liveEntryCount;
    this.isLive = volumeId === LIVE_VOLUME_ID;
  }

  emit(change: VfsChange): void {
    this.seq += 1;
    this.changes.push({ seq: this.seq, change });
  }

  reserveLiveEntries(count: number, path: string) {
    const ctx = this;
    return Effect.gen(function* () {
      if (ctx.liveEntryCount + count > ctx.limits.maxEntries) {
        return yield* Effect.fail(
          new FileError(
            "FileTooLarge",
            path,
            `App entry limit (${ctx.limits.maxEntries} entries) would be exceeded by "${path}".`,
          ),
        );
      }
      ctx.liveEntryCount += count;
    });
  }

  clearEntryRevisionContentLinks(entryId: number) {
    if (!this.isLive) return Effect.void;
    return this.sql`UPDATE app_vfs_revisions
      SET content_id = NULL, replaced_id = NULL
      WHERE tab_id = ${this.tabId} AND entry_id = ${entryId}`;
  }

  insertRevision(input: {
    entryId: number;
    action: VfsAction;
    path: string;
    fromPath: string | null;
    contentId: number | null;
    replacedId: number | null;
  }) {
    const ctx = this;
    if (!ctx.isLive) return Effect.succeed(0);
    return Effect.gen(function* () {
      const id = ctx.nextRevisionId++;
      yield* ctx.sql`INSERT INTO app_vfs_revisions(
          tab_id, id, entry_id, author, action, path, from_path, content_id, replaced_id, created_at
        ) VALUES (
          ${ctx.tabId}, ${id}, ${input.entryId}, ${ctx.author}, ${input.action}, ${input.path},
          ${input.fromPath}, ${input.contentId}, ${input.replacedId}, ${ctx.now}
        )`;
      return id;
    });
  }

  findLiveChild(parentId: number | null, name: string) {
    return parentId === null
      ? this.sql<EntryRow>`
          SELECT id, parent, name, folder, content_id, size, version, modified, deleted
          FROM app_vfs_entries
          WHERE tab_id = ${this.tabId} AND volume_id = ${this.volumeId} AND parent IS NULL AND name = ${name} AND deleted IS NULL`
      : this.sql<EntryRow>`
          SELECT id, parent, name, folder, content_id, size, version, modified, deleted
          FROM app_vfs_entries
          WHERE tab_id = ${this.tabId} AND volume_id = ${this.volumeId} AND parent = ${parentId} AND name = ${name} AND deleted IS NULL`;
  }

  listLiveChildren(parentId: number | null) {
    const ctx = this;
    return Effect.gen(function* () {
      const rows =
        parentId === null
          ? yield* ctx.sql<EntryRow>`
              SELECT id, parent, name, folder, content_id, size, version, modified, deleted
              FROM app_vfs_entries
              WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND parent IS NULL AND deleted IS NULL`
          : yield* ctx.sql<EntryRow>`
              SELECT id, parent, name, folder, content_id, size, version, modified, deleted
              FROM app_vfs_entries
              WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND parent = ${parentId} AND deleted IS NULL`;
      return [...rows].sort((a, b) =>
        compareVfsEntries(
          { folder: a.folder === 1, name: a.name },
          { folder: b.folder === 1, name: b.name },
        ),
      );
    });
  }

  storeContent(bytes: Uint8Array, path: string, replacedContentId: number | null = null) {
    return storeContentWithQuotaInTx(this.sql, {
      tabId: this.tabId,
      volumeId: this.volumeId,
      bytes,
      path,
      limits: this.limits,
      replacedContentId,
      allocateContentId: () => this.nextContentId++,
    });
  }

  ensureFolderPath(segments: readonly string[], parents: boolean) {
    const ctx = this;
    return Effect.gen(function* () {
      let parentId: number | null = null;
      for (let i = 0; i < segments.length; i++) {
        const name = segments[i]!;
        const currentPath = formatPath(segments.slice(0, i + 1));
        const foundRows: readonly EntryRow[] = yield* ctx.findLiveChild(parentId, name);
        const found = foundRows[0];
        if (found) {
          if (found.folder !== 1) {
            return yield* Effect.fail(
              new FileError(
                "NotADirectory",
                currentPath,
                `Parent path is a file, not a directory: "${currentPath}".`,
              ),
            );
          }
          parentId = found.id;
          continue;
        }
        if (!parents) {
          return yield* Effect.fail(
            new FileError(
              "NotFound",
              currentPath,
              `Parent directory does not exist: "${currentPath}".`,
            ),
          );
        }
        yield* ctx.reserveLiveEntries(1, currentPath);
        const id = ctx.nextEntryId++;
        yield* ctx.sql`INSERT INTO app_vfs_entries(
            tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
          ) VALUES (${ctx.tabId}, ${ctx.volumeId}, ${id}, ${parentId}, ${name}, 1, NULL, 0, 0, ${ctx.now}, NULL)`;
        yield* ctx.insertRevision({
          entryId: id,
          action: "create",
          path: currentPath,
          fromPath: null,
          contentId: null,
          replacedId: null,
        });
        ctx.emit({
          kind: "created",
          entry: {
            id,
            parent: parentId,
            path: currentPath,
            name,
            folder: true,
            size: 0,
            version: 0,
            modified: ctx.now,
          },
        });
        parentId = id;
      }
      return parentId;
    });
  }

  copyTree(
    source: EntryRow,
    targetParent: number | null,
    targetName: string,
    srcPath: string,
    dstPath: string,
  ): Effect.Effect<VfsEntry, FileError> {
    const ctx = this;
    return Effect.gen(function* () {
      yield* ctx.reserveLiveEntries(1, dstPath);
      const id = ctx.nextEntryId++;
      const version = source.folder === 1 ? 0 : 1;
      yield* ctx.sql`INSERT INTO app_vfs_entries(
          tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
        ) VALUES (
          ${ctx.tabId}, ${ctx.volumeId}, ${id}, ${targetParent}, ${targetName}, ${source.folder},
          ${source.content_id}, ${source.size}, ${version}, ${ctx.now}, NULL
        )`;
      yield* ctx.insertRevision({
        entryId: id,
        action: "copy",
        path: dstPath,
        fromPath: srcPath,
        contentId: source.content_id,
        replacedId: null,
      });
      const created: VfsEntry = {
        id,
        parent: targetParent,
        path: dstPath,
        name: targetName,
        folder: source.folder === 1,
        size: source.size,
        version,
        modified: ctx.now,
      };
      ctx.emit({ kind: "created", entry: created });
      if (source.folder === 1) {
        const children = yield* ctx.listLiveChildren(source.id);
        for (const child of children) {
          yield* ctx.copyTree(
            child,
            id,
            child.name,
            `${srcPath}/${child.name}`,
            `${dstPath}/${child.name}`,
          );
        }
      }
      return created;
    }) as Effect.Effect<VfsEntry, FileError>;
  }

  pruneDeletes() {
    const ctx = this;
    if (!ctx.isLive) return Effect.void;
    return Effect.gen(function* () {
      const deleteRows = yield* ctx.sql<{ deleted: number }>`
        SELECT DISTINCT deleted FROM app_vfs_entries
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND deleted IS NOT NULL
        ORDER BY deleted DESC`;
      const expired = deleteRows.slice(ctx.limits.keepRecentDeletes).map((r) => r.deleted);
      if (expired.length === 0) return;

      const expiredJson = JSON.stringify(expired);
      const expiredEntries = yield* ctx.sql<{ id: number }>`
        SELECT id FROM app_vfs_entries
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId}
          AND deleted IN (SELECT value FROM json_each(${expiredJson}))`;
      const expiredEntryIds = expiredEntries.map((r) => r.id);

      yield* ctx.sql`DELETE FROM app_vfs_entries
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId}
          AND deleted IN (SELECT value FROM json_each(${expiredJson}))`;

      if (expiredEntryIds.length > 0) {
        const expiredIdsJson = JSON.stringify(expiredEntryIds);
        yield* ctx.sql`UPDATE app_vfs_revisions
          SET content_id = NULL, replaced_id = NULL
          WHERE tab_id = ${ctx.tabId} AND entry_id IN (SELECT value FROM json_each(${expiredIdsJson}))`;
      }

      yield* gcUnreferencedContentsInTx(ctx.sql, ctx.tabId);
    });
  }
}

function applyMkdir(ctx: ApplyContext, op: Extract<VfsOp, { op: "mkdir" }>) {
  return Effect.gen(function* () {
    const segments = yield* tryParsePath(op.path);
    if (segments.length === 0) {
      if (op.parents) return rootVfsEntry();
      return yield* Effect.fail(
        new FileError("AlreadyExists", "/", "Root directory already exists."),
      );
    }
    const parentId = yield* ctx.ensureFolderPath(segments.slice(0, -1), Boolean(op.parents));
    const name = segments.at(-1)!;
    const targetPath = formatPath(segments);
    const [existing] = yield* ctx.findLiveChild(parentId, name);
    if (existing) {
      if (op.parents && existing.folder === 1) return rowToEntry(existing, targetPath);
      return yield* Effect.fail(
        new FileError("AlreadyExists", targetPath, `Path already exists: "${targetPath}".`),
      );
    }
    yield* ctx.reserveLiveEntries(1, targetPath);
    const id = ctx.nextEntryId++;
    yield* ctx.sql`INSERT INTO app_vfs_entries(
        tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
      ) VALUES (${ctx.tabId}, ${ctx.volumeId}, ${id}, ${parentId}, ${name}, 1, NULL, 0, 0, ${ctx.now}, NULL)`;
    yield* ctx.insertRevision({
      entryId: id,
      action: "create",
      path: targetPath,
      fromPath: null,
      contentId: null,
      replacedId: null,
    });
    const created: VfsEntry = {
      id,
      parent: parentId,
      path: targetPath,
      name,
      folder: true,
      size: 0,
      version: 0,
      modified: ctx.now,
    };
    ctx.emit({ kind: "created", entry: created });
    return created;
  });
}

function overwriteExistingFile(
  ctx: ApplyContext,
  existing: EntryRow,
  targetPath: string,
  bytes: Uint8Array,
  ifVersion: number | null | undefined,
) {
  return Effect.gen(function* () {
    if (existing.folder === 1) {
      return yield* Effect.fail(
        new FileError("IsADirectory", targetPath, `Cannot write to directory: "${targetPath}".`),
      );
    }
    if (ifVersion === null) {
      return yield* Effect.fail(
        new FileError("VersionConflict", targetPath, `File already exists at "${targetPath}".`),
      );
    }
    if (typeof ifVersion === "number" && existing.version !== ifVersion) {
      return yield* Effect.fail(
        new FileError(
          "VersionConflict",
          targetPath,
          `Version conflict for "${targetPath}": expected ${ifVersion}, found ${existing.version}.`,
        ),
      );
    }
    const contentId = yield* ctx.storeContent(bytes, targetPath, existing.content_id);
    const nextVersion = existing.version + 1;
    yield* ctx.sql`UPDATE app_vfs_entries
      SET content_id = ${contentId}, size = ${bytes.byteLength}, version = ${nextVersion}, modified = ${ctx.now}
      WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${existing.id}`;
    yield* ctx.clearEntryRevisionContentLinks(existing.id);
    yield* ctx.insertRevision({
      entryId: existing.id,
      action: "write",
      path: targetPath,
      fromPath: null,
      contentId,
      replacedId: existing.content_id,
    });
    yield* gcUnreferencedContentsInTx(ctx.sql, ctx.tabId);
    const updated: VfsEntry = {
      id: existing.id,
      parent: existing.parent,
      path: targetPath,
      name: existing.name,
      folder: false,
      size: bytes.byteLength,
      version: nextVersion,
      modified: ctx.now,
    };
    ctx.emit({ kind: "written", entry: updated });
    return updated;
  });
}

function applyWrite(ctx: ApplyContext, op: Extract<VfsOp, { op: "write" }>) {
  return Effect.gen(function* () {
    const bytes =
      op.bytes instanceof Uint8Array ? op.bytes : new Uint8Array(op.bytes as ArrayBuffer);
    if (typeof op.ref === "object" && op.ref !== null && "id" in op.ref) {
      const { row: existing, path: targetPath } = yield* resolveLiveRowInTx(
        ctx.sql,
        ctx.tabId,
        ctx.volumeId,
        op.ref,
      );
      if (!existing) {
        return yield* Effect.fail(
          new FileError("IsADirectory", targetPath, `Cannot write to directory: "${targetPath}".`),
        );
      }
      return yield* overwriteExistingFile(ctx, existing, targetPath, bytes, op.ifVersion);
    }

    const rawPath = typeof op.ref === "string" ? op.ref : op.ref.path;
    const segments = yield* tryParsePath(rawPath);
    if (segments.length === 0) {
      return yield* Effect.fail(
        new FileError("IsADirectory", "/", "Cannot write to root directory."),
      );
    }
    const targetPath = formatPath(segments);
    const parentId = yield* ctx.ensureFolderPath(segments.slice(0, -1), Boolean(op.parents));
    const name = segments.at(-1)!;
    const [existing] = yield* ctx.findLiveChild(parentId, name);
    if (existing) {
      return yield* overwriteExistingFile(ctx, existing, targetPath, bytes, op.ifVersion);
    }

    if (typeof op.ifVersion === "number") {
      return yield* Effect.fail(
        new FileError(
          "VersionConflict",
          targetPath,
          `Version conflict for "${targetPath}": expected ${op.ifVersion}, but file does not exist.`,
        ),
      );
    }
    yield* ctx.reserveLiveEntries(1, targetPath);
    const contentId = yield* ctx.storeContent(bytes, targetPath);
    const id = ctx.nextEntryId++;
    yield* ctx.sql`INSERT INTO app_vfs_entries(
        tab_id, volume_id, id, parent, name, folder, content_id, size, version, modified, deleted
      ) VALUES (${ctx.tabId}, ${ctx.volumeId}, ${id}, ${parentId}, ${name}, 0, ${contentId}, ${bytes.byteLength}, 1, ${ctx.now}, NULL)`;
    yield* ctx.insertRevision({
      entryId: id,
      action: "create",
      path: targetPath,
      fromPath: null,
      contentId,
      replacedId: null,
    });
    const created: VfsEntry = {
      id,
      parent: parentId,
      path: targetPath,
      name,
      folder: false,
      size: bytes.byteLength,
      version: 1,
      modified: ctx.now,
    };
    ctx.emit({ kind: "created", entry: created });
    return created;
  });
}

function applyRename(ctx: ApplyContext, op: Extract<VfsOp, { op: "rename" }>) {
  return Effect.gen(function* () {
    const { row: entry, path: fromPath } = yield* resolveLiveRowInTx(
      ctx.sql,
      ctx.tabId,
      ctx.volumeId,
      op.ref,
    );
    if (!entry) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Cannot rename root directory."),
      );
    }
    const nextName = yield* tryValidateSegment(op.name);
    if (entry.name === nextName) return rowToEntry(entry, fromPath);
    const [clash] = yield* ctx.findLiveChild(entry.parent, nextName);
    const toPath = formatPath([...parsePath(fromPath).slice(0, -1), nextName]);
    if (clash) {
      return yield* Effect.fail(
        new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`),
      );
    }
    yield* ctx.sql`UPDATE app_vfs_entries
      SET name = ${nextName}, modified = ${ctx.now}
      WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${entry.id}`;
    yield* ctx.insertRevision({
      entryId: entry.id,
      action: "rename",
      path: toPath,
      fromPath,
      contentId: entry.content_id,
      replacedId: null,
    });
    const updated: VfsEntry = {
      ...rowToEntry(entry, toPath),
      name: nextName,
      modified: ctx.now,
    };
    ctx.emit({ kind: "moved", entry: updated, fromPath });
    return updated;
  });
}

function validateOverwrite(
  existing: EntryRow,
  sourceFolder: boolean,
  overwrite: boolean | undefined,
  fromPath: string,
  toPath: string,
) {
  if (!overwrite) {
    return Effect.fail(new FileError("AlreadyExists", toPath, `Path already exists: "${toPath}".`));
  }
  if (existing.folder === 1) {
    return Effect.fail(
      new FileError("IsADirectory", toPath, `Cannot overwrite directory: "${toPath}".`),
    );
  }
  if (sourceFolder) {
    return Effect.fail(
      new FileError(
        "NotADirectory",
        toPath,
        `Cannot overwrite file "${toPath}" with directory "${fromPath}".`,
      ),
    );
  }
  return Effect.void;
}

function applyMove(ctx: ApplyContext, op: Extract<VfsOp, { op: "move" }>) {
  return Effect.gen(function* () {
    const { row: entry, path: fromPath } = yield* resolveLiveRowInTx(
      ctx.sql,
      ctx.tabId,
      ctx.volumeId,
      op.ref,
    );
    if (!entry) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Cannot move root directory."),
      );
    }
    const toSegments = yield* tryParsePath(op.to);
    if (toSegments.length === 0) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Cannot move onto root directory."),
      );
    }
    const toPath = formatPath(toSegments);
    if (fromPath === toPath) return rowToEntry(entry, fromPath);
    if (entry.folder === 1 && toPath.startsWith(`${fromPath}/`)) {
      return yield* Effect.fail(
        new FileError(
          "InvalidOperation",
          toPath,
          `Cannot move folder "${fromPath}" into itself ("${toPath}").`,
        ),
      );
    }
    const destParent = yield* ctx.ensureFolderPath(toSegments.slice(0, -1), Boolean(op.parents));
    const destName = toSegments.at(-1)!;
    const [existing] = yield* ctx.findLiveChild(destParent, destName);
    if (existing) {
      yield* validateOverwrite(existing, entry.folder === 1, op.overwrite, fromPath, toPath);
      yield* ctx.sql`DELETE FROM app_vfs_entries
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${existing.id}`;
      ctx.liveEntryCount -= 1;
      yield* ctx.clearEntryRevisionContentLinks(existing.id);
      ctx.emit({ kind: "deleted", id: existing.id, path: toPath, folder: false });
      yield* ctx.sql`UPDATE app_vfs_entries
        SET parent = ${destParent}, name = ${destName}, modified = ${ctx.now}
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${entry.id}`;
      yield* ctx.insertRevision({
        entryId: entry.id,
        action: "replace",
        path: toPath,
        fromPath,
        contentId: entry.content_id,
        replacedId: existing.content_id,
      });
      yield* gcUnreferencedContentsInTx(ctx.sql, ctx.tabId);
    } else {
      yield* ctx.sql`UPDATE app_vfs_entries
        SET parent = ${destParent}, name = ${destName}, modified = ${ctx.now}
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${entry.id}`;
      yield* ctx.insertRevision({
        entryId: entry.id,
        action: "move",
        path: toPath,
        fromPath,
        contentId: entry.content_id,
        replacedId: null,
      });
    }
    const updated: VfsEntry = {
      ...rowToEntry(entry, toPath),
      parent: destParent,
      name: destName,
      modified: ctx.now,
    };
    ctx.emit({ kind: "moved", entry: updated, fromPath });
    return updated;
  });
}

function applyCopy(ctx: ApplyContext, op: Extract<VfsOp, { op: "copy" }>) {
  return Effect.gen(function* () {
    const { row: source, path: fromPath } = yield* resolveLiveRowInTx(
      ctx.sql,
      ctx.tabId,
      ctx.volumeId,
      op.ref,
    );
    if (!source) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Cannot copy root directory."),
      );
    }
    const toSegments = yield* tryParsePath(op.to);
    if (toSegments.length === 0) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Cannot copy onto root directory."),
      );
    }
    const toPath = formatPath(toSegments);
    if (source.folder === 1 && (toPath === fromPath || toPath.startsWith(`${fromPath}/`))) {
      return yield* Effect.fail(
        new FileError(
          "InvalidOperation",
          toPath,
          `Cannot copy folder "${fromPath}" into itself ("${toPath}").`,
        ),
      );
    }
    const destParent = yield* ctx.ensureFolderPath(toSegments.slice(0, -1), Boolean(op.parents));
    const destName = toSegments.at(-1)!;
    const [existing] = yield* ctx.findLiveChild(destParent, destName);
    if (existing) {
      yield* validateOverwrite(existing, source.folder === 1, op.overwrite, fromPath, toPath);
      const nextVersion = existing.version + 1;
      yield* ctx.sql`UPDATE app_vfs_entries
        SET content_id = ${source.content_id}, size = ${source.size}, version = ${nextVersion}, modified = ${ctx.now}
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${existing.id}`;
      yield* ctx.clearEntryRevisionContentLinks(existing.id);
      yield* ctx.insertRevision({
        entryId: existing.id,
        action: "replace",
        path: toPath,
        fromPath,
        contentId: source.content_id,
        replacedId: existing.content_id,
      });
      yield* gcUnreferencedContentsInTx(ctx.sql, ctx.tabId);
      const updated: VfsEntry = {
        ...rowToEntry(existing, toPath),
        size: source.size,
        version: nextVersion,
        modified: ctx.now,
      };
      ctx.emit({ kind: "written", entry: updated });
      return updated;
    }
    return yield* ctx.copyTree(source, destParent, destName, fromPath, toPath);
  });
}

function applyRemove(ctx: ApplyContext, op: Extract<VfsOp, { op: "remove" }>) {
  return Effect.gen(function* () {
    const { row: target, path: targetPath } = yield* resolveLiveRowInTx(
      ctx.sql,
      ctx.tabId,
      ctx.volumeId,
      op.ref,
    );
    if (!target) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Cannot remove root directory."),
      );
    }
    if (op.ifVersion !== undefined && target.version !== op.ifVersion) {
      return yield* Effect.fail(
        new FileError(
          "VersionConflict",
          targetPath,
          `Version conflict for "${targetPath}": expected ${op.ifVersion}, found ${target.version}.`,
        ),
      );
    }
    const descendants: { row: EntryRow; path: string }[] = [];
    if (target.folder === 1) {
      const allLive = yield* ctx.sql<EntryRow>`
        SELECT id, parent, name, folder, content_id, size, version, modified, deleted
        FROM app_vfs_entries
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND deleted IS NULL`;
      collectDescendantsBottomUp(allLive, target.id, targetPath, descendants);
      if (descendants.length > 0 && !op.recursive) {
        return yield* Effect.fail(
          new FileError(
            "DirectoryNotEmpty",
            targetPath,
            `Directory is not empty: "${targetPath}". Pass recursive: true to remove it.`,
          ),
        );
      }
    }

    const idsToMark = [...descendants.map((d) => d.row.id), target.id];
    const idsToMarkJson = JSON.stringify(idsToMark);
    if (ctx.isLive) {
      const delRevId = yield* ctx.insertRevision({
        entryId: target.id,
        action: "delete",
        path: targetPath,
        fromPath: null,
        contentId: target.content_id,
        replacedId: null,
      });
      yield* ctx.sql`UPDATE app_vfs_entries
        SET deleted = ${delRevId}
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId}
          AND id IN (SELECT value FROM json_each(${idsToMarkJson}))`;
    } else {
      // Non-live volumes delete directly without revision rows or soft-delete clutter.
      yield* ctx.sql`DELETE FROM app_vfs_entries
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId}
          AND id IN (SELECT value FROM json_each(${idsToMarkJson}))`;
      yield* gcUnreferencedContentsInTx(ctx.sql, ctx.tabId);
    }
    ctx.liveEntryCount -= idsToMark.length;
    for (const item of descendants) {
      ctx.emit({
        kind: "deleted",
        id: item.row.id,
        path: item.path,
        folder: item.row.folder === 1,
      });
    }
    ctx.emit({
      kind: "deleted",
      id: target.id,
      path: targetPath,
      folder: target.folder === 1,
    });
    if (ctx.isLive) {
      yield* ctx.pruneDeletes();
      ctx.deletesChanged = true;
    }
    return null;
  });
}

function applyRestore(ctx: ApplyContext, op: Extract<VfsOp, { op: "restore" }>) {
  return Effect.gen(function* () {
    if (!ctx.isLive) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Restore is only available for live app files."),
      );
    }
    if (ctx.author !== "person") {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Only a person can restore deleted files."),
      );
    }
    const [target] = yield* ctx.sql<EntryRow>`
      SELECT id, parent, name, folder, content_id, size, version, modified, deleted
      FROM app_vfs_entries
      WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${op.id} AND deleted IS NOT NULL`;
    if (!target || target.deleted === null) {
      return yield* Effect.fail(
        new FileError("NotFound", `#${op.id}`, `Deleted entry #${op.id} was not found.`),
      );
    }
    const delRevId = target.deleted;
    let parentPathStr = "/";
    if (target.parent !== null) {
      const [parentRow] = yield* ctx.sql<EntryRow>`
        SELECT id, parent, name, folder, content_id, size, version, modified, deleted
        FROM app_vfs_entries
        WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND id = ${target.parent} AND deleted IS NULL`;
      if (!parentRow) {
        return yield* Effect.fail(
          new FileError(
            "NotFound",
            target.name,
            `Cannot restore "${target.name}" because its parent directory no longer exists.`,
          ),
        );
      }
      if (parentRow.folder !== 1) {
        return yield* Effect.fail(
          new FileError(
            "NotADirectory",
            target.name,
            `Cannot restore "${target.name}" into a non-directory parent.`,
          ),
        );
      }
      parentPathStr = yield* pathForRow(ctx.sql, ctx.tabId, ctx.volumeId, parentRow);
    }
    const restoredPath =
      parentPathStr === "/" ? `/${target.name}` : `${parentPathStr}/${target.name}`;
    const [clash] = yield* ctx.findLiveChild(target.parent, target.name);
    if (clash) {
      return yield* Effect.fail(
        new FileError(
          "AlreadyExists",
          restoredPath,
          `Cannot restore "${restoredPath}" because an entry already exists there.`,
        ),
      );
    }
    const groupRows = yield* ctx.sql<EntryRow>`
      SELECT id, parent, name, folder, content_id, size, version, modified, deleted
      FROM app_vfs_entries
      WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND deleted = ${delRevId}`;
    yield* ctx.reserveLiveEntries(groupRows.length, restoredPath);
    yield* ctx.sql`UPDATE app_vfs_entries
      SET deleted = NULL, modified = ${ctx.now}
      WHERE tab_id = ${ctx.tabId} AND volume_id = ${ctx.volumeId} AND deleted = ${delRevId}`;
    yield* ctx.insertRevision({
      entryId: target.id,
      action: "restore",
      path: restoredPath,
      fromPath: null,
      contentId: target.content_id,
      replacedId: null,
    });
    const updatedGroup = groupRows.map((row) => ({ ...row, modified: ctx.now }));
    const rootRestored = rowToEntry({ ...target, modified: ctx.now }, restoredPath);
    ctx.emit({ kind: "created", entry: rootRestored });
    if (target.folder === 1) {
      for (const child of walkFromRows(updatedGroup, target.id, restoredPath)) {
        ctx.emit({ kind: "created", entry: child });
      }
    }
    ctx.deletesChanged = true;
    return rootRestored;
  });
}

function executeOp(ctx: ApplyContext, op: VfsOp) {
  switch (op.op) {
    case "mkdir":
      return applyMkdir(ctx, op);
    case "write":
      return applyWrite(ctx, op);
    case "rename":
      return applyRename(ctx, op);
    case "move":
      return applyMove(ctx, op);
    case "copy":
      return applyCopy(ctx, op);
    case "remove":
      return applyRemove(ctx, op);
    case "restore":
      return applyRestore(ctx, op);
  }
}

export function runApplyTx(
  sql: Sql,
  {
    tabId,
    volumeId = LIVE_VOLUME_ID,
    ops,
    author,
    limits,
    now,
  }: {
    tabId: string;
    volumeId?: string;
    ops: readonly VfsOp[];
    author: VfsAuthor;
    limits: VfsLimits;
    now: number;
  },
) {
  return Effect.gen(function* () {
    if (isReadOnlyVolume(volumeId)) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "Checkpoint volumes are read-only."),
      );
    }

    const [tabRow] = yield* sql<{ id: string }>`
      SELECT id FROM live_tabs WHERE id = ${tabId} AND trashed_at IS NULL`;
    if (!tabRow) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", "This app tab is no longer open."),
      );
    }

    yield* sql`INSERT INTO app_vfs_state(tab_id) VALUES (${tabId}) ON CONFLICT(tab_id) DO NOTHING`;
    const [stateRow] = yield* sql<StateRow>`
      SELECT next_content_id, next_revision_id
      FROM app_vfs_state
      WHERE tab_id = ${tabId}`;

    if (volumeId === LIVE_VOLUME_ID) {
      yield* sql`INSERT INTO app_vfs_volumes(tab_id, volume_id, created_at, updated_at)
        VALUES (${tabId}, ${LIVE_VOLUME_ID}, ${now}, ${now})
        ON CONFLICT(tab_id, volume_id) DO NOTHING`;
    }
    const [volumeRow] = yield* sql<Pick<VolumeRow, "next_entry_id" | "seq">>`
      SELECT next_entry_id, seq
      FROM app_vfs_volumes
      WHERE tab_id = ${tabId} AND volume_id = ${volumeId}`;
    if (!volumeRow) {
      return yield* Effect.fail(
        new FileError("InvalidOperation", "/", `VFS volume "${volumeId}" is no longer active.`),
      );
    }

    const [liveCountRow] = yield* sql<{ n: number }>`
      SELECT count(*) AS n
      FROM app_vfs_entries
      WHERE tab_id = ${tabId} AND volume_id = ${volumeId} AND deleted IS NULL`;

    const ctx = new ApplyContext(
      sql,
      tabId,
      volumeId,
      author,
      limits,
      now,
      stateRow,
      volumeRow,
      Number(liveCountRow.n),
    );
    const results: (VfsEntry | null)[] = [];
    for (const op of ops) {
      results.push(yield* executeOp(ctx, op));
    }

    yield* sql`UPDATE app_vfs_state
      SET next_content_id = ${ctx.nextContentId},
          next_revision_id = ${ctx.nextRevisionId}
      WHERE tab_id = ${tabId}`;
    yield* sql`UPDATE app_vfs_volumes
      SET next_entry_id = ${ctx.nextEntryId},
          seq = ${ctx.seq},
          updated_at = ${now}
      WHERE tab_id = ${tabId} AND volume_id = ${volumeId}`;

    return {
      seq: ctx.seq,
      results,
      changes: ctx.changes,
      deletesChanged: ctx.deletesChanged,
    };
  });
}
