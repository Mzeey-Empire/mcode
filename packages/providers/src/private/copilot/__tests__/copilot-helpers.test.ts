import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readUserInstructions, userSkillDirectories } from "../copilot-helpers.js";

vi.mock("node:os", async (importOriginal) => ({
  ...await importOriginal<typeof NodeOS>(),
  homedir: vi.fn(),
}));

describe("Copilot user files", () => {
  let home: string;
  beforeEach(async () => {
    home = await NodeFSPromises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "copilot-helpers-"));
    vi.mocked(NodeOS.homedir).mockReturnValue(home);
  });
  afterEach(async () => {
    vi.mocked(NodeOS.homedir).mockReset();
    await NodeFSPromises.rm(home, { recursive: true, force: true });
  });

  it("reads Unicode instructions verbatim and finds the existing skills path", async () => {
    const skills = NodePath.join(home, ".copilot", "skills");
    await NodeFSPromises.mkdir(skills, { recursive: true });
    await NodeFSPromises.writeFile(NodePath.join(home, ".copilot", "copilot-instructions.md"), "  Use café paths.\n\n");
    expect(await readUserInstructions()).toBe("  Use café paths.\n\n");
    expect(await userSkillDirectories()).toEqual([skills]);
  });

  it("treats absent and unreadable optional files as unavailable", async () => {
    expect(await readUserInstructions()).toBeUndefined();
    expect(await userSkillDirectories()).toEqual([]);
    await NodeFSPromises.mkdir(NodePath.join(home, ".copilot", "copilot-instructions.md"), { recursive: true });
    expect(await readUserInstructions()).toBeUndefined();
  });
});
