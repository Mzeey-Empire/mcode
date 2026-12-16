import { describe, expect, it } from "vitest";
import { projectRootTestFixture } from "../../../projects/composition/project-root-test-support.js";

describe("terminal command composition", () => {
  it("retains one Terminal command service in its owning composition", async () => {
    const { root, directory, construction } = await projectRootTestFixture();
    expect(construction.terminals.mock.results[0]?.value.commands).toBe(root.terminals.commands);
    expect(construction.environment.mock.calls[0]?.[0].environment.terminalCommands).toBe(root.terminals.commands);
    const workspace = await root.repositories.projects.workspaces.create("Command profile", directory);
    await root.terminals.preferences.update(workspace.id, "certified:linux-bash");
    const prepared = await root.terminals.commands.prepare({
      scope: { kind: "workspace", workspaceId: workspace.id }, script: "echo shared", timeoutMs: 1_000,
    });
    expect(prepared.kind).toBe("ready");
    if (prepared.kind === "ready") expect(prepared.command.snapshot.terminal.arguments).toContain("echo shared");
  });
});
