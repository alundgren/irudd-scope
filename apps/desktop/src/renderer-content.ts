import { protocol } from "electron";
import { readFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";

const mediaTypes: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

/**
 * Serves the renderer at scope://app/ and the ui-sdk bundle for sandboxed
 * prototype frames at scope://ui-sdk/. Separate hosts let a frame's content
 * policy allow the bundle without allowing the application's own files.
 */
export function serveRendererContent(directories: { app: string; uiSdk: string }): void {
  const hosts = new Map([
    ["app", { directory: directories.app, shared: false }],
    // Sandboxed prototype frames have an opaque origin and import these modules cross-origin.
    ["ui-sdk", { directory: directories.uiSdk, shared: true }],
  ]);
  protocol.handle("scope", async (request) => {
    const url = new URL(request.url);
    const host = hosts.get(url.host);
    if (!host || !["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 404 });
    const file = resolve(
      host.directory,
      `.${decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)}`,
    );
    if (!file.startsWith(resolve(host.directory) + sep)) return new Response(null, { status: 404 });
    try {
      return new Response(new Uint8Array(await readFile(file)), {
        headers: {
          "Content-Type": mediaTypes[extname(file)] ?? "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          ...(host.shared ? { "Access-Control-Allow-Origin": "*" } : {}),
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}
