import { expect, test } from "vite-plus/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ElectronApplication, Page } from "@playwright/test";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { AppVfsStore } from "../apps/desktop/src/library/app-vfs-store.ts";
import {
  CHUNK_BYTES,
  FileError,
  MAX_VFS_BATCH_BYTES,
  formatPath,
  normalizePath,
  parsePath,
  validateSegment,
} from "../apps/desktop/src/capabilities/vfs/paths.ts";
import { MemoryVfs } from "../apps/desktop/src/capabilities/vfs/memory.ts";
import {
  createVfsClient,
  reconstructVfsError,
} from "../apps/desktop/src/capabilities/vfs/client.ts";
import { dispatchVfsMethod } from "../apps/desktop/src/capabilities/vfs/dispatch.ts";
import {
  buildAppVfsAgentTools,
  compileGlobMatcher,
} from "../apps/desktop/src/capabilities/vfs/agent-tools.ts";
import type { VfsChangeEvent } from "../apps/desktop/src/capabilities/vfs/types.ts";
import { codexSchema } from "../apps/desktop/src/card-chat/codex.ts";
import { desktopFixture } from "./desktop-fixture.ts";
import { pane } from "./canvas-fixture.ts";
import { chatTurn, scriptChat, showing, type ChatStep } from "./canvas-prototype-fixture.ts";

const GROUP_ID = "00000000-0000-4000-8000-000000000001";
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function queryDb<T>(settingsDir: string, sql: string, ...params: unknown[]): T[] {
  const db = new DatabaseSync(join(settingsDir, "artifacts/scope.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all(...(params as never[])) as T[];
  } finally {
    db.close();
  }
}

test("VFS paths.ts validates Unix paths, normalizes backslashes, and refuses invalid paths", () => {
  expect(parsePath("")).toEqual([]);
  expect(parsePath("/")).toEqual([]);
  expect(parsePath("\\")).toEqual([]);
  expect(formatPath(parsePath(""))).toBe("/");
  expect(normalizePath("a/b")).toBe("/a/b");
  expect(normalizePath("/a/b/")).toBe("/a/b");
  expect(normalizePath("a\\b\\notes.md")).toBe("/a/b/notes.md");

  // Windows drive / disk paths refused with virtual path suggestion.
  for (const [raw, suggested] of [
    ["C:\\Users\\alice\\notes.md", "/notes.md"],
    ["D:/work/report.txt", "/report.txt"],
    ["C:", "/notes.md"],
  ] as const) {
    try {
      parsePath(raw);
      expect.unreachable(`Expected InvalidPath for ${raw}`);
    } catch (error) {
      expect(error).toBeInstanceOf(FileError);
      const fe = error as FileError;
      expect(fe.reason).toBe("InvalidPath");
      expect(fe.path).toBe(raw);
      expect(fe.detail).toContain(suggested);
    }
  }

  // Doubled slashes, dot segments, control chars, >255 UTF-8 bytes.
  const invalidPaths = [
    "//",
    "/a//b",
    "/a/b//",
    ".",
    "..",
    "/a/./b",
    "/a/../b",
    "/bad\u0000name",
    "/bad\nname",
    "/bad\u001fname",
    "/bad\u007fname",
    `/${"a".repeat(256)}`,
    `/${"€".repeat(86)}`, // 86 * 3 = 258 UTF-8 bytes
  ];
  for (const bad of invalidPaths) {
    expect(() => parsePath(bad), `Expected failure for ${JSON.stringify(bad)}`).toThrow(FileError);
    try {
      parsePath(bad);
    } catch (error) {
      expect((error as FileError).reason).toBe("InvalidPath");
    }
  }

  // Segment validation refuses embedded slashes and accepts 255-byte UTF-8 segments.
  expect(validateSegment("a".repeat(255))).toBe("a".repeat(255));
  expect(validateSegment("€".repeat(85))).toBe("€".repeat(85)); // 255 bytes
  expect(() => validateSegment("a/b")).toThrow(FileError);
  expect(() => validateSegment("a\\b")).toThrow(FileError);
  expect(() => validateSegment(".")).toThrow(FileError);
  expect(() => validateSegment("..")).toThrow(FileError);
});

test("SQLite VFS supports chunking, readRange, atomic rollback, ifVersion, copy sharing, replace, restore, pruning, and caps", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-vfs-unit-"));
  const store = await ArtifactStore.open(dir);
  try {
    const tab = await store.createAppTab({ groupId: GROUP_ID, title: "VFS Unit App" });
    const vfs = store.appVfs;
    const events: VfsChangeEvent[] = [];
    let deleteNotifications = 0;
    const stopWatch = vfs.watch(tab.id, (event) => events.push(event));
    const stopDelWatch = vfs.watchDeleted(tab.id, () => {
      deleteNotifications += 1;
    });

    // 1. Multi-chunk file (> 2 MiB -> 3 chunks) + readRange across chunk boundary.
    const bigSize = CHUNK_BYTES * 2 + 512;
    const bigBytes = new Uint8Array(bigSize);
    for (let i = 0; i < bigSize; i++) bigBytes[i] = i % 251;
    const bigApplied = await vfs.apply(
      tab.id,
      [{ op: "write", ref: "/media/blob.bin", bytes: bigBytes, parents: true }],
      "app",
    );
    const bigEntry = bigApplied.results[0]!;
    expect(bigEntry.size).toBe(bigSize);
    expect(bigEntry.version).toBe(1);

    const dbCheck = new DatabaseSync(store.filename, { readOnly: true });
    try {
      const chunkCount = dbCheck
        .prepare("SELECT count(*) AS n FROM app_vfs_chunks WHERE tab_id = ?")
        .get(tab.id) as { n: number };
      expect(chunkCount.n).toBe(3);
    } finally {
      dbCheck.close();
    }

    const sliceStart = CHUNK_BYTES - 100;
    const sliceLen = 250;
    const range = await vfs.readRange(tab.id, "/media/blob.bin", sliceStart, sliceLen);
    expect(range.totalSize).toBe(bigSize);
    expect(range.bytes).toEqual(bigBytes.slice(sliceStart, sliceStart + sliceLen));

    const fullRead = await vfs.read(tab.id, "/media/blob.bin");
    expect(fullRead.bytes).toEqual(bigBytes);
    await expect(vfs.read(tab.id, "/media/blob.bin", 1024)).rejects.toMatchObject({
      reason: "FileTooLarge",
    });

    // 2. Optimistic ifVersion + atomic multi-op rollback.
    await vfs.apply(
      tab.id,
      [
        {
          op: "write",
          ref: "/notes/a.md",
          bytes: encoder.encode("v1"),
          ifVersion: null,
          parents: true,
        },
      ],
      "person",
    );
    await expect(
      vfs.apply(
        tab.id,
        [{ op: "write", ref: "/notes/a.md", bytes: encoder.encode("dup"), ifVersion: null }],
        "app",
      ),
    ).rejects.toMatchObject({ reason: "VersionConflict" });

    const seqBeforeRollback = (await vfs.snapshot(tab.id)).seq;
    const eventsBeforeRollback = events.length;
    await expect(
      vfs.apply(
        tab.id,
        [
          { op: "mkdir", path: "/atomic-dir", parents: false },
          { op: "write", ref: "/atomic-dir/x.txt", bytes: encoder.encode("hello") },
          { op: "write", ref: "/notes/a.md", bytes: encoder.encode("stale"), ifVersion: 99 },
        ],
        "app",
      ),
    ).rejects.toMatchObject({ reason: "VersionConflict" });
    expect((await vfs.snapshot(tab.id)).seq).toBe(seqBeforeRollback);
    expect(events.length).toBe(eventsBeforeRollback);
    await expect(vfs.stat(tab.id, "/atomic-dir")).rejects.toMatchObject({ reason: "NotFound" });

    // Succeeds with matching ifVersion: 1 and updates to version 2.
    await vfs.apply(
      tab.id,
      [{ op: "write", ref: "/notes/a.md", bytes: encoder.encode("v2"), ifVersion: 1 }],
      "agent:claude",
    );
    const aHistory = await vfs.history(tab.id, "/notes/a.md");
    expect(aHistory.map((r) => [r.action, r.author])).toEqual([
      ["create", "person"],
      ["write", "agent:claude"],
    ]);

    // 3. Copy shares immutable content_id without duplicating chunks.
    await vfs.apply(
      tab.id,
      [{ op: "copy", ref: "/media/blob.bin", to: "/media/blob-copy.bin" }],
      "app",
    );
    const dbShare = new DatabaseSync(store.filename, { readOnly: true });
    try {
      const contentIds = dbShare
        .prepare(
          "SELECT name, content_id FROM app_vfs_entries WHERE tab_id = ? AND name IN ('blob.bin', 'blob-copy.bin') ORDER BY name",
        )
        .all(tab.id) as { name: string; content_id: number }[];
      expect(contentIds).toHaveLength(2);
      expect(contentIds[0]!.content_id).toBe(contentIds[1]!.content_id);
      const totalContents = dbShare
        .prepare("SELECT count(*) AS n FROM app_vfs_contents WHERE tab_id = ? AND size = ?")
        .get(tab.id, bigSize) as { n: number };
      expect(totalContents.n).toBe(1);
    } finally {
      dbShare.close();
    }

    // 4. MoveTo overwrite records a `replace` revision (NOT `delete`) and does not add to recentDeletes.
    await vfs.apply(
      tab.id,
      [
        { op: "write", ref: "/src.txt", bytes: encoder.encode("from-src") },
        { op: "write", ref: "/dst.txt", bytes: encoder.encode("old-dst") },
      ],
      "app",
    );
    await expect(
      vfs.apply(tab.id, [{ op: "move", ref: "/src.txt", to: "/dst.txt", overwrite: false }], "app"),
    ).rejects.toMatchObject({ reason: "AlreadyExists" });

    const movedRes = await vfs.apply(
      tab.id,
      [{ op: "move", ref: "/src.txt", to: "/dst.txt", overwrite: true }],
      "app",
    );
    expect(decoder.decode((await vfs.read(tab.id, "/dst.txt")).bytes)).toBe("from-src");
    expect(await vfs.recentDeletes(tab.id)).toEqual([]);
    const dstHistory = await vfs.history(tab.id, { id: movedRes.results[0]!.id });
    expect(dstHistory.at(-1)?.action).toBe("replace");
    expect(dstHistory.at(-1)?.fromPath).toBe("/src.txt");
    expect(dstHistory.at(-1)?.replacedId).not.toBeNull();

    // 5. Remove + Restore (person-only) + DirectoryNotEmpty guard.
    await vfs.apply(
      tab.id,
      [{ op: "write", ref: "/folder/sub/item.txt", bytes: encoder.encode("keep"), parents: true }],
      "person",
    );
    const folderEntry = await vfs.stat(tab.id, "/folder");
    await expect(
      vfs.apply(tab.id, [{ op: "remove", ref: "/folder", recursive: false }], "person"),
    ).rejects.toMatchObject({ reason: "DirectoryNotEmpty" });
    await vfs.apply(tab.id, [{ op: "remove", ref: "/folder", recursive: true }], "person");
    expect(deleteNotifications).toBeGreaterThan(0);

    // App and agent cannot restore; person can.
    await expect(
      vfs.apply(tab.id, [{ op: "restore", id: folderEntry.id }], "app"),
    ).rejects.toMatchObject({ reason: "InvalidOperation" });
    await expect(
      vfs.apply(tab.id, [{ op: "restore", id: folderEntry.id }], "agent:claude"),
    ).rejects.toMatchObject({ reason: "InvalidOperation" });

    // Restore refuses if name is already taken.
    await vfs.apply(tab.id, [{ op: "mkdir", path: "/folder" }], "person");
    await expect(
      vfs.apply(tab.id, [{ op: "restore", id: folderEntry.id }], "person"),
    ).rejects.toMatchObject({ reason: "AlreadyExists" });
    await vfs.apply(tab.id, [{ op: "remove", ref: "/folder" }], "person");

    await vfs.apply(tab.id, [{ op: "restore", id: folderEntry.id }], "person");
    expect(decoder.decode((await vfs.read(tab.id, "/folder/sub/item.txt")).bytes)).toBe("keep");
    const restoredHist = await vfs.history(tab.id, "/folder");
    expect(restoredHist.at(-1)?.action).toBe("restore");

    // 6. Last-10 keepRecent delete pruning & chunk GC (while preserving shared copy content).
    // Delete original blob.bin first (its content_id is shared with blob-copy.bin), then 11 more files.
    const originalBlob = await vfs.stat(tab.id, "/media/blob.bin");
    await vfs.apply(tab.id, [{ op: "remove", ref: "/media/blob.bin" }], "app");
    const prunedIds: number[] = [];
    for (let i = 0; i < 12; i++) {
      const created = await vfs.apply(
        tab.id,
        [
          {
            op: "write",
            ref: `/tmp/del-${i}.txt`,
            bytes: encoder.encode(`payload-${i}`),
            parents: true,
          },
        ],
        "app",
      );
      prunedIds.push(created.results[0]!.id);
      await vfs.apply(tab.id, [{ op: "remove", ref: `/tmp/del-${i}.txt` }], "app");
    }
    const recent = await vfs.recentDeletes(tab.id);
    expect(recent).toHaveLength(10);
    // Original blob.bin and del-0/del-1 were pruned, yet blob-copy.bin still reads intact!
    expect((await vfs.read(tab.id, "/media/blob-copy.bin")).bytes).toEqual(bigBytes);
    // Pruned del-0 keeps its revision rows with content_id = NULL, replaced_id = NULL, and its content is GC'd.
    const del0History = await vfs.history(tab.id, { id: prunedIds[0]! });
    expect(del0History.length).toBeGreaterThanOrEqual(2);
    expect(del0History.every((rev) => rev.contentId === null && rev.replacedId === null)).toBe(
      true,
    );
    expect(originalBlob.id).toBeGreaterThan(0);

    // 7. Watch events have strictly monotonic gap-free sequence numbers.
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.seq).toBe(events[i - 1]!.seq + 1);
    }

    stopWatch();
    stopDelWatch();

    // 8. Caps enforcement with a small custom-cap store instance on the same DB.
    const capped = new AppVfsStore(
      (store.appVfs as unknown as { database: ConstructorParameters<typeof AppVfsStore>[0] })
        .database,
      { maxFileBytes: 100, maxAppBytes: 150 },
    );
    const capTab = await store.createAppTab({ groupId: GROUP_ID, title: "Cap Tab" });
    await expect(
      capped.apply(
        capTab.id,
        [{ op: "write", ref: "/too-big.bin", bytes: new Uint8Array(101) }],
        "app",
      ),
    ).rejects.toMatchObject({ reason: "FileTooLarge" });
    await capped.apply(
      capTab.id,
      [{ op: "write", ref: "/ok1.bin", bytes: new Uint8Array(90) }],
      "app",
    );
    await expect(
      capped.apply(capTab.id, [{ op: "write", ref: "/ok2.bin", bytes: new Uint8Array(70) }], "app"),
    ).rejects.toMatchObject({ reason: "FileTooLarge" });

    // 9. Codex JSON schema conversion succeeds for all 10 vfs_* tools.
    const vfsTools = buildAppVfsAgentTools({
      artifacts: store,
      tabId: tab.id,
      harness: "codex",
      getTurnId: () => "turn-1",
    });
    expect(vfsTools.map((t) => t.name)).toEqual([
      "vfs_list",
      "vfs_stat",
      "vfs_read",
      "vfs_write",
      "vfs_patch",
      "vfs_mkdir",
      "vfs_move",
      "vfs_delete",
      "vfs_glob",
      "vfs_grep",
    ]);
    for (const tool of vfsTools) {
      const schema = codexSchema(tool.input);
      expect(schema.type).toBe("object");
    }

    // Binary file read is refused cleanly with the file's byte size.
    await store.appCapabilities.setGrant({ tabId: tab.id, capability: "vfs", enabled: true });
    const vfsReadTool = vfsTools.find((t) => t.name === "vfs_read")!;
    const binaryReply = await vfsReadTool.call({ path: "/media/blob-copy.bin" });
    expect(binaryReply.ok).toBe(false);
    expect(binaryReply.text).toContain("binary");
    expect(binaryReply.text).toContain(String(bigSize));
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MemoryVfs preview engine matches SQLite VFS behavior including seeding and rollback", () => {
  const mem = new MemoryVfs();
  mem.seed({
    "/notes/seed.md": "# Seeded",
    "/empty-dir": { folder: true },
  });
  expect(decoder.decode(mem.read("/notes/seed.md").bytes)).toBe("# Seeded");
  expect(mem.list("/").map((e) => e.name)).toEqual(["empty-dir", "notes"]);

  const watched: VfsChangeEvent[] = [];
  const unsub = mem.watch((e) => watched.push(e));
  mem.apply([{ op: "write", ref: "/a.txt", bytes: encoder.encode("one") }], "app");
  expect(watched).toHaveLength(1);
  expect(() =>
    mem.apply(
      [
        { op: "write", ref: "/b.txt", bytes: encoder.encode("two") },
        { op: "write", ref: "/a.txt", bytes: encoder.encode("conflict"), ifVersion: 99 },
      ],
      "app",
    ),
  ).toThrow(FileError);
  expect(() => mem.stat("/b.txt")).toThrow(FileError);
  expect(watched).toHaveLength(1);
  unsub();

  // MemoryVfs enforces maxEntries cap and reclaims overwritten bytes.
  const cappedMem = new MemoryVfs({ maxFileBytes: 1024, maxAppBytes: 1500, maxEntries: 4 });
  for (let i = 0; i < 6; i++) {
    cappedMem.apply(
      [{ op: "write", ref: "/repeat.bin", bytes: new Uint8Array(1000).fill(i) }],
      "app",
    );
  }
  expect(cappedMem.read("/repeat.bin").bytes[0]).toBe(5);
  cappedMem.apply(
    [
      { op: "mkdir", path: "/dir" },
      { op: "write", ref: "/dir/a.txt", bytes: encoder.encode("a") },
      { op: "write", ref: "/dir/b.txt", bytes: encoder.encode("b") },
    ],
    "app",
  );
  expect(() => cappedMem.apply([{ op: "copy", ref: "/dir", to: "/dir-copy" }], "app")).toThrow(
    FileError,
  );
});

test("SQLite VFS reclaims bytes on overwrite-moves and repeated overwrites, enforces entry caps, and handles >1000-entry deletes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-vfs-gc-"));
  const store = await ArtifactStore.open(dir);
  try {
    const database = (
      store.appVfs as unknown as { database: ConstructorParameters<typeof AppVfsStore>[0] }
    ).database;

    const readChunkBytes = (tabId: string) => {
      const db = new DatabaseSync(store.filename, { readOnly: true });
      try {
        const row = db
          .prepare(
            "SELECT coalesce(sum(length(data)), 0) AS bytes FROM app_vfs_chunks WHERE tab_id = ?",
          )
          .get(tabId) as { bytes: number };
        return Number(row.bytes);
      } finally {
        db.close();
      }
    };

    const oneMiB = 1024 * 1024;

    // 1. Repeated move-with-overwrite never leaks content/chunk bytes or hits the cap.
    const moveTab = await store.createAppTab({ groupId: GROUP_ID, title: "Move Overwrite GC" });
    const moveStore = new AppVfsStore(database, {
      maxFileBytes: oneMiB,
      maxAppBytes: 3 * oneMiB,
    });
    const firstDst = await moveStore.apply(
      moveTab.id,
      [{ op: "write", ref: "/dst.bin", bytes: new Uint8Array(oneMiB).fill(1) }],
      "app",
    );
    const overwrittenIds: number[] = [firstDst.results[0]!.id];
    for (let i = 0; i < 8; i++) {
      const payload = new Uint8Array(oneMiB).fill(i + 2);
      const written = await moveStore.apply(
        moveTab.id,
        [{ op: "write", ref: "/src.bin", bytes: payload }],
        "app",
      );
      await moveStore.apply(
        moveTab.id,
        [{ op: "move", ref: "/src.bin", to: "/dst.bin", overwrite: true }],
        "app",
      );
      if (i < 7) overwrittenIds.push(written.results[0]!.id);
    }
    expect(await moveStore.usage(moveTab.id)).toEqual({
      liveBytes: oneMiB,
      totalBytes: oneMiB,
      fileCount: 1,
    });
    expect(readChunkBytes(moveTab.id)).toBe(oneMiB);
    // Overwritten entries keep their revision audit rows with content_id/replaced_id cleared.
    for (const oldId of overwrittenIds) {
      const revHistory = await moveStore.history(moveTab.id, { id: oldId });
      expect(revHistory.length).toBeGreaterThanOrEqual(1);
      expect(revHistory.every((rev) => rev.contentId === null && rev.replacedId === null)).toBe(
        true,
      );
    }
    // Also verify moving one persistent entry onto repeated victims does not leak victim bytes.
    for (let i = 0; i < 6; i++) {
      await moveStore.apply(
        moveTab.id,
        [{ op: "write", ref: `/victim-${i}.bin`, bytes: new Uint8Array(oneMiB).fill(50 + i) }],
        "app",
      );
      const currentPath = i === 0 ? "/dst.bin" : `/victim-${i - 1}.bin`;
      await moveStore.apply(
        moveTab.id,
        [{ op: "move", ref: currentPath, to: `/victim-${i}.bin`, overwrite: true }],
        "app",
      );
    }
    expect(await moveStore.usage(moveTab.id)).toEqual({
      liveBytes: oneMiB,
      totalBytes: oneMiB,
      fileCount: 1,
    });
    expect(readChunkBytes(moveTab.id)).toBe(oneMiB);

    // 2. Repeated overwrites of a live 1 MiB file stay bounded even under a 1.5 MiB cap.
    const writeTab = await store.createAppTab({ groupId: GROUP_ID, title: "Write Overwrite GC" });
    const writeStore = new AppVfsStore(database, {
      maxFileBytes: oneMiB,
      maxAppBytes: Math.floor(1.5 * oneMiB),
    });
    for (let i = 0; i < 10; i++) {
      await writeStore.apply(
        writeTab.id,
        [{ op: "write", ref: "/live.bin", bytes: new Uint8Array(oneMiB).fill(i) }],
        "app",
      );
    }
    expect(await writeStore.usage(writeTab.id)).toEqual({
      liveBytes: oneMiB,
      totalBytes: oneMiB,
      fileCount: 1,
    });
    expect(readChunkBytes(writeTab.id)).toBe(oneMiB);
    const liveHist = await writeStore.history(writeTab.id, "/live.bin");
    expect(liveHist).toHaveLength(10);
    expect(
      liveHist.slice(0, -1).every((rev) => rev.contentId === null && rev.replacedId === null),
    ).toBe(true);

    // Copy-with-overwrite also reclaims replaced unreferenced bytes without breaking shared copies.
    const copyTab = await store.createAppTab({ groupId: GROUP_ID, title: "Copy Overwrite GC" });
    const copyStore = new AppVfsStore(database, {
      maxFileBytes: oneMiB,
      maxAppBytes: 3 * oneMiB,
    });
    await copyStore.apply(
      copyTab.id,
      [
        { op: "write", ref: "/a.bin", bytes: new Uint8Array(oneMiB).fill(11) },
        { op: "write", ref: "/b.bin", bytes: new Uint8Array(oneMiB).fill(22) },
      ],
      "app",
    );
    await copyStore.apply(
      copyTab.id,
      [{ op: "copy", ref: "/a.bin", to: "/b.bin", overwrite: true }],
      "app",
    );
    expect(readChunkBytes(copyTab.id)).toBe(oneMiB);
    expect((await copyStore.read(copyTab.id, "/b.bin")).bytes[0]).toBe(11);

    // 3. Per-tab live entry count cap stops recursive copy explosion cleanly and rolls back.
    const capTab = await store.createAppTab({ groupId: GROUP_ID, title: "Entry Cap Tab" });
    const entryCapped = new AppVfsStore(database, { maxEntries: 6 });
    await entryCapped.apply(
      capTab.id,
      [
        { op: "mkdir", path: "/tree" },
        { op: "write", ref: "/tree/1.txt", bytes: encoder.encode("1") },
        { op: "write", ref: "/tree/2.txt", bytes: encoder.encode("2") },
        { op: "write", ref: "/tree/3.txt", bytes: encoder.encode("3") },
      ],
      "app",
    );
    // Copying /tree (4 entries) would take live entries from 4 -> 8 > 6 and must fail atomically.
    await expect(
      entryCapped.apply(capTab.id, [{ op: "copy", ref: "/tree", to: "/tree-copy" }], "app"),
    ).rejects.toMatchObject({ reason: "FileTooLarge" });
    await expect(entryCapped.stat(capTab.id, "/tree-copy")).rejects.toMatchObject({
      reason: "NotFound",
    });

    // 4. Removing and pruning a folder with >1,000 entries succeeds via json_each without bind limits.
    const bulkTab = await store.createAppTab({ groupId: GROUP_ID, title: "Bulk Folder Tab" });
    const bulkOps = [{ op: "mkdir" as const, path: "/bulk", parents: false }];
    for (let i = 0; i < 1050; i++) {
      bulkOps.push({
        op: "write" as const,
        ref: `/bulk/f-${String(i).padStart(4, "0")}.txt`,
        bytes: encoder.encode("x"),
      } as never);
    }
    await store.appVfs.apply(bulkTab.id, bulkOps, "app");
    await store.appVfs.apply(bulkTab.id, [{ op: "remove", ref: "/bulk", recursive: true }], "app");
    // Create and delete 10 more files to prune the 1,051-entry /bulk delete group.
    for (let i = 0; i < 10; i++) {
      await store.appVfs.apply(
        bulkTab.id,
        [
          { op: "write", ref: `/p-${i}.txt`, bytes: encoder.encode("p") },
          { op: "remove", ref: `/p-${i}.txt` },
        ],
        "app",
      );
    }
    expect(await store.appVfs.list(bulkTab.id, "/")).toEqual([]);
    expect(await store.appVfs.recentDeletes(bulkTab.id)).toHaveLength(10);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("VFS agent tools cap vfs_read and vfs_list output and resist glob/grep ReDoS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-vfs-tools-"));
  const store = await ArtifactStore.open(dir);
  try {
    const tab = await store.createAppTab({ groupId: GROUP_ID, title: "Agent Tools Hardening" });
    await store.appCapabilities.setGrant({ tabId: tab.id, capability: "vfs", enabled: true });
    const tools = buildAppVfsAgentTools({
      artifacts: store,
      tabId: tab.id,
      harness: "codex",
      getTurnId: () => "turn-hardening",
    });
    const byName = new Map(tools.map((t) => [t.name, t]));

    // 1. vfs_read caps single-line huge JSON to MAX_LINE_CHARS and enforces 64 KiB budget on line 1.
    const hugeJson = JSON.stringify({ data: "x".repeat(1_000_000) });
    await store.appVfs.apply(
      tab.id,
      [{ op: "write", ref: "/huge.json", bytes: encoder.encode(hugeJson) }],
      "app",
    );
    const hugeReply = await byName.get("vfs_read")!.call({ path: "/huge.json" });
    expect(hugeReply.ok).toBe(true);
    expect(hugeReply.text.length).toBeLessThanOrEqual(64 * 1024);
    expect(hugeReply.text).toContain("line truncated");
    expect(hugeReply.text).toContain("truncated)");

    // Multi-line file where lines exceed 64 KiB total still stays strictly under 64 KiB.
    const multiLine = Array.from({ length: 80 }, () => "y".repeat(2000)).join("\n");
    await store.appVfs.apply(
      tab.id,
      [{ op: "write", ref: "/wide.txt", bytes: encoder.encode(multiLine) }],
      "app",
    );
    const wideReply = await byName.get("vfs_read")!.call({ path: "/wide.txt", limit: 200 });
    expect(wideReply.ok).toBe(true);
    expect(wideReply.text.length).toBeLessThanOrEqual(64 * 1024);
    expect(wideReply.text).toContain("truncated)");

    // 2. Linear-time glob matcher handles pathological patterns in < 50ms and standard glob syntax accurately.
    const evilGlob = compileGlobMatcher("**a**a**a**a**a**a**b");
    const longPath = "a".repeat(88);
    const globStart = performance.now();
    expect(evilGlob(longPath)).toBe(false);
    const globElapsed = performance.now() - globStart;
    expect(globElapsed).toBeLessThan(50);

    expect(compileGlobMatcher("**/*.md")("notes.md")).toBe(true);
    expect(compileGlobMatcher("**/*.md")("a/b/notes.md")).toBe(true);
    expect(compileGlobMatcher("a/**/b")("a/b")).toBe(true);
    expect(compileGlobMatcher("a/**/b")("a/x/y/b")).toBe(true);
    expect(compileGlobMatcher("a/**/b")("a/xb")).toBe(false);
    expect(compileGlobMatcher("src/*.{ts,tsx}")("src/app.tsx")).toBe(true);
    expect(compileGlobMatcher("file-[0-9].txt")("file-7.txt")).toBe(true);
    expect(compileGlobMatcher("[!a]*.txt")("b.txt")).toBe(true);
    expect(compileGlobMatcher("[!a]*.txt")("a.txt")).toBe(false);

    await store.appVfs.apply(
      tab.id,
      [{ op: "write", ref: `/${longPath}`, bytes: encoder.encode("ok") }],
      "app",
    );
    const toolGlobStart = performance.now();
    const evilGlobReply = await byName.get("vfs_glob")!.call({ pattern: "**a**a**a**a**a**a**b" });
    expect(performance.now() - toolGlobStart).toBeLessThan(50);
    expect(evilGlobReply.ok).toBe(true);
    expect(JSON.parse(evilGlobReply.text)).toEqual({ matches: [], truncated: false });

    // 3. vfs_grep runs regexes off-thread with a hard timeout without blocking the main event loop.
    await store.appVfs.apply(
      tab.id,
      [
        {
          op: "write",
          ref: "/redos.txt",
          bytes: encoder.encode("aaaaaaaaaaaaaaaaaaaaaaaaaaaaab"),
        },
        {
          op: "write",
          ref: "/sample.md",
          bytes: encoder.encode("Alpha 42\nbeta literal\n"),
        },
      ],
      "app",
    );
    // Fast literal path and valid regex path both work.
    const literalRes = await byName.get("vfs_grep")!.call({
      pattern: "BETA LITERAL",
      glob: "*.md",
      caseSensitive: false,
    });
    expect(literalRes.ok).toBe(true);
    expect(JSON.parse(literalRes.text).matches).toHaveLength(1);
    const regexRes = await byName.get("vfs_grep")!.call({
      pattern: "Alpha\\s+\\d+",
      glob: "*.md",
    });
    expect(regexRes.ok).toBe(true);
    expect(JSON.parse(regexRes.text).matches).toHaveLength(1);

    // Pathological ReDoS pattern times out cleanly while main thread timers still fire on time.
    let mainTicks = 0;
    const interval = setInterval(() => {
      mainTicks += 1;
    }, 50);
    const grepStart = Date.now();
    const redosReply = await byName.get("vfs_grep")!.call({
      pattern: "(a+)+$",
      glob: "redos.txt",
    });
    clearInterval(interval);
    const grepElapsed = Date.now() - grepStart;
    expect(redosReply.ok).toBe(false);
    expect(redosReply.text).toContain("timed out");
    expect(grepElapsed).toBeLessThan(6000);
    expect(mainTicks).toBeGreaterThanOrEqual(5);

    // 4. vfs_list caps output at 500 entries with total count and truncation note.
    const listOps = [{ op: "mkdir" as const, path: "/many", parents: false }];
    for (let i = 0; i < 520; i++) {
      listOps.push({
        op: "write" as const,
        ref: `/many/item-${String(i).padStart(4, "0")}.txt`,
        bytes: encoder.encode("1"),
      } as never);
    }
    await store.appVfs.apply(tab.id, listOps, "app");
    const listReply = await byName.get("vfs_list")!.call({ path: "/many" });
    expect(listReply.ok).toBe(true);
    const parsedList = JSON.parse(listReply.text) as {
      total: number;
      truncated: boolean;
      note?: string;
      entries: unknown[];
    };
    expect(parsedList.total).toBe(520);
    expect(parsedList.truncated).toBe(true);
    expect(parsedList.entries).toHaveLength(500);
    expect(parsedList.note).toContain("500");
    expect(parsedList.note).toContain("520");

    // Sanity check batch cap constant is 32 MiB.
    expect(MAX_VFS_BATCH_BYTES).toBe(32 * 1024 * 1024);
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("SQLite schema upgrades cleanly from v22 to v23 and trashSummary counts VFS files before cascade", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scope-vfs-upgrade-"));
  let store = await ArtifactStore.open(dir);
  try {
    const appTab = await store.createAppTab({ groupId: GROUP_ID, title: "Pre-v23 App" });
    await store.appCapabilities.setGrant({
      tabId: appTab.id,
      capability: "external-links",
      enabled: false,
    });
    await store.close();

    // Downgrade DB to authentic v22 state.
    const dbPath = join(dir, "scope.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("DROP TABLE IF EXISTS app_checkpoint_entries");
      db.exec("DROP TABLE IF EXISTS app_checkpoints");
      db.exec("DROP TABLE IF EXISTS app_data_state");
      db.exec("DROP TABLE app_vfs_revisions");
      db.exec("DROP TABLE app_vfs_entries");
      db.exec("DROP TABLE IF EXISTS app_vfs_volumes");
      db.exec("DROP TABLE app_vfs_chunks");
      db.exec("DROP TABLE app_vfs_contents");
      db.exec("DROP TABLE app_vfs_state");
      db.exec("PRAGMA user_version = 22");
    } finally {
      db.close();
    }

    store = await ArtifactStore.open(dir);
    const verify = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(verify.prepare("PRAGMA user_version").get()?.user_version).toBe(26);
      expect(verify.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      const tables = verify
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map((r) => r.name);
      expect(tables).toEqual(
        expect.arrayContaining([
          "app_vfs_state",
          "app_vfs_volumes",
          "app_vfs_entries",
          "app_vfs_contents",
          "app_vfs_chunks",
          "app_vfs_revisions",
        ]),
      );
    } finally {
      verify.close();
    }

    // Existing grant preserved; vfs defaults to false.
    const grants = await store.appCapabilities.readGrants(appTab.id);
    expect(grants.grants["external-links"].enabled).toBe(false);
    expect(grants.grants.vfs.enabled).toBe(false);

    // Write 2 live files + 1 soft-deleted file + 1 folder; trashSummary counts only the 2 live files.
    await store.appVfs.apply(
      appTab.id,
      [
        { op: "write", ref: "/docs/one.md", bytes: encoder.encode("1"), parents: true },
        { op: "write", ref: "/docs/two.md", bytes: encoder.encode("2") },
        { op: "write", ref: "/docs/deleted.md", bytes: encoder.encode("3") },
        { op: "remove", ref: "/docs/deleted.md" },
      ],
      "app",
    );
    const trashedAt = Date.now();
    await store.trashTab(appTab.id, trashedAt);
    const { trashSummary: summary } = await store.retentionSnapshot();
    expect(summary).toEqual({
      tabs: 1,
      notes: 0,
      snoozes: 0,
      canvases: 0,
      cards: 0,
      apps: 1,
      vfsFiles: 2,
    });

    await store.emptyTrash([{ id: appTab.id, trashedAt }]);
    const afterCascade = new DatabaseSync(dbPath, { readOnly: true });
    try {
      expect(afterCascade.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      for (const table of [
        "app_vfs_state",
        "app_vfs_volumes",
        "app_vfs_entries",
        "app_vfs_contents",
        "app_vfs_chunks",
        "app_vfs_revisions",
      ]) {
        const row = afterCascade
          .prepare(`SELECT count(*) AS n FROM ${table} WHERE tab_id = ?`)
          .get(appTab.id) as { n: number };
        expect(row.n, `Expected 0 rows in ${table}`).toBe(0);
      }
    } finally {
      afterCascade.close();
    }
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const vfsAppHtml = `
  <h1>VFS App</h1>
  <div id="mode"></div>
  <div id="status">idle</div>
  <div id="watch-log"></div>
  <div id="blob-out"></div>
  <button id="write-btn" type="button">Write file</button>
  <button id="read-btn" type="button">Read file</button>
  <button id="conflict-btn" type="button">Test conflict</button>
  <button id="batch-cap-btn" type="button">Test batch cap</button>
  <button id="blob-btn" type="button">Make blob URL</button>
`;

const vfsAppScript = `
  import { vfs, FileError, isPreview } from "@scope/app";
  const status = (text) => {
    const el = document.getElementById("status");
    if (el) el.textContent = text;
  };

  const events = [];
  vfs.watch((event) => {
    events.push(event.change.kind + ":" + (event.change.entry?.path ?? event.change.path));
    const el = document.getElementById("watch-log");
    if (el) el.textContent = events.join(",");
  });

  if (isPreview) {
    // Exercise preview in-memory VFS seeded from data record "vfs" without touching main.
    void (async () => {
      const seed = await vfs.readText("/seed.txt");
      await vfs.writeText("/preview-only.txt", "ephemeral:" + seed);
      status("preview-ok:" + (await vfs.readText("/preview-only.txt")));
    })();
  }

  document.getElementById("write-btn")?.addEventListener("click", async () => {
    try {
      const entry = await vfs.writeText("/notes/hello.txt", "hello from app", { parents: true });
      status("write-ok:v" + entry.version);
    } catch (error) {
      status("write-err:" + (error instanceof FileError ? error.reason + ":" : "") + error.message);
    }
  });

  document.getElementById("read-btn")?.addEventListener("click", async () => {
    try {
      const text = await vfs.readText("/notes/hello.txt");
      status("read-ok:" + text);
    } catch (error) {
      status("read-err:" + (error instanceof FileError ? error.reason + ":" : "") + error.message);
    }
  });

  document.getElementById("conflict-btn")?.addEventListener("click", async () => {
    try {
      await vfs.writeText("/notes/hello.txt", "stale", { ifVersion: 999 });
      status("conflict-unexpected");
    } catch (error) {
      status("conflict-ok:" + (error instanceof FileError ? error.reason : "Error"));
    }
  });

  document.getElementById("batch-cap-btn")?.addEventListener("click", async () => {
    try {
      const chunk = new Uint8Array(12 * 1024 * 1024);
      await vfs.apply([
        { op: "write", ref: "/b1.bin", bytes: chunk },
        { op: "write", ref: "/b2.bin", bytes: chunk },
        { op: "write", ref: "/b3.bin", bytes: chunk },
      ]);
      status("batch-cap-unexpected");
    } catch (error) {
      status("batch-cap-ok:" + (error instanceof FileError ? error.reason : "Error"));
    }
  });

  document.getElementById("blob-btn")?.addEventListener("click", async () => {
    try {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="16"><rect width="24" height="16" fill="#0f0"/></svg>';
      await vfs.writeBytes("/assets/sample.svg", new TextEncoder().encode(svg), {
        parents: true,
      });
      const blob = await vfs.toBlobUrl("/assets/sample.svg", "image/svg+xml");
      const img = document.createElement("img");
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = () => reject(new Error("img failed to load blob URL"));
        img.src = blob.url;
      });
      const isBlob = blob.url.startsWith("blob:");
      blob.revoke();
      document.getElementById("blob-out").textContent =
        (isBlob ? "blob:" : "other:") + img.naturalWidth + "x" + img.naturalHeight;
    } catch (error) {
      document.getElementById("blob-out").textContent = "blob-err:" + error.message;
    }
  });

  document.getElementById("mode").textContent = isPreview ? "preview" : "live";
`;

async function enableCardChat(page: Page) {
  await page.keyboard.press("ControlOrMeta+,");
  await page.getByLabel("Search settings").waitFor();
  await page.getByLabel("Search settings").fill("card chat");
  const toggle = page.getByRole("switch", { name: "Card chat", exact: true });
  await toggle.focus();
  await page.keyboard.press("Space");
  await expect.poll(() => toggle.getAttribute("aria-checked")).toBe("true");
  await page.keyboard.press("Escape");
  await page.getByLabel("Search settings").waitFor({ state: "detached" });
}

async function openNewApp(page: Page): Promise<string> {
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByLabel("Search artifacts", { exact: true }).fill("New app");
  await page.getByRole("option", { name: "New app", exact: true }).click();
  await page.getByRole("tab", { name: "Untitled app", selected: true }).waitFor();
  return (await page
    .getByRole("tab", { name: "Untitled app", selected: true })
    .getAttribute("id"))!.slice(4);
}

async function toggleVfsCapability(page: Page, expected: boolean) {
  const toolbar = pane(page).getByRole("toolbar", { name: "App" });
  await toolbar.getByRole("button", { name: "Capabilities", exact: true }).click();
  const popover = page.getByRole("dialog", { name: "Capabilities", exact: true });
  await popover.waitFor();
  const vfsSwitch = popover.getByRole("switch", { name: "App files", exact: true });
  await vfsSwitch.click();
  await expect.poll(() => vfsSwitch.getAttribute("aria-checked")).toBe(String(expected));
  await page.keyboard.press("Escape");
  await popover.waitFor({ state: "detached" });
}

async function readScriptedTools(application: ElectronApplication): Promise<string[]> {
  return application.evaluate(() => [
    ...(((globalThis as Record<string, unknown>).scopeScriptedChat as { tools: string[] })?.tools ??
      []),
  ]);
}

async function readScriptedAnswers(
  application: ElectronApplication,
): Promise<{ tool: string; ok: boolean; text: string }[]> {
  return application.evaluate(() => [
    ...((
      (globalThis as Record<string, unknown>).scopeScriptedChat as {
        answers: { tool: string; ok: boolean; text: string }[];
      }
    )?.answers ?? []),
  ]);
}

test(
  "app VFS capability: grant enforcement, persistence across reload/restart, watch, toBlobUrl, preview isolation, agent vfs_* tools, and Trashcan cascade",
  { timeout: 120_000 },
  async () => {
    const fixture = await desktopFixture({ hideInitialPrompts: true });
    let application: ElectronApplication | null = null;
    let tabId = "";
    try {
      application = await fixture.launch();
      let page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();
      tabId = await openNewApp(page);
      await enableCardChat(page);
      await expect
        .poll(() => showing(application!, page), { timeout: 10_000 })
        .toEqual({ frame: true, chat: true });

      const chat = application.windows().find((w) => w.url() === "scope://app/chat.html")!;
      const buildTurns: Record<string, ChatStep[]> = {
        "build vfs app": [
          {
            call: "edit_prototype",
            input: {
              changes: [
                {
                  action: "upsert",
                  kind: "meta",
                  defaultScreen: "home",
                  api: 1,
                  capabilities: ["vfs"],
                },
                { action: "add", kind: "screen", name: "home", title: "Home", html: vfsAppHtml },
                {
                  action: "add",
                  kind: "data",
                  name: "vfs",
                  json: { "/seed.txt": "seeded-preview-data" },
                },
                { action: "add", kind: "script", name: "vfs-app", js: vfsAppScript },
              ],
            },
          },
          { call: "inspect_prototype", input: { screen: "home", viewport: "desktop" } },
          { say: "Built VFS app." },
        ],
      };
      await scriptChat(application, buildTurns);
      const buildTurn = await chatTurn(chat, "build vfs app");
      expect(await buildTurn.getAttribute("data-state")).toBe("done");

      // 1. With vfs OFF (default): chat was NOT offered vfs_* tools; offscreen inspect_prototype
      // ran preview in-memory VFS without writing to SQLite or app_capability_log.
      const toolsWhileOff = await readScriptedTools(application);
      expect(toolsWhileOff).not.toContain("vfs_write");
      expect(
        queryDb<{ n: number }>(
          fixture.settingsDirectory,
          "SELECT count(*) AS n FROM app_vfs_entries WHERE tab_id = ?",
          tabId,
        )[0]!.n,
      ).toBe(0);
      expect(
        queryDb<{ n: number }>(
          fixture.settingsDirectory,
          "SELECT count(*) AS n FROM app_capability_log WHERE tab_id = ?",
          tabId,
        )[0]!.n,
      ).toBe(0);

      // 2. Live app frame call while vfs is OFF -> denied & logged with actor "app".
      const appPane = pane(page);
      const frame = appPane.frameLocator("iframe.prototype-frame");
      await frame.getByRole("heading", { name: "VFS App" }).waitFor();
      await expect
        .poll(() => frame.locator("#mode").textContent(), { timeout: 10_000 })
        .toBe("live");
      await frame.locator("#write-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toContain('Capability "vfs" is turned off');

      const deniedAppLog = queryDb<{ actor: string; status: string; method: string }>(
        fixture.settingsDirectory,
        "SELECT actor, status, method FROM app_capability_log WHERE tab_id = ? AND capability = 'vfs'",
        tabId,
      );
      expect(deniedAppLog).toEqual([{ actor: "app", status: "denied", method: "write" }]);

      // 3. Grant vfs -> app writes, reads, sees FileError(VersionConflict), watches, and uses toBlobUrl.
      await toggleVfsCapability(page, true);
      await frame.locator("#write-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("write-ok:v1");
      await expect
        .poll(() => frame.locator("#watch-log").textContent(), { timeout: 10_000 })
        .toContain("created:/notes/hello.txt");

      await frame.locator("#conflict-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("conflict-ok:VersionConflict");

      // Both frame-host.ts (pre-IPC) and service.ts (main) reject apply batches over 32 MiB.
      await frame.locator("#batch-cap-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("batch-cap-ok:FileTooLarge");

      const serviceBatchResult = await page.evaluate(async (currentTabId) => {
        const iframe = document.querySelector("iframe.prototype-frame") as HTMLIFrameElement | null;
        const prefix = `scope-app-${currentTabId}-`;
        const channel = iframe?.name.startsWith(prefix) ? iframe.name.slice(prefix.length) : "";
        const chunk = new Uint8Array(12 * 1024 * 1024);
        return window.scope.app.invokeCapability({
          tabId: currentTabId,
          channel,
          capability: "vfs",
          method: "apply",
          args: {
            ops: [
              { op: "write", ref: "/s1.bin", bytes: chunk },
              { op: "write", ref: "/s2.bin", bytes: chunk },
              { op: "write", ref: "/s3.bin", bytes: chunk },
            ],
          },
        });
      }, tabId);
      expect(serviceBatchResult).toMatchObject({ ok: false, code: "FileTooLarge" });

      await frame.locator("#blob-btn").click();
      await expect
        .poll(() => frame.locator("#blob-out").textContent(), { timeout: 10_000 })
        .toBe("blob:24x16");

      // Reload inside app toolbar -> persisted VFS data survives reload.
      await appPane
        .getByRole("toolbar", { name: "App" })
        .getByRole("button", { name: "Reload" })
        .click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("idle");
      await expect
        .poll(() => frame.locator("#mode").textContent(), { timeout: 10_000 })
        .toBe("live");
      await frame.locator("#read-btn").click();
      await expect
        .poll(() => frame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("read-ok:hello from app");

      // 4. Built-in app chat agent now receives vfs_* tools and edits VFS files with agent authorship.
      await scriptChat(application, {
        "agent edit vfs": [
          {
            call: "vfs_write",
            input: { path: "/notes/agent.md", content: "alpha\nbeta\ngamma\n" },
          },
          {
            call: "vfs_patch",
            input: { path: "/notes/agent.md", old_string: "beta", new_string: "BETA" },
          },
          { call: "vfs_read", input: { path: "/notes/agent.md", offset: 1, limit: 10 } },
          { call: "vfs_glob", input: { pattern: "**/*.md" } },
          { call: "vfs_grep", input: { pattern: "BETA", glob: "*.md" } },
          { call: "vfs_mkdir", input: { path: "/archive" } },
          { call: "vfs_move", input: { from: "/notes/agent.md", to: "/archive/agent.md" } },
          { call: "vfs_stat", input: { path: "/archive/agent.md" } },
          { call: "vfs_list", input: { path: "/archive" } },
          { call: "vfs_delete", input: { path: "/assets/sample.svg" } },
          { say: "Agent updated VFS." },
        ],
        "agent after revoke": [
          { call: "vfs_write", input: { path: "/notes/blocked.md", content: "nope" } },
          { say: "Tried after revoke." },
        ],
      });

      const agentTurn = await chatTurn(chat, "agent edit vfs");
      expect(await agentTurn.getAttribute("data-state")).toBe("done");

      const toolsWhileOn = await readScriptedTools(application);
      expect(toolsWhileOn).toEqual(
        expect.arrayContaining([
          "vfs_list",
          "vfs_stat",
          "vfs_read",
          "vfs_write",
          "vfs_patch",
          "vfs_mkdir",
          "vfs_move",
          "vfs_delete",
          "vfs_glob",
          "vfs_grep",
        ]),
      );

      const answers = await readScriptedAnswers(application);
      const readAns = answers.find((a) => a.tool === "vfs_read")!;
      expect(readAns.ok).toBe(true);
      expect(readAns.text).toContain("2\tBETA");
      const globAns = answers.find((a) => a.tool === "vfs_glob")!;
      expect(globAns.ok).toBe(true);
      expect(globAns.text).toContain("/notes/agent.md");
      const grepAns = answers.find((a) => a.tool === "vfs_grep")!;
      expect(grepAns.ok).toBe(true);
      expect(grepAns.text).toContain("BETA");

      // App frame's live vfs.watch observed the agent's write!
      await expect
        .poll(() => frame.locator("#watch-log").textContent(), { timeout: 10_000 })
        .toContain("created:/notes/agent.md");

      // Revisions record `agent:claude` authorship and ledger logs `actor = 'agent:claude'`.
      const agentRevs = queryDb<{ author: string; action: string; path: string }>(
        fixture.settingsDirectory,
        "SELECT author, action, path FROM app_vfs_revisions WHERE tab_id = ? AND author = 'agent:claude' ORDER BY id ASC",
        tabId,
      );
      expect(agentRevs.map((r) => r.action)).toEqual(
        expect.arrayContaining(["create", "write", "move", "delete"]),
      );
      const agentLogs = queryDb<{ actor: string; method: string; status: string }>(
        fixture.settingsDirectory,
        "SELECT actor, method, status FROM app_capability_log WHERE tab_id = ? AND actor = 'agent:claude' AND capability = 'vfs'",
        tabId,
      );
      expect(agentLogs.length).toBeGreaterThanOrEqual(10);
      expect(agentLogs.every((row) => row.status === "ok")).toBe(true);

      // 5. Revoke vfs -> dynamic grant check denies further agent vfs_* calls and logs `denied`.
      await toggleVfsCapability(page, false);
      const deniedTurn = await chatTurn(chat, "agent after revoke");
      expect(await deniedTurn.getAttribute("data-state")).toBe("done");
      const lastAns = (await readScriptedAnswers(application)).at(-1)!;
      expect(lastAns.tool).toBe("vfs_write");
      expect(lastAns.ok).toBe(false);
      expect(lastAns.text).toContain('Capability "vfs" is turned off');
      const agentDenied = queryDb<{ status: string; method: string }>(
        fixture.settingsDirectory,
        "SELECT status, method FROM app_capability_log WHERE tab_id = ? AND actor = 'agent:claude' AND status = 'denied'",
        tabId,
      );
      expect(agentDenied).toEqual([{ status: "denied", method: "vfs_write" }]);

      // 6. Restart Electron and verify VFS data persists across Scope restarts!
      await toggleVfsCapability(page, true);
      await application.close();
      application = await fixture.launch();
      page = await application.firstWindow();
      const restartedPane = pane(page);
      const restartedFrame = restartedPane.frameLocator("iframe.prototype-frame");
      await restartedFrame.getByRole("heading", { name: "VFS App" }).waitFor({ timeout: 15_000 });
      await expect
        .poll(() => restartedFrame.locator("#mode").textContent(), { timeout: 10_000 })
        .toBe("live");
      await restartedFrame.locator("#read-btn").click();
      await expect
        .poll(() => restartedFrame.locator("#status").textContent(), { timeout: 10_000 })
        .toBe("read-ok:hello from app");

      // 7. Trash app tab -> Empty Trashcan UI shows live VFS file count -> cascade clears all VFS tables.
      await page.getByRole("button", { name: "Search and controls" }).click();
      await page.getByRole("option", { name: "Move to Trashcan", exact: true }).click();
      await expect.poll(() => page.getByRole("tab", { name: "Untitled app" }).count()).toBe(0);

      await page.locator(".tab-overflow-trigger").click();
      await page
        .locator(".tab-overflow-popup")
        .getByRole("button", { name: "Trashcan", exact: true })
        .click();
      await page.getByRole("button", { name: /Empty Trashcan…/ }).click();
      await page.getByText(/Includes 1 app \(2 files\)\./).waitFor({ timeout: 10_000 });

      await page.evaluate(async () => {
        const { tabs: retained } = await window.scope.tabRetention();
        const trashed = retained
          .filter((entry) => entry.trashedAt !== null)
          .map((entry) => ({ id: entry.tab.id, trashedAt: entry.trashedAt! }));
        await window.scope.emptyTrash(trashed);
      });

      for (const table of [
        "app_vfs_state",
        "app_vfs_volumes",
        "app_vfs_entries",
        "app_vfs_contents",
        "app_vfs_chunks",
        "app_vfs_revisions",
      ]) {
        expect(
          queryDb<{ n: number }>(
            fixture.settingsDirectory,
            `SELECT count(*) AS n FROM ${table} WHERE tab_id = ?`,
            tabId,
          )[0]!.n,
          `Expected ${table} to cascade to 0`,
        ).toBe(0);
      }

      await application.close();
      application = null;
    } finally {
      if (application) await application.close().catch(() => {});
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  },
);

test("Shared VFS dispatcher and transport-agnostic client validate inputs and reconstruct FileError", async () => {
  const mem = new MemoryVfs();
  const client = createVfsClient(
    <T>(method: string, args: unknown) =>
      dispatchVfsMethod(mem, method, args, { author: "app", allowRestore: false }) as Promise<T>,
  );

  await client.mkdir("/docs", { parents: true });
  const written = await client.writeText("/docs/readme.txt", "hello shared vfs");
  expect(written.path).toBe("/docs/readme.txt");
  expect(await client.readText("/docs/readme.txt")).toBe("hello shared vfs");

  const range = await client.readRange("/docs/readme.txt", 6, 6);
  expect(decoder.decode(range.bytes)).toBe("shared");

  await client.copy("/docs/readme.txt", "/docs/copy.txt");
  await client.rename("/docs/copy.txt", "renamed.txt");
  await client.move("/docs/renamed.txt", "/moved.txt");
  expect((await client.list("/")).map((e) => e.path)).toEqual(["/docs", "/moved.txt"]);

  await client.remove("/moved.txt");
  expect((await client.snapshot()).entries.map((e) => e.path)).toEqual([
    "/docs",
    "/docs/readme.txt",
  ]);

  // Invalid inputs and disallowed operations throw typed FileError rather than silently casting.
  await expect(
    dispatchVfsMethod(mem, "stat", { ref: 12345 }, { author: "app" }),
  ).rejects.toMatchObject({ name: "FileError", reason: "InvalidPath" });
  await expect(
    dispatchVfsMethod(
      mem,
      "readRange",
      { ref: "/docs/readme.txt", start: "0", length: 5 },
      { author: "app" },
    ),
  ).rejects.toMatchObject({ name: "FileError", reason: "InvalidOperation" });
  await expect(
    dispatchVfsMethod(mem, "apply", { ops: [{ op: "restore", id: 1 }] }, { author: "app" }),
  ).rejects.toMatchObject({ name: "FileError", reason: "InvalidOperation" });

  // Error reconstruction preserves typed FileError codes and falls back to plain Error otherwise.
  const reconstructed = reconstructVfsError({
    code: "NotFound",
    path: "/missing.txt",
    error: "File not found",
  });
  expect(reconstructed).toBeInstanceOf(FileError);
  expect((reconstructed as FileError).reason).toBe("NotFound");
  expect((reconstructed as FileError).path).toBe("/missing.txt");

  const plain = reconstructVfsError({ code: "not-a-file-code", error: "Plain failure" });
  expect(plain).not.toBeInstanceOf(FileError);
  expect(plain.message).toBe("Plain failure");
});
