import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Deferred, Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runBoundary, startBoundary } from "@mcode/shared/effect";
import { logger } from "@mcode/shared";
import { runWithLayer } from "../../../../../../../../packages/shared/src/effect/testing.js";
import { broadcast } from "../../../../../application/transport/push.js";
import { AgentFeatureResources } from "../../../composition/agent-feature-effects.js";
import { SkillService } from "../skill-service.js";
import { SkillWatcherService } from "../skill-watcher-service.js";

const home = vi.hoisted(() => ({ path: "" }));
vi.mock("node:os", async (original) => ({ ...await original<typeof NodeOS>(), homedir: () => home.path }));
vi.mock("node:fs", async (original) => ({ ...await original<typeof NodeFS>() }));
vi.mock("node:fs/promises", async (original) => ({ ...await original<typeof NodeFSPromises>() }));
vi.mock("../../../../../application/transport/push.js", () => ({ broadcast: vi.fn() }));

const runner = { run: runBoundary, start: startBoundary };
let root: string;

beforeEach(() => {
  home.path = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-skill-resources-"));
  vi.stubEnv("APPDATA", home.path);
  root = NodePath.join(home.path, ".claude", "skills");
  NodeFS.mkdirSync(NodePath.join(root, "reload"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, "reload", "SKILL.md"), "---\ndescription: Reload the app\n---\n");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  NodeFS.rmSync(home.path, { recursive: true, force: true });
});

function openFeatures() {
  return Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const context = yield* Layer.buildWithScope(AgentFeatureResources.layer(), scope);
    const resources = yield* Effect.provide(AgentFeatureResources, context);
    const skills = resources.own(runner, new SkillService(resources, runner), (service) => service.dispose());
    const watcher = resources.own(runner, new SkillWatcherService(skills, resources, runner), (service) => service.stopAll());
    return { scope, skills, watcher };
  });
}

async function watchChanges(watcher: SkillWatcherService): Promise<() => void> {
  const watch = vi.spyOn(NodeFS, "watch");
  await watcher.watch(root);
  const listener = watch.mock.calls[0]?.[2];
  if (typeof listener !== "function") throw new Error("Expected a recursive filesystem watcher");
  return () => listener("change", "SKILL.md");
}

it("scans once exactly 200 ms after the last file change in a burst", async () => {
  await runWithLayer(Effect.gen(function* () {
    const { skills, watcher } = yield* openFeatures();
    const changed = yield* Effect.promise(() => watchChanges(watcher));
    const scan = vi.spyOn(NodeFSPromises, "readdir");
    let result = Promise.resolve<string[]>([]);
    skills.subscribe(() => { result = skills.list().then((items) => items.map((item) => item.name)); });
    const invalidated = vi.fn();
    watcher.registerDebouncedInvalidateListener(invalidated);

    changed();
    yield* TestClock.adjust(100);
    changed();
    yield* TestClock.adjust(199);
    expect(scan.mock.calls).toEqual([]);
    expect(broadcast).toHaveBeenCalledTimes(0);
    yield* TestClock.adjust(1);
    expect(yield* Effect.promise(() => result)).toEqual(["reload"]);
    expect(scan.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
    expect(broadcast).toHaveBeenCalledExactlyOnceWith("skills.changed", { providerIds: ["claude", "copilot", "cursor"] });
    expect(invalidated).toHaveBeenCalledTimes(1);
    yield* TestClock.adjust(1_000);
    expect(scan.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
    expect(broadcast).toHaveBeenCalledTimes(1);
  }), TestClock.layer());
});

it("cancels a pending debounce on disposal without scanning or publishing later", async () => {
  await runWithLayer(Effect.gen(function* () {
    const { scope, skills, watcher } = yield* openFeatures();
    const changed = yield* Effect.promise(() => watchChanges(watcher));
    const scan = vi.spyOn(NodeFSPromises, "readdir");
    const invalidated = vi.fn();
    skills.subscribe(() => { void skills.list(); });
    watcher.registerDebouncedInvalidateListener(invalidated);
    changed();
    yield* TestClock.adjust(199);
    yield* Scope.close(scope, Exit.void);
    changed();
    yield* TestClock.adjust(1_000);
    expect(scan.mock.calls).toEqual([]);
    expect(broadcast).toHaveBeenCalledTimes(0);
    expect(invalidated).toHaveBeenCalledTimes(0);
    expect(yield* TestClock.testClockWith((clock) => Effect.sync(() => clock.stateUnsafe().sleeps))).toEqual([]);
  }), TestClock.layer());
});

it("interrupts an in-flight scan and never publishes its late filesystem result", async () => {
  await runWithLayer(Effect.gen(function* () {
    const { scope, skills } = yield* openFeatures();
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const finished = Deferred.makeUnsafe<void>();
    const read = vi.spyOn(NodeFSPromises, "readFile").mockImplementationOnce(() => runner.run(Effect.gen(function* () {
      yield* Deferred.succeed(entered, undefined);
      yield* Deferred.await(release);
      yield* Deferred.succeed(finished, undefined);
      return "---\ndescription: Late result\n---\n";
    })));
    const scan = vi.spyOn(NodeFSPromises, "readdir");
    const published: string[][] = [];
    const result = skills.list().then((items) => {
      published.push(items.map((item) => item.name));
      return "published";
    }, () => "cancelled");
    yield* Deferred.await(entered);
    yield* Scope.close(scope, Exit.void);
    expect(yield* Effect.promise(() => result)).toBe("cancelled");
    const readsAtDisposal = scan.mock.calls.length;
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(finished);
    yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    yield* TestClock.adjust(1_000);
    expect(published).toEqual([]);
    expect(scan.mock.calls.length).toBe(readsAtDisposal);
    expect(read).toHaveBeenCalledTimes(1);
    yield* Effect.promise(() => expect(skills.list()).rejects.toBeInstanceOf(Error));
    expect(broadcast).toHaveBeenCalledTimes(0);
  }), TestClock.layer());
});

it.each(["watch", "start"] as const)("settles %s without a filesystem warning when disposal interrupts its probe", async (operation) => {
  await runWithLayer(Effect.gen(function* () {
    const { scope, watcher } = yield* openFeatures();
    const entered = Deferred.makeUnsafe<void>();
    const release = Deferred.makeUnsafe<void>();
    const finished = Deferred.makeUnsafe<void>();
    vi.spyOn(NodeFSPromises, "access").mockImplementationOnce(() => runner.run(Effect.gen(function* () {
      yield* Deferred.succeed(entered, undefined);
      yield* Deferred.await(release);
      yield* Deferred.succeed(finished, undefined);
    })));
    const watch = vi.spyOn(NodeFS, "watch");
    const warn = vi.spyOn(logger, "warn");
    const probe = operation === "watch"
      ? watcher.watch(root)
      : watcher.start({ parentDirs: [], roots: [root] });
    const result = probe.then(() => "resolved", () => "rejected");

    yield* Deferred.await(entered);
    yield* Scope.close(scope, Exit.void);
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(finished);
    yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

    expect(yield* Effect.promise(() => result)).toBe("resolved");
    expect(watch).toHaveBeenCalledTimes(0);
    expect(warn).toHaveBeenCalledTimes(0);
    expect(broadcast).toHaveBeenCalledTimes(0);
  }), TestClock.layer());
});

it("closes a real OS-temp watcher on disposal and ignores a later file write", async () => {
  await runWithLayer(Effect.gen(function* () {
    const { scope, skills, watcher } = yield* openFeatures();
    const watch = vi.spyOn(NodeFS, "watch");
    const invalidated = vi.fn();
    skills.subscribe(invalidated);
    watcher.registerDebouncedInvalidateListener(invalidated);
    yield* Effect.promise(() => watcher.watch(root));
    const acquired = watch.mock.results[0];
    if (acquired?.type !== "return") throw new Error("Expected a filesystem watcher");
    const closed = new Promise<void>((resolve) => acquired.value.once("close", resolve));
    yield* Scope.close(scope, Exit.void);
    yield* Effect.promise(() => closed);
    expect(acquired.value.listenerCount("error")).toBe(0);
    NodeFS.writeFileSync(NodePath.join(root, "reload", "SKILL.md"), "changed after disposal");
    yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
    yield* TestClock.adjust(1_000);
    expect(invalidated).toHaveBeenCalledTimes(0);
    expect(broadcast).toHaveBeenCalledTimes(0);
  }), TestClock.layer());
});
