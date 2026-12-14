import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { Session, check, until } from "./session.ts";
import { pressureHub } from "../../tests/pressure-fixture.ts";

export async function hubFixture(s: Session) {
  const directory = join(
    s.report.directory,
    "data",
    `hub-${process.env.SCOPE_PERFORMANCE_ATTEMPT ?? "0"}`,
  );
  await mkdir(directory);
  const hub = await pressureHub(directory);
  await s.run("pair-isolated-hub", "ipc", async () => {
    await s.page.evaluate((url) => window.scope.pairRemote(url), hub.pairingUrl);
    await until(
      () => s.page.evaluate(() => window.scope.remotes()),
      (remotes) => remotes.some((remote) => remote.connection === "connected"),
    );
  });
  return hub;
}
export async function relay(s: Session, hub: Awaited<ReturnType<typeof pressureHub>>) {
  s.feature = "publication.hub-offline-reconnect";
  const id = `perf-relay-${randomUUID()}`;
  const content = new TextEncoder().encode("Synthetic buffered performance content");
  const metadata = {
    title: "Performance relay",
    expectedRevision: 0,
    kind: "text",
    mediaType: "text/plain",
    fileName: "relay.txt",
  };
  const direct = await s.client();
  const remote = (await s.page.evaluate(() => window.scope.remotes()))[0];
  await s.run("live-hub-api", "api", async () =>
    check(
      (await hub.client.list()).some((item) => item.id === "perf-text"),
      "Hub not forwarding",
    ),
  );
  await s.run("disconnect-queue-reconnect-visible", "interaction", async () => {
    await s.page.evaluate((id) => window.scope.setRemoteEnabled(id, false), remote.id);
    const receipt = await hub.client.publishOrQueue(id, metadata, content);
    check("queued" in receipt && receipt.queued, "Offline publication not queued");
    await s.page.evaluate((id) => window.scope.setRemoteEnabled(id, true), remote.id);
    await until(
      () => hub.client.hubQueue(),
      (queue) => queue.items.length === 0,
    );
    check(Buffer.from(await direct.content(id)).equals(content), "Buffered bytes changed");
    await s.open("Performance relay");
    await s.page
      .getByRole("tabpanel", { name: "Performance relay" })
      .getByText("Synthetic buffered performance content", { exact: true })
      .waitFor();
  });
  await direct.delete(id);
  s.status(
    s.feature,
    "measured",
    "Real paired hub, explicit offline queue and reconnect delivery to visible Electron viewer; local loopback only",
  );
}
export async function settings(s: Session) {
  s.feature = "settings";
  await s.run("search-open-section", "interaction", async () => {
    await s.page.keyboard.press("ControlOrMeta+,");
    await s.page.getByLabel("Search settings").fill("agent tools");
    await s.page.getByRole("button", { name: "Agent tools", exact: false }).waitFor();
    await s.page
      .getByRole("dialog", { name: "Settings", exact: true })
      .getByRole("button", { name: "Close", exact: true })
      .click();
  });
  s.status(s.feature, "measured", "Visible settings search opening the matching section");
}
export async function maintenance(s: Session, hub: Awaited<ReturnType<typeof pressureHub>>) {
  s.feature = "maintenance";
  const client = await s.client();
  await s.run("desktop-shrink-status", "api", async () => {
    await client.shrink(20_000);
    check(await client.maintenanceStatus(), "Missing desktop maintenance status");
  });
  await s.run("hub-shrink-status", "integration", () => hub.shrink());
  s.status(
    s.feature,
    "measured",
    "Real explicit SQLite shrink/status on synthetic desktop and paired hub databases; scheduled expiry clock advancement excluded.",
  );
}
