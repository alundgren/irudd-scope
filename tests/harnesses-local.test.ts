import { expect, test } from "vite-plus/test";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { decodeLocalConnection } from "@irudd-scope/protocol";
import {
  type HarnessFileReply,
  type HarnessReport,
  type HarnessesReply,
} from "@irudd-scope/protocol/harnesses";
import { desktopFixture } from "./desktop-fixture.ts";
import { openHarnessesTab, scanTime } from "./harnesses-page.ts";
import {
  expected,
  folderSize,
  harness,
  harnessHome,
  instructions,
  snapshot,
} from "./harnesses-fixture.ts";

/** Reads until every found harness has its final size; the test timeout bounds the wait. */
async function readUntilSized(cli: (...args: string[]) => Promise<{ stdout: string }>) {
  for (;;) {
    const reply = JSON.parse(
      (await cli("harnesses", "read", "--machine", "local")).stdout,
    ) as HarnessesReply;
    const sizes = reply.machines[0]!.harnesses.filter((report) => report.found);
    if (sizes.every((report) => report.size?.state === "done")) return reply;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function expectReport(
  reply: HarnessesReply,
  home: string,
  found: Array<Omit<HarnessReport, "size">>,
  missing: HarnessReport[],
  linkedShared = false,
) {
  const machine = reply.machines[0]!;
  expect(reply.machines).toHaveLength(1);
  expect(machine.machine).toBe("local");
  expect(Date.parse(machine.scannedAt)).not.toBeNaN();
  expect(machine.sharedSkills).toEqual(expected.sharedSkills(linkedShared));
  expect(machine.harnesses.map((report) => report.id).sort()).toEqual(
    ["claude-code", "codex", "cursor", "grok"].sort(),
  );
  for (const report of found)
    expect(harness(reply, report.id)).toEqual({
      ...report,
      size: await folderSize(join(home, report.home.slice(2))),
    });
  for (const report of missing) expect(harness(reply, report.id)).toEqual(report);
}

test(
  "harness scans change no file and reveal no secret in output, HTTP, storage or logs",
  {
    tags: ["harnesses-look-dont-touch", "secrets-stay-secret", "survives-restart"],
    timeout: 60_000,
  },
  async () => {
    const fixture = await harnessHome({ cursor: true, grokStub: true, linkedFolders: true });
    const { launch, cli, connectionFile, settingsDirectory, stderr } = await desktopFixture({
      hideInitialPrompts: true,
      env: fixture.env,
    });
    const before = await snapshot(fixture.home);
    const outside = await snapshot(fixture.root, ["outside"]);
    const seen: string[] = [];
    let application = await launch();
    try {
      seen.push((await cli("harnesses", "scan", "--machine", "local")).stdout);
      const reply = await readUntilSized(cli);
      seen.push(JSON.stringify(reply));
      await expectReport(
        reply,
        fixture.home,
        [
          expected.codex(true),
          expected.claude("2.2.0"),
          expected.grok("1.3.0", true),
          expected.cursor(),
        ],
        [],
        true,
      );
      // The linked skill's folder outside home holds a 777 KB file that no total includes.
      expect(harness(reply, "claude-code").size).toEqual(
        await folderSize(join(fixture.home, ".claude")),
      );

      const { endpoint, token } = decodeLocalConnection(
        JSON.parse(await readFile(connectionFile, "utf8")),
      );
      const headers = { Authorization: `Bearer ${token}` };
      for (const response of [
        await fetch(`${endpoint}/v1/harnesses?machine=local`, { headers }),
        await fetch(`${endpoint}/v1/harnesses/scan`, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ machine: "local" }),
        }),
      ]) {
        expect(response.status).toBe(200);
        seen.push(await response.text());
      }
      // The file route returns allowed text and refuses a linked instruction file.
      const fileUrl = (harness: string, path: string) =>
        `${endpoint}/v1/harnesses/file?${new URLSearchParams({ machine: "local", harness, path }).toString()}`;
      const claudeMd = await fetch(fileUrl("claude-code", "CLAUDE.md"), { headers });
      expect(claudeMd.status).toBe(200);
      expect(((await claudeMd.json()) as HarnessFileReply).text).toBe(instructions.claude);
      const override = await fetch(fileUrl("codex", "AGENTS.override.md"), { headers });
      expect(override.status).toBe(403);
      seen.push(await override.text());
      const beforeScan = (await readUntilSized(cli)).machines[0]!.scannedAt;

      const page = await application.firstWindow();
      await openHarnessesTab(page);
      await page.getByRole("row", { name: /^Cursor 1 skill$/ }).waitFor();
      expect(Date.parse((await scanTime(page))!)).toBeGreaterThanOrEqual(Date.parse(beforeScan));
    } finally {
      await application.close();
    }
    try {
      const database = join(settingsDirectory, "desktop.db");
      const stored = [
        await readFile(database, "latin1"),
        await readFile(`${database}-wal`, "latin1").catch(() => ""),
      ];
      expect(stored[0]).toContain("harness_scans");
      const output = [...seen, ...stored, stderr()].join("\n");
      for (const marker of fixture.markers) expect(output).not.toContain(marker);
      expect(await snapshot(fixture.home)).toEqual(before);
      expect(await snapshot(fixture.root, ["outside"])).toEqual(outside);
    } finally {
      await rm(fixture.root, { recursive: true, force: true });
    }
  },
);
