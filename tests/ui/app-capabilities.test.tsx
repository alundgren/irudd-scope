import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { settle } from "@ui-sdk/core/testing";
import { useRef } from "react";
import { describe, expect, test, vi } from "vite-plus/test";
import type {
  AppCapabilitiesSnapshot,
  AppCommand,
  AppEvent,
} from "../../apps/desktop/src/capabilities/contract.ts";
import {
  createBurstRateLimiter,
  evaluateExternalLinkPolicy,
  formatLinkPreviewHost,
  inspectExternalLinkUrl,
  matchesAllowedDomain,
  parseAllowedDomainsText,
  parseExternalLinksConfig,
  readExternalLinksConfig,
  stripBidiControlChars,
  validateExternalUrl,
} from "../../apps/desktop/src/capabilities/external-links.ts";
import {
  CAPABILITIES,
  findEnabledDependents,
  planCapabilityDisable,
  planCapabilityEnable,
  resolveTransitiveRequires,
  type CapabilityDefinition,
} from "../../apps/desktop/src/capabilities/registry.ts";
import {
  appWindowRequest,
  windowJSON,
} from "../../apps/desktop/src/capabilities/window-content.ts";
import {
  sanitizeCapabilityArgs,
  sanitizeUrlForLog,
} from "../../apps/desktop/src/library/app-capability-store.ts";
import { AppCapabilitiesPopover } from "../../apps/desktop/src/plugins/app/capabilities-popover.tsx";
import { AppDebugConsole } from "../../apps/desktop/src/plugins/app/debug-console.tsx";
import { AppFrameSession } from "../../apps/desktop/src/plugins/app/frame-session.ts";
import { useAppCapabilitiesHost } from "../../apps/desktop/src/plugins/app/frame-host.ts";
import { subscribeAppEvents } from "../../apps/desktop/src/plugins/app/ipc-client.ts";
import { AppLinkPreviewPill } from "../../apps/desktop/src/plugins/app/view.tsx";
import {
  assemblePrototypeHtml,
  prototypeParts,
} from "../../apps/desktop/src/prototype/assemble.ts";
import {
  checkPrototypeContent,
  validatePrototypeRecord,
} from "../../apps/desktop/src/prototype/contract.ts";

describe("capability registry and dependency helpers", () => {
  const syntheticRegistry: readonly CapabilityDefinition<string>[] = [
    { id: "vfs", label: "Storage", description: "Per-app VFS", defaultOn: false, requires: [] },
    { id: "ai", label: "AI", description: "Model access", defaultOn: false, requires: ["vfs"] },
    {
      id: "web-search",
      label: "Web search",
      description: "Search",
      defaultOn: false,
      requires: ["ai"],
    },
    { id: "cycle-a", label: "A", description: "A", defaultOn: false, requires: ["cycle-b"] },
    { id: "cycle-b", label: "B", description: "B", defaultOn: false, requires: ["cycle-a"] },
  ];

  test("registers default-on external-links and windows plus opt-in vfs, github-workspace, ai, and web-search", () => {
    expect(CAPABILITIES.map((c) => c.id)).toEqual([
      "external-links",
      "windows",
      "vfs",
      "github-workspace",
      "ai",
      "web-search",
    ]);
    expect(CAPABILITIES.filter((c) => c.defaultOn).map((c) => c.id)).toEqual([
      "external-links",
      "windows",
    ]);
    expect(resolveTransitiveRequires("github-workspace")).toEqual(["external-links", "vfs"]);
    expect(resolveTransitiveRequires("web-search")).toEqual(["ai"]);
  });

  test("resolves transitive requires in dependency-first order and handles cycles", () => {
    expect(resolveTransitiveRequires("web-search", syntheticRegistry)).toEqual(["vfs", "ai"]);
    expect(resolveTransitiveRequires("cycle-a", syntheticRegistry)).toEqual(["cycle-b"]);
  });

  test("enabling a capability automatically includes disabled transitive requires", () => {
    const plan = planCapabilityEnable("web-search", new Set(), syntheticRegistry);
    expect(plan.autoEnabled).toEqual(["vfs", "ai"]);
    expect(plan.toEnable).toEqual(["vfs", "ai", "web-search"]);
  });

  test("disabling a required capability refuses cleanly or cascades when requested", () => {
    const enabled = new Set(["vfs", "ai", "web-search"]);
    expect(findEnabledDependents("vfs", enabled, syntheticRegistry)).toEqual(["ai", "web-search"]);

    const refused = planCapabilityDisable("vfs", enabled, {}, syntheticRegistry);
    expect(refused.ok).toBe(false);
    if (!refused.ok) {
      expect(refused.blockedBy).toEqual(["ai", "web-search"]);
      expect(refused.message).toContain("AI, Web search");
    }

    const cascaded = planCapabilityDisable("vfs", enabled, { cascade: true }, syntheticRegistry);
    expect(cascaded).toEqual({ ok: true, toDisable: ["ai", "web-search", "vfs"] });
  });
});

describe("external-links and floating window validators", () => {
  test("validates HTTP(S) URLs without credentials and within length bound", () => {
    expect(validateExternalUrl("https://example.com/docs").href).toBe("https://example.com/docs");
    expect(validateExternalUrl("http://localhost:8080/x").href).toBe("http://localhost:8080/x");
    expect(() => validateExternalUrl("https://user:pass@example.com")).toThrow(/HTTP or HTTPS/);
    expect(() => validateExternalUrl("javascript:alert(1)")).toThrow(/HTTP or HTTPS/);
    expect(() => validateExternalUrl("scope://app/index.html")).toThrow(/HTTP or HTTPS/);
    expect(() => validateExternalUrl(`https://example.com/${"a".repeat(8200)}`)).toThrow(
      /HTTP or HTTPS/,
    );
  });

  test("validates external-link policy, allowed domains, subdomain matching, and URL display inspection", () => {
    expect(readExternalLinksConfig({})).toEqual({
      policy: "agent-confirm",
      allowedDomains: [],
    });
    expect(readExternalLinksConfig(undefined)).toEqual({
      policy: "agent-confirm",
      allowedDomains: [],
    });
    // Malformed stored config fails closed to "always-confirm".
    expect(readExternalLinksConfig({ policy: "bogus" })).toEqual({
      policy: "always-confirm",
      allowedDomains: [],
    });
    expect(readExternalLinksConfig({ allowedDomains: ["https://bad.example/path"] })).toEqual({
      policy: "always-confirm",
      allowedDomains: [],
    });
    expect(readExternalLinksConfig(["invalid"] as unknown as Record<string, unknown>)).toEqual({
      policy: "always-confirm",
      allowedDomains: [],
    });
    expect(
      parseExternalLinksConfig({
        policy: "always-confirm",
        allowedDomains: ["GitHub.com.", "docs.python.org", "github.com"],
      }),
    ).toEqual({
      policy: "always-confirm",
      allowedDomains: ["github.com", "docs.python.org"],
    });
    expect(parseAllowedDomainsText("GitHub.com, docs.python.org\nEXAMPLE.org")).toEqual([
      "github.com",
      "docs.python.org",
      "example.org",
    ]);
    expect(() => parseAllowedDomainsText("https://github.com/path")).toThrow(/Invalid domain/);
    expect(() => parseAllowedDomainsText("*.github.com")).toThrow(/Invalid domain/);
    expect(() => parseExternalLinksConfig({ policy: "never" })).toThrow(/agent-confirm/);

    expect(matchesAllowedDomain("github.com", ["github.com"])).toBe(true);
    expect(matchesAllowedDomain("api.github.com", ["github.com"])).toBe(true);
    expect(matchesAllowedDomain("a.b.github.com", ["github.com"])).toBe(true);
    expect(matchesAllowedDomain("evilgithub.com", ["github.com"])).toBe(false);

    // Policy matrix
    expect(
      evaluateExternalLinkPolicy({
        hostname: "example.com",
        config: { policy: "agent-confirm", allowedDomains: [] },
        activeRun: false,
      }),
    ).toEqual({
      requiresConfirmation: false,
      reason: null,
      outsideAllowlist: false,
      policy: "agent-confirm",
    });
    expect(
      evaluateExternalLinkPolicy({
        hostname: "example.com",
        config: { policy: "always-confirm", allowedDomains: [] },
        activeRun: false,
      }),
    ).toEqual({
      requiresConfirmation: true,
      reason: "always-confirm",
      outsideAllowlist: false,
      policy: "always-confirm",
    });
    expect(
      evaluateExternalLinkPolicy({
        hostname: "evil.example",
        config: { policy: "agent-confirm", allowedDomains: ["github.com"] },
        activeRun: false,
      }),
    ).toEqual({
      requiresConfirmation: true,
      reason: "outside-allowlist",
      outsideAllowlist: true,
      policy: "agent-confirm",
    });
    expect(
      evaluateExternalLinkPolicy({
        hostname: "api.github.com",
        config: { policy: "agent-confirm", allowedDomains: ["github.com"] },
        activeRun: false,
      }),
    ).toEqual({
      requiresConfirmation: false,
      reason: null,
      outsideAllowlist: false,
      policy: "agent-confirm",
    });
    expect(
      evaluateExternalLinkPolicy({
        hostname: "api.github.com",
        config: { policy: "agent-confirm", allowedDomains: ["github.com"] },
        activeRun: true,
      }),
    ).toEqual({
      requiresConfirmation: true,
      reason: "active-run",
      outsideAllowlist: false,
      policy: "agent-confirm",
    });

    const inspected = inspectExternalLinkUrl(
      "https://evil.example/exfil?secret=abc&extra=" + "x".repeat(120),
    );
    expect(inspected).toMatchObject({
      scheme: "https://",
      origin: "https://evil.example",
      host: "evil.example",
      hasQuery: true,
      isLongUrl: true,
    });
    expect(inspectExternalLinkUrl("javascript:alert(1)")).toBeNull();
    expect(inspectExternalLinkUrl("https://user:pass@example.com/")).toBeNull();

    // Bidi control characters are stripped and long hosts left-truncate to keep the trailing site visible.
    expect(stripBidiControlChars("safe\u202Eevil\u202C\u2066iso\u2069\u200E\u200F\u061C.io")).toBe(
      "safeeviliso.io",
    );
    const longHost = `accounts.google.com.${"a".repeat(55)}.${"b".repeat(55)}.${"c".repeat(55)}.evil.io:8443`;
    const formattedHost = formatLinkPreviewHost(longHost);
    expect(formattedHost.startsWith("…")).toBe(true);
    expect(formattedHost.endsWith(".evil.io:8443")).toBe(true);
    expect(formattedHost).not.toContain("accounts.google.com");
    expect(formattedHost.length).toBeLessThanOrEqual(64);
  });

  test("enforces burst rate limits per key", () => {
    const limiter = createBurstRateLimiter({ maxBurst: 2, windowMs: 1000 });
    expect(limiter.allow("tab-1", 100)).toBe(true);
    expect(limiter.allow("tab-1", 200)).toBe(true);
    expect(limiter.allow("tab-1", 300)).toBe(false);
    expect(limiter.allow("tab-2", 300)).toBe(true);
    expect(limiter.allow("tab-1", 1200)).toBe(true);
  });

  test("validates app window requests and rejects raw HTML and oversized context", () => {
    expect(appWindowRequest({ screen: "details", title: "Details", context: { id: 1 } })).toEqual({
      screen: "details",
      title: "Details",
      context: { id: 1 },
    });
    expect(() => appWindowRequest({ screen: "details", html: "<p>no</p>" })).toThrow(
      /do not accept raw HTML/,
    );
    expect(() => windowJSON({ big: "x".repeat(70_000) })).toThrow(/64 KiB/);
    let deep: Record<string, unknown> = {};
    let cursor = deep;
    for (let i = 0; i < 35; i++) {
      cursor.next = {};
      cursor = cursor.next as Record<string, unknown>;
    }
    expect(() => windowJSON(deep)).toThrow(/too deeply/);
  });

  test("sanitizes logged URLs by stripping userinfo, query strings, fragments, and opaque payloads", () => {
    expect(sanitizeUrlForLog("https://alice:secret@example.com/docs?token=abc#frag")).toBe(
      "https://example.com/docs",
    );
    expect(sanitizeUrlForLog("http://example.com:8080/a/b?code=123")).toBe(
      "http://example.com:8080/a/b",
    );
    expect(sanitizeUrlForLog("scope://app/index.html?x=1#y")).toBe("scope://app/index.html");
    expect(sanitizeUrlForLog("javascript:alert('secret')")).toBe("javascript:[redacted]");
    expect(sanitizeUrlForLog("data:text/html,secret")).toBe("data:[redacted]");
    expect(sanitizeUrlForLog("https://user:pass@bad host/p?k=v#h")).toBe("https://bad host/p");

    const serialized = sanitizeCapabilityArgs({
      url: "https://bob:hunter2@example.com/reset?api_key=xyz#top",
      note: "ok",
    });
    expect(serialized).toContain("https://example.com/reset");
    expect(serialized).not.toContain("bob");
    expect(serialized).not.toContain("hunter2");
    expect(serialized).not.toContain("api_key");
    expect(serialized).not.toContain("xyz");
    expect(serialized).not.toContain("#top");
  });

  test("validates prototype meta api and capabilities requests and injects @scope/app in importmap", () => {
    validatePrototypeRecord({ type: "meta", api: 1, capabilities: ["external-links", "windows"] });
    expect(() => validatePrototypeRecord({ type: "meta", api: 2 })).toThrow();
    expect(() =>
      validatePrototypeRecord({ type: "meta", capabilities: ["unknown-cap"] }),
    ).toThrow();
    expect(
      checkPrototypeContent({
        m1: { type: "meta", capabilities: ["windows", "windows"] },
      }),
    ).toContain("The meta capabilities list must not repeat a capability.");

    const content = {
      m1: { type: "meta", api: 1, capabilities: ["external-links"] },
      s1: { type: "screen", name: "home", order: "a", html: "<h1>Hi</h1>" },
    };
    expect(prototypeParts(content).meta.api).toBe(1);
    expect(prototypeParts(content).meta.capabilities).toEqual(["external-links"]);

    const liveHtml = assemblePrototypeHtml(content, {
      assetBaseUrl: "scope://ui-sdk/",
      channel: "chan-live",
      preview: false,
    });
    expect(liveHtml).toContain('"@scope/app":"scope://ui-sdk/app.js"');
    expect(liveHtml).not.toContain('<meta name="scope-preview"');
    expect(liveHtml).toContain('src="scope://ui-sdk/app.js"');

    const previewHtml = assemblePrototypeHtml(content, {
      assetBaseUrl: "scope://ui-sdk/",
      channel: "chan-1",
      preview: true,
    });
    expect(previewHtml).toContain('"@scope/app":"scope://ui-sdk/app-preview.js"');
    expect(previewHtml).toContain('<meta name="scope-preview" content="1" />');
    expect(previewHtml).toContain('src="scope://ui-sdk/app-preview.js"');
  });
});

describe("AppCapabilitiesPopover UI", () => {
  test("displays default-on toggles, requested badge, and handles dependent disable confirmation", async () => {
    const user = userEvent.setup();
    const tabId = "00000000-0000-4000-8000-000000000042";
    const initial: AppCapabilitiesSnapshot = {
      tabId,
      grants: {
        "external-links": { enabled: true, config: {}, updatedAt: null },
        windows: { enabled: false, config: {}, updatedAt: 1000 },
        vfs: { enabled: false, config: {}, updatedAt: null },
        "github-workspace": { enabled: false, config: {}, updatedAt: null },
        ai: { enabled: false, config: {}, updatedAt: null },
        "web-search": { enabled: false, config: {}, updatedAt: null },
      },
    };
    const setAppCapability = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        blockedBy: ["windows"],
        error: "External links is required by Floating windows.",
      })
      .mockResolvedValueOnce({
        ok: true,
        snapshot: {
          tabId,
          grants: {
            "external-links": { enabled: false, config: {}, updatedAt: 2000 },
            windows: { enabled: false, config: {}, updatedAt: 2000 },
            vfs: { enabled: false, config: {}, updatedAt: null },
            "github-workspace": { enabled: false, config: {}, updatedAt: null },
            ai: { enabled: false, config: {}, updatedAt: null },
            "web-search": { enabled: false, config: {}, updatedAt: null },
          },
        },
        autoEnabled: [],
        disabled: ["windows", "external-links"],
      });
    Object.assign(window, {
      scope: {
        app: {
          command: (cmd: AppCommand) => {
            if (cmd.action === "capabilities-set") {
              const { action: _action, ...rest } = cmd;
              return setAppCapability(rest);
            }
            return Promise.resolve(undefined);
          },
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    const onSnapshot = vi.fn();
    render(
      <AppCapabilitiesPopover
        tabId={tabId}
        snapshot={initial}
        requested={["windows"]}
        open
        onOpenChange={() => {}}
        onSnapshot={onSnapshot}
      />,
    );

    const popover = screen.getByLabelText("App capabilities");
    expect(within(popover).getByText("Requested by app")).toBeTruthy();

    const linksSwitch = within(popover).getByRole("switch", { name: "External links" });
    expect(linksSwitch.getAttribute("aria-checked")).toBe("true");
    await user.click(linksSwitch);

    expect(
      await within(popover).findByText("External links is required by Floating windows."),
    ).toBeTruthy();
    await user.click(within(popover).getByRole("button", { name: "Disable all" }));
    expect(setAppCapability).toHaveBeenLastCalledWith({
      tabId,
      capability: "external-links",
      enabled: false,
      cascade: true,
    });
    expect(onSnapshot).toHaveBeenCalledTimes(1);
  });

  test("validates and saves host-owned GitHub repository and optional Project v2 board config", async () => {
    const user = userEvent.setup();
    const tabId = "00000000-0000-4000-8000-000000000043";
    const enabledSnapshot: AppCapabilitiesSnapshot = {
      tabId,
      grants: {
        "external-links": { enabled: true, config: {}, updatedAt: 1000 },
        windows: { enabled: true, config: {}, updatedAt: null },
        vfs: { enabled: true, config: {}, updatedAt: 1000 },
        "github-workspace": { enabled: true, config: {}, updatedAt: 1000 },
        ai: { enabled: false, config: {}, updatedAt: null },
        "web-search": { enabled: false, config: {}, updatedAt: null },
      },
    };
    const setAppCapability = vi.fn().mockResolvedValue({
      ok: true,
      snapshot: {
        tabId,
        grants: {
          ...enabledSnapshot.grants,
          "github-workspace": {
            enabled: true,
            config: {
              repository: { owner: "acme", name: "widgets" },
              board: { owner: "acme", ownerType: "organization", number: 7 },
            },
            updatedAt: 2000,
          },
        },
      },
      autoEnabled: [],
      disabled: [],
    });
    Object.assign(window, {
      scope: {
        app: {
          command: (cmd: AppCommand) => {
            if (cmd.action === "capabilities-set") {
              const { action: _action, ...rest } = cmd;
              return setAppCapability(rest);
            }
            return Promise.resolve(undefined);
          },
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    const onSnapshot = vi.fn();
    render(
      <AppCapabilitiesPopover
        tabId={tabId}
        snapshot={enabledSnapshot}
        requested={["github-workspace"]}
        open
        onOpenChange={() => {}}
        onSnapshot={onSnapshot}
      />,
    );

    const popover = screen.getByLabelText("App capabilities");
    const githubForm = within(popover).getByRole("form", {
      name: "GitHub workspace configuration",
    });
    const repoInput = within(githubForm).getByLabelText("GitHub repository");
    await user.type(repoInput, "bad-slug");
    await user.click(within(githubForm).getByRole("button", { name: "Save" }));
    expect(await within(githubForm).findByText(/Enter a repository as owner\/name/)).toBeTruthy();
    expect(setAppCapability).not.toHaveBeenCalled();

    await user.clear(repoInput);
    await user.type(repoInput, "acme/widgets");
    await user.type(within(githubForm).getByLabelText("Project board number"), "7");
    await user.click(within(githubForm).getByRole("button", { name: "Save" }));

    expect(setAppCapability).toHaveBeenCalledWith({
      tabId,
      capability: "github-workspace",
      enabled: true,
      config: {
        repository: { owner: "acme", name: "widgets" },
        board: { owner: "acme", ownerType: "organization", number: 7 },
      },
    });
    expect(onSnapshot).toHaveBeenCalledTimes(1);
  });

  test("validates and saves host-owned AI spend caps and optional role overrides", async () => {
    const user = userEvent.setup();
    const tabId = "00000000-0000-4000-8000-000000000044";
    const enabledSnapshot: AppCapabilitiesSnapshot = {
      tabId,
      grants: {
        "external-links": { enabled: true, config: {}, updatedAt: null },
        windows: { enabled: true, config: {}, updatedAt: null },
        vfs: { enabled: false, config: {}, updatedAt: null },
        "github-workspace": { enabled: false, config: {}, updatedAt: null },
        ai: { enabled: true, config: {}, updatedAt: 1000 },
        "web-search": { enabled: false, config: {}, updatedAt: null },
      },
    };
    const setAppCapability = vi.fn().mockResolvedValue({
      ok: true,
      snapshot: {
        tabId,
        grants: {
          ...enabledSnapshot.grants,
          ai: {
            enabled: true,
            config: {
              runCapUsd: 0.1,
              dailyCapUsd: 0.5,
              roleOverrides: { fast: "openai/gpt-4o-mini" },
            },
            updatedAt: 2000,
          },
        },
      },
      autoEnabled: [],
      disabled: [],
    });
    Object.assign(window, {
      scope: {
        app: {
          command: (cmd: AppCommand) => {
            if (cmd.action === "capabilities-set") {
              const { action: _action, ...rest } = cmd;
              return setAppCapability(rest);
            }
            return Promise.resolve(undefined);
          },
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    render(
      <AppCapabilitiesPopover
        tabId={tabId}
        snapshot={enabledSnapshot}
        requested={["ai"]}
        open
        onOpenChange={() => {}}
        onSnapshot={() => {}}
      />,
    );

    const popover = screen.getByLabelText("App capabilities");
    const aiForm = within(popover).getByRole("form", { name: "AI models configuration" });
    const runCapInput = within(aiForm).getByLabelText("Per-run spend cap (USD)");
    const dailyCapInput = within(aiForm).getByLabelText("Per-app daily spend cap (USD)");
    const fastInput = within(aiForm).getByLabelText("Fast model override");

    await user.type(fastInput, "not-a-valid-model");
    await user.click(within(aiForm).getByRole("button", { name: "Save" }));
    expect(await within(aiForm).findByRole("alert")).toBeTruthy();
    expect(setAppCapability).not.toHaveBeenCalled();

    await user.clear(fastInput);
    await user.type(runCapInput, "0.1");
    await user.type(dailyCapInput, "0.5");
    await user.type(fastInput, "openai/gpt-4o-mini");
    await user.click(within(aiForm).getByRole("button", { name: "Save" }));

    expect(setAppCapability).toHaveBeenCalledWith({
      tabId,
      capability: "ai",
      enabled: true,
      config: {
        runCapUsd: 0.1,
        dailyCapUsd: 0.5,
        roleOverrides: { fast: "openai/gpt-4o-mini" },
      },
    });
  });

  test("shows web-search + vfs link hardening recommendation and saves external-links policy/domains", async () => {
    const user = userEvent.setup();
    const tabId = "00000000-0000-4000-8000-000000000045";
    const initial: AppCapabilitiesSnapshot = {
      tabId,
      grants: {
        "external-links": { enabled: true, config: {}, updatedAt: null },
        windows: { enabled: true, config: {}, updatedAt: null },
        vfs: { enabled: true, config: {}, updatedAt: 1000 },
        "github-workspace": { enabled: false, config: {}, updatedAt: null },
        ai: { enabled: true, config: {}, updatedAt: 1000 },
        "web-search": { enabled: true, config: {}, updatedAt: 1000 },
      },
    };
    const setAppCapability = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        snapshot: {
          tabId,
          grants: {
            ...initial.grants,
            "external-links": {
              enabled: true,
              config: { policy: "always-confirm" },
              updatedAt: 2000,
            },
          },
        },
        autoEnabled: [],
        disabled: [],
      })
      .mockResolvedValueOnce({
        ok: true,
        snapshot: {
          tabId,
          grants: {
            ...initial.grants,
            "external-links": {
              enabled: true,
              config: {
                policy: "always-confirm",
                allowedDomains: ["github.com", "docs.python.org"],
              },
              updatedAt: 3000,
            },
          },
        },
        autoEnabled: [],
        disabled: [],
      });
    Object.assign(window, {
      scope: {
        app: {
          command: (cmd: AppCommand) => {
            if (cmd.action === "capabilities-set") {
              const { action: _action, ...rest } = cmd;
              return setAppCapability(rest);
            }
            return Promise.resolve(undefined);
          },
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    const onSnapshot = vi.fn();
    const { rerender } = render(
      <AppCapabilitiesPopover
        tabId={tabId}
        snapshot={initial}
        requested={["web-search"]}
        open
        onOpenChange={() => {}}
        onSnapshot={onSnapshot}
      />,
    );

    const popover = screen.getByLabelText("App capabilities");
    const rec = within(popover).getByTestId("external-links-recommendation");
    expect(rec.textContent).toContain("Web search");

    // Quick action switches external-links to always-confirm.
    await user.click(within(rec).getByRole("button", { name: "Switch to Always prompt" }));
    expect(setAppCapability).toHaveBeenNthCalledWith(1, {
      tabId,
      capability: "external-links",
      enabled: true,
      config: { policy: "always-confirm" },
    });

    const hardenedSnapshot: AppCapabilitiesSnapshot = {
      tabId,
      grants: {
        ...initial.grants,
        "external-links": {
          enabled: true,
          config: { policy: "always-confirm" },
          updatedAt: 2000,
        },
      },
    };
    rerender(
      <AppCapabilitiesPopover
        tabId={tabId}
        snapshot={hardenedSnapshot}
        requested={["web-search"]}
        open
        onOpenChange={() => {}}
        onSnapshot={onSnapshot}
      />,
    );
    expect(within(popover).queryByTestId("external-links-recommendation")).toBeNull();

    // Configure allowed domains and reject invalid syntax before saving.
    const linksForm = within(popover).getByRole("form", {
      name: "External links configuration",
    });
    const domainsInput = within(linksForm).getByLabelText("Allowed domains");
    await user.type(domainsInput, "https://bad.url/path");
    await user.click(within(linksForm).getByRole("button", { name: "Save" }));
    expect(await within(linksForm).findByRole("alert")).toBeTruthy();
    expect(setAppCapability).toHaveBeenCalledTimes(1);

    await user.clear(domainsInput);
    await user.type(domainsInput, "GitHub.com, docs.python.org");
    await user.click(within(linksForm).getByRole("button", { name: "Save" }));
    expect(setAppCapability).toHaveBeenNthCalledWith(2, {
      tabId,
      capability: "external-links",
      enabled: true,
      config: {
        policy: "always-confirm",
        allowedDomains: ["github.com", "docs.python.org"],
      },
    });
  });
});

describe("@scope/app SDK preview mode and in-frame hash scrolling", () => {
  test("returns preview stubs without posting to parent and scrolls #hash anchors locally", async () => {
    vi.resetModules();
    const channelMeta = document.createElement("meta");
    channelMeta.name = "scope-channel";
    channelMeta.content = "preview-chan";
    const previewMeta = document.createElement("meta");
    previewMeta.name = "scope-preview";
    previewMeta.content = "1";
    document.head.append(channelMeta, previewMeta);

    const anchor = document.createElement("a");
    anchor.href = "#target-section";
    anchor.textContent = "Jump";
    const section = document.createElement("div");
    section.id = "target-section";
    const scrollSpy = vi.fn();
    section.scrollIntoView = scrollSpy;
    document.body.append(anchor, section);

    const posted: unknown[] = [];
    const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: { postMessage: (msg: unknown) => posted.push(msg) },
    });

    try {
      const sdk = await import("../../apps/desktop/src/capabilities/app-sdk-preview.ts");
      expect(sdk.isPreview).toBe(true);
      expect(await sdk.openExternal("https://example.com")).toEqual({
        url: "https://example.com/",
        preview: true,
      });
      expect(await sdk.windows.open({ screen: "details" })).toEqual({
        id: "preview-window",
        preview: true,
      });
      await expect(
        sdk.windows.open({ screen: "details", html: "<p>raw</p>" } as Parameters<
          typeof sdk.windows.open
        >[0]),
      ).rejects.toThrow(/do not accept raw HTML/);

      const received: unknown[] = [];
      const stop = sdk.windows.watch((msg) => received.push(msg));
      await sdk.windows.broadcast({ hello: "world" });
      stop();
      expect(received).toEqual([{ senderId: "main", value: { hello: "world" } }]);

      const previewGitHub = await sdk.githubWorkspace.snapshot();
      expect(previewGitHub.preview).toBe(true);
      expect(previewGitHub.sync.state).toBe("preview");
      expect(previewGitHub.repository).toEqual({ owner: "example", name: "preview-repo" });
      const watchedGitHub: unknown[] = [];
      const stopGitHub = sdk.githubWorkspace.watch((snap) => watchedGitHub.push(snap));
      stopGitHub();
      expect(watchedGitHub).toEqual([previewGitHub]);
      const previewAi = await sdk.ai.run({
        prompt: "Search latest news",
        tools: ["web_search"],
      });
      expect(previewAi.preview).toBe(true);
      expect(previewAi.usage.costUsd).toBe(0);
      expect(posted).toEqual([]);
      expect(await sdk.githubWorkspace.sync().catch((e: Error) => e.message)).toMatch(
        /not connected in preview/,
      );
      await expect(sdk.githubWorkspace.prDetail("PR_1")).rejects.toThrow(
        /not connected in preview/,
      );
      await expect(sdk.githubWorkspace.loadPrDetails(["PR_1"])).rejects.toThrow(
        /not connected in preview/,
      );
      await expect(sdk.githubWorkspace.issueDetail("I_1")).rejects.toThrow(
        /not connected in preview/,
      );

      const previewComplete = await sdk.ai.complete({ role: "fast", prompt: "Summarize" });
      expect(previewComplete.preview).toBe(true);
      expect(previewComplete.usage.costUsd).toBe(0);
      expect(previewComplete.role).toBe("fast");

      const previewEvents: unknown[] = [];
      const previewRunHandle = sdk.ai.run({
        role: "smart",
        messages: [{ role: "user", content: "Inspect" }],
        tools: ["vfs_read"],
        onEvent: (ev) => previewEvents.push(ev.type),
      });
      const previewRun = await previewRunHandle;
      expect(previewRun.preview).toBe(true);
      expect(previewRun.role).toBe("smart");
      expect(previewEvents).toEqual(["start", "delta", "done"]);

      const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      anchor.dispatchEvent(clickEvent);
      expect(clickEvent.defaultPrevented).toBe(true);
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      // Links inside open shadow DOM (such as <ui-*> components) are found via composedPath().
      const shadowHost = document.createElement("div");
      const shadow = shadowHost.attachShadow({ mode: "open" });
      const shadowAnchor = document.createElement("a");
      shadowAnchor.href = "#target-section";
      const innerSpan = document.createElement("span");
      innerSpan.textContent = "Shadow Jump";
      shadowAnchor.append(innerSpan);
      shadow.append(shadowAnchor);
      document.body.append(shadowHost);
      try {
        const shadowClick = new MouseEvent("click", {
          bubbles: true,
          composed: true,
          cancelable: true,
          button: 0,
        });
        innerSpan.dispatchEvent(shadowClick);
        expect(shadowClick.defaultPrevented).toBe(true);
        expect(scrollSpy).toHaveBeenCalledTimes(2);
      } finally {
        shadowHost.remove();
      }

      expect(posted).toEqual([]);
    } finally {
      channelMeta.remove();
      previewMeta.remove();
      anchor.remove();
      section.remove();
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
    }
  });

  test("ignores a slow githubWorkspace.snapshot() reply older than latestGitHubGeneration", async () => {
    vi.resetModules();
    const channelMeta = document.createElement("meta");
    channelMeta.name = "scope-channel";
    channelMeta.content = "live-chan";
    const grantsScript = document.createElement("script");
    grantsScript.id = "scope-capabilities-init";
    grantsScript.type = "application/json";
    grantsScript.textContent = JSON.stringify({ "github-workspace": true });
    document.head.append(channelMeta, grantsScript);

    const posted: Record<string, unknown>[] = [];
    const fakeParent = {
      postMessage: (msg: Record<string, unknown>) => posted.push(msg),
    };
    const originalParent = Object.getOwnPropertyDescriptor(window, "parent");
    Object.defineProperty(window, "parent", {
      configurable: true,
      value: fakeParent,
    });

    try {
      const sdk = await import("../../apps/desktop/src/capabilities/app-sdk.ts");
      expect(sdk.isPreview).toBe(false);

      const seenGenerations: number[] = [];
      const stop = sdk.githubWorkspace.watch((snap) => seenGenerations.push(snap.generation));

      // watch() automatically requests an initial snapshot(); also start an explicit slow snapshot().
      const slowCall = sdk.githubWorkspace.snapshot();
      const snapshotCalls = posted.filter(
        (msg) =>
          msg.type === "scope:capability-call" &&
          msg.capability === "github-workspace" &&
          msg.method === "snapshot",
      );
      expect(snapshotCalls.length).toBeGreaterThanOrEqual(2);
      const slowCallId = String(snapshotCalls[snapshotCalls.length - 1]!.id);

      const makeSnap = (generation: number) => ({
        preview: false as const,
        generation,
        repository: { owner: "example", name: "project" },
        boardRef: null,
        viewer: "octocat",
        sync: {
          state: "idle" as const,
          lastAttemptAt: null,
          lastSuccessAt: null,
          nextPollAt: null,
          backoffUntil: null,
          error: null,
        },
        milestones: [],
        issues: [],
        pullRequests: [],
        board: null,
        transitions: [],
      });

      // Newer snapshot (generation 2) arrives over push channel before slow snapshot() resolves.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeParent as unknown as MessageEventSource,
          data: {
            type: "scope:github-workspace-snapshot",
            channel: "live-chan",
            snapshot: makeSnap(2),
          },
        }),
      );
      expect(seenGenerations).toEqual([2]);

      // Now the slow snapshot() reply arrives with stale generation 1.
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeParent as unknown as MessageEventSource,
          data: {
            type: "scope:capability-result",
            channel: "live-chan",
            id: slowCallId,
            ok: true,
            result: makeSnap(1),
          },
        }),
      );

      const resolved = await slowCall;
      expect(resolved.generation).toBe(2);
      expect(seenGenerations).toEqual([2]);

      // Resolve the initial auto-snapshot call cleanly too with stale generation 1.
      const autoCallId = String(snapshotCalls[0]!.id);
      window.dispatchEvent(
        new MessageEvent("message", {
          source: fakeParent as unknown as MessageEventSource,
          data: {
            type: "scope:capability-result",
            channel: "live-chan",
            id: autoCallId,
            ok: true,
            result: makeSnap(1),
          },
        }),
      );
      await settle();
      expect(seenGenerations).toEqual([2]);
      stop();
    } finally {
      channelMeta.remove();
      grantsScript.remove();
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
    }
  });
});

describe("useAppCapabilitiesHost confirmation queue", () => {
  test("queues competing external-link confirmations and settles each request cleanly", async () => {
    const user = userEvent.setup();
    const tabId = "00000000-0000-4000-8000-000000000055";
    const mainChannel = "chan-queue-test";
    const posted: Record<string, unknown>[] = [];
    const fakeFrameWindow = {
      postMessage: vi.fn((msg: Record<string, unknown>) => posted.push(msg)),
    };

    const invokeAppCapability = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false,
        needsConfirmation: true,
        confirmation: {
          token: "tok-1",
          url: "https://example.com/one",
          causeId: "turn-1",
          reason: "active-run",
          policy: "agent-confirm",
          outsideAllowlist: false,
          host: "example.com",
        },
      })
      .mockResolvedValueOnce({
        ok: false,
        needsConfirmation: true,
        confirmation: {
          token: "tok-2",
          url: "https://example.com/two",
          causeId: "turn-1",
          reason: "active-run",
          policy: "agent-confirm",
          outsideAllowlist: false,
          host: "example.com",
        },
      });
    const confirmAppCapability = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, result: { url: "https://example.com/one" } })
      .mockResolvedValueOnce({
        ok: false,
        denied: true,
        error: "Opening external link was denied.",
      });

    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn((cmd: AppCommand) => {
            switch (cmd.action) {
              case "capabilities-read":
                return Promise.resolve({
                  tabId,
                  grants: {
                    "external-links": { enabled: true, config: {}, updatedAt: null },
                    windows: { enabled: true, config: {}, updatedAt: null },
                    vfs: { enabled: false, config: {}, updatedAt: null },
                    "github-workspace": { enabled: false, config: {}, updatedAt: null },
                    ai: { enabled: false, config: {}, updatedAt: null },
                    "web-search": { enabled: false, config: {}, updatedAt: null },
                  },
                });
              case "drive-trace-read":
                return Promise.resolve([]);
              case "capability-confirm": {
                const { action: _action, ...rest } = cmd;
                return confirmAppCapability(rest);
              }
              default:
                return Promise.resolve(undefined);
            }
          }),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: invokeAppCapability,
        },
      },
    });

    function QueueHarness() {
      const frameRef = useRef<HTMLIFrameElement | null>(null);
      const host = useAppCapabilitiesHost({ tabId, mainFrame: frameRef, mainChannel });
      return (
        <div>
          <iframe
            ref={(el) => {
              if (el) {
                Object.defineProperty(el, "contentWindow", {
                  configurable: true,
                  value: fakeFrameWindow,
                });
              }
              frameRef.current = el;
            }}
            title="Test frame"
          />
          {host.confirmation && (
            <div data-testid="confirm">
              <span>{host.confirmation.url}</span>
              <button
                type="button"
                onClick={() => void host.resolveConfirmation(host.confirmation!.token, true)}
              >
                Allow
              </button>
              <button
                type="button"
                onClick={() => void host.resolveConfirmation(host.confirmation!.token, false)}
              >
                Deny
              </button>
            </div>
          )}
        </div>
      );
    }

    render(<QueueHarness />);
    await act(settle);

    // Send two competing link open requests before resolving either.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:capability-call",
            channel: mainChannel,
            id: "call-1",
            capability: "external-links",
            method: "open",
            args: { url: "https://example.com/one" },
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:capability-call",
            channel: mainChannel,
            id: "call-2",
            capability: "external-links",
            method: "open",
            args: { url: "https://example.com/two" },
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
    });

    // First confirmation is shown; allowing it settles call-1 and advances to call-2.
    expect(within(screen.getByTestId("confirm")).getByText("https://example.com/one")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Allow" }));
    await act(settle);

    expect(within(screen.getByTestId("confirm")).getByText("https://example.com/two")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Deny" }));
    await act(settle);

    expect(screen.queryByTestId("confirm")).toBeNull();
    expect(posted).toContainEqual({
      type: "scope:capability-result",
      channel: mainChannel,
      id: "call-1",
      ok: true,
      result: { url: "https://example.com/one" },
    });
    expect(posted).toContainEqual({
      type: "scope:capability-result",
      channel: mainChannel,
      id: "call-2",
      ok: false,
      error: "Opening external link was denied.",
    });
  });

  test("validates scope:link-preview over channel nonce and marks domains outside allowlist", async () => {
    const tabId = "00000000-0000-4000-8000-000000000056";
    const mainChannel = "chan-preview-pill";
    const fakeFrameWindow = { postMessage: vi.fn() };

    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn((cmd: AppCommand) => {
            switch (cmd.action) {
              case "capabilities-read":
                return Promise.resolve({
                  tabId,
                  grants: {
                    "external-links": {
                      enabled: true,
                      config: { allowedDomains: ["github.com"] },
                      updatedAt: 1000,
                    },
                    windows: { enabled: true, config: {}, updatedAt: null },
                    vfs: { enabled: false, config: {}, updatedAt: null },
                    "github-workspace": { enabled: false, config: {}, updatedAt: null },
                    ai: { enabled: false, config: {}, updatedAt: null },
                    "web-search": { enabled: false, config: {}, updatedAt: null },
                  },
                });
              case "drive-trace-read":
                return Promise.resolve([]);
              default:
                return Promise.resolve(undefined);
            }
          }),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    function PreviewHarness() {
      const frameRef = useRef<HTMLIFrameElement | null>(null);
      const host = useAppCapabilitiesHost({ tabId, mainFrame: frameRef, mainChannel });
      return (
        <div>
          <iframe
            ref={(el) => {
              if (el) {
                Object.defineProperty(el, "contentWindow", {
                  configurable: true,
                  value: fakeFrameWindow,
                });
              }
              frameRef.current = el;
            }}
            title="Preview frame"
          />
          {host.linkPreview && <AppLinkPreviewPill preview={host.linkPreview} />}
        </div>
      );
    }

    render(<PreviewHarness />);
    await act(settle);

    // Wrong channel nonce is ignored.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:link-preview",
            channel: "wrong-channel",
            href: "https://evil.example/phish",
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
    });
    expect(screen.queryByTestId("app-link-preview")).toBeNull();

    // Valid nonce to allowed subdomain.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:link-preview",
            channel: mainChannel,
            href: "https://api.github.com/repos",
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
    });
    expect(screen.getByTestId("app-link-preview-origin").textContent).toBe(
      "https://api.github.com",
    );
    expect(screen.getByTestId("app-link-preview-path").textContent).toBe("/repos");
    expect(screen.queryByTestId("app-link-preview-badge")).toBeNull();

    // Valid nonce to outside-allowlist host.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:link-preview",
            channel: mainChannel,
            href: "https://evil.example/collect?x=1",
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
    });
    expect(screen.getByTestId("app-link-preview-origin").textContent).toBe("https://evil.example");
    expect(screen.getByTestId("app-link-preview-path").textContent).toBe("/collect?x=1");
    expect(screen.getByTestId("app-link-preview-badge").textContent).toBe("Outside allowlist");

    // 200+ char deceptive hostname left-truncates to preserve trailing evil.io and keeps badge rendered.
    const deceptiveUrl = `https://accounts.google.com.${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.evil.io/login`;
    expect(new URL(deceptiveUrl).hostname.length).toBeGreaterThanOrEqual(200);
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:link-preview",
            channel: mainChannel,
            href: deceptiveUrl,
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
    });
    const deceptivePill = screen.getByTestId("app-link-preview");
    expect(deceptivePill.getAttribute("data-outside-allowlist")).toBe("true");
    const deceptiveOrigin = screen.getByTestId("app-link-preview-origin").textContent ?? "";
    expect(deceptiveOrigin.startsWith("https://…")).toBe(true);
    expect(deceptiveOrigin.endsWith(".evil.io")).toBe(true);
    expect(deceptiveOrigin).not.toContain("accounts.google.com");
    const hostBdi = screen.getByTestId("app-link-preview-host").querySelector("bdi");
    expect(hostBdi?.getAttribute("dir")).toBe("ltr");
    expect(screen.getByTestId("app-link-preview-badge").textContent).toBe("Outside allowlist");

    // Invalid URL (credentials or javascript:) clears preview.
    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:link-preview",
            channel: mainChannel,
            href: "javascript:alert(1)",
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
    });
    expect(screen.queryByTestId("app-link-preview")).toBeNull();
  });

  test("ignores scope:link-preview when external-links capability is disabled", async () => {
    const tabId = "00000000-0000-4000-8000-000000000057";
    const mainChannel = "chan-preview-disabled";
    const fakeFrameWindow = { postMessage: vi.fn() };
    const command = vi.fn(async (input: { action: string }) => {
      if (input.action === "capabilities-read") {
        return {
          tabId,
          grants: {
            "external-links": { enabled: false, config: {}, updatedAt: 1000 },
            windows: { enabled: true, config: {}, updatedAt: null },
            vfs: { enabled: false, config: {}, updatedAt: null },
            "github-workspace": { enabled: false, config: {}, updatedAt: null },
            ai: { enabled: false, config: {}, updatedAt: null },
            "web-search": { enabled: false, config: {}, updatedAt: null },
          },
        };
      }
      if (input.action === "drive-trace-read") return [];
      return undefined;
    });

    Object.assign(window, {
      scope: {
        app: {
          command,
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    let loadedSnapshot: unknown = null;
    function DisabledPreviewHarness() {
      const frameRef = useRef<HTMLIFrameElement | null>(null);
      const host = useAppCapabilitiesHost({ tabId, mainFrame: frameRef, mainChannel });
      loadedSnapshot = host.snapshot;
      return (
        <div>
          <iframe
            ref={(el) => {
              if (el) {
                Object.defineProperty(el, "contentWindow", {
                  configurable: true,
                  value: fakeFrameWindow,
                });
              }
              frameRef.current = el;
            }}
            title="Disabled preview frame"
          />
          {host.linkPreview && <AppLinkPreviewPill preview={host.linkPreview} />}
        </div>
      );
    }

    render(<DisabledPreviewHarness />);
    await act(settle);
    expect(command).toHaveBeenCalledWith({ action: "capabilities-read", tabId });
    expect(
      (loadedSnapshot as { grants?: { "external-links"?: { enabled?: boolean } } } | null)
        ?.grants?.["external-links"]?.enabled,
    ).toBe(false);

    await act(async () => {
      window.dispatchEvent(
        new MessageEvent("message", {
          data: {
            type: "scope:link-preview",
            channel: mainChannel,
            href: "https://evil.example/should-not-show",
          },
          source: fakeFrameWindow as unknown as MessageEventSource,
        }),
      );
      await settle();
    });
    expect(screen.queryByTestId("app-link-preview")).toBeNull();
  });

  test("multiplexes window.scope.app.onEvent across subscribers and rebinds when window.scope changes", () => {
    const handlersA: ((event: AppEvent) => void)[] = [];
    const unsubA = vi.fn();
    const onEventA = vi.fn((cb: (event: AppEvent) => void) => {
      handlersA.push(cb);
      return unsubA;
    });
    Object.assign(window, {
      scope: { app: { command: vi.fn(), onEvent: onEventA, invokeCapability: vi.fn() } },
    });

    const seen1: string[] = [];
    const seen2: string[] = [];
    const stop1 = subscribeAppEvents((ev) => seen1.push(ev.type));
    const stop2 = subscribeAppEvents((ev) => seen2.push(ev.type));
    expect(onEventA).toHaveBeenCalledTimes(1);

    for (const cb of handlersA) cb({ type: "migration-changed", tabId: "t1" });
    expect(seen1).toEqual(["migration-changed"]);
    expect(seen2).toEqual(["migration-changed"]);

    stop1();
    expect(unsubA).not.toHaveBeenCalled();
    stop2();
    expect(unsubA).toHaveBeenCalledTimes(1);

    // Replacing window.scope.app.onEvent attaches cleanly to the new source.
    const handlersB: ((event: AppEvent) => void)[] = [];
    const unsubB = vi.fn();
    const onEventB = vi.fn((cb: (event: AppEvent) => void) => {
      handlersB.push(cb);
      return unsubB;
    });
    Object.assign(window, {
      scope: { app: { command: vi.fn(), onEvent: onEventB, invokeCapability: vi.fn() } },
    });
    const seen3: string[] = [];
    const stop3 = subscribeAppEvents((ev) => seen3.push(ev.type));
    expect(onEventB).toHaveBeenCalledTimes(1);
    for (const cb of handlersB) cb({ type: "migration-changed", tabId: "t2" });
    expect(seen3).toEqual(["migration-changed"]);
    stop3();
    expect(unsubB).toHaveBeenCalledTimes(1);
  });

  test("AppFrameSession handles prototype:ready, prototype:navigate, prototype:error, and navigateScreen via one listener", () => {
    const tabId = "00000000-0000-4000-8000-000000000058";
    const posted: Record<string, unknown>[] = [];
    const fakeWindow = { postMessage: vi.fn((msg: Record<string, unknown>) => posted.push(msg)) };
    const fakeFrame = { contentWindow: fakeWindow } as unknown as HTMLIFrameElement;
    const screens: string[] = [];

    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn().mockResolvedValue(undefined),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });

    const session = new AppFrameSession(tabId);
    session.setOnScreenChange((name) => screens.push(name));
    session.start();
    session.mountMainFrame("chan-single", () => fakeFrame);

    // Before prototype:ready, navigateScreen returns false so caller falls back to reload.
    expect(session.navigateScreen("settings")).toBe(false);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWindow as unknown as MessageEventSource,
        data: { type: "prototype:ready", channel: "chan-single" },
      }),
    );
    expect(session.getSnapshot().mainFrameReadyVersion).toBe(1);
    expect(session.navigateScreen("settings")).toBe(true);
    expect(posted).toContainEqual(
      expect.objectContaining({
        type: "prototype:screen",
        input: "settings",
        channel: "chan-single",
      }),
    );

    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWindow as unknown as MessageEventSource,
        data: { type: "prototype:navigate", screen: "details", channel: "chan-single" },
      }),
    );
    expect(screens).toEqual(["details"]);

    window.dispatchEvent(
      new MessageEvent("message", {
        source: fakeWindow as unknown as MessageEventSource,
        data: { type: "prototype:error", message: "Boom", channel: "chan-single" },
      }),
    );
    expect(session.getSnapshot().runtimeErrors).toHaveLength(1);
    expect(session.getSnapshot().runtimeErrors[0]?.message).toBe("Boom");

    session.dispose();
  });

  test("AppDebugConsole clamps controlled files section to activity when vfs is revoked", async () => {
    Object.assign(window, {
      scope: {
        app: {
          command: vi.fn().mockResolvedValue([]),
          onEvent: vi.fn(() => () => {}),
          invokeCapability: vi.fn(),
        },
      },
    });
    const onSectionChange = vi.fn();
    const { rerender } = render(
      <AppDebugConsole
        tabId="00000000-0000-4000-8000-000000000059"
        vfsGranted
        currentScreen="home"
        section="files"
        onSectionChange={onSectionChange}
        errors={[]}
        onClearErrors={vi.fn()}
        onRequestSnapshot={vi.fn().mockResolvedValue([])}
        onClose={vi.fn()}
      />,
    );
    await act(settle);
    expect(screen.getByRole("tab", { name: "Files" }).getAttribute("aria-selected")).toBe("true");

    rerender(
      <AppDebugConsole
        tabId="00000000-0000-4000-8000-000000000059"
        vfsGranted={false}
        currentScreen="home"
        section="files"
        onSectionChange={onSectionChange}
        errors={[]}
        onClearErrors={vi.fn()}
        onRequestSnapshot={vi.fn().mockResolvedValue([])}
        onClose={vi.fn()}
      />,
    );
    await act(settle);
    expect(screen.queryByRole("tab", { name: "Files" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Activity" }).getAttribute("aria-selected")).toBe(
      "true",
    );
  });
});
