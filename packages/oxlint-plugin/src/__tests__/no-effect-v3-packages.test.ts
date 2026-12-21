import { RuleTester } from "oxlint/plugins-dev";
import { describe, it } from "vitest";
import { noEffectV3Packages } from "../rules/no-effect-v3-packages.js";

RuleTester.describe = describe;
RuleTester.it = it;

const ruleTester = new RuleTester({
  languageOptions: { parserOptions: { lang: "ts" } },
});

ruleTester.run("no-effect-v3-packages", noEffectV3Packages, {
  valid: [
    'import { Effect } from "effect";',
    'import { Schema } from "effect";',
    'import * as NodeRuntime from "@effect/platform-node";',
    'import * as NodeRuntime from "@effect/platform-node/NodeRuntime";',
    'export * from "@effect/platform-bun/BunRuntime";',
    'const browser = import("@effect/platform-browser");',
    'const schema = require("@effect/schema-extra");',
    'const dynamic = import(packageName);',
  ],
  invalid: [
    {
      code: 'import { HttpClient } from "@effect/platform";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/platform", replacement: 'effect/http, effect/http-api, effect/process, effect/socket, or FileSystem from "effect"' } }],
    },
    {
      code: 'export * from "@effect/platform/HttpClient";',
      errors: [{ messageId: "mergedPackage" }],
    },
    {
      code: 'export { Schema } from "@effect/schema";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/schema", replacement: 'Schema from "effect"' } }],
    },
    {
      code: 'const schema = import("@effect/schema/Schema");',
      errors: [{ messageId: "mergedPackage" }],
    },
    {
      code: 'const rpc = require("@effect/rpc");',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/rpc", replacement: "effect/rpc" } }],
    },
    {
      code: 'import "@effect/sql";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/sql", replacement: "effect/sql" } }],
    },
    {
      code: 'import "@effect/cluster";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/cluster", replacement: "effect/cluster" } }],
    },
    {
      code: 'import "@effect/experimental/Reactivity";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/experimental/Reactivity", replacement: "effect/persistence or effect/reactivity" } }],
    },
    {
      code: 'import "@effect/workflow";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/workflow", replacement: "effect/workflow" } }],
    },
    {
      code: 'import "@effect/ai";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/ai", replacement: "effect/ai" } }],
    },
    {
      code: 'import "@effect/cli";',
      errors: [{ messageId: "mergedPackage", data: { source: "@effect/cli", replacement: "effect/cli" } }],
    },
  ],
});
