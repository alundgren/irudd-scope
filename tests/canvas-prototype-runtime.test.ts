import { expect, test } from "vite-plus/test";
import { rm } from "node:fs/promises";
import type { Page } from "@playwright/test";
import { desktopFixture } from "./desktop-fixture.ts";

const prototype = `<!doctype html>
<html>
  <head>
    <link rel="stylesheet" href="scope://ui-sdk/web.css" />
    <script type="module" src="scope://ui-sdk/runtime.js"></script>
    <script type="module" src="scope://ui-sdk/web.js"></script>
    <script type="application/json" data-prototype-data="plan">{"name":"Starter"}</script>
  </head>
  <body>
    <ui-button><button>Save changes</button></ui-button>
    <label>Airplane mode <ui-switch><ui-switch-thumb></ui-switch-thumb></ui-switch></label>
    <script type="module">
      import { getData } from "scope://ui-sdk/runtime.js";
      await customElements.whenDefined("ui-switch");
      let parentScope;
      try {
        parentScope = typeof window.parent.scope;
      } catch (error) {
        parentScope = error.name;
      }
      const read = (url) => fetch(url).then((response) => response.ok, () => false);
      window.parent.postMessage(
        {
          type: "test:ready",
          parentScope,
          plan: getData("plan"),
          sdkStyles: await read("scope://ui-sdk/web.css"),
          appFiles: await read("scope://app/index.html"),
        },
        "*",
      );
      setTimeout(() => {
        throw new Error("Prototype script failed");
      });
    </script>
  </body>
</html>`;

// The policy a prototype frame carries: the scope scheme cannot tell frames apart,
// so this is what keeps the frame to scope://ui-sdk and out of scope://app.
const policy = [
  "default-src 'none'",
  "script-src scope://ui-sdk 'unsafe-inline'",
  "style-src scope://ui-sdk 'unsafe-inline'",
  "connect-src scope://ui-sdk",
  "img-src data: blob:",
].join("; ");

type Reply = { ok: boolean; result?: unknown; error?: string };

function command(page: Page, type: string, input?: unknown) {
  return page.evaluate(
    ({ type, input }) => {
      const frame = document.querySelector<HTMLIFrameElement>("iframe[data-test-prototype]")!;
      const id = crypto.randomUUID();
      return new Promise<Reply>((resolve) => {
        const listener = (event: MessageEvent) => {
          if (event.source !== frame.contentWindow || event.data?.id !== id) return;
          window.removeEventListener("message", listener);
          resolve(event.data);
        };
        window.addEventListener("message", listener);
        frame.contentWindow!.postMessage({ type, id, input }, "*");
      });
    },
    { type, input },
  );
}

const messages = (page: Page, type: string) =>
  page.evaluate(
    (type) =>
      (window as unknown as { prototypeMessages: { type: string }[] }).prototypeMessages.filter(
        (message) => message.type === type,
      ),
    type,
  );

test(
  "sandboxed prototypes load the bundled ui-sdk offline and reach the host only through messages",
  { tags: ["no-lost-updates"], timeout: 90_000 },
  async () => {
    const f = await desktopFixture({ hideInitialPrompts: true });
    const application = await f.launch();
    try {
      const page = await application.firstWindow();
      await page.getByRole("heading", { name: "Things your agents leave for you" }).waitFor();

      const sharing = await page.evaluate(async () => {
        const allowed = async (url: string) =>
          (await fetch(url)).headers.get("Access-Control-Allow-Origin");
        return {
          scope: typeof (window as unknown as { scope?: unknown }).scope,
          sdk: await allowed("scope://ui-sdk/web.js"),
          runtime: await allowed("scope://ui-sdk/runtime.js"),
          app: await allowed("scope://app/index.html"),
        };
      });
      expect(sharing).toEqual({ scope: "object", sdk: "*", runtime: "*", app: null });

      await page.evaluate(
        ({ srcdoc, policy }) => {
          const received: unknown[] = [];
          (window as unknown as { prototypeMessages: unknown[] }).prototypeMessages = received;
          const frame = document.createElement("iframe");
          frame.dataset.testPrototype = "";
          frame.setAttribute("sandbox", "allow-scripts allow-forms");
          frame.setAttribute("csp", policy);
          frame.srcdoc = srcdoc;
          // Chromium pauses frames of offscreen cross-origin iframes, which delays upgrades.
          frame.style.cssText = "position: fixed; inset: 0 auto auto 0; z-index: 9999";
          window.addEventListener("message", (event) => {
            if (event.source === frame.contentWindow) received.push(event.data);
          });
          document.body.append(frame);
        },
        { srcdoc: prototype, policy },
      );

      await expect.poll(() => messages(page, "test:ready"), { timeout: 30_000 }).toHaveLength(1);
      const [ready] = await messages(page, "test:ready");
      expect(ready).toEqual({
        type: "test:ready",
        parentScope: "SecurityError",
        plan: { name: "Starter" },
        sdkStyles: true,
        appFiles: false,
      });

      // The agent in runtime.js lists elements that web.js upgraded, so both share one core.
      await expect
        .poll(async () => (await command(page, "prototype:snapshot")).result)
        .toEqual([
          expect.objectContaining({ component: "button", label: "Save changes" }),
          expect.objectContaining({ component: "switch", label: "Airplane mode", checked: false }),
        ]);

      const acted = await command(page, "prototype:act", {
        steps: [{ ref: "Airplane mode", action: "setChecked", args: [true] }],
      });
      expect(acted).toMatchObject({ ok: true, result: { ok: true } });
      const found = await command(page, "prototype:query", { text: "Airplane mode" });
      expect(found.result).toContainEqual(
        expect.objectContaining({ component: "switch", checked: true }),
      );

      await expect
        .poll(() => messages(page, "prototype:error"))
        .toContainEqual({
          type: "prototype:error",
          message: expect.stringContaining("Prototype script failed"),
        });
      const errors = await command(page, "prototype:errors");
      expect(errors.result).toEqual([expect.stringContaining("Prototype script failed")]);
    } finally {
      await application.close();
      await rm(f.directory, { recursive: true, force: true });
    }
  },
);
