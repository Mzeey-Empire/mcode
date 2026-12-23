import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/transport/types";
import { deriveRunStatus, type RunStatus, type RunStatusInput } from "../run-status";

const idle: RunStatusInput = { stopPending: false, compacting: false, subagentsRunning: false, answering: false };
const lint: ToolCall = { id: "lint", toolName: "Bash", toolInput: { command: "bun run lint" }, output: null, isError: false, isComplete: false };

describe("deriveRunStatus", () => {
  it.each<[string, Partial<RunStatusInput>, RunStatus]>([
    ["stop in flight", { stopPending: true }, { label: "Stopping", icon: "spinner" }],
    ["compacting", { compacting: true }, { label: "Compacting context", icon: "spinner" }],
    ["rate limited", { retry: { kind: "rate-limited" } }, { label: "Rate limited", icon: "spinner" }],
    ["retrying without a status", { retry: { kind: "retrying" } }, { label: "Retrying", icon: "spinner" }],
    ["retrying after a known status", { retry: { kind: "retrying", errorStatus: 502 } }, { label: "Retrying after 502 Bad Gateway", icon: "spinner" }],
    ["retrying after an unlisted status", { retry: { kind: "retrying", errorStatus: 520 } }, { label: "Retrying after HTTP 520", icon: "spinner" }],
    ["pending approval", { waitingFor: "approval" }, { label: "Waiting for approval", icon: "dot" }],
    ["plan questions", { waitingFor: "answers" }, { label: "Waiting for your answers", icon: "dot" }],
    ["tool running", { activeTool: lint }, { label: "Running bun run lint", icon: "layers", kind: "shell", tool: { kind: "shell", toolName: "Bash" } }],
    ["only subagents running", { subagentsRunning: true }, { label: "Waiting on subagents", icon: "layers", kind: "subagent" }],
    ["plan being written", { planning: true }, { label: "Planning", icon: "layers" }],
    ["plan being written while text streams", { planning: true, answering: true }, { label: "Planning", icon: "layers" }],
    ["a running tool while planning", { planning: true, activeTool: lint }, { label: "Running bun run lint", icon: "layers", kind: "shell", tool: { kind: "shell", toolName: "Bash" } }],
    ["answer streaming", { answering: true }, { label: "Answering", icon: "layers", kind: "answering" }],
    ["summary heading", { summaryHeading: "Inspecting layout" }, { label: "Inspecting layout", icon: "layers", kind: "thinking" }],
    ["nothing else", {}, { label: "Thinking", icon: "layers", kind: "thinking" }],
  ])("reads %s", (_name, input, expected) => {
    expect(deriveRunStatus({ ...idle, ...input })).toEqual(expected);
  });

  describe("a pending approval", () => {
    const waiting: ToolCall = { ...lint, status: "waiting" };
    const read: ToolCall = { id: "read", toolName: "Read", toolInput: { file_path: "C:\\work\\notes.md" }, output: null, isError: false, isComplete: false };
    const held = (tools: ToolCall[]) => deriveRunStatus({ ...idle, waitingFor: "approval", activeTool: tools.at(-1), activeTools: tools }).label;

    it("names the step that waits, in the live row's words", () => {
      expect(held([waiting])).toBe("Waiting for approval: bun run lint");
      expect(held([{ ...waiting, toolInput: { command: "bun run lint", description: "Lint the web app" } }])).toBe("Waiting for approval: Lint the web app");
    });

    it("names the marked call when others run beside it, and none when it cannot tell which waits", () => {
      expect(held([read, waiting])).toBe("Waiting for approval: bun run lint");
      expect(held([{ ...read, id: "a" }, read])).toBe("Waiting for approval");
    });

    it("names the one running call when an integration holds the turn without marking it", () => {
      expect(held([read])).toBe("Waiting for approval: Read notes.md");
    });

    it("never says the held step is running, whatever the step", () => {
      const codex: ToolCall = { id: "codex", toolName: "command_execution", toolInput: { command: "pwsh -Command \"Set-Content -LiteralPath 'a.txt' -Value 'x'\"" }, output: null, isError: false, isComplete: false, status: "waiting" };
      const edit: ToolCall = { id: "edit", toolName: "Edit", toolInput: { file_path: "C:\\work\\app.ts" }, output: null, isError: false, isComplete: false, status: "waiting" };
      const nameless: ToolCall = { id: "bare", toolName: "mcp__mcode__delegate_task", toolInput: {}, output: null, isError: false, isComplete: false, status: "waiting" };
      expect(held([codex])).toBe("Waiting for approval: Set-Content -LiteralPath 'a.txt' -Value 'x'");
      expect(held([edit])).toBe("Waiting for approval: Edit app.ts");
      expect(held([nameless])).toBe("Waiting for approval: delegate task");
      const long = { ...waiting, toolInput: { command: "bun run test --filter @mcode/web --reporter verbose --coverage --watch=false" } };
      expect(held([long])).toBe("Waiting for approval: bun run test --filter @mcode/web --reporter verbose …");
      for (const tool of [codex, edit, nameless, waiting]) expect(held([tool])).not.toMatch(/Running|Reading|Editing|Writing/);
    });

    it("names nothing when no call runs, and never adds a step to a wait for answers", () => {
      expect(held([])).toBe("Waiting for approval");
      expect(deriveRunStatus({ ...idle, waitingFor: "answers", activeTool: lint, activeTools: [lint] }).label).toBe("Waiting for your answers");
    });
  });

  it("lets a higher row win when several states hold", () => {
    const everything: RunStatusInput = {
      stopPending: true, compacting: true, retry: { kind: "retrying", errorStatus: 502 }, waitingFor: "approval",
      activeTool: lint, subagentsRunning: true, answering: true, summaryHeading: "Inspecting layout",
    };
    expect(deriveRunStatus(everything)).toEqual({ label: "Stopping", icon: "spinner" });
    expect(deriveRunStatus({ ...everything, stopPending: false })).toEqual({ label: "Compacting context", icon: "spinner" });
    expect(deriveRunStatus({ ...idle, activeTool: lint, subagentsRunning: true, answering: true })).toEqual({ label: "Running bun run lint", icon: "layers", kind: "shell", tool: { kind: "shell", toolName: "Bash" } });
    expect(deriveRunStatus({ ...idle, subagentsRunning: true, answering: true })).toEqual({ label: "Waiting on subagents", icon: "layers", kind: "subagent" });
    expect(deriveRunStatus({ ...idle, answering: true, summaryHeading: "Inspecting layout" })).toEqual({ label: "Answering", icon: "layers", kind: "answering" });
  });
});
