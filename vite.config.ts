import { defineConfig } from "vite-plus";
import react from "@vitejs/plugin-react";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";

const plugins = readdirSync(new URL("./apps/desktop/src/plugins/", import.meta.url), {
  withFileTypes: true,
})
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const pluginFolderPatterns = plugins.flatMap((plugin) => [
  `./plugins/${plugin}/**`,
  `../plugins/${plugin}/**`,
  `**/plugins/${plugin}/**`,
]);

const nonCanvasPluginPatterns = plugins
  .filter((plugin) => plugin !== "canvas")
  .flatMap((plugin) => [
    `./plugins/${plugin}/**`,
    `../plugins/${plugin}/**`,
    `**/plugins/${plugin}/**`,
  ]);

const parentRegistryPatterns = [
  "../registry*",
  "../../registry*",
  "../../../registry*",
  "../../../../registry*",
  "**/plugins/registry*",
];

const remoteUpdateTests = ["tests/remote-updates*.test.ts"];

export default defineConfig({
  fmt: {},
  lint: {
    jsPlugins: [
      { name: "vite-plus", specifier: "vite-plus/oxlint-plugin" },
      { name: "guardrails", specifier: "./tools/lint-guardrails.ts" },
    ],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",
      "guardrails/no-reexport-shim": "error",
      "guardrails/no-never-cast": "error",
      "typescript/no-explicit-any": "error",
      "no-restricted-properties": [
        "error",
        {
          property: "setPointerCapture",
          message:
            "Use @ui-sdk/core bindDrag or an existing ui-sdk primitive so lost capture, blur, and unmount always clean up.",
        },
      ],
      complexity: ["warn", { max: 10 }],
      "max-lines": ["warn", { max: 500, skipBlankLines: true, skipComments: true }],
      "max-lines-per-function": ["warn", { max: 150, skipBlankLines: true, skipComments: true }],
    },
    options: { typeAware: true, typeCheck: true, denyWarnings: false },
    overrides: [
      ...plugins.map((plugin) => ({
        files: [`apps/desktop/src/plugins/${plugin}/**`],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    ...parentRegistryPatterns,
                    ...plugins
                      .filter((other) => other !== plugin)
                      .flatMap((other) => [
                        `../${other}/**`,
                        `../../${other}/**`,
                        `../../../${other}/**`,
                        `../../../../${other}/**`,
                        `**/plugins/${other}/**`,
                      ]),
                  ],
                  message:
                    "Use the shared plugin API or an event contract; plugin implementations are independent.",
                },
              ],
            },
          ] as ["error", { patterns: { group: string[]; message: string }[] }],
        },
      })),
      {
        files: [
          "apps/desktop/src/*.{ts,tsx}",
          "apps/desktop/src/library/**",
          "apps/desktop/src/workspace/**",
          "apps/desktop/src/renderer/**",
        ],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: pluginFolderPatterns,
                  message:
                    "Import plugin contracts or views through plugins/registry*.ts rather than directly from a plugin directory.",
                },
              ],
            },
          ] as ["error", { patterns: { group: string[]; message: string }[] }],
        },
      },
      {
        // Offscreen card-image page renders canvas card thumbnails only; importing
        // plugins/registry.renderer.ts would pull every plugin's views and CSS into its bundle.
        files: ["apps/desktop/src/renderer/card-image.tsx"],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: [
                    "../plugins/registry*",
                    "**/plugins/registry*",
                    ...nonCanvasPluginPatterns,
                  ],
                  message:
                    "card-image.tsx must stay small and may only import canvas card views, not other plugins or registry.renderer.ts.",
                },
              ],
            },
          ] as ["error", { patterns: { group: string[]; message: string }[] }],
        },
      },
      {
        files: [
          "apps/desktop/src/capabilities/**",
          "apps/desktop/src/card-chat/**",
          "apps/desktop/src/canvas-records/**",
          "apps/desktop/src/prototype/**",
          "apps/desktop/src/voice/**",
        ],
        rules: {
          "no-restricted-imports": [
            "error",
            {
              patterns: [
                {
                  group: ["../plugins/registry*", "**/plugins/registry*", ...pluginFolderPatterns],
                  message:
                    "Shared desktop areas must not depend on plugin directories or plugin registries; use shared contracts or plugins/main-api.ts.",
                },
              ],
            },
          ] as ["error", { patterns: { group: string[]; message: string }[] }],
        },
      },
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
