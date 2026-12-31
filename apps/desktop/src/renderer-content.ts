import { protocol, session } from "electron";
import { readFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";

/**
 * In-memory partition for the hidden offscreen card-image window so its `scope://app` origin
 * keeps its own HostZoomMap at 100% regardless of how the person zooms the main window.
 */
export const CARD_IMAGE_PARTITION = "card-image";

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
  const handleScope = async (request: Request) => {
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
  };
  protocol.handle("scope", handleScope);
  session.fromPartition(CARD_IMAGE_PARTITION).protocol.handle("scope", handleScope);
}
