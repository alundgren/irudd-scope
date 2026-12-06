import { HubState } from "../apps/hub/src/state.ts";
import { startPairedHub } from "../apps/hub/src/paired-server.ts";
import { Remotes } from "../apps/desktop/src/remotes.ts";
import { decodeLocalConnection } from "@irudd-scope/protocol";
import { DesktopStore } from "../apps/desktop/src/desktop-store.ts";
import { afterEach, expect, test } from "vite-plus/test";
import { randomUUID } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ScopeClient } from "@irudd-scope/protocol/client";
import { type Artifact } from "@irudd-scope/protocol";
import {
  type RetroCommand,
  type RetroConfiguration,
  type RetroDestination,
  type RetroReport,
  type RetroSession,
} from "@irudd-scope/protocol/retro";
import { startArtifactServer } from "../apps/desktop/src/library/server.ts";
import { startHub } from "../apps/hub/src/server.ts";

const token = "synthetic-retrospective-test-token";
const cutoff = "2026-10-04T08:00:00.000Z";
const repository = "github.com/operator/project";
const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const exec = promisify(execFile);
const destination: RetroDestination = {
  id: "project-instructions",
  type: "instructions",
  scope: "project",
  repository,
  sourceId: "local",
  path: "/synthetic/AGENTS.md",
  available: true,
  verifiedAt: cutoff,
};
const configuration = (
  runtimes: ReadonlyArray<"codex" | "claude"> = ["codex"],
): RetroConfiguration => ({
  version: 0,
  sources: [
    {
      id: "local",
      name: "Local",
      sshAlias: null,
      included: true,
      runtimes,
      runtimeRoots: { codex: null, claude: null },
    },
  ],
  repositories: [{ repository, included: true }],
  memory: { enabled: false, destinations: [destination] },
});
const report = (
  initialization: "all" | "from-now" | "from-date" | "none" = "all",
  count = 0,
): RetroReport => ({
  destinations: [],
  summary: "Reviewed synthetic sessions",
  agent: { sourceId: "local", runtime: "codex", sessionId: "retro-agent" },
  sources: [
    {
      sourceId: "local",
      runtime: "codex",
      availability: "available",
      discoveredAt: cutoff,
      initialization,
      detail: "Complete synthetic discovery",
      inventoryComplete: true,
      sessionCount: count,
    },
  ],
  findings: [],
  metrics: [
    {
      name: "tokens",
      unit: "tokens",
      certainty: "unknown",
      value: null,
      evidence: "Native usage unavailable",
      method: "Native metadata",
      coverage: "Selected sessions",
    },
  ],
});
const session = (id: string, status: RetroSession["status"] = "reviewed"): RetroSession => ({
  sourceId: "local",
  runtime: "codex",
  sessionId: id,
  repository,
  startedAt: "2026-10-03T08:00:00.000Z",
  lastActivityAt: "2026-10-03T09:00:00.000Z",
  status,
  evidence: "Readable synthetic native history",
});
const metadata = (artifact: Artifact) => ({
  name: artifact.name,
  title: artifact.title,
  kind: artifact.kind,
  mediaType: artifact.mediaType,
  fileName: artifact.fileName,
  ...(artifact.source ? { source: artifact.source } : {}),
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "scope-retro-api-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const desktop = new DesktopStore(join(directory, "desktop"));
  await desktop.load();
  cleanup.push(() => desktop.close());
  const retroConfiguration = {
    read: () => desktop.retroConfiguration(),
    configure: (command: Extract<RetroCommand, { action: "configure" }>) =>
      desktop.saveRetroConfiguration(command),
  };
  let server = await startArtifactServer({ directory, token, port: 0, retroConfiguration });
  cleanup.push(() => server.close());
  let client = new ScopeClient(server.url, token);
  async function restart() {
    await server.close();
    server = await startArtifactServer({ directory, token, port: 0, retroConfiguration });
    client = new ScopeClient(server.url, token);
    return client;
  }
  const cli = (...args: string[]) =>
    exec(process.execPath, [resolve("packages/cli/dist/main.mjs"), ...args], {
      env: {
        ...process.env,
        SCOPE_ENDPOINT: server.url,
        SCOPE_TOKEN: token,
        SCOPE_TOKEN_FILE: undefined,
      },
      maxBuffer: 5 * 1024 * 1024,
    });
  async function configure(value = configuration()) {
    return client.retro({
      action: "configure",
      requestId: randomUUID(),
      expectedVersion: value.version,
      configuration: value,
    });
  }
  async function create(name = "test-retro", html = "<h1>Synthetic review</h1>") {
    const artifact = await client.publish(
      randomUUID(),
      {
        name,
        title: name,
        kind: "retro",
        mediaType: "text/html",
        fileName: "retro.html",
        expectedRevision: 0,
      },
      Buffer.from(html),
    );
    const snapshot = await read(name);
    return { artifact, tabId: snapshot.tabId, name };
  }
  async function read(name = "test-retro") {
    const reply = await client.retro({ action: "read", name });
    if (reply.type !== "snapshot") throw new Error("Expected snapshot");
    return reply.snapshot;
  }
  async function write(
    owner: { name: string; tabId: string },
    command:
      | Omit<
          Extract<RetroCommand, { name: string; requestId: string }>,
          "name" | "tabId" | "expectedVersion" | "requestId"
        >
      | Record<string, unknown>,
  ) {
    const current = await read(owner.name);
    return client.retro({
      ...command,
      name: owner.name,
      tabId: owner.tabId,
      expectedVersion: command.action?.toString().startsWith("state-")
        ? current.appState.version
        : current.version,
      requestId: randomUUID(),
    } as RetroCommand);
  }
  return {
    directory,
    desktop,
    get server() {
      return server;
    },
    get client() {
      return client;
    },
    restart,
    cli,
    configure,
    create,
    read,
    write,
  };
}

test(
  "finish persists frozen history, initialization and exact reviewed IDs after restart and deletion",
  { tags: ["retro-records-the-review"] },
  async () => {
    const f = await fixture();
    await f.configure();
    const owner = await f.create();
    await f.write(owner, { action: "publish", report: report("all", 3) });
    await f.write(owner, {
      action: "inventory",
      sessions: [session("reviewed"), session("failed", "failed"), session("ignored", "ignored")],
    });
    expect(
      await f.client.retro({ action: "tracking", sourceId: "local", runtime: "codex" }),
    ).toMatchObject({ initialized: false, audited: [], agents: ["retro-agent"] });
    const before = await f.read();
    const finish: RetroCommand = {
      action: "finish",
      name: owner.name,
      tabId: owner.tabId,
      expectedVersion: before.version,
      requestId: randomUUID(),
      operatorInstruction: "Please finish this retrospective.",
    };
    const receipt = await f.client.retro(finish);
    expect(await f.client.retro(finish)).toEqual(receipt);
    await f.restart();
    const saved = await f.read();
    expect(saved.status).toBe("finished");
    expect(saved.sessions.map((s) => s.sessionId)).toEqual(["failed", "ignored", "reviewed"]);
    expect(Buffer.from(await f.client.content(owner.artifact.id, owner.artifact.revision))).toEqual(
      Buffer.from("<h1>Synthetic review</h1>"),
    );
    expect(
      await f.client.retro({ action: "tracking", sourceId: "local", runtime: "codex" }),
    ).toMatchObject({
      initialized: true,
      mode: "all",
      audited: ["reviewed"],
      agents: ["retro-agent"],
    });
    await expect(
      f.write(owner, { action: "comment", findingId: null, text: "Cannot mutate" }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.client.publish(
        owner.artifact.id,
        { ...metadata(owner.artifact), expectedRevision: owner.artifact.revision },
        Buffer.from("Changed"),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await f.client.delete(owner.artifact.id);
    expect(await f.client.retro({ action: "history" })).toMatchObject({ entries: [] });
    await expect(f.client.retro(finish)).rejects.toMatchObject({ status: 404 });
    expect(
      await f.client.retro({ action: "tracking", sourceId: "local", runtime: "codex" }),
    ).toMatchObject({ initialized: true, audited: ["reviewed"] });
    expect(await f.client.retro({ action: "settings" })).toMatchObject({
      configuration: { sources: [{ id: "local" }] },
    });
  },
);

const historicalCutoff = "2026-09-04T08:00:00.000Z";
const datedReport = (count = 0): RetroReport => ({
  ...report("from-date", count),
  sources: [{ ...report("from-date", count).sources[0], initializationCutoff: historicalCutoff }],
});

test(
  "historical initialization preserves discovery and commits its fixed cutoff only at finish",
  { tags: ["retro-records-the-review"] },
  async () => {
    const f = await fixture();
    await f.configure();
    const owner = await f.create();
    await f.write(owner, { action: "publish", report: datedReport(1) });
    for (const startedAt of [null, historicalCutoff, "2026-09-03T08:00:00Z"])
      await expect(
        f.write(owner, { action: "inventory", sessions: [{ ...session("excluded"), startedAt }] }),
      ).rejects.toMatchObject({ status: 400 });
    for (const timestamps of [
      { startedAt: "2026-10-04T08:00:00.0001Z" },
      { lastActivityAt: "2026-10-04T08:00:00.0001Z" },
    ])
      await expect(
        f.write(owner, {
          action: "inventory",
          sessions: [{ ...session("future"), ...timestamps }],
        }),
      ).rejects.toMatchObject({ status: 400 });
    await f.write(owner, {
      action: "inventory",
      sessions: [{ ...session("included"), startedAt: "2026-09-04T08:00:00.0001Z" }],
    });
    await f.restart();
    expect((await f.read()).report.sources[0]).toMatchObject({
      discoveredAt: cutoff,
      initializationCutoff: historicalCutoff,
    });
    expect(
      await f.client.retro({ action: "tracking", sourceId: "local", runtime: "codex" }),
    ).toMatchObject({ initialized: false, cutoff: null, audited: [] });
    await expect(
      f.write(owner, { action: "finish", operatorInstruction: " " }),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      await f.client.retro({ action: "tracking", sourceId: "local", runtime: "codex" }),
    ).toMatchObject({ initialized: false });
    await f.write(owner, {
      action: "finish",
      operatorInstruction: "Finish the historical review.",
    });
    await f.restart();
    expect(
      await f.client.retro({ action: "tracking", sourceId: "local", runtime: "codex" }),
    ).toMatchObject({
      initialized: true,
      mode: "from-date",
      cutoff: historicalCutoff,
      audited: ["included"],
    });
    const next = await f.create("next-dated-retro");
    await f.write(next, {
      action: "publish",
      report: {
        ...report("none"),
        agent: { sourceId: "local", runtime: "codex", sessionId: "next-agent" },
      },
    });
    for (const row of [
      session("included"),
      { ...session("resumed-old"), startedAt: historicalCutoff },
      { ...session("unknown"), startedAt: null },
    ])
      await expect(f.write(next, { action: "inventory", sessions: [row] })).rejects.toMatchObject({
        status: 400,
      });
    await f.write(next, { action: "inventory", sessions: [session("new-session", "eligible")] });
  },
);

test(
  "decisions do no file work, preserve exact edits, require honest outcomes and cannot transfer acceptance to changed proposals",
  { tags: ["retro-records-the-review"] },
  async () => {
    const f = await fixture();
    await f.configure();
    const owner = await f.create();
    const finding = {
      id: "fix-checks",
      category: "workflow" as const,
      title: "Run focused tests",
      text: "Use the established command",
      evidence: ["Synthetic missing check"],
      sessions: [],
      proposal: { destination, kind: "correction" as const, text: "Run focused checks" },
    };
    await f.write(owner, { action: "publish", report: { ...report(), findings: [finding] } });
    await f.write(owner, {
      action: "decide",
      findingId: finding.id,
      decision: "edit",
      text: "Run vp run ready",
      destination,
    });
    expect((await f.read()).decisions).toMatchObject([{ text: "Run vp run ready", destination }]);
    await expect(
      f.write(owner, {
        action: "publish",
        report: {
          ...report(),
          findings: [
            { ...finding, proposal: { ...finding.proposal, text: "Run unrelated changes" } },
          ],
        },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.write(owner, { action: "finish", operatorInstruction: "Finish" }),
    ).rejects.toMatchObject({ status: 409 });
    await f.write(owner, {
      action: "request",
      findingId: finding.id,
      text: "Confirm the check command",
    });
    const request = (await f.read()).requests[0];
    await f.write(owner, {
      action: "outcomes",
      outcomes: [
        {
          findingId: finding.id,
          status: "declined",
          evidence: "Operator declined final edit; no files were changed.",
        },
      ],
    });
    await expect(
      f.write(owner, { action: "finish", operatorInstruction: "Finish" }),
    ).rejects.toMatchObject({ status: 409 });
    await f.write(owner, {
      action: "resolve-request",
      id: request.id,
      status: "answered",
      response: "Checked the existing development guide.",
    });
    await f.write(owner, { action: "finish", operatorInstruction: "Finish" });
    expect((await f.read()).outcomes[0].status).toBe("declined");
  },
);

test(
  "Memory Off and unverified destination capabilities reject proposals and edited destinations",
  { tags: ["retro-records-the-review"] },
  async () => {
    const f = await fixture();
    await f.configure();
    const owner = await f.create();
    const finding = {
      id: "memory",
      category: "recurring" as const,
      title: "Preference",
      text: "Shorter explanations",
      evidence: [],
      sessions: [],
      proposal: { destination, kind: "memory" as const, text: "Use concise language" },
    };
    await expect(
      f.write(owner, { action: "publish", report: { ...report(), findings: [finding] } }),
    ).rejects.toMatchObject({ status: 400 });
    await f.write(owner, {
      action: "publish",
      report: {
        ...report(),
        findings: [{ ...finding, proposal: { ...finding.proposal, kind: "correction" } }],
      },
    });
    await expect(
      f.write(owner, {
        action: "decide",
        findingId: "memory",
        decision: "edit",
        text: "Edit",
        destination: { ...destination, path: "/other" },
      }),
    ).rejects.toMatchObject({ status: 400 });
    const settings = await f.client.retro({ action: "settings" });
    if (settings.type !== "configuration") throw new Error("Expected config");
    await f.configure({
      ...settings.configuration,
      memory: { enabled: true, destinations: [destination] },
    });
    await f.write(owner, { action: "publish", report: { ...report(), findings: [finding] } });
    const enabled = await f.client.retro({ action: "settings" });
    if (enabled.type !== "configuration") throw new Error("Expected config");
    await f.configure({
      ...enabled.configuration,
      memory: { ...enabled.configuration.memory, enabled: false },
    });
    expect((await f.read()).report.findings[0].proposal).toBeUndefined();
    await expect(
      f.write(owner, {
        action: "decide",
        findingId: "memory",
        decision: "accept",
        text: "Accepted",
      }),
    ).rejects.toMatchObject({ status: 400 });
  },
);

test(
  "authored state survives HTML replacement and restart, uses independent versions and freezes with finish",
  { tags: ["retro-records-the-review", "survives-restart"] },
  async () => {
    const f = await fixture();
    await f.configure();
    const owner = await f.create();
    await f.write(owner, { action: "publish", report: report() });
    const patch: RetroCommand = {
      action: "state-patch",
      name: owner.name,
      tabId: owner.tabId,
      requestId: randomUUID(),
      expectedVersion: 0,
      value: { filters: { category: "speed" } },
    };
    const saved = await f.client.retro(patch);
    expect(await f.client.retro(patch)).toEqual(saved);
    await expect(f.client.retro({ ...patch, requestId: randomUUID() })).rejects.toMatchObject({
      status: 409,
    });
    await f.client.publish(
      owner.artifact.id,
      { ...metadata(owner.artifact), expectedRevision: owner.artifact.revision },
      Buffer.from("<h1>Replacement</h1>"),
    );
    await f.restart();
    expect((await f.read()).appState).toEqual({
      version: 1,
      value: { filters: { category: "speed" } },
    });
    await f.write(owner, { action: "finish", operatorInstruction: "Finish" });
    await expect(f.write(owner, { action: "state-patch", value: { x: 1 } })).rejects.toMatchObject({
      status: 409,
    });
  },
);

test(
  "direct and forwarded API reject malformed config, publication after finish and concurrent late publication",
  { tags: ["retro-records-the-review", "bad-requests-change-nothing"] },
  async () => {
    const f = await fixture();
    const hub = await startHub({ endpoint: f.server.url, token, port: 0 });
    cleanup.push(hub.close);
    const remote = new ScopeClient(hub.url, token);
    for (const endpoint of [f.server.url, hub.url]) {
      const bad = await fetch(`${endpoint}/v1/retros`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "configure",
          requestId: randomUUID(),
          expectedVersion: 0,
          configuration: { ...configuration(), sshSecret: "must reject" },
        }),
      });
      expect(bad.status).toBe(400);
    }
    await f.configure();
    const owner = await f.create();
    await f.write(owner, { action: "publish", report: report() });
    const current = await f.read();
    const operations = await Promise.allSettled([
      remote.retro({
        action: "finish",
        name: owner.name,
        tabId: owner.tabId,
        requestId: randomUUID(),
        expectedVersion: current.version,
        operatorInstruction: "Finish now",
      }),
      remote.publish(
        owner.artifact.id,
        { ...metadata(owner.artifact), expectedRevision: owner.artifact.revision },
        Buffer.from("<h1>Concurrent publication</h1>"),
      ),
    ]);
    expect(operations[0].status).toBe("fulfilled");
    const final = await f.client.get(owner.artifact.id);
    const bytes = await f.client.content(final.id, final.revision);
    await expect(
      remote.publish(
        final.id,
        { ...metadata(final), expectedRevision: final.revision },
        Buffer.from("Late edit"),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(await f.client.content(final.id, final.revision)).toEqual(bytes);
  },
);

test(
  "built CLI publishes retro HTML and reads settings, commands and history",
  { tags: ["retro-records-the-review", "publish"] },
  async () => {
    const f = await fixture();
    await f.configure();
    const html = join(f.directory, "report.html");
    await writeFile(html, "<h1>CLI report</h1>");
    const added = JSON.parse(
      (await f.cli("add", html, "--retro", "--name", "cli-retro")).stdout,
    ) as Artifact;
    expect(added.kind).toBe("retro");
    expect(JSON.parse((await f.cli("retro", "guide")).stdout).schema).toBeTruthy();
    expect(JSON.parse((await f.cli("retro", "settings")).stdout).configuration.memory.enabled).toBe(
      false,
    );
    const owner = await f.read("cli-retro");
    const file = join(f.directory, "command.json");
    await writeFile(
      file,
      JSON.stringify({
        action: "publish",
        name: "cli-retro",
        tabId: owner.tabId,
        expectedVersion: owner.version,
        requestId: randomUUID(),
        report: report(),
      }),
    );
    expect(JSON.parse((await f.cli("retro", "apply", file)).stdout).type).toBe("receipt");
    expect(
      JSON.parse((await f.cli("retro", "read", "cli-retro")).stdout).snapshot.report.summary,
    ).toBe("Reviewed synthetic sessions");
    await f.write(
      { name: "cli-retro", tabId: owner.tabId },
      { action: "finish", operatorInstruction: "Finish CLI report" },
    );
    expect(JSON.parse((await f.cli("retro", "history")).stdout).entries[0].artifact.id).toBe(
      added.id,
    );
  },
);

test(
  "built watch delivers durable requests and stops after conversational finish",
  { tags: ["retro-records-the-review"] },
  async () => {
    const f = await fixture();
    await f.configure();
    const owner = await f.create();
    await f.write(owner, { action: "publish", report: report() });
    const child = spawn(
      process.execPath,
      [resolve("packages/cli/dist/main.mjs"), "retro", "watch", owner.name],
      {
        env: {
          ...process.env,
          SCOPE_ENDPOINT: f.server.url,
          SCOPE_TOKEN: token,
          SCOPE_TOKEN_FILE: undefined,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    let diagnostics = "";
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      diagnostics += String(chunk);
    });
    const stopped = new Promise<number | null>((resolve) => child.once("close", resolve));
    cleanup.push(async () => {
      if (child.exitCode === null) child.kill("SIGTERM");
      await stopped;
    });
    await expect
      .poll(() => diagnostics, { timeout: 10000 })
      .toContain(`Listening for retrospective decisions on ${owner.name}`);
    await f.write(owner, {
      action: "request",
      findingId: null,
      text: "Verify the synthetic coverage",
    });
    await expect.poll(() => output, { timeout: 10000 }).toContain("Verify the synthetic coverage");
    const notices = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(notices[0].name).toBe(owner.name);
    expect(notices[0].text).toContain("Do not finish until the operator explicitly asks");
    const request = (await f.read()).requests[0];
    await f.write(owner, {
      action: "resolve-request",
      id: request.id,
      status: "answered",
      response: "Verified synthetic coverage.",
    });
    await f.write(owner, { action: "finish", operatorInstruction: "Please finish" });
    expect(await stopped).toBe(0);
  },
);

function spawnRetroWatch(
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  destination: string[],
) {
  const child = spawn(
    process.execPath,
    [resolve("packages/cli/dist/main.mjs"), "retro", "watch", name, ...destination],
    {
      env: {
        ...process.env,
        SCOPE_ENDPOINT: f.server.url,
        SCOPE_TOKEN: token,
        SCOPE_TOKEN_FILE: undefined,
      },
      cwd: f.directory,
    },
  );
  const output = { stdout: "", stderr: "" };
  child.stdout!.on("data", (chunk) => {
    output.stdout += String(chunk);
  });
  child.stderr!.on("data", (chunk) => {
    output.stderr += String(chunk);
  });
  const stopped = new Promise<void>((resolve) => child.once("close", () => resolve()));
  cleanup.push(async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    await stopped;
  });
  return { child, output };
}

test.for(["auto"])(
  "retro watch delivers requests to T3 in %s mode without changing the thread's modes",
  { tags: ["retro-records-the-review"] },
  async (runtimeMode) => {
    const f = await fixture();
    await f.configure();
    const owner = await f.create();
    await f.write(owner, { action: "publish", report: report() });
    const requests: { runtimeMode: string; interactionMode: string; message: { text: string } }[] =
      [];
    const t3 = createServer(async (request, response) => {
      if (request.headers.authorization !== "Bearer synthetic-t3-retro-token") {
        response.writeHead(401).end();
        return;
      }
      response.setHeader("Content-Type", "application/json");
      if (request.method === "GET")
        response.end(
          JSON.stringify({
            thread: { id: "retro-thread", runtimeMode, interactionMode: "default" },
          }),
        );
      else {
        let body = "";
        for await (const chunk of request) body += chunk;
        requests.push(JSON.parse(body));
        response.end("{}");
      }
    });
    await new Promise<void>((resolve) => t3.listen(0, "127.0.0.1", resolve));
    cleanup.push(async () => {
      t3.closeAllConnections();
      await new Promise<void>((resolve) => t3.close(() => resolve()));
    });
    const address = t3.address();
    if (!address || typeof address === "string") throw new Error("Missing address");
    const tokenFile = join(f.directory, "t3-token");
    await writeFile(tokenFile, "synthetic-t3-retro-token", { mode: 0o600 });
    const { output } = spawnRetroWatch(f, owner.name, [
      "--t3-thread",
      "retro-thread",
      "--t3-endpoint",
      `http://127.0.0.1:${address.port}`,
      "--t3-token-file",
      tokenFile,
    ]);
    await expect
      .poll(() => output.stderr, { timeout: 10000 })
      .toContain(`Listening for retrospective decisions on ${owner.name}`);
    await f.write(owner, { action: "request", findingId: null, text: "Check the T3 delivery" });
    await expect.poll(() => requests.length, { timeout: 10000 }).toBe(1);
    expect(requests[0]).toMatchObject({ runtimeMode, interactionMode: "default" });
    expect(requests[0].message.text).toContain("Check the T3 delivery");
  },
);

test(
  "paired hub forwards retrospective commands live, then rejects edits to completed HTML",
  { tags: ["retro-records-the-review"] },
  async () => {
    const f = await fixture();
    const state = await HubState.open(join(f.directory, "hub"));
    cleanup.push(async () => state.close());
    const connectionFile = join(f.directory, "hub-connection.json");
    await state.configure({ endpoint: "http://127.0.0.1:1", port: 1, connectionFile });
    const hub = await startPairedHub(state, 0);
    cleanup.push(hub.close);
    await state.configure({
      endpoint: hub.url,
      port: Number(new URL(hub.url).port),
      connectionFile,
    });
    const connection = decodeLocalConnection(JSON.parse(await readFile(connectionFile, "utf8")));
    const remote = new ScopeClient(hub.url, connection.token);
    const remotes = new Remotes(f.desktop, { url: f.server.url, token }, () => {});
    cleanup.push(async () => remotes.close());
    await remotes.start();
    await remotes.pair(state.pairUrl());
    await expect.poll(() => remotes.snapshot()[0]?.connection).toBe("connected");
    const machines = await remote.retro({ action: "settings" });
    expect(machines).toMatchObject({
      configuration: { version: 0 },
    });
    if (machines.type !== "configuration") throw new Error("Expected configuration.");
    const configured = await remote.retro({
      action: "configure",
      requestId: randomUUID(),
      expectedVersion: 0,
      configuration: {
        ...configuration(),
        sources: machines.configuration.sources.map((source) => ({
          ...source,
          included: source.id === "local",
          runtimes: ["codex"],
        })),
      },
    });
    expect(configured).toMatchObject({ configuration: { version: 1 } });
    const owner = await f.create();
    await f.write(owner, { action: "publish", report: report() });
    const snapshot = await f.read();
    await remote.retro({
      action: "finish",
      name: owner.name,
      tabId: owner.tabId,
      requestId: randomUUID(),
      expectedVersion: snapshot.version,
      operatorInstruction: "Finish from paired source",
    });
    expect(await remote.retro({ action: "history" })).toMatchObject({
      entries: [{ artifact: { id: owner.artifact.id } }],
    });
    await expect(
      remote.publish(
        owner.artifact.id,
        { ...metadata(owner.artifact), expectedRevision: owner.artifact.revision },
        Buffer.from("Late publication"),
      ),
    ).rejects.toMatchObject({ status: 409 });
    const malformed = await fetch(`${hub.url}/v1/retros`, {
      method: "POST",
      headers: { Authorization: `Bearer ${connection.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "settings", execute: "must reject" }),
    });
    expect(malformed.status).toBe(400);
  },
);
