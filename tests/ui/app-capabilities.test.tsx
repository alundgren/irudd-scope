import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, test, vi } from "vite-plus/test";
import type { AppCapabilitiesSnapshot } from "../../apps/desktop/src/capabilities/contract.ts";
import {
  createBurstRateLimiter,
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
import { AppCapabilitiesPopover } from "../../apps/desktop/src/plugins/app/capabilities-popover.tsx";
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

  test("registers default-on external-links and windows", () => {
    expect(CAPABILITIES.map((c) => c.id)).toEqual(["external-links", "windows"]);
    expect(CAPABILITIES.every((c) => c.defaultOn && c.requires.length === 0)).toBe(true);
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

    const previewHtml = assemblePrototypeHtml(content, {
      assetBaseUrl: "scope://ui-sdk/",
      channel: "chan-1",
      preview: true,
    });
    expect(previewHtml).toContain('"@scope/app":"scope://ui-sdk/app.js"');
    expect(previewHtml).toContain('<meta name="scope-preview" content="1" />');
    expect(previewHtml).toContain('src="scope://ui-sdk/app.js"');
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
          },
        },
        autoEnabled: [],
        disabled: ["windows", "external-links"],
      });
    Object.assign(window, { scope: { setAppCapability } });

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
      const sdk = await import("../../apps/desktop/src/capabilities/app-sdk.ts");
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
        sdk.windows.open({ screen: "details", html: "<p>raw</p>" } as never),
      ).rejects.toThrow(/do not accept raw HTML/);

      const received: unknown[] = [];
      const stop = sdk.windows.watch((msg) => received.push(msg));
      await sdk.windows.broadcast({ hello: "world" });
      stop();
      expect(received).toEqual([{ senderId: "main", value: { hello: "world" } }]);

      const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      anchor.dispatchEvent(clickEvent);
      expect(clickEvent.defaultPrevented).toBe(true);
      expect(scrollSpy).toHaveBeenCalledTimes(1);

      expect(posted).toEqual([]);
    } finally {
      channelMeta.remove();
      previewMeta.remove();
      anchor.remove();
      section.remove();
      if (originalParent) Object.defineProperty(window, "parent", originalParent);
    }
  });
});
