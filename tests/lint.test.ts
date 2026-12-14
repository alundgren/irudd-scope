import { expect, test } from "vite-plus/test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "cross-spawn";
import type { Diagnostic } from "../tools/lint-report.ts";

const repoRoot = resolve(import.meta.dirname, "..");

function createLintSandbox(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "scope-lint-guardrails-"));
  symlinkSync(join(repoRoot, "node_modules"), join(dir, "node_modules"), "junction");

  const rootConfigUrl = pathToFileURL(join(repoRoot, "vite.config.ts")).href;
  const guardrailsPath = join(repoRoot, "tools", "lint-guardrails.ts");

  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: "lint-sandbox", type: "module" }),
  );

  // Reuse the real lint rules and overrides from root vite.config.ts against isolated fixture files.
  writeFileSync(
    join(dir, "vite.config.ts"),
    [
      'import { defineConfig } from "vite-plus";',
      `import rootConfig from ${JSON.stringify(rootConfigUrl)};`,
      "const lint = rootConfig.lint;",
      "export default defineConfig({",
      "  lint: {",
      "    ...lint,",
      "    jsPlugins: (lint?.jsPlugins ?? []).map((entry) =>",
      '      typeof entry === "object" && entry.name === "guardrails"',
      `        ? { ...entry, specifier: ${JSON.stringify(guardrailsPath)} }`,
      "        : entry,",
      "    ),",
      "    options: { typeAware: false, typeCheck: false, denyWarnings: false },",
      "  },",
      "});",
      "",
    ].join("\n"),
  );

  for (const [relativePath, content] of Object.entries(files)) {
    const fullPath = join(dir, relativePath);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, content);
  }

  return {
    dir,
    lint(targets: readonly string[]) {
      const result = spawnSync("vp", ["lint", "--format=json", ...targets], {
        cwd: dir,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      });
      if (result.error) throw result.error;
      let parsed: { diagnostics?: Diagnostic[] };
      try {
        parsed = JSON.parse(result.stdout) as { diagnostics?: Diagnostic[] };
      } catch {
        throw new Error(
          `Could not parse vp lint JSON (exit ${String(result.status)}):\nSTDOUT:\n${result.stdout}\nSTDERR:\n${result.stderr}`,
        );
      }
      if (!Array.isArray(parsed.diagnostics)) {
        throw new Error(`Unexpected vp lint output:\n${result.stdout}\n${result.stderr}`);
      }
      return {
        status: result.status,
        diagnostics: parsed.diagnostics,
      };
    },
    cleanup() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function errorsFor(diagnostics: readonly Diagnostic[], filename: string) {
  return diagnostics.filter(
    (entry) => entry.severity === "error" && entry.filename.replaceAll("\\", "/") === filename,
  );
}

test("rejects relative export * and re-export-only shims while allowing normal modules and external bundle entrypoints", () => {
  const sandbox = createLintSandbox({
    "apps/desktop/src/star-reexport.ts": 'export * from "./target.ts";\nexport const own = 1;\n',
    "apps/desktop/src/named-shim.ts": 'export { foo } from "./target.ts";\n',
    "apps/desktop/src/type-shim.ts": 'export type { Foo } from "./target.ts";\n',
    "apps/desktop/src/indirect-shim.ts": 'import { foo } from "./target.ts";\nexport { foo };\n',
    "apps/desktop/src/normal-module.ts":
      'export { foo } from "./target.ts";\nexport const bar = 1;\n',
    "apps/desktop/src/prototype/ui-sdk/external-bundle.ts": [
      'export * from "@ui-sdk/core";',
      'export * from "@ui-sdk/web";',
      'export { toast } from "@ui-sdk/web/toast";',
      "",
    ].join("\n"),
    "packages/sample/src/index.ts": 'export { foo } from "./target.ts";\n',
    "packages/bad-star/src/index.ts": 'export * from "./target.ts";\n',
  });

  try {
    const targets = [
      "apps/desktop/src/star-reexport.ts",
      "apps/desktop/src/named-shim.ts",
      "apps/desktop/src/type-shim.ts",
      "apps/desktop/src/indirect-shim.ts",
      "apps/desktop/src/normal-module.ts",
      "apps/desktop/src/prototype/ui-sdk/external-bundle.ts",
      "packages/sample/src/index.ts",
      "packages/bad-star/src/index.ts",
    ];
    const { status, diagnostics } = sandbox.lint(targets);
    expect(status).not.toBe(0);

    for (const bad of [
      "apps/desktop/src/star-reexport.ts",
      "apps/desktop/src/named-shim.ts",
      "apps/desktop/src/type-shim.ts",
      "apps/desktop/src/indirect-shim.ts",
      "packages/bad-star/src/index.ts",
    ]) {
      const codes = errorsFor(diagnostics, bad).map((entry) => entry.code);
      expect(codes, `expected no-reexport-shim error for ${bad}`).toContain(
        "guardrails(no-reexport-shim)",
      );
    }

    for (const good of [
      "apps/desktop/src/normal-module.ts",
      "apps/desktop/src/prototype/ui-sdk/external-bundle.ts",
      "packages/sample/src/index.ts",
    ]) {
      expect(errorsFor(diagnostics, good), `expected no errors for ${good}`).toEqual([]);
    }
  } finally {
    sandbox.cleanup();
  }
});

test("rejects as any, : any, and as never type-escape casts while allowing satisfies never", () => {
  const sandbox = createLintSandbox({
    "apps/desktop/src/as-any.ts": "export function f(x: unknown) { return x as any; }\n",
    "apps/desktop/src/colon-any.ts": "export function f(x: any) { return x; }\n",
    "apps/desktop/src/as-never.ts": "export function f(x: unknown) { return x as never; }\n",
    "apps/desktop/src/as-never-array.ts":
      "export function f(x: unknown[]) { return x as never[]; }\n",
    "apps/desktop/src/angle-never.ts": "export function f(x: unknown) { return <never>x; }\n",
    "apps/desktop/src/satisfies-never.ts":
      "export function exhaust(x: never): never { return x satisfies never; }\n",
  });

  try {
    const targets = [
      "apps/desktop/src/as-any.ts",
      "apps/desktop/src/colon-any.ts",
      "apps/desktop/src/as-never.ts",
      "apps/desktop/src/as-never-array.ts",
      "apps/desktop/src/angle-never.ts",
      "apps/desktop/src/satisfies-never.ts",
    ];
    const { status, diagnostics } = sandbox.lint(targets);
    expect(status).not.toBe(0);

    expect(errorsFor(diagnostics, "apps/desktop/src/as-any.ts").map((e) => e.code)).toContain(
      "typescript(no-explicit-any)",
    );
    expect(errorsFor(diagnostics, "apps/desktop/src/colon-any.ts").map((e) => e.code)).toContain(
      "typescript(no-explicit-any)",
    );
    expect(errorsFor(diagnostics, "apps/desktop/src/as-never.ts").map((e) => e.code)).toContain(
      "guardrails(no-never-cast)",
    );
    expect(
      errorsFor(diagnostics, "apps/desktop/src/as-never-array.ts").map((e) => e.code),
    ).toContain("guardrails(no-never-cast)");
    expect(errorsFor(diagnostics, "apps/desktop/src/angle-never.ts").map((e) => e.code)).toContain(
      "guardrails(no-never-cast)",
    );
    expect(errorsFor(diagnostics, "apps/desktop/src/satisfies-never.ts")).toEqual([]);
  } finally {
    sandbox.cleanup();
  }
});

test("rejects inward plugin imports from non-plugin desktop areas while allowing registry and main-api imports", () => {
  const sandbox = createLintSandbox({
    "apps/desktop/src/library/bad.ts":
      'import { findCardType } from "../plugins/canvas/cards/registry.ts";\nexport const x = findCardType;\n',
    "apps/desktop/src/library/nested/bad.ts":
      'import { findCardType } from "../../plugins/canvas/cards/registry.ts";\nexport const x = findCardType;\n',
    "apps/desktop/src/capabilities/bad-plugin.ts":
      'import { appTabState } from "../plugins/app/contract.ts";\nexport const x = appTabState;\n',
    "apps/desktop/src/capabilities/bad-registry.ts":
      'import { findCardType } from "../plugins/registry.ts";\nexport const x = findCardType;\n',
    "apps/desktop/src/workspace/bad.ts":
      'import { folderTabState } from "../plugins/folder/contract.ts";\nexport const x = folderTabState;\n',
    "apps/desktop/src/renderer/bad.ts":
      'import { findCardView } from "../plugins/canvas/cards/views.ts";\nexport const x = findCardView;\n',
    "apps/desktop/src/card-chat/bad-plugin.ts":
      'import { findCardTools } from "../plugins/canvas/cards/registry.ts";\nexport const x = findCardTools;\n',
    "apps/desktop/src/card-chat/bad-registry.ts":
      'import { findCardType } from "../plugins/registry.ts";\nexport const x = findCardType;\n',
    "apps/desktop/src/canvas-records/bad.ts":
      'import { canvasTabState } from "../plugins/canvas/contract.ts";\nexport const x = canvasTabState;\n',
    "apps/desktop/src/prototype/bad.ts":
      'import { appTabState } from "../plugins/app/contract.ts";\nexport const x = appTabState;\n',
    "apps/desktop/src/library/good.ts":
      'import { findCardType } from "../plugins/registry.ts";\nexport const x = findCardType;\n',
    "apps/desktop/src/renderer/good.ts":
      'import { findCardView } from "../plugins/registry.renderer.ts";\nexport const x = findCardView;\n',
    "apps/desktop/src/card-chat/good.ts":
      'import type { MainPluginContext } from "../plugins/main-api.ts";\nexport type Ctx = MainPluginContext;\n',
  });

  try {
    const blocked = [
      "apps/desktop/src/library/bad.ts",
      "apps/desktop/src/library/nested/bad.ts",
      "apps/desktop/src/capabilities/bad-plugin.ts",
      "apps/desktop/src/capabilities/bad-registry.ts",
      "apps/desktop/src/workspace/bad.ts",
      "apps/desktop/src/renderer/bad.ts",
      "apps/desktop/src/card-chat/bad-plugin.ts",
      "apps/desktop/src/card-chat/bad-registry.ts",
      "apps/desktop/src/canvas-records/bad.ts",
      "apps/desktop/src/prototype/bad.ts",
    ];
    const allowed = [
      "apps/desktop/src/library/good.ts",
      "apps/desktop/src/renderer/good.ts",
      "apps/desktop/src/card-chat/good.ts",
    ];

    const { status, diagnostics } = sandbox.lint([...blocked, ...allowed]);
    expect(status).not.toBe(0);

    for (const file of blocked) {
      const codes = errorsFor(diagnostics, file).map((entry) => entry.code);
      expect(codes, `expected no-restricted-imports error for ${file}`).toContain(
        "eslint(no-restricted-imports)",
      );
    }

    for (const file of allowed) {
      expect(errorsFor(diagnostics, file), `expected no errors for ${file}`).toEqual([]);
    }
  } finally {
    sandbox.cleanup();
  }
});
