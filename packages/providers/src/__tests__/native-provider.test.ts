import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { Effect } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import * as ts from "typescript";
import { expect, it } from "vitest";
import {
  isNativeChildTurnCancellable,
  isNativeCompletionCapable,
  isNativeGoalCapable,
  isNativeTurnSteerCapable,
  type NativeAgentProvider,
} from "../native-provider.js";
import { ProviderDeadlineExceeded, ProviderDeliveryFailed, ProviderOperationFailed, ProviderUnavailable } from "../provider-errors.js";

function provider(): NativeAgentProvider {
  return {
    id: "devin", descriptor: { id: "devin", capabilities: [] },
    subagentReporting: null, supportsCompletion: false, maxInputCharactersPerTurn: 16_000,
    sendTurn: () => Effect.void, stopSession: () => Effect.void, shutdown: () => Effect.void,
    listModels: () => Effect.succeed([]), on: () => () => {},
  };
}

it.each(["turn-steer", "child-cancellation"] as const)("requires the %s declaration and implementation before admission", (name) => {
  const guard = name === "turn-steer" ? isNativeTurnSteerCapable : isNativeChildTurnCancellable;
  const implemented = {
    ...provider(), steerTurn: () => Effect.succeed({ outcome: "accepted" } as const),
    interruptChildTurn: () => Effect.void,
  };
  expect(guard(implemented)).toBe(false);
  expect(guard({ ...implemented, descriptor: { id: "devin", capabilities: [{ name, support: "unsupported" }] } })).toBe(false);
  expect(guard({ ...provider(), descriptor: { id: "devin", capabilities: [{ name, support: "supported" }] } })).toBe(false);
  expect(guard({ ...implemented, descriptor: { id: "devin", capabilities: [{ name, support: "supported" }] } })).toBe(true);
});

it("rejects completion and goal capabilities with incomplete implementations", () => {
  const hiddenCompletion = { ...provider(), complete: () => Effect.succeed("answer") };
  const completion = { ...hiddenCompletion, supportsCompletion: true };
  const missingClear = { ...provider(), setGoal: () => Effect.void, getGoal: () => Effect.void };
  const missingGet = { ...provider(), setGoal: () => Effect.void, clearGoal: () => Effect.void };
  const missingSet = { ...provider(), getGoal: () => Effect.void, clearGoal: () => Effect.void };
  const goals = { ...missingClear, clearGoal: () => Effect.succeed(false) };
  expect(isNativeCompletionCapable({ ...provider(), supportsCompletion: true })).toBe(false);
  expect(isNativeCompletionCapable(hiddenCompletion)).toBe(false);
  expect(isNativeCompletionCapable(completion)).toBe(true);
  expect(isNativeGoalCapable(missingClear)).toBe(false);
  expect(isNativeGoalCapable(missingGet)).toBe(false);
  expect(isNativeGoalCapable(missingSet)).toBe(false);
  expect(isNativeGoalCapable(goals)).toBe(true);
});

it.each([
  ["ProviderUnavailable", ProviderUnavailable],
  ["ProviderOperationFailed", ProviderOperationFailed],
  ["ProviderDeadlineExceeded", ProviderDeadlineExceeded],
  ["ProviderDeliveryFailed", ProviderDeliveryFailed],
] as const)("preserves failure context when %s crosses an Effect error channel", async (tag, Failure) => {
  const cause = new Error("transport closed");
  const result = await runBoundary(Effect.fail(new Failure({ cause, provider: "devin", operation: "sendTurn" })).pipe(
    Effect.catch((error) => Effect.succeed({ tag: error._tag, cause: error.cause, provider: error.provider, operation: error.operation })),
  ));
  expect(result).toEqual({ tag, cause, provider: "devin", operation: "sendTurn" });
  expect(result.cause).toBe(cause);
});

function isModuleLoader(expression: ts.Expression): boolean {
  return expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(expression) && expression.text === "require");
}

function moduleSpecifier(node: ts.Node): ts.Node | undefined {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) return node.moduleReference.expression;
  if (ts.isCallExpression(node) && isModuleLoader(node.expression)) return node.arguments[0];
  return undefined;
}

it("keeps contracts free of Effect imports, re-exports, and dependencies", () => {
  const root = NodeURL.fileURLToPath(new URL("../../../contracts/", import.meta.url));
  const violations: string[] = [];
  const isEffect = (name: string) => name === "effect" || name.startsWith("effect/") || name.startsWith("@effect/");
  for (const file of NodeFS.readdirSync(NodePath.join(root, "src"), { recursive: true, withFileTypes: true })) {
    if (!file.isFile() || !/\.tsx?$/.test(file.name)) continue;
    const path = NodePath.join(file.parentPath, file.name);
    const source = ts.createSourceFile(path, NodeFS.readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      const module = moduleSpecifier(node);
      if (module && ts.isStringLiteral(module) && isEffect(module.text)) violations.push(`${NodePath.relative(root, path)}: ${module.text}`);
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const manifest = ts.parseJsonText("package.json", NodeFS.readFileSync(NodePath.join(root, "package.json"), "utf8"));
  const visitManifest = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && isEffect(node.name.text)) violations.push(`package.json: ${node.name.text}`);
    ts.forEachChild(node, visitManifest);
  };
  visitManifest(manifest);
  expect(violations).toEqual([]);
});
