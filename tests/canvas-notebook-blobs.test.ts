import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, test } from "vite-plus/test";
import { DesktopStore } from "../apps/desktop/src/desktop-store.ts";
import { ArtifactStore } from "../apps/desktop/src/library/store.ts";
import { DesktopLifecycle } from "../apps/desktop/src/lifecycle.ts";
import { CANVAS_TAB_TYPE, canvasTabState } from "../apps/desktop/src/plugins/canvas/contract.ts";

// Valid 1x1 red PNG (68 bytes).
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

async function openTempStore() {
  const dir = mkdtempSync(join(tmpdir(), "scope-nb-blobs-"));
  dirs.push(dir);
  const desktop = new DesktopStore(dir);
  await desktop.load();
  const store = await ArtifactStore.open(join(dir, "artifacts"));
  const lifecycle = new DesktopLifecycle(store, desktop);
  await lifecycle.recover();
  const workspace = await lifecycle.workspace();
  const tabId = randomUUID();
  const tab = await lifecycle.openTab({
    id: tabId,
    groupId: workspace.groups[0]!.id,
    type: CANVAS_TAB_TYPE,
    title: "Notebook blob test",
    state: canvasTabState(),
  });
  if (!tab) throw new Error("Failed to open canvas tab.");
  const created = await store.canvases.change(
    {
      tabId,
      requestId: randomUUID().replaceAll("-", ""),
      target: { board: true },
      base: 0,
      label: "Add notebook",
      ops: [
        {
          op: "put",
          id: "$nb",
          value: { type: "notebook", title: "Notes", x: 0, y: 0, w: 400, h: 300, z: "V" },
        },
      ],
    },
    "person",
  );
  if (!created.ok) throw new Error(created.message);
  return { dir: join(dir, "artifacts"), store, desktop, tabId, cardId: created.refs.$nb! };
}

describe("canvas_blobs SQLite lifecycle and undo-safe GC", () => {
  test("stores, deduplicates, reads, survives reclaim, supports undo, and reclaims after history drops", async () => {
    const { dir, store, desktop, tabId, cardId } = await openTempStore();
    try {
      const t0 = 1_700_000_000_000;
      const stored = await store.canvases.storeBlob(tabId, cardId, PNG_1X1, "image/png", t0);
      expect(stored.w).toBe(1);
      expect(stored.h).toBe(1);
      expect(stored.mime).toBe("image/png");
      expect(stored.blobId).toMatch(/^[a-f0-9]{64}$/);

      // Identical bytes deduplicate to the same blobId.
      const dup = await store.canvases.storeBlob(tabId, cardId, PNG_1X1, "image/png", t0);
      expect(dup.blobId).toBe(stored.blobId);

      // Rejects mismatched media type.
      await expect(
        store.canvases.storeBlob(tabId, cardId, PNG_1X1, "image/jpeg", t0),
      ).rejects.toThrow(/media type/i);

      // Read back exact bytes.
      const read = await store.canvases.readBlob(tabId, cardId, stored.blobId);
      expect(read).not.toBeNull();
      expect(Buffer.from(read!.bytes).equals(PNG_1X1)).toBe(true);

      // Put page + image record into the notebook card.
      const putImg = await store.canvases.change(
        {
          tabId,
          requestId: randomUUID().replaceAll("-", ""),
          target: { card: cardId },
          base: 0,
          label: "Paste image",
          ops: [
            {
              op: "put",
              id: "$img",
              value: {
                type: "image",
                blobId: stored.blobId,
                mime: stored.mime,
                w: stored.w,
                h: stored.h,
              },
            },
            {
              op: "put",
              id: "$page",
              value: {
                type: "page",
                order: "V",
                title: "Home",
              },
            },
            {
              op: "put",
              id: "$pic",
              value: {
                type: "block",
                page: "$page",
                order: "V",
                kind: "image",
                imageId: "$img",
                caption: "pic",
              },
            },
          ],
        },
        "person",
      );
      expect(putImg.ok).toBe(true);
      if (!putImg.ok) return;
      const imgId = putImg.refs.$img!;
      const picId = putImg.refs.$pic!;

      // General ArtifactStore.reclaim() MUST keep blobs referenced by canvas_blobs.
      await store.reclaim(t0 + 60 * 60_000);
      expect(await store.canvases.readBlob(tabId, cardId, stored.blobId)).not.toBeNull();

      // Removing the image record keeps the blob alive while the undo step remains in canvas_history.
      const removeImg = await store.canvases.change(
        {
          tabId,
          requestId: randomUUID().replaceAll("-", ""),
          target: { card: cardId },
          base: putImg.version,
          label: "Remove image",
          ops: [
            { op: "del", id: imgId },
            { op: "del", id: picId },
          ],
        },
        "person",
      );
      expect(removeImg.ok).toBe(true);

      // Even after staging window, blob stays because canvas_history still references it for Undo.
      const sweptWhileUndoable = await store.canvases.reclaimCardBlobs(
        tabId,
        cardId,
        t0 + 10 * 60_000,
      );
      expect(sweptWhileUndoable).toBe(0);
      expect(await store.canvases.readBlob(tabId, cardId, stored.blobId)).not.toBeNull();

      // Undo restores the image record and bytes are still readable.
      const undone = await store.canvases.step(
        {
          tabId,
          requestId: randomUUID().replaceAll("-", ""),
          target: { card: cardId },
          direction: "undo",
        },
        "person",
      );
      expect(undone.ok).toBe(true);
      expect(await store.canvases.readBlob(tabId, cardId, stored.blobId)).not.toBeNull();

      // Now store a second orphaned blob never added to content or history and verify GC sweeps it after staging window.
      const PNG_2 = Buffer.concat([PNG_1X1, Buffer.from([0])]);
      const orphan = await store.canvases.storeBlob(tabId, cardId, PNG_2, "image/png", t0);
      expect(await store.canvases.readBlob(tabId, cardId, orphan.blobId)).not.toBeNull();
      const sweptOrphan = await store.canvases.reclaimCardBlobs(tabId, cardId, t0 + 10 * 60_000);
      expect(sweptOrphan).toBe(1);
      expect(await store.canvases.readBlob(tabId, cardId, orphan.blobId)).toBeNull();

      await store.close();

      // Verify foreign keys and blobs table cleanup directly in SQLite.
      const db = new DatabaseSync(join(dir, "scope.db"));
      try {
        expect(db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
        const orphanRow = db.prepare("SELECT id FROM blobs WHERE id = ?").get(orphan.blobId);
        expect(orphanRow).toBeUndefined();
        const liveRow = db.prepare("SELECT id FROM blobs WHERE id = ?").get(stored.blobId);
        expect(liveRow?.id).toBe(stored.blobId);
      } finally {
        db.close();
      }
    } finally {
      await store.close().catch(() => {});
      await desktop.close().catch(() => {});
    }
  });

  test("validates AVIF brands and rejects non-AVIF mif1 containers", async () => {
    const box = (type: string, payload: Buffer): Buffer => {
      const header = Buffer.alloc(8);
      header.writeUInt32BE(payload.length + 8, 0);
      header.write(type, 4, "ascii");
      return Buffer.concat([header, payload]);
    };
    const minimalHeif = (
      majorBrand: string,
      compatibleBrands: string[],
      width: number,
      height: number,
    ): Buffer => {
      const ftyp = box(
        "ftyp",
        Buffer.concat([
          Buffer.from(majorBrand, "ascii"),
          Buffer.alloc(4),
          ...compatibleBrands.map((brand) => Buffer.from(brand, "ascii")),
        ]),
      );
      const ispePayload = Buffer.alloc(12);
      ispePayload.writeUInt32BE(width, 4);
      ispePayload.writeUInt32BE(height, 8);
      const meta = box(
        "meta",
        Buffer.concat([Buffer.alloc(4), box("iprp", box("ipco", box("ispe", ispePayload)))]),
      );
      return Buffer.concat([ftyp, meta]);
    };

    const { store, desktop, tabId, cardId } = await openTempStore();
    try {
      const t0 = 1_700_000_000_000;
      const directAvif = await store.canvases.storeBlob(
        tabId,
        cardId,
        minimalHeif("avif", ["mif1", "avif"], 16, 9),
        "image/avif",
        t0,
      );
      expect(directAvif).toMatchObject({ mime: "image/avif", w: 16, h: 9 });

      const mif1Avif = await store.canvases.storeBlob(
        tabId,
        cardId,
        minimalHeif("mif1", ["miaf", "avif"], 32, 24),
        "image/avif",
        t0,
      );
      expect(mif1Avif).toMatchObject({ mime: "image/avif", w: 32, h: 24 });

      await expect(
        store.canvases.storeBlob(
          tabId,
          cardId,
          minimalHeif("mif1", ["heic"], 32, 24),
          "image/avif",
          t0,
        ),
      ).rejects.toThrow(/media type/i);
    } finally {
      await store.close().catch(() => {});
      await desktop.close().catch(() => {});
    }
  });
});
