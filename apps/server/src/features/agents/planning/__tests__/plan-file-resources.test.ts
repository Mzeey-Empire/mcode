import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Context, Exit, Layer, Scope } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import type { ThreadStartup } from "@mcode/contracts/thread-startup";
import { runBoundary } from "@mcode/shared/effect";
import { PersistenceScope } from "../../../../runtime/persistence/persistence-scope.js";
import { AgentFeatureResources } from "../../composition/agent-feature-effects.js";
import * as CommittedEvents from "../../canonical/committed-canonical-events.js";
import { PlanFileWriter } from "../plan-file-writer.js";
import { PlanImplementStartupObserver } from "../plan-implement-startup-observer.js";

vi.mock("node:fs/promises", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

const actualFS = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(NodeFSPromises.writeFile).mockReset().mockImplementation(actualFS.writeFile);
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-plan-resources-"));
  const scope = Scope.makeUnsafe();
  const persistence = new PersistenceScope();
  const context = await runBoundary(Layer.build(AgentFeatureResources.layer()).pipe(Scope.provide(scope)));
  const lifetime = Context.get(context, AgentFeatureResources).persistence(persistence);
  const closeServer = () => runBoundary(Scope.close(scope, Exit.void));
  cleanup.push(async () => {
    await closeServer();
    await persistence.close();
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });
  const files = new PlanFileWriter(() => [], () => directory);
  files.bindResources(lifetime.resources, lifetime.runner);
  return { directory, files, lifetime, persistence, closeServer };
}

function holdFirstWrite() {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writeFile = actualFS.writeFile;
  const contents: string[] = [];
  let active = 0;
  let maximum = 0;
  vi.mocked(NodeFSPromises.writeFile).mockImplementation(async (...args) => {
    contents.push(String(args[1]));
    active++;
    maximum = Math.max(maximum, active);
    try {
      if (contents.length === 1) {
        entered.resolve();
        await release.promise;
      }
      await writeFile(...args);
    } finally { active--; }
  });
  // Ensure a failed assertion cannot leave a persistence finalizer waiting on this barrier.
  cleanup.push(async () => { release.resolve(); });
  return { entered: entered.promise, release: () => release.resolve(), contents, maximum: () => maximum };
}

it("writes two snapshots for one plan in order without concurrent file I/O", async () => {
  const f = await fixture();
  const gate = holdFirstWrite();
  const first = f.files.writeSnapshot("thread", "# One");
  await gate.entered;
  const second = f.files.writeSnapshot("thread", "# Two");
  expect(gate.contents).toEqual(["# One"]);
  gate.release();
  await Promise.all([first, second]);
  expect(gate.contents).toEqual(["# One", "# Two"]);
  expect(gate.maximum()).toBe(1);
  expect(NodeFS.readFileSync(f.files.path("thread"), "utf8")).toBe("# Two");
});

it("finishes the active atomic projection on disposal and starts no queued write", async () => {
  const f = await fixture();
  const path = f.files.path("thread");
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, "# Before");
  const gate = holdFirstWrite();
  const first = f.files.writeSnapshot("thread", "# Complete");
  await gate.entered;
  const second = f.files.writeSnapshot("thread", "# Queued");
  const results = Promise.allSettled([first, second]);
  let disposed = false;
  const close = f.persistence.close().then(() => { disposed = true; });
  expect(NodeFS.readFileSync(path, "utf8")).toBe("# Before");
  expect(disposed).toBe(false);
  gate.release();
  await close;
  expect((await results).map(result => result.status)).toEqual(["fulfilled", "rejected"]);
  expect(gate.contents).toEqual(["# Complete"]);
  expect(NodeFS.readFileSync(path, "utf8")).toBe("# Complete");
  expect(NodeFS.readdirSync(NodePath.dirname(path))).toEqual([NodePath.basename(path)]);
  const late = await Promise.allSettled([f.files.writeSnapshot("thread", "# After disposal")]);
  expect(late.map(result => result.status)).toEqual(["rejected"]);
  expect(gate.contents).toEqual(["# Complete"]);
});

it("retains accepted projections through server disposal until PersistenceScope closes", async () => {
  const f = await fixture();
  await f.closeServer();
  await f.files.writeSnapshot("thread", "# Accepted during persistence");
  expect(NodeFS.readFileSync(f.files.path("thread"), "utf8")).toBe("# Accepted during persistence");
});

it("continues the queue after a failed write and removes its temporary file", async () => {
  const f = await fixture();
  const failure = Object.assign(new Error("write refused"), { code: "EACCES" });
  vi.mocked(NodeFSPromises.writeFile).mockRejectedValueOnce(failure);
  const first = f.files.writeSnapshot("thread", "# Rejected");
  const second = f.files.writeSnapshot("thread", "# Saved");
  await expect(first).rejects.toBe(failure);
  await second;
  const path = f.files.path("thread");
  expect(NodeFS.readFileSync(path, "utf8")).toBe("# Saved");
  expect(NodeFS.readdirSync(NodePath.dirname(path))).toEqual([NodePath.basename(path)]);
});

it("drains observed startup publication and releases both subscriptions at disposal", async () => {
  const f = await fixture();
  const listeners = new Set<(startup: ThreadStartup) => void>();
  const releases: string[] = [];
  const subscribe = CommittedEvents.subscribeCommittedCanonicalEvents;
  vi.spyOn(CommittedEvents, "subscribeCommittedCanonicalEvents").mockImplementation(listener => {
    const unsubscribe = subscribe(listener);
    return () => { releases.push("canonical"); unsubscribe(); };
  });
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  cleanup.push(async () => { release.resolve(); });
  const published: string[] = [];
  const observer = new PlanImplementStartupObserver({
    settleStartup: async id => {
      entered.resolve();
      await release.promise;
      published.push(id);
    },
  }, {
    subscribe: listener => {
      listeners.add(listener);
      return () => { releases.push("startup"); listeners.delete(listener); };
    },
    findByThreadId: () => null,
  }, f.lifetime.resources, f.lifetime.runner);
  const startup: ThreadStartup = {
    startupId: "setup", workspaceId: "workspace", kind: "direct", state: "completed", phase: "agent",
    steps: [], transcript: [], cancellation: "none", revision: 1, failureSeenAt: null,
    createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
  };
  observer.start();
  observer.start();
  expect(listeners.size).toBe(1);
  const [lateCallback] = listeners;
  for (const listener of listeners) listener(startup);
  await entered.promise;
  let disposed = false;
  const close = f.persistence.close().then(() => { disposed = true; });
  expect(disposed).toBe(false);
  release.resolve();
  await close;
  expect(published).toEqual(["setup"]);
  expect(listeners.size).toBe(0);
  expect(releases.sort()).toEqual(["canonical", "startup"]);
  lateCallback?.({ ...startup, startupId: "late" });
  observer.start();
  expect(listeners.size).toBe(0);
  expect(published).toEqual(["setup"]);
});
