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
