import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";

const plugins = readdirSync(new URL("./apps/desktop/src/plugins/", import.meta.url), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const remoteUpdateTests = ["tests/remote-updates*.test.ts"];

export default defineConfig({
  fmt: {},
  lint: {
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "no-restricted-properties": [
        "error",
        {
          property: "setPointerCapture",
          message:
            "Use startPointerDrag or usePointerDrag from renderer/components/ui/pointer-drag.ts so lost capture, blur, and unmount always clean up.",
        },
      ],
      complexity: ["warn", { max: 10 }],
      "max-lines": ["warn", { max: 500, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["warn", { max: 150, skipBlankLines: true, skipComments: true }],
    },
    options: { typeAware: true, typeCheck: true, denyWarnings: false },
    overrides: [
      {
        files: ["apps/desktop/src/renderer/components/ui/pointer-drag.ts"],
        rules: { "no-restricted-properties": "off" },
      },
      ...plugins.map((plugin) => ({
        files: [`apps/desktop/src/plugins/${plugin}/**`],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "../registry*",
                    "**/plugins/registry*",
                    ...plugins
                      .filter((other) => other !== plugin)
                      .flatMap((other) => [`../${other}/**`, `**/plugins/${other}/**`]),
                  ],
                  message:
                    "Use the shared plugin API or an event contract; plugin implementations are independent.",
                },
              ],
            },
          ] as ["error", { patterns: { group: string[]; message: string }[] }],
        },
      })),
    ],
  },
  test: {
    maxWorkers: Math.min(4, Math.max(2, availableParallelism())),
    testTimeout: 30_000,
    reporters: ["minimal"],
    experimental: { recordDependencies: true },
    // Project inheritance combines include lists, so each project defines its own.
    projects: [
      {
        extends: true,
        test: {
          name: "standard",
          include: ["tests/**/*.test.ts"],
          exclude: [...remoteUpdateTests, "tests/ui/**"],
        },
      },
      {
        extends: true,
        plugins: [react()],
        test: {
          name: "ui",
          environment: "jsdom",
          include: ["tests/ui/**/*.test.{ts,tsx}"],
          setupFiles: ["./tests/ui/setup.ts"],
          css: false,
        },
      },
      { extends: true, test: { name: "remote-updates", include: remoteUpdateTests } },
    ],
  },
  run: { cache: false },
});
