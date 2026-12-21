import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mergeCursorWorkspaceAgentMarkdown,
  formatCursorSkillsAndCommandsForPrompt,
} from "../cursor-agent-guidance.js";

describe("mergeCursorWorkspaceAgentMarkdown", () => {
  let project: string;

  beforeEach(() => {
    project = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cursor-guide-proj-"));
  });

  afterEach(() => {
    NodeFS.rmSync(project, { recursive: true, force: true });
  });

  it("merges repo root AGENTS.md and .cursor/AGENTS.md in order", async () => {
    NodeFS.writeFileSync(NodePath.join(project, "AGENTS.md"), "REPO");
    NodeFS.mkdirSync(NodePath.join(project, ".cursor"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(project, ".cursor", "AGENTS.md"), "PROJ");
    const out = await mergeCursorWorkspaceAgentMarkdown(project);
    expect(out).toBe("REPO\n\n---\n\nPROJ");
  });

  it("returns undefined when no workspace instruction files exist", async () => {
    expect(await mergeCursorWorkspaceAgentMarkdown(project)).toBeUndefined();
  });

  it("skips unreadable repository guidance and trims project guidance", async () => {
    NodeFS.mkdirSync(NodePath.join(project, "AGENTS.md"));
    NodeFS.mkdirSync(NodePath.join(project, ".cursor"));
    NodeFS.writeFileSync(NodePath.join(project, ".cursor", "AGENTS.md"), "  Project rules.\n");
    expect(await mergeCursorWorkspaceAgentMarkdown(project)).toBe("Project rules.");
  });
});

describe("formatCursorSkillsAndCommandsForPrompt", () => {
  it("returns undefined for empty list", () => {
    expect(formatCursorSkillsAndCommandsForPrompt([])).toBeUndefined();
  });

  it("lists skills and commands", () => {
    const text = formatCursorSkillsAndCommandsForPrompt([
      {
        name: "deploy",
        description: "Ship it",
        kind: "skill",
        source: "user",
        providers: ["cursor"],
      },
      {
        name: "lint",
        description: "Run lint",
        kind: "command",
        source: "project",
        providers: ["cursor"],
      },
    ]);
    expect(text).toContain("[skill] deploy");
    expect(text).toContain("[command] lint");
  });

  it("truncates excessively long descriptions and caps listing volume", () => {
    const longDesc = `${"d".repeat(500)}EXTRA`;
    const items = Array.from({ length: 205 }, (_, i) => ({
      name: `s${i}`,
      description: longDesc,
      kind: "skill" as const,
      source: "user" as const,
      providers: ["cursor"] as ["cursor"],
    }));
    const text = formatCursorSkillsAndCommandsForPrompt(items);
    expect(text).not.toContain("EXTRA");
    expect(text?.includes("additional skill/command entries omitted")).toBe(true);
    const skillLines =
      text?.split("\n").filter((l) => l.startsWith("- [skill]")).length ?? 0;
    expect(skillLines).toBe(200);
  });
});
