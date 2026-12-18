import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/transport/types";
import { currentActivityHeading, runningActivityLabel, toolActivityLabel } from "../activity-label";

function tool(overrides: Partial<ToolCall> = {}): ToolCall {
  return { id: "tool", toolName: "Read", toolInput: {}, output: null, isError: false, isComplete: false, ...overrides };
}

describe("tool activity label", () => {
  it.each(["Bash", "PowerShell", "Shell", "Terminal", "command_execution"])("prefers the %s call's description", (toolName) => {
    expect(toolActivityLabel(tool({ toolName, toolInput: { command: "bun run\n  lint", description: "Lint the web app" } }))).toBe("Lint the web app");
  });

  it("gives well-known tools a verb and keeps unknown ones as words", () => {
    expect(toolActivityLabel(tool({ toolName: "ToolSearch" }))).toBe("Loading tools");
    expect(toolActivityLabel(tool({ toolName: "mcp__acme__ToolSearch" }))).toBe("Loading tools");
    expect(toolActivityLabel(tool({ toolName: "FrobnicateWidgets" }))).toBe("Running FrobnicateWidgets");
    // A tool with a wording of its own keeps it.
    expect(toolActivityLabel(tool({ toolName: "mcp__mcode__thread_get", kind: "read" }))).toBe("Reading a thread");
  });

  it("names a Codex command, or says it waits for approval", () => {
    const codex = { toolName: "command_execution", kind: "shell" as const, subject: { command: "pwsh -Command \"Set-Content a.txt hi\"" } };
    expect(toolActivityLabel(tool({ ...codex, status: "running" }))).toBe("Running Set-Content a.txt hi");
    expect(toolActivityLabel(tool({ ...codex, status: "waiting" }))).toBe("Waiting for approval");
  });

  it("falls back when a shell call has no command", () => {
    expect(toolActivityLabel(tool({ toolName: "Bash" }))).toBe("Running command");
  });

  it("reads the command and file from the summarized input that live recovery stores", () => {
    expect(toolActivityLabel(tool({ toolName: "Bash", toolInput: { _summary: 'node -e "console.log(1)"' } }))).toBe('Running node -e "console.log(1)"');
    expect(toolActivityLabel(tool({ toolName: "command_execution", toolInput: { _summary: '{"command":"bun run lint"}' } }))).toBe("Running bun run lint");
    expect(toolActivityLabel(tool({ toolName: "PowerShell", toolInput: { _summary: '{"command":"node -e \\"x\\"","description":"Run node"}' } }))).toBe('Running node -e "x"');
    expect(toolActivityLabel(tool({ toolInput: { _summary: "F:\\repo\\.dev\\fixture-repo\\README.md" } }))).toBe("Reading README.md");
    expect(toolActivityLabel(tool({ toolName: "Edit", toolInput: { _summary: "/repo/app.ts" } }))).toBe("Editing app.ts");
  });

  it("does not read a recovered Mcode thread read's summary as a file", () => {
    expect(toolActivityLabel(tool({ toolName: "mcp__mcode__thread_get", kind: "read", toolInput: { _summary: '{"threadId":"thread-1"}' } }))).toBe("Reading a thread");
  });

  it("names the file for Read, Edit and Write", () => {
    expect(toolActivityLabel(tool({ toolInput: { file_path: "C:\\src\\settings.ts" } }))).toBe("Reading settings.ts");
    expect(toolActivityLabel(tool({ toolName: "Edit", toolInput: { file_path: "/repo/app.ts" } }))).toBe("Editing app.ts");
    expect(toolActivityLabel(tool({ toolName: "Write", toolInput: { path: "/repo/new.md" } }))).toBe("Writing new.md");
  });

  it("uses the provider description, then the phase label, then an honest fallback, all without ellipses", () => {
    expect(toolActivityLabel(tool({ toolName: "custom_tool", toolInput: { description: "Running tests" } }))).toBe("Running tests");
    expect(toolActivityLabel(tool({ toolName: "Grep" }))).toBe("Searching the codebase");
    expect(toolActivityLabel(tool({ toolInput: { description: {} } }))).toBe("Reading files");
    expect(toolActivityLabel(tool({ toolName: "file_change" }))).toBe("Making changes");
    expect(toolActivityLabel(tool({ toolName: "mystery" }))).toBe("Running mystery");
  });

  it("names a running tool of any provider, Mcode's own and a plain MCP tool included, instead of falling back to Working", () => {
    expect(toolActivityLabel(tool({ toolName: "mcp__mcode__thread_target_list", toolInput: {} }))).toBe("Listing targets");
    expect(toolActivityLabel(tool({ toolName: "mcp__github__create_issue", toolInput: {} }))).toBe("Running mcp__github__create_issue");
    expect(toolActivityLabel(tool({ toolName: "ToolSearch", toolInput: { query: "select:x" } }))).toBe("Loading tools");
  });

  it("bounds labels with a hard cut and removes control characters", () => {
    expect(toolActivityLabel(tool({ toolName: "custom_tool", toolInput: { description: "Run\n\u202etests" } }))).toBe("Run tests");
    const long = toolActivityLabel(tool({ toolName: "Bash", toolInput: { command: "x".repeat(5000) } }));
    expect(long).toBe(`Running ${"x".repeat(112)}`);
    expect(long).not.toContain("…");
  });
});

describe("live command label", () => {
  const command = (text: string) => toolActivityLabel(tool({ toolName: "command_execution", toolInput: { command: text } }));

  it("names a shell's script, not the shell's path or flags", () => {
    expect(command(String.raw`"C:/Program Files/PowerShell/7/pwsh.exe" -Command "Set-Content -LiteralPath 'codex-replay.txt' -Value 'X' -NoNewline; Get-Content 'codex-replay.txt'"`))
      .toBe("Running Set-Content -LiteralPath 'codex-replay.txt' -Value 'X' -NoNewline");
    expect(command('bash -lc "bun run lint && bun test"')).toBe("Running bun run lint");
    expect(command('cmd.exe /c "dir /b"')).toBe("Running dir /b");
  });

  it("opens with the program's own name when it is not a shell", () => {
    expect(command("C:\\tools\\bun.exe run lint")).toBe("Running bun run lint");
    expect(command("/usr/local/bin/rg -n TODO src")).toBe("Running rg -n TODO src");
  });

  it("cuts a long absolute path in the middle so its end stays visible", () => {
    const label = command("cat C:/Users/someone/.claude/workflow-runs/replay-layout-build/worktrees/answer-settling/.dev/verify/run/f004.png");
    expect(label).toBe("Running cat C:/…/.dev/verify/run/f004.png");
    expect(label.length).toBeLessThan(60);
    expect(command("rg TODO src/features/conversation/narrative/activity-label.ts")).toBe("Running rg TODO src/features/conversation/narrative/activity-label.ts");
  });

  it("keeps the readable end of one path longer than the budget", () => {
    const file = `/${"d".repeat(60)}/${"f".repeat(45)}.ts`;
    expect(command(`cat ${file}`)).toBe(`Running cat …${file.slice(-39)}`);
  });
});

describe("live command sentence", () => {
  const command = tool({ toolName: "command_execution", toolInput: { command: "bun run lint" }, startedAt: 100 });
  const summary = { text: "**Checking the web app**\nDetails", kind: "reasoning" as const, startedAt: 200, endedAt: 300 };
  it("uses a newer reasoning title when the command has no description", () => {
    expect(toolActivityLabel(command, [summary])).toBe("Checking the web app");
    expect(toolActivityLabel({ ...command, toolInput: { description: "Run lint" } }, [summary])).toBe("Run lint");
  });
  it("keeps the command label when reasoning is older, equally old, or not reasoning", () => {
    expect(toolActivityLabel(command, [{ ...summary, startedAt: 99 }])).toBe("Running bun run lint");
    expect(toolActivityLabel(command, [{ ...summary, startedAt: 100 }])).toBe("Running bun run lint");
    expect(toolActivityLabel(command, [{ ...summary, kind: "narration" }])).toBe("Running bun run lint");
    expect(toolActivityLabel(command, [{ ...summary, text: "" }])).toBe("Running bun run lint");
  });
  it("names simultaneous tools that differ, the way Claude's own tool phases read", () => {
    const bash = tool({ id: "bash", toolName: "Bash" });
    expect(runningActivityLabel([bash, tool({ id: "search", toolName: "ToolSearch" })])).toBe("Running Bash, ToolSearch");
    expect(runningActivityLabel([bash, tool({ id: "again", toolName: "Bash" }), tool({ id: "mcp", toolName: "mcp__github__create_issue" })])).toBe("Running Bash, create issue");
    expect(runningActivityLabel([tool({ id: "cmd", toolName: "command_execution" }), tool({ id: "edit", toolName: "file_change" })])).toBe("Running command execution, file change");
    const four = ["Bash", "Read", "Grep", "ToolSearch"].map((toolName) => tool({ id: toolName, toolName }));
    expect(runningActivityLabel(four)).toBe("Running Bash, Read, Grep +1");
  });
  it("summarizes parallel commands in one sentence", () => {
    expect(runningActivityLabel([command, { ...command, id: "second" }, { ...command, id: "third" }], [summary])).toBe("Running 3 commands at once");
  });
});

describe("current activity heading", () => {
  it("never takes a heading from inside a hidden plan fence", () => {
    const text = "## Checking the README\nSummary.\n````mcode-plan\n# Plan\n## Risks and open points\n- none\n";
    expect(currentActivityHeading([{ text, startedAt: 1 }])).toBe("Checking the README");
  });

  it("waits for complete headings and does not change as the body streams", () => {
    const heading = (text: string) => currentActivityHeading([{ text, startedAt: 1 }]);
    expect(heading("**Inspecting lay")).toBeUndefined();
    expect(heading("**Inspecting layout**")).toBe("Inspecting layout");
    expect(heading("**Inspecting layout**\n\nText keeps streaming")).toBe("Inspecting layout");
    expect(heading("**Inspecting layout**\n\n## Checking tests")).toBe("Inspecting layout");
    expect(heading("**Inspecting layout**\n\n## Checking tests\n")).toBe("Checking tests");
    expect(heading("Plain prose is not a heading")).toBeUndefined();
  });

  it("clears headings when the segment closes or the turn changes", () => {
    expect(currentActivityHeading([{ text: "**Old work**", startedAt: 1, endedAt: 2 }])).toBeUndefined();
    expect(currentActivityHeading([{ text: "**Old work**", startedAt: 1, endedAt: 2 }, { text: "New prose", startedAt: 3 }])).toBeUndefined();
    expect(currentActivityHeading([])).toBeUndefined();
  });
});
