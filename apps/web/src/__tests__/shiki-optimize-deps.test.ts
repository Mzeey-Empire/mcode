import { expect, it } from "vitest";
import ts from "typescript";
import { loadConfigFromFile } from "vite";
import * as NodeURL from "node:url";
import workerSource from "../workers/shiki.worker?raw";

it("declares worker Shiki imports before Vite can reload an active session", async () => {
  const loaded = await loadConfigFromFile({ command: "serve", mode: "development" }, NodeURL.fileURLToPath(new URL("../../vite.config.ts", import.meta.url)));
  expect(loaded).not.toBeNull();
  if (!loaded) throw new Error("Vite config could not be loaded");
  const config = loaded.config;
  const worker = ts.createSourceFile("shiki.worker.ts", workerSource, ts.ScriptTarget.Latest);
  const imports = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isStringLiteral(node) && /^(?:@shikijs\/|shiki(?:\/|$))/.test(node.text)) imports.add(node.text);
    ts.forEachChild(node, visit);
  }
  visit(worker);
  expect(imports.has("@shikijs/langs/typescript")).toBe(true);
  for (const name of imports) {
    const excluded = config.optimizeDeps?.exclude?.some((prefix) => name === prefix || name.startsWith(`${prefix}/`));
    expect(excluded || config.optimizeDeps?.include?.includes(name), `Add ${name} to Vite optimizeDeps.include or exclude its package`).toBe(true);
  }
});
