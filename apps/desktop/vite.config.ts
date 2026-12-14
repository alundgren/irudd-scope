import { build, defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { resolve } from "node:path";
import { cp, mkdir, rm } from "node:fs/promises";

const directory = import.meta.dirname;
const uiSdk = resolve(directory, "src/prototype/ui-sdk");
const uiSdkCore = resolve(directory, "node_modules/@ui-sdk/core");
const uiSdkWeb = resolve(directory, "node_modules/@ui-sdk/web");

// Prototype frames load these from scope://ui-sdk/ without network access.
// One build shares a single @ui-sdk/core instance between the entries, so an
// agent created in runtime.js sees the elements web.js registers.
async function buildUiSdk() {
  const outDir = resolve(directory, "dist/ui-sdk");
  await build({
    configFile: false,
    logLevel: "warn",
    root: directory,
    publicDir: false,
    build: {
      outDir,
      emptyOutDir: true,
      target: "chrome152",
      lib: {
        entry: {
          web: resolve(uiSdk, "web.ts"),
          core: resolve(uiSdk, "core.ts"),
          runtime: resolve(uiSdk, "runtime.ts"),
          app: resolve(directory, "src/capabilities/app-sdk.ts"),
          "app-preview": resolve(directory, "src/capabilities/app-sdk-preview.ts"),
          migration: resolve(directory, "src/capabilities/migrations/migration-sdk.ts"),
        },
        formats: ["es"],
      },
      rolldownOptions: {
        output: {
          entryFileNames: "[name].js",
          chunkFileNames: "chunks/[name]-[hash].js",
          codeSplitting: { groups: [{ name: "ui-sdk-core", test: /[\\/]@ui-sdk[\\/]core[\\/]/ }] },
        },
      },
    },
  });
  await Promise.all([
    cp(resolve(uiSdkCore, "dist/web.css"), resolve(outDir, "web.css")),
    cp(resolve(uiSdkCore, "LICENSE"), resolve(outDir, "LICENSE")),
  ]);
}

// Card tools in main read version-matched component docs from dist/ui-sdk-docs.
async function copyUiSdkDocs() {
  const docs = resolve(directory, "dist/ui-sdk-docs");
  await rm(docs, { recursive: true, force: true });
  await mkdir(docs, { recursive: true });
  await Promise.all([
    cp(resolve(uiSdkWeb, "docs/llms.txt"), resolve(docs, "llms.txt")),
    cp(resolve(uiSdkWeb, "docs/components"), resolve(docs, "components"), { recursive: true }),
    cp(resolve(uiSdkWeb, "custom-elements.json"), resolve(docs, "custom-elements.json")),
    cp(resolve(uiSdkCore, "dist/web.css"), resolve(docs, "web.css")),
    cp(resolve(uiSdkCore, "LICENSE"), resolve(docs, "LICENSE")),
  ]);
}

export default defineConfig({
  logLevel: "warn",
  root: resolve(directory, "src/renderer"),
  base: "./",
  plugins: [
    react(),
    tailwind(),
    {
      name: "local-excalidraw-fonts",
      closeBundle: async () => {
        await cp(
          resolve(directory, "node_modules/@excalidraw/excalidraw/dist/prod/fonts"),
          resolve(directory, "dist/renderer/fonts"),
          { recursive: true },
        );
      },
    },
    {
      name: "local-ui-sdk",
      apply: "build",
      closeBundle: async () => {
        await Promise.all([buildUiSdk(), copyUiSdkDocs()]);
      },
    },
  ],
  resolve: { alias: { "@": resolve(directory, "src/renderer") } },
  build: {
    outDir: resolve(directory, "dist/renderer"),
    emptyOutDir: true,
    target: "chrome152",
    chunkSizeWarningLimit: 5000,
    rolldownOptions: {
      input: {
        index: resolve(directory, "src/renderer/index.html"),
        chat: resolve(directory, "src/renderer/chat.html"),
        "card-image": resolve(directory, "src/renderer/card-image.html"),
        "migration-runner": resolve(directory, "src/renderer/migration-runner.html"),
      },
    },
  },
  pack: [
    {
      entry: { main: "src/main.ts" },
      outDir: "dist",
      clean: false,
      format: "esm",
      target: "node24",
      platform: "node",
      deps: { alwaysBundle: [/.*/], neverBundle: ["electron", "@napi-rs/keyring"] },
      outExtensions: () => ({ js: ".mjs" }),
    },
    {
      entry: { "folder-writer": "src/folder-writer.ts" },
      outDir: "dist",
      clean: false,
      format: "esm",
      target: "node24",
      platform: "node",
      deps: { alwaysBundle: [/.*/] },
      outExtensions: () => ({ js: ".mjs" }),
    },
    {
      entry: { "sessions-reader": "src/sessions-reader.ts" },
      outDir: "dist",
      clean: false,
      format: "esm",
      target: "node24",
      platform: "node",
      deps: { alwaysBundle: [/.*/] },
      outExtensions: () => ({ js: ".mjs" }),
    },
    {
      entry: { preload: "src/preload.ts" },
      outDir: "dist",
      clean: false,
      format: "cjs",
      target: "node24",
      platform: "node",
      deps: { neverBundle: ["electron"] },
      outExtensions: () => ({ js: ".cjs" }),
    },
    {
      entry: { "chat-preload": "src/card-chat/preload.ts" },
      outDir: "dist",
      clean: false,
      format: "cjs",
      target: "node24",
      platform: "node",
      deps: { neverBundle: ["electron"] },
      outExtensions: () => ({ js: ".cjs" }),
    },
    {
      entry: { "migration-preload": "src/capabilities/migrations/preload.ts" },
      outDir: "dist",
      clean: false,
      format: "cjs",
      target: "node24",
      platform: "node",
      deps: { neverBundle: ["electron"] },
      outExtensions: () => ({ js: ".cjs" }),
    },
  ],
});
