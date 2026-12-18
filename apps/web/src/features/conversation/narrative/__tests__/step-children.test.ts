import { describe, expect, it } from "vitest";
import type { ToolCall } from "@/transport/types";
import { mergedNames, stepChildren } from "../step-children";
import { extractToolInputDetail } from "../tool-detail";
import type { ThoughtSegment } from "../types";

function call(id: string, toolName: string, input: Record<string, unknown>, over: Partial<ToolCall> = {}): ToolCall {
  return { id, toolName, toolInput: input, output: "ok", isError: false, isComplete: true, startedAt: 1, ...over };
}

const read = (id: string, file: string, over: Partial<ToolCall> = {}) => call(id, "Read", { file_path: file }, over);
const reasoning: ThoughtSegment = { text: "Which file?", startedAt: 5, kind: "reasoning" };

describe("stepChildren", () => {
  it("merges a Codex read command with a Claude Read and shows its subject path", () => {
    const children = stepChildren({ calls: [
      call("codex", "command_execution", { command: "cat src/codex.ts" }, {
        kind: "read", subject: { paths: ["src/codex.ts"] },
      }),
      read("claude", "src/claude.ts"),
    ] });

    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({ kind: "merged", callKind: "read" });
    if (children[0]?.kind !== "merged") throw new Error("Expected a merged read step");
    expect(children[0].calls.map((entry) => entry.id)).toEqual(["codex", "claude"]);
    expect(mergedNames(children[0].calls)).toEqual(["src/codex.ts", "src/claude.ts"]);
  });

  it("keeps each Mcode thread read as its own row beside merged file reads", () => {
    const threadRead = (id: string, threadId: string) => call(id, "mcp__mcode__thread_get", { threadId }, { kind: "read" });
    const children = stepChildren({ calls: [
      threadRead("t1", "thread-1"), read("a", "src/a.ts"), threadRead("t2", "thread-2"), read("b", "src/b.ts"),
    ] });

    expect(children.map((child) => child.kind)).toEqual(["call", "merged", "call"]);
    expect(children[1]?.kind === "merged" && children[1].calls.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("names every file a lone Codex read command touched instead of its command", () => {
    const codexRead = call("codex", "command_execution", { command: "cat src/a.ts src/b.ts" }, {
      kind: "read", subject: { command: "cat src/a.ts src/b.ts", paths: ["src/a.ts", "src/b.ts"] },
    });

    expect(stepChildren({ calls: [codexRead] })).toEqual([{ kind: "call", call: codexRead }]);
    expect(extractToolInputDetail(codexRead)).toBe("a.ts, b.ts");
  });

  it("merges every settled read of a step into one row at the first read", () => {
    const children = stepChildren({ calls: [
      read("a", "src/a.ts"), call("b", "Bash", { command: "ls" }), read("c", "src/c.ts"),
    ] });

    expect(children.map((child) => child.kind)).toEqual(["merged", "call"]);
    expect(children[0]).toMatchObject({ kind: "merged", callKind: "read" });
    expect(children[0]?.kind === "merged" && children[0].calls.map((entry) => entry.id)).toEqual(["a", "c"]);
  });

  it("keeps a failed read as its own row so its outcome stays readable", () => {
    const children = stepChildren({ calls: [
      read("a", "src/a.ts"), read("b", "src/b.ts", { isError: true }), read("c", "src/c.ts"),
    ] });

    expect(children.map((child) => child.kind)).toEqual(["merged", "call"]);
    expect(children[1]?.kind === "call" && children[1].call.id).toBe("b");
  });

  it("does not merge a read that is still running", () => {
    const children = stepChildren({ calls: [read("a", "src/a.ts"), read("b", "src/b.ts", { isComplete: false })] });

    expect(children.map((child) => child.kind)).toEqual(["call", "call"]);
  });

  it("places reasoning where it happened, between calls", () => {
    const children = stepChildren({
      calls: [call("a", "Bash", { command: "ls" }), call("b", "Bash", { command: "pwd" })],
      thoughts: [{ segment: reasoning, isActive: false, afterCalls: 1 }],
    });

    expect(children.map((child) => child.kind)).toEqual(["call", "thought", "call"]);
  });

  it("puts reasoning that follows the last call after it", () => {
    const children = stepChildren({
      calls: [call("a", "Bash", { command: "ls" })],
      thoughts: [{ segment: reasoning, isActive: false, afterCalls: 1 }],
    });

    expect(children.map((child) => child.kind)).toEqual(["call", "thought"]);
  });
});

describe("stepChildren for parallel calls", () => {
  it("keeps settled parallel reads as separate rows instead of coalescing them", () => {
    const children = stepChildren({ calls: [
      read("a", "src/a.ts", { startedAt: 1_000, durationMs: 500 }),
      read("b", "src/b.ts", { startedAt: 1_100, durationMs: 500 }),
      read("c", "src/c.ts", { startedAt: 1_200, durationMs: 500 }),
    ] });

    expect(children.map((child) => child.kind)).toEqual(["call", "call", "call"]);
    expect(children.every((child) => child.kind === "call" && child.parallel === true)).toBe(true);
  });

  it("still coalesces sequential reads", () => {
    const children = stepChildren({ calls: [
      read("a", "src/a.ts", { startedAt: 1_000, durationMs: 100 }),
      read("b", "src/b.ts", { startedAt: 2_000, durationMs: 100 }),
    ] });

    expect(children.map((child) => child.kind)).toEqual(["merged"]);
  });
});

describe("mergedNames", () => {
  it("lists each name once", () => {
    expect(mergedNames([read("a", "src/a.ts"), read("b", "src/a.ts"), read("c", "src/c.ts")])).toEqual(["src/a.ts", "src/c.ts"]);
  });

  it("keeps two files of one name apart", () => {
    expect(mergedNames([read("a", "src/index.ts"), read("b", "test/index.ts")])).toEqual(["src/index.ts", "test/index.ts"]);
  });
});
