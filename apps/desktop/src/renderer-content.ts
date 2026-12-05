import { protocol } from "electron";
import { readFile } from "node:fs/promises";
import { resolve, extname, sep } from "node:path";

export function serveRendererContent(directory: string): void {
  const uiSdk = resolve(directory, "ui-sdk") + sep;
  protocol.handle("scope", async (request) => {
    const url = new URL(request.url);
    if (url.host !== "app" || !["GET", "HEAD"].includes(request.method))
      return new Response(null, { status: 404 });
    const file = resolve(
      directory,
      `.${decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)}`,
    );
    if (!file.startsWith(directory)) return new Response(null, { status: 404 });
    try {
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
      return new Response(new Uint8Array(await readFile(file)), {
        headers: {
          "Content-Type": mediaTypes[extname(file)] ?? "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          // Sandboxed prototype frames have an opaque origin and import these modules cross-origin.
          ...(file.startsWith(uiSdk) ? { "Access-Control-Allow-Origin": "*" } : {}),
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}
