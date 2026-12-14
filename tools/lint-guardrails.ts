import { definePlugin, defineRule, type ESTree } from "vite-plus/lint/plugins";

function isInternalSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith(".") || specifier.startsWith("@irudd-scope/") || specifier.startsWith("@/")
  );
}

function isPackageRootEntrypoint(filename: string): boolean {
  const normalized = filename.replaceAll("\\", "/");
  return /(?:^|\/)packages\/[^/]+\/src\/index\.ts$/.test(normalized);
}

const NEVER_ARRAY_TYPES = new Set(["Array", "ReadonlyArray"]);

function isNeverArrayReference(typeNode: ESTree.TSTypeReference): boolean {
  if (typeNode.typeName.type !== "Identifier" || !NEVER_ARRAY_TYPES.has(typeNode.typeName.name)) {
    return false;
  }
  const params = typeNode.typeArguments?.params;
  return params?.length === 1 && Boolean(params[0]) && isDisallowedNeverType(params[0]!);
}

function isDisallowedNeverType(typeNode: ESTree.TSAsExpression["typeAnnotation"]): boolean {
  switch (typeNode.type) {
    case "TSNeverKeyword":
      return true;
    case "TSParenthesizedType":
      return isDisallowedNeverType(typeNode.typeAnnotation);
    case "TSArrayType":
      return isDisallowedNeverType(typeNode.elementType);
    case "TSTypeOperator":
      return (
        typeNode.operator === "readonly" &&
        Boolean(typeNode.typeAnnotation && isDisallowedNeverType(typeNode.typeAnnotation))
      );
    case "TSTypeReference":
      return isNeverArrayReference(typeNode);
    default:
      return false;
  }
}

type ShimStatementKind = { kind: "export" | "import"; internal: boolean };

function classifyShimStatement(statement: ESTree.Statement): ShimStatementKind | null {
  if (statement.type === "ExportAllDeclaration") {
    return { kind: "export", internal: isInternalSpecifier(statement.source.value) };
  }
  if (statement.type === "ExportNamedDeclaration" && statement.declaration === null) {
    const source = statement.source?.value;
    return { kind: "export", internal: Boolean(source && isInternalSpecifier(source)) };
  }
  if (statement.type === "ExportDefaultDeclaration") {
    return statement.declaration.type === "Identifier" ? { kind: "export", internal: false } : null;
  }
  if (statement.type === "ImportDeclaration" && statement.specifiers.length > 0) {
    return { kind: "import", internal: isInternalSpecifier(statement.source.value) };
  }
  return null;
}

function isDirectiveStatement(statement: ESTree.Statement): boolean {
  return (
    statement.type === "ExpressionStatement" &&
    "directive" in statement &&
    typeof statement.directive === "string"
  );
}

const noReexportShimRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow wildcard re-exports from internal modules and re-export-only forwarding shim files.",
    },
  },
  create(context) {
    return {
      ExportAllDeclaration(node) {
        if (isInternalSpecifier(node.source.value)) {
          context.report({
            node,
            message:
              "Wildcard re-exports (export *) from internal modules are disallowed. Export named symbols explicitly or update callers directly.",
          });
        }
      },
      Program(program) {
        if (isPackageRootEntrypoint(context.filename)) return;
        const statements = program.body.filter(
          (statement) => statement.type !== "EmptyStatement" && !isDirectiveStatement(statement),
        );
        if (statements.length === 0) return;

        const classified = statements.map(classifyShimStatement);
        if (classified.some((entry) => entry === null)) return;

        const entries = classified as ShimStatementKind[];
        if (
          entries.some((entry) => entry.kind === "export") &&
          entries.some((entry) => entry.internal)
        ) {
          context.report({
            node: statements[0]!,
            message:
              "Re-export-only shim files are disallowed. Update callers to import from the owning module and delete this file.",
          });
        }
      },
    };
  },
});

const noNeverCastRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow type-escape casts to never (as never / <never>).",
    },
  },
  create(context) {
    return {
      TSAsExpression(node) {
        if (isDisallowedNeverType(node.typeAnnotation)) {
          context.report({
            node,
            message:
              "Type-escape casts to never (as never) are disallowed. Type or narrow the value directly.",
          });
        }
      },
      TSTypeAssertion(node) {
        if (isDisallowedNeverType(node.typeAnnotation)) {
          context.report({
            node,
            message:
              "Type-escape casts to never (<never>) are disallowed. Type or narrow the value directly.",
          });
        }
      },
    };
  },
});

const plugin = definePlugin({
  meta: { name: "guardrails" },
  rules: {
    "no-reexport-shim": noReexportShimRule,
    "no-never-cast": noNeverCastRule,
  },
});

export default plugin;
