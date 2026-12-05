import { afterEach, expect, test } from "vite-plus/test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MemorySync } from "@irudd-scope/memory-sync";
import { setTimeout as delay } from "node:timers/promises";
import { MEMORY_REPOSITORY, memoryFixture } from "./memory-fixture.ts";

const cleanup: (() => Promise<unknown> | void)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup() {
  const f = await memoryFixture(cleanup);
  const machine = async (
    name: string,
    options: Parameters<typeof f.env>[1] & { now?: () => Date } = {},
  ) => {
    const sync = new MemorySync({
      root: f.root(name),
      machine: name,
      env: f.env(name, options),
      intervalMs: 60 * 60_000,
      now: options.now,
    });
    cleanup.push(() => sync.close());
    sync.configure({ enabled: true, repository: MEMORY_REPOSITORY });
    await sync.sync();
    return sync;
  };
  return { ...f, machine };
}

test(
  "a conflicting machine moves its edit to a pull request and keeps syncing",
  { tags: ["memory-syncs"] },
  async () => {
    const f = await setup();
    const laptop = await f.machine("laptop");
    const server = await f.machine("server", {
      now: () => new Date("2026-10-04T12:30:15.123Z"),
    });
    await writeFile(join(f.clone("laptop"), "index.md"), "# Personal memory\n\nLaptop line.\n");
    await laptop.sync();
    await writeFile(join(f.clone("server"), "index.md"), "# Personal memory\n\nServer line.\n");
    await server.sync();

    const branch = "memory-conflict/server-20261004T123015Z";
    expect(await f.remoteBranches()).toContain(branch);
    expect(await f.git(f.directory, "--git-dir", f.bare, "show", `${branch}:index.md`)).toContain(
      "Server line.",
    );
    expect(await f.pulls()).toEqual([
      expect.objectContaining({ headRefName: branch, state: "OPEN" }),
    ]);
    expect(server.status()).toMatchObject({
      phase: "synced",
      conflicts: [{ branch, url: `https://github.com/${MEMORY_REPOSITORY}/pull/1` }],
    });
    expect(await readFile(join(f.clone("server"), "index.md"), "utf8")).toContain("Laptop line.");
    expect(await f.git(f.clone("server"), "status", "--porcelain")).toBe("");

    await writeFile(join(f.clone("server"), "later.md"), "Later lesson.\n");
    await server.sync();
    await laptop.sync();
    expect(await readFile(join(f.clone("laptop"), "later.md"), "utf8")).toBe("Later lesson.\n");
  },
);

test.runIf(process.platform === "win32")(
  "Windows sync uses an installed irudd-okf without running its unsupported upgrader",
  { tags: ["memory-syncs"] },
  async () => {
    const f = await setup();
    const log = join(f.directory, "windows-okf-commands");
    const computer = await f.machine("windows", {
      extra: { FAKE_MEMORY_LOG: log, FAKE_OKF_UPGRADE: "available" },
    });
    await computer.upgradeOkf();
    expect(computer.status()).toMatchObject({
      phase: "synced",
      okf: {
        installed: true,
        version: "0.1.0",
        message: expect.stringContaining("unavailable on Windows"),
      },
    });
    expect(await readFile(log, "utf8")).not.toContain("okf:upgrade");
    await writeFile(join(f.clone("windows"), "windows.md"), "Native Windows memory.\n");
    await computer.sync();
    expect(await f.git(f.clone("windows"), "log", "-1", "--format=%s")).toBe(
      "memory: update from windows\n",
    );
  },
);

test.runIf(process.platform === "win32")(
  "Windows keeps an existing personal bundle whose path differs only in casing",
  { tags: ["memory-syncs"] },
  async () => {
    const f = await setup();
    const log = join(f.directory, "case-commands");
    const computer = await f.machine("windows", { extra: { FAKE_MEMORY_LOG: log } });
    const root = f.clone("windows").toUpperCase();
    await f.setOkfConfig("windows", [{ name: "personal", root }]);
    await writeFile(log, "");
    await computer.sync();
    expect(computer.status()).toMatchObject({ phase: "synced", bundle: "registered" });
    expect((await f.okfConfig("windows")).bundles).toEqual([{ name: "personal", root }]);
    expect(await readFile(log, "utf8")).not.toMatch(/okf:bundle (add|remove)/);
  },
);

test(
  "missing GitHub access and empty repositories are reported without changing files",
  { tags: ["memory-syncs"] },
  async () => {
    const f = await setup();
    const denied = await f.machine("denied", { extra: { FAKE_GH_DENY: "1" } });
    expect(denied.status()).toMatchObject({ phase: "error" });
    expect(denied.status().message).toContain(`gh cannot access ${MEMORY_REPOSITORY}`);
    await f.git(f.directory, "--git-dir", f.bare, "update-ref", "-d", "refs/heads/main");
    const empty = await f.machine("empty");
    expect(empty.status().message).toContain("has no commits yet");
  },
);

test(
  "a local bundle reads without Git and schedules no upgrades",
  { tags: ["librarian-finds-memory", "memory-syncs"] },
  async () => {
    const f = await setup();
    const root = join(f.directory, "local-only");
    await mkdir(root);
    await writeFile(join(root, "index.md"), "# Local memory\n");
    const gate = f.gate("local-only", "okf:upgrade --check");
    const sync = new MemorySync({
      root: f.root("unused"),
      machine: "local",
      env: f.env("local", { extra: gate.env }),
      intervalMs: 10,
      upgradeIntervalMs: 10,
    });
    cleanup.push(() => sync.close());
    await sync.checkOkf();
    sync.configure({ enabled: true, repository: null, localRoot: root });
    const read = await sync.runOkf(root, ["read", "personal", "index.md"]);
    expect(read.code).toBe(0);
    await delay(50);
    const commands = (await gate.commands()).split("\n");
    expect(commands.some((command) => /^(git|gh):|^okf:upgrade/.test(command))).toBe(false);
    expect(sync.status().root).toBe(root);
  },
);
