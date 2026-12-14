import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, vi } from "vitest";
import { RepositoryGitMutationLock } from "../repository-git-mutation-lock.js";

const TEST_HOST_RUNTIME = { platform: "win32", architecture: "x64", nodeAbi: "127" } as const;

describe("RepositoryGitMutationLock", () => {
  it("runs cleanup after provisioning releases the same repository", async () => {
    const lock = new RepositoryGitMutationLock(TEST_HOST_RUNTIME);
    const events: string[] = [];
    let releaseProvision!: () => void;
    const provisionGate = new Promise<void>((resolveProvision) => {
      releaseProvision = resolveProvision;
    });

    const provisioning = lock.run("C:/repo", async () => {
      events.push("provision-start");
      await provisionGate;
      events.push("provision-end");
    });
    const cleanup = lock.run("C:/repo", async () => {
      events.push("cleanup");
    });
    // The repository identity resolves asynchronously, so give a mistaken early cleanup time to show itself.
    await vi.waitFor(() => expect(events).toEqual(["provision-start"]));
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));

    expect(events).toEqual(["provision-start"]);
    releaseProvision();
    await Promise.all([provisioning, cleanup]);
    expect(events).toEqual(["provision-start", "provision-end", "cleanup"]);
  });

  it("starts mutations in the order they were requested, whichever repository spelling resolves first", async ({ skip }) => {
    const lock = new RepositoryGitMutationLock(TEST_HOST_RUNTIME);
    const repository = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-lock-repository-"));
    const aliasParent = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-lock-alias-"));
    const alias = NodePath.join(aliasParent, "repository");
    try {
      NodeFS.symlinkSync(repository, alias, process.platform === "win32" ? "junction" : "dir");
    } catch {
      NodeFS.rmSync(aliasParent, { recursive: true, force: true });
      NodeFS.rmSync(repository, { recursive: true, force: true });
      skip();
      return;
    }

    try {
      const spellings = [alias, repository, alias, repository, alias, repository];
      const started: number[] = [];
      let active = 0;
      let overlapped = false;
      await Promise.all(spellings.map((spelling, index) => lock.run(spelling, async () => {
        active += 1;
        overlapped ||= active > 1;
        started.push(index);
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 5));
        active -= 1;
      })));

      expect(started).toEqual([0, 1, 2, 3, 4, 5]);
      expect(overlapped).toBe(false);
    } finally {
      NodeFS.rmSync(aliasParent, { recursive: true, force: true });
      NodeFS.rmSync(repository, { recursive: true, force: true });
    }
  });

  it("does not make one repository wait for another repository's mutation", async () => {
    const lock = new RepositoryGitMutationLock(TEST_HOST_RUNTIME);
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((resolveGate) => { releaseBusy = resolveGate; });
    const busy = lock.run("C:/busy-repo", () => busyGate);
    const waiting = lock.run("C:/busy-repo", async () => "waited");

    await expect(lock.run("C:/other-repo", async () => "ran")).resolves.toBe("ran");
    releaseBusy();
    await expect(Promise.all([busy, waiting])).resolves.toEqual([undefined, "waited"]);
  });

  it("allows a nested mutation and releases the repository afterward", async () => {
    const lock = new RepositoryGitMutationLock(TEST_HOST_RUNTIME);

    await expect(lock.run("C:/repo", () => lock.run("C:/repo", async () => "nested")))
      .resolves.toBe("nested");
    await expect(lock.run("C:/repo", async () => "released")).resolves.toBe("released");
  });
});
