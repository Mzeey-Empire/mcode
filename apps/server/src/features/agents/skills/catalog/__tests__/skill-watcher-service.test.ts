import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { SkillService } from "../skill-service.js";
import { SkillWatcherService } from "../skill-watcher-service.js";
import { logger } from "@mcode/shared";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: vi.fn(actual.homedir) };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, access: vi.fn(actual.access) };
});

function tmp() {
  NodeFS.mkdirSync(".dev", { recursive: true });
  return NodeFS.mkdtempSync(NodePath.resolve(".dev", "skill-watch-"));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  expect(predicate()).toBe(true);
}

describe("SkillWatcherService", () => {
  let dir: string;
  let svc: SkillService;
  let watcher: SkillWatcherService;

  beforeEach(() => {
    dir = tmp();
    svc = new SkillService();
    watcher = new SkillWatcherService(svc);
  });

  afterEach(async () => {
    await watcher.stopAll();
    vi.restoreAllMocks();
    vi.mocked(NodeOS.homedir).mockReset();
    vi.mocked(NodeFSPromises.access).mockImplementation((path, mode) =>
      NodeFS.promises.access(path, mode),
    );
    NodeFS.rmSync(dir, { recursive: true, force: true });
  });

  it("invalidates the SkillService cache when a watched dir changes", async () => {
    NodeFS.mkdirSync(NodePath.join(dir, "skills"), { recursive: true });
    const invalidateSpy = vi.spyOn(svc, "invalidate");

    await watcher.watch(dir);
    // Trigger a change event
    NodeFS.writeFileSync(NodePath.join(dir, "skills", "marker.txt"), "x");

    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    expect(invalidateSpy).toHaveBeenCalled();
  });

  it("debounces rapid changes into a single invalidation", async () => {
    NodeFS.mkdirSync(NodePath.join(dir, "skills"), { recursive: true });
    const invalidateSpy = vi.spyOn(svc, "invalidate");

    await watcher.watch(dir);
    for (let i = 0; i < 5; i++) {
      NodeFS.writeFileSync(NodePath.join(dir, "skills", `f${i}.txt`), "x");
    }

    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 250));
    expect(invalidateSpy.mock.calls.length).toBe(1);
  });

  it("watch() on a missing directory does not throw", async () => {
    await expect(Promise.resolve(watcher.watch(NodePath.join(dir, "does-not-exist")))).resolves.toBeUndefined();
  });

  it("watch() dedupes by directory path: a second call for the same dir is a no-op", async () => {
    NodeFS.mkdirSync(NodePath.join(dir, "skills"), { recursive: true });
    const target = NodePath.join(dir, "skills");
    const invalidateSpy = vi.spyOn(svc, "invalidate");

    await watcher.watch(target);
    await watcher.watch(target);

    // Trigger one fs change. With dedup the debounced invalidate fires once;
    // without dedup, two FSWatchers would each schedule the timer (the second
    // resets it), and the eventual single timer fire would still call
    // invalidate once — so call count alone is insufficient. The real
    // assertion is that we never registered a second underlying watcher.
    NodeFS.writeFileSync(NodePath.join(target, "marker.txt"), "x");
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 250));
    expect(invalidateSpy).toHaveBeenCalledTimes(1);

    // stopAll() must close every registered watcher; if dedup leaked a second
    // watcher into the array, this assertion would still pass but the dir
    // would remain watched after stopAll(). Verify via internal state.
    expect((watcher as unknown as { watchers: unknown[] }).watchers.length).toBe(1);
  });

  it("auto-registers a root that is created after start()", async () => {
    // Simulates a fresh-install scenario: ~/.claude exists but the
    // skills/commands/plugins child dirs don't yet. Without parent-dir
    // watching, those roots would never be picked up until a process
    // restart.
    const root = NodePath.join(dir, "skills");
    // dir (parent) exists; root does not.

    await watcher.start({ parentDirs: [dir], roots: [root] });

    const invalidateSpy = vi.spyOn(svc, "invalidate");

    // Create the missing root after start() — this should be observed by
    // the parent watcher and trigger a delayed registration of `root`.
    NodeFS.mkdirSync(root, { recursive: true });
    // Let the parent-triggered debounce flush; that fires onChange once
    // for the parent, which alone could satisfy a naive call-count assert.
    // Clearing the spy after this isolates the next assertion to the
    // late-registered root's own watcher.
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    invalidateSpy.mockClear();

    // A change inside the late-registered root must invalidate exactly once.
    NodeFS.writeFileSync(NodePath.join(root, "marker.txt"), "x");
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 250));
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps Codex roots outside the shared filesystem watcher", async () => {
    const watchSpy = vi.spyOn(watcher, "watch");

    await watcher.start();
    const watchedPaths = watchSpy.mock.calls.map((call) => call[0] as string);

    expect(watchedPaths.some((p) => p.includes(".codex"))).toBe(false);
    expect(watchedPaths.some((p) => p.replace(/\\/g, "/").includes(".claude/.agents/skills"))).toBe(true);
    expect(watchedPaths.some((p) => p.replace(/\\/g, "/").includes(".agents/commands"))).toBe(false);
    expect(watchedPaths.some((p) => p.replace(/\\/g, "/").includes(".cursor/skills"))).toBe(true);
  });

  it("auto-registers roots from multiple parent directories", async () => {
    // Simulate two non-Codex provider parent directories existing at startup.
    const claudeParent = NodePath.join(dir, ".claude");
    const cursorParent = NodePath.join(dir, ".cursor");
    NodeFS.mkdirSync(claudeParent, { recursive: true });
    NodeFS.mkdirSync(cursorParent, { recursive: true });

    const cursorRoot = NodePath.join(cursorParent, "skills");

    await watcher.start({
      parentDirs: [claudeParent, cursorParent],
      roots: [NodePath.join(claudeParent, "skills"), cursorRoot],
    });

    const invalidateSpy = vi.spyOn(svc, "invalidate");

    NodeFS.mkdirSync(cursorRoot, { recursive: true });
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    invalidateSpy.mockClear();

    NodeFS.writeFileSync(NodePath.join(cursorRoot, "marker.txt"), "x");
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 250));
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it("start() is idempotent: a second call from a clean state does not call watch() again", async () => {
    // Spy on watch() so the assertion is independent of which `~/.claude/*`
    // subdirs happen to exist on the host (CI typically has none, in which
    // case watch() short-circuits and never pushes to `watchers`). Counting
    // watch() invocations directly proves the `started` guard, not the
    // downstream watcher-registration side effect.
    const watchSpy = vi.spyOn(watcher, "watch");

    await watcher.start();
    const firstCallCount = watchSpy.mock.calls.length;
    expect(firstCallCount).toBeGreaterThan(0);

    await watcher.start();
    expect(watchSpy.mock.calls.length).toBe(firstCallCount);
  });

  it("yields during directory probes and finishes registration before resolving", async () => {
    let settled = false;
    const pending = Promise.resolve(watcher.watch(dir)).then(() => {
      settled = true;
    });

    await Promise.resolve();
    const settledBeforeIO = settled;
    await pending;
    expect(settledBeforeIO).toBe(false);

    const invalidateSpy = vi.spyOn(svc, "invalidate");
    NodeFS.writeFileSync(NodePath.join(dir, "marker.txt"), "x");
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    expect(invalidateSpy).toHaveBeenCalledTimes(1);
  });

  it("discovers skills added to a root missing at startup and watches later additions", async () => {
    vi.mocked(NodeOS.homedir).mockReturnValue(dir);
    const parent = NodePath.join(dir, ".claude");
    const root = NodePath.join(parent, "skills");
    NodeFS.mkdirSync(parent);
    await watcher.start({ parentDirs: [parent], roots: [root] });
    expect(await svc.list(undefined, "claude")).toEqual([]);

    const invalidateSpy = vi.spyOn(svc, "invalidate");
    const firstSkill = NodePath.join(root, "audit");
    NodeFS.mkdirSync(firstSkill, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(firstSkill, "SKILL.md"), "---\ndescription: Audit checks\n---\n");
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    expect(await svc.list(undefined, "claude")).toEqual([
      expect.objectContaining({
        name: "audit",
        description: "Audit checks",
        kind: "skill",
        source: "user",
        path: NodePath.join(firstSkill, "SKILL.md"),
      }),
    ]);

    invalidateSpy.mockClear();
    const secondSkill = NodePath.join(root, "review");
    NodeFS.mkdirSync(secondSkill);
    NodeFS.writeFileSync(NodePath.join(secondSkill, "SKILL.md"), "---\ndescription: Review changes\n---\n");
    await waitFor(() => invalidateSpy.mock.calls.length > 0);
    const items = await svc.list(undefined, "claude");
    const descriptions = items
      .map(({ name, description }) => ({ name, description }))
      .sort((a, b) => a.name.localeCompare(b.name));
    expect(descriptions).toEqual([
      { name: "audit", description: "Audit checks" },
      { name: "review", description: "Review changes" },
    ]);
  });

  it("does not register watchers when stopped during directory probes", async () => {
    const starting = watcher.start({ parentDirs: [dir], roots: [dir] });
    const watching = watcher.watch(dir);
    await watcher.stopAll();
    await starting;
    await watching;

    expect((watcher as unknown as { watchers: unknown[] }).watchers).toEqual([]);
  });

  it("drains parent probes before shutdown resolves without registering late watchers", async () => {
    const root = NodePath.join(dir, "skills");
    await watcher.start({ parentDirs: [dir], roots: [root] });
    let releaseProbe!: () => void;
    let enterProbe!: () => void;
    const blocked = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      enterProbe = resolve;
    });
    vi.mocked(NodeFSPromises.access).mockImplementationOnce(async (path) => {
      enterProbe();
      await blocked;
      await NodeFS.promises.access(path);
    });

    NodeFS.mkdirSync(root);
    await entered;
    let stopped = false;
    const stopping = watcher.stopAll().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    const stoppedBeforeProbeFinished = stopped;
    releaseProbe();
    await stopping;

    expect(stoppedBeforeProbeFinished).toBe(false);
    expect((watcher as unknown as { watchers: unknown[] }).watchers).toEqual([]);
  });

  function denyAccess(denied: string, code: string): void {
    vi.mocked(NodeFSPromises.access).mockImplementation(async (path, mode) => {
      if (path === denied) throw Object.assign(new Error(code), { code });
      await NodeFS.promises.access(path, mode);
    });
  }

  it.each(["EACCES", "EPERM"])(
    "start() skips a root denied with %s and still watches the others",
    async (code) => {
      const denied = NodePath.join(dir, "denied");
      const healthy = NodePath.join(dir, "healthy");
      NodeFS.mkdirSync(denied);
      NodeFS.mkdirSync(healthy);
      denyAccess(denied, code);
      const invalidateSpy = vi.spyOn(svc, "invalidate");

      await expect(watcher.start({ parentDirs: [], roots: [denied, healthy] })).resolves.toBeUndefined();
      NodeFS.writeFileSync(NodePath.join(healthy, "marker.txt"), "x");

      await waitFor(() => invalidateSpy.mock.calls.length > 0);
      expect((watcher as unknown as { watchers: unknown[] }).watchers).toHaveLength(1);
    },
  );

  it.each(["EACCES", "EIO"])(
    "keeps registering a late root after another root fails its parent-change probe with %s",
    async (code) => {
      const denied = NodePath.join(dir, "denied");
      const late = NodePath.join(dir, "late");
      await watcher.start({ parentDirs: [dir], roots: [denied, late] });
      // Fail only the parent-change probe, so startup handling cannot mask it.
      denyAccess(denied, code);
      const invalidateSpy = vi.spyOn(svc, "invalidate");

      NodeFS.mkdirSync(late);
      await waitFor(() => invalidateSpy.mock.calls.length > 0);
      invalidateSpy.mockClear();
      NodeFS.writeFileSync(NodePath.join(late, "marker.txt"), "x");

      await waitFor(() => invalidateSpy.mock.calls.length > 0);
    },
  );

  it.each(["EIO", "ELOOP"])(
    "start() logs a root whose probe fails with %s and still watches the others",
    async (code) => {
      const broken = NodePath.join(dir, "broken");
      const healthy = NodePath.join(dir, "healthy");
      NodeFS.mkdirSync(broken);
      NodeFS.mkdirSync(healthy);
      denyAccess(broken, code);
      const warnSpy = vi.spyOn(logger, "warn");
      const invalidateSpy = vi.spyOn(svc, "invalidate");

      await expect(watcher.start({ parentDirs: [], roots: [broken, healthy] })).resolves.toBeUndefined();
      expect(warnSpy).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ dir: broken, code }));
      NodeFS.writeFileSync(NodePath.join(healthy, "marker.txt"), "x");

      await waitFor(() => invalidateSpy.mock.calls.length > 0);
      expect((watcher as unknown as { watchers: unknown[] }).watchers).toHaveLength(1);
    },
  );

  it("rejects unexpected probe failures rather than treating them as missing directories", async () => {
    const failure = Object.assign(new Error("I/O failure"), { code: "EIO" });
    vi.mocked(NodeFSPromises.access).mockRejectedValueOnce(failure);

    await expect(watcher.watch(dir)).rejects.toMatchObject({ code: "EIO" });
  });
});
