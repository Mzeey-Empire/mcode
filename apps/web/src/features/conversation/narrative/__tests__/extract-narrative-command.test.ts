import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/transport/types";
import { extractNarrativeCommand, isUnstartedCommand } from "../extract-narrative-command";

function shellCall(overrides: Partial<ToolCall>): ToolCall {
  return {
    id: "command-1",
    toolName: "command_execution",
    toolInput: {},
    output: null,
    isError: false,
    isComplete: true,
    ...overrides,
  };
}

describe("extractNarrativeCommand", () => {
  it("prefers the live command over a persisted provider summary", () => {
    expect(extractNarrativeCommand(shellCall({
      toolInput: {
        command: "git status --short",
        _summary: JSON.stringify({ command: "stale command" }),
      },
    }))).toBe("git status --short");
  });

  it("reads the command from the subject when the input carries none", () => {
    expect(extractNarrativeCommand(shellCall({
      subject: { command: "bun run lint" },
      toolInput: { _summary: JSON.stringify({ command: "bun run" }).slice(0, -2) },
    }))).toBe("bun run lint");
  });

  it("prefers the subject's command over a conflicting input command", () => {
    expect(extractNarrativeCommand(shellCall({
      subject: { command: "git status --short" },
      toolInput: { command: "stale command" },
    }))).toBe("git status --short");
  });

  it("keeps a waiting read command on the shell row, which names the waiting state", () => {
    expect(isUnstartedCommand(shellCall({ kind: "read", status: "waiting", isComplete: false, subject: { command: "cat a.ts", paths: ["a.ts"] } }))).toBe(true);
  });

  it("does not treat a waiting MCP call with a command input as a terminal command", () => {
    expect(isUnstartedCommand(shellCall({ toolName: "deploy_tool", kind: "mcp", status: "waiting", isComplete: false, toolInput: { command: "deploy" } }))).toBe(false);
  });

  it("decodes a truncated legacy command summary without exposing JSON escapes", () => {
    const summary = JSON.stringify({ command: 'cd C:\\work\\repo && echo "ready"' })
      .slice(0, -2);

    expect(extractNarrativeCommand(shellCall({
      toolInput: { _summary: summary },
    }))).toBe('cd C:\\work\\repo && echo "ready"');
  });
});
