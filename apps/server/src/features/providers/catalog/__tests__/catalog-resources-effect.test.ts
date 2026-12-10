import "reflect-metadata";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import { Effect, Exit, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, it, vi } from "vitest";
import { SettingsSchema } from "@mcode/contracts/models/settings";
import type { ProviderCatalogSnapshot } from "@mcode/contracts/providers/capability-catalog";
import { createCodexCatalogClient, type CodexCatalogClient, type CodexCatalogClientOptions, type ProviderProcessOpener } from "@mcode/providers";
import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { createOwnedTestDatabase } from "../../../projects/testing/owned-test-database.js";
import { ProviderResources } from "../../composition/provider-resources.js";
import { CodexCatalogService } from "../codex-catalog-service.js";
import { ProviderCatalogService, providerCatalogContextKey } from "../provider-catalog-service.js";
import { ProviderCatalogSnapshotRepo } from "../persistence/provider-catalog-snapshot-repo.js";

const withProviders = (test: (resources: typeof ProviderResources.Service, runner: BoundaryRunner<never>, scope: Scope.Closeable) => Effect.Effect<void>) =>
  runBoundary(Effect.scoped(Effect.gen(function* () {
    const scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const context = yield* Layer.build(ProviderResources.layer()).pipe(Scope.provide(scope));
    const resources = yield* Effect.provide(ProviderResources, context);
    const clockContext = yield* Effect.context();
    const runner: BoundaryRunner<never> = {
      run: (task) => runBoundary(Effect.provideContext(task, clockContext)),
      start: (task) => startBoundary(Effect.provideContext(task, clockContext)),
    };
    yield* test(resources, runner, scope);
  })).pipe(Effect.provide(TestClock.layer())));

class CatalogClient extends NodeEvents.EventEmitter implements CodexCatalogClient {
  isAlive = true;
  readonly start = vi.fn(async () => {});
  readonly kill = vi.fn(async () => { this.isAlive = false; });
  readonly listModels = vi.fn(async () => [{ id: "catalog-model", name: "Catalog model" }]);
  readonly listSkills = vi.fn(async () => ({ data: [] }));
  readonly listPlugins = vi.fn(async () => ({ marketplaces: [], marketplaceLoadErrors: [] }));
  readonly readPlugin = vi.fn(async () => { throw new Error("No plugin requested"); });
  readonly readConfig = vi.fn(async () => ({ config: {} }));
}

function catalog(resources: typeof ProviderResources.Service, runner: BoundaryRunner<never>, create: (options: CodexCatalogClientOptions) => CodexCatalogClient) {
  return new CodexCatalogService(
    { get: () => SettingsSchema().parse({}) },
    { isWindowsJob: false, assign: () => {}, setDescription: () => {} },
    { getEnv: () => ({}) },
    { create },
    { currentPrompts: () => [], refresh: async () => ({ prompts: [], diagnostics: [], available: true }) },
    hostRuntime, resources, runner,
  );
}

describe("catalog provider lifetime", () => {
  it("keeps the Codex client until exactly sixty seconds idle", async () => {
    await withProviders((resources, runner) => Effect.gen(function* () {
      const client = new CatalogClient();
      const service = catalog(resources, runner, () => client);
      expect(yield* Effect.promise(() => service.listModels())).toEqual([{ id: "catalog-model", name: "Catalog model" }]);
      yield* TestClock.adjust(59_999);
      expect(client.kill).toHaveBeenCalledTimes(0);
      expect(client.listenerCount("notification")).toBe(1);
      yield* TestClock.adjust(1);
      expect(client.kill).toHaveBeenCalledTimes(1);
      expect(client.listenerCount("notification")).toBe(0);
    }));
  });

  it("closes the client and releases notifications on disposal without restarting", async () => {
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const client = new CatalogClient();
      const create = vi.fn(() => client);
      const service = catalog(resources, runner, create);
      yield* Effect.promise(() => service.listModels());
      expect(client.listenerCount("notification")).toBe(1);
      const pending = service.listModels().then(() => "completed", () => "interrupted");
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => pending)).toBe("interrupted");
      expect(client.kill).toHaveBeenCalledTimes(1);
      expect(client.listenerCount("notification")).toBe(0);
      client.emit("notification", { method: "skills/changed", params: {} });
      yield* TestClock.adjust(60_000);
      expect(yield* Effect.promise(() => service.listModels().then(() => "completed", () => "interrupted"))).toBe("interrupted");
      expect(create).toHaveBeenCalledTimes(1);
      expect(client.kill).toHaveBeenCalledTimes(1);
      expect(client.listSkills).toHaveBeenCalledTimes(0);
      expect(client.listModels).toHaveBeenCalledTimes(1);
    }));
  });

  it("cancels a queued refresh and suppresses a late discovery result after disposal", async () => {
    const owned = createOwnedTestDatabase();
    owned.db.prepare("INSERT INTO workspaces (id, name, path) VALUES (?, ?, ?)").run("workspace-1", "Workspace", "C:/repo");
    try {
      await withProviders((resources, runner, scope) => Effect.gen(function* () {
        const repo = new ProviderCatalogSnapshotRepo(owned.db, owned.writer);
        const service = new ProviderCatalogService(repo, resources, runner);
        const request = { providerId: "codex", workspaceId: "workspace-1" };
        const snapshot: ProviderCatalogSnapshot = {
          providerId: "codex", context: { scope: "workspace", workspaceId: "workspace-1" },
          freshness: { status: "fresh", fetchedAt: "2026-07-20T12:00:00.000Z" },
          diagnostics: [], entries: [], selectableAgents: [],
        };
        let finish: (value: ProviderCatalogSnapshot) => void = () => {};
        let started: () => void = () => {};
        const active = new Promise<void>((resolve) => { started = resolve; });
        const refresh = () => { started(); return new Promise<ProviderCatalogSnapshot>((resolve) => { finish = resolve; }); };
        const changed = vi.fn();
        service.onChanged(changed);
        service.request({ request, context: snapshot.context, cwd: "C:/repo", refresh });
        yield* Effect.promise(() => active);
        const queued = vi.fn(async () => snapshot);
        service.request({ request: { ...request, workspaceId: "queued" }, context: snapshot.context, cwd: "C:/queued", refresh: queued });
        yield* Scope.close(scope, Exit.void);
        finish(snapshot);
        yield* Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));
        yield* TestClock.adjust(60_000);
        expect(queued).toHaveBeenCalledTimes(0);
        expect(changed).toHaveBeenCalledTimes(0);
        expect(repo.get(providerCatalogContextKey(request, "C:/repo"))).toBeNull();
        yield* Effect.promise(() => service.close());
      }));
    } finally {
      await owned.close();
    }
  });

  it("stops a real catalog child through the injected process host on disposal", async () => {
    let pid: number | undefined;
    await withProviders((resources, runner, scope) => Effect.gen(function* () {
      const open: ProviderProcessOpener = (_request, observer) => {
        const child = NodeChildProcess.spawn(process.execPath, ["-e", `
          require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
            const request = JSON.parse(line);
            if (request.id !== undefined) console.log(JSON.stringify({ id: request.id, result: request.method === 'model/list' ? { data: [], nextCursor: null } : {} }));
          });
          setInterval(() => {}, 1000);
        `], { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
        pid = child.pid;
        child.once("spawn", () => { if (child.pid !== undefined) observer.onSpawn?.(child.pid); });
        child.once("error", (error) => observer.onStartError?.(error.message));
        child.stdout.on("data", (chunk: Buffer) => observer.onStdout?.(chunk.toString("utf8")));
        child.stderr.on("data", (chunk: Buffer) => observer.onStderr?.(chunk.toString("utf8")));
        child.stdin.on("error", (error) => observer.onStdinError?.(error.message));
        const exited = new Promise<void>((resolve) => child.once("close", (code, signal) => { observer.onExit?.(code, signal); resolve(); }));
        return { write: (text) => { child.stdin.write(text); }, stop: () => { child.kill("SIGKILL"); }, exited };
      };
      const service = catalog(resources, runner, (options) => createCodexCatalogClient({ ...options, open }));
      expect(yield* Effect.promise(() => service.listModels())).toEqual([]);
      yield* Scope.close(scope, Exit.void);
    }));
    if (pid === undefined) throw new Error("Catalog child did not start");
    expect(() => process.kill(pid, 0)).toThrow();
    process.stdout.write(`Catalog disposal: PID ${pid} confirmed gone\n`);
  });
});
