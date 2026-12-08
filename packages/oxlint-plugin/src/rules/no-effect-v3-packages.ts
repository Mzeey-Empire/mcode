import { defineRule, type ESTree } from "@oxlint/plugins";

const replacements = new Map([
  ["@effect/platform", 'effect/http, effect/http-api, effect/process, effect/socket, or FileSystem from "effect"'],
  ["@effect/schema", 'Schema from "effect"'],
  ["@effect/rpc", "effect/rpc"],
  ["@effect/sql", "effect/sql"],
  ["@effect/cluster", "effect/cluster"],
  ["@effect/experimental", "effect/persistence or effect/reactivity"],
  ["@effect/workflow", "effect/workflow"],
  ["@effect/ai", "effect/ai"],
  ["@effect/cli", "effect/cli"],
]);

/** Reject Effect 3 packages whose APIs now ship in Effect 4 itself. */
export const noEffectV3Packages = defineRule({
  meta: {
    type: "problem",
    messages: {
      mergedPackage: 'Effect 4 includes "{{source}}". Import from {{replacement}} instead; check the v4 API for the member you need.',
    },
  },
  create(context) {
    function checkSource(node: ESTree.Node | null | undefined) {
      if (node?.type !== "Literal" || typeof node.value !== "string") {
        return;
      }
      for (const [packageName, replacement] of replacements) {
        if (node.value === packageName || node.value.startsWith(`${packageName}/`)) {
          context.report({ node, messageId: "mergedPackage", data: { source: node.value, replacement } });
          return;
        }
      }
    }

    return {
      ImportDeclaration: (node) => checkSource(node.source),
      ExportNamedDeclaration: (node) => checkSource(node.source),
      ExportAllDeclaration: (node) => checkSource(node.source),
      ImportExpression: (node) => checkSource(node.source),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          checkSource(node.arguments[0]);
        }
      },
    };
  },
});
