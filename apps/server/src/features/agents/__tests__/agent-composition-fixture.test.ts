import { allowAgentTestGit, closeAgentTestComposition, createAgentTestComposition } from "./agent-composition-fixture.js";
import * as NodeFS from "node:fs";
import * as NodeChildProcess from "node:child_process";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { afterEach, expect, it, vi } from "vitest";
import { AgentResources } from "../composition/agent-resources.js";
import { AgentFeatureResources } from "../composition/agent-feature-effects.js";
import { ProviderResources } from "../../providers/composition/provider-resources.js";
import { SettingsEffects, SettingsLive } from "../../settings/settings-service.js";

const openWatchers = vi.hoisted(() => new Set<NodeFS.FSWatcher>());

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = ((...args: Parameters<typeof actual.watch>) => {
    const watcher = actual.watch(...args);
    openWatchers.add(watcher);
    const close = watcher.close.bind(watcher);
    watcher.close = () => {
      openWatchers.delete(watcher);
      close();
    };
    return watcher;
  }) as typeof actual.watch;
  return { ...actual, watch, default: { ...actual, watch } };
});

afterEach(() => {
  for (const watcher of openWatchers) watcher.close();
});

it("preserves unstaged changes and reports ignored files through the fake process seam", () => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-git-"));
  allowAgentTestGit(directory);
  const git = (...args: string[]) => NodeChildProcess.execFileSync("git", ["-C", directory, ...args], { encoding: "utf8" });
  try {
    git("init", "-b", "main");
    NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "original");
    git("add", ".");
    git("commit", "-m", "initial");
    NodeFS.writeFileSync(NodePath.join(directory, "tracked.txt"), "changed");
    NodeFS.writeFileSync(NodePath.join(directory, ".gitignore"), ".env\ntracked.txt\n");
    git("add", ".gitignore");
    git("commit", "-m", "ignore settings");
    NodeFS.writeFileSync(NodePath.join(directory, ".env"), "local settings");
    NodeFS.writeFileSync(NodePath.join(directory, "untracked.txt"), "new");

    expect(git("status", "--porcelain=v1", "--untracked-files=all")).toBe(" M tracked.txt\n?? untracked.txt\n");
    expect(git("status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=all").split("\0").sort())
      .toEqual(["", " M tracked.txt", "!! .env", "?? untracked.txt"]);
    const checkout = NodePath.join(directory, "checkout");
    git("worktree", "add", "--detach", checkout, "HEAD");
    expect(NodeFS.readFileSync(NodePath.join(checkout, "tracked.txt"), "utf8")).toBe("original");
    expect(NodeFS.readFileSync(NodePath.join(checkout, ".gitignore"), "utf8")).toBe(".env\ntracked.txt\n");
    expect(() => NodeChildProcess.execFileSync("unexpected-process", [], { cwd: directory })).toThrow();
    expect(() => NodeChildProcess.spawn("git", ["status"], { cwd: directory })).toThrow();
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});

it.each(["fixture", "caller"] as const)("releases watchers and subscriptions only when their %s owner closes", async (owner) => {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "agent-composition-"));
  const previousDatabase = process.env.MCODE_DB_PATH;
  process.env.MCODE_DB_PATH = NodePath.join(directory, "app.sqlite");
  const callerScope = Scope.makeUnsafe();
  const runner = { run: runBoundary, start: startBoundary };
  const released: string[] = [];
  const callerResources = owner === "caller" ? {
    agentResources: Context.get(await runBoundary(Layer.buildWithScope(AgentResources.layer(null), callerScope)), AgentResources),
    agentFeatureResources: Context.get(await runBoundary(Layer.buildWithScope(AgentFeatureResources.layer(), callerScope)), AgentFeatureResources),
    providerResources: Context.get(await runBoundary(Layer.buildWithScope(ProviderResources.layer(), callerScope)), ProviderResources),
    settingsService: Context.get(await runBoundary(Layer.buildWithScope(SettingsLive, callerScope)), SettingsEffects),
  } : {};
  let composition: Awaited<ReturnType<typeof createAgentTestComposition>> | undefined;
  try {
    composition = await createAgentTestComposition(directory, callerResources);
    expect(openWatchers.size).toBe(1);
    composition.agentResources.bindController(() => () => { released.push("agents"); }, runner);
    composition.agentFeatureResources.onDispose(runner, Effect.sync(() => { released.push("features"); }));
    composition.providerResources.subscribe(runner, () => () => { released.push("providers"); });
    await closeAgentTestComposition(composition);
    composition = undefined;
    expect(released.sort()).toEqual(owner === "fixture" ? ["agents", "features", "providers"] : []);
    expect(openWatchers.size).toBe(owner === "fixture" ? 0 : 1);
    await runBoundary(Scope.close(callerScope, Exit.void));
    expect(released.sort()).toEqual(["agents", "features", "providers"]);
    expect(openWatchers.size).toBe(0);
  } finally {
    if (composition) await closeAgentTestComposition(composition);
    await runBoundary(Scope.close(callerScope, Exit.void));
    if (previousDatabase === undefined) delete process.env.MCODE_DB_PATH;
    else process.env.MCODE_DB_PATH = previousDatabase;
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
});
