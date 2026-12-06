import { afterEach, expect, test } from "vite-plus/test";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseMaintenance } from "../packages/sqlite/src/maintenance.ts";

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function temp() {
  const directory = await mkdtemp(join(tmpdir(), "scope-maintenance-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test(
  "an interrupted shrink has no success timestamp and can be retried without losing bytes",
  { tags: ["survives-restart"] },
  async () => {
    const filename = join(await temp(), "scope.db");
    const db = new DatabaseSync(filename);
    db.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE content(id INTEGER PRIMARY KEY, bytes BLOB); INSERT INTO content VALUES (1, zeroblob(16777216));",
    );
    const maintenance = new DatabaseMaintenance(filename, "scope.db");
    cleanup.push(async () => {
      await maintenance.close();
      db.close();
    });
    const interrupted = await maintenance.run(true, 1);
    expect(interrupted.status).toBe("deferred");
    expect(interrupted.lastSuccess).toBeNull();
    const complete = await maintenance.run();
    expect(complete.status).toBe("completed");
    expect(db.prepare("SELECT length(bytes) AS size FROM content").get()?.size).toBe(
      16 * 1024 * 1024,
    );
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  },
);
