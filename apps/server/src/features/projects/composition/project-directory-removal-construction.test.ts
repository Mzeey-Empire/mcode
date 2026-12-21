import { projectCompositionTestFixture } from "./project-composition-test-support.js";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hostRuntime } from "@mcode/shared/node/host-runtime";
import { createProjectDirectoryRemoval } from "./project-directory-removal.js";

vi.mock("node:child_process", { spy: true });

afterEach(() => vi.restoreAllMocks());

describe("project directory removal construction", () => {
  it("retains one remover without starting a child process", async () => {
    const spawn = vi.mocked(NodeChildProcess.spawn);
    const { projects } = await projectCompositionTestFixture();
    const remover = projects.remover;

    expect(projects.remover).toBe(remover);
    expect(projects.remover).toBe(remover);
    expect(spawn).not.toHaveBeenCalled();
  });

  it("constructs without metadata and rejects invalid timeouts before removing the fixture", async () => {
    const remover = createProjectDirectoryRemoval(hostRuntime);
    const target = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-2847-removal-"));
    NodeFS.writeFileSync(NodePath.join(target, "tracked.txt"), "remove this checkout");
    try {
      await expect(remover.remove(target, 0)).rejects.toBeInstanceOf(Error);
      expect(NodeFS.readFileSync(NodePath.join(target, "tracked.txt"), "utf8")).toBe("remove this checkout");

      await remover.remove(target);

      expect(NodeFS.existsSync(target)).toBe(false);
    } finally {
      NodeFS.rmSync(target, { recursive: true, force: true });
    }
  });
});
