import { describe, expect, it } from "vitest";
import { TerminalDataPlane, type TerminalDataSinks } from "../terminal-data-plane.js";
import { decodeTerminalDataFrame, TERMINAL_DATA_TAG } from "@mcode/contracts/ws/terminal-legacy-binary";

const FIRST_SESSION = "abcdef12-abcd-4abc-8abc-abcdefabcdef";
const SECOND_SESSION = "12345678-abcd-4abc-8abc-abcdefabcdef";

function hostOutput(sessionId: string, hostGeneration: string, outputSeq: number, text: string) {
  return {
    contractVersion: 1 as const,
    kind: "output" as const,
    sessionId,
    hostGeneration,
    outputSeq: String(outputSeq),
    dataBase64: Buffer.from(text).toString("base64"),
  };
}

function createPlane() {
  const delivered: Array<{ seq: number; text: string }> = [];
  const releasedExits: string[] = [];
  const sinks: TerminalDataSinks = {
    frame: (_ptyId, bytes) => {
      if (bytes[0] !== TERMINAL_DATA_TAG) return;
      const { seq, payload } = decodeTerminalDataFrame(bytes);
      delivered.push({ seq, text: Buffer.from(payload).toString() });
    },
    actionOutput: () => undefined,
    releaseExit: (event) => releasedExits.push(`${event.sessionId}:${event.code}`),
    overflow: () => {
      throw new Error("unexpected fence overflow");
    },
  };
  const plane = new TerminalDataPlane(sinks, { scrollback: 1_000, highBytes: 1_048_576, lowBytes: 524_288 });
  return { plane, delivered, releasedExits };
}

describe("TerminalDataPlane", () => {
  it("sequences exit after output and covers it with lastSeq and checkpoints", () => {
    const { plane } = createPlane();
    plane.open("terminal");
    plane.inject("terminal", new TextEncoder().encode("final output"));
    plane.exited("terminal", 7, 1);
    const replay = plane.reattach("terminal", -1);
    expect(replay.chunks.map(({ seq }) => seq)).toEqual([1, 2]);
    expect(JSON.parse(new TextDecoder().decode(replay.chunks[1]!.bytes))).toEqual({
      t: "exit", ptyId: "terminal", seq: 2, runSeq: 1, code: 7, exitCode: 7,
    });
    expect(replay.result).toEqual({ mode: "delta", replayThrough: 2 });
    expect(plane.reattach("terminal", 2).chunks).toEqual([]);
    expect(plane.checkpoint("terminal", 2, "final output\r\n[Process exited with code 7]")).toEqual({ accepted: true });
    expect(plane.reattach("terminal", -1, true)).toEqual({
      chunks: [],
      result: { mode: "checkpoint", checkpoint: "final output\r\n[Process exited with code 7]", checkpointThrough: 2, replayThrough: 2 },
    });
  });
  it("retains no abandonment state when validation prevented host creation", () => {
    const { plane } = createPlane();
    plane.unroute("terminal", FIRST_SESSION);
    expect(Reflect.get(plane, "abandonedSessions").size).toBe(0);
  });

  it("retains no abandonment state after an unrouted host generation was cleaned up", () => {
    const { plane } = createPlane();
    plane.hostCreating(FIRST_SESSION, "1");
    plane.hostExited("1");
    plane.unroute("terminal", FIRST_SESSION);
    expect(Reflect.get(plane, "abandonedSessions").size).toBe(0);
    expect(Reflect.get(plane, "fences").size).toBe(0);
  });

  it("discards late output when a create was abandoned before routing", () => {
    const { plane } = createPlane();
    plane.hostCreating(FIRST_SESSION, "1");
    plane.unroute("terminal", FIRST_SESSION);
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "late"));
    expect(plane.holdExit({ contractVersion: 1, kind: "exit", sessionId: FIRST_SESSION,
      hostGeneration: "1", code: 0, finalOutputSeq: "1", signal: null, reason: "natural" })).toBe(false);
    expect(Reflect.get(plane, "abandonedSessions").size).toBe(0);
    expect(Reflect.get(plane, "fences").size).toBe(0);
  });

  it("keeps a host exit authoritative when routing arrives late or repeats", () => {
    const { plane } = createPlane();
    plane.holdExit({ contractVersion: 1, kind: "exit", sessionId: FIRST_SESSION,
      hostGeneration: "1", code: 0, finalOutputSeq: "0", signal: null, reason: "natural" });
    const route = { ptyId: "terminal", runSeq: 1, hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "shell" } as const;
    expect(plane.route(route)).toBe(false);
    expect(plane.route(route)).toBe(false);
  });

  it("forgets a silent exit received before routing when main later unroutes", () => {
    const { plane } = createPlane();
    expect(plane.holdExit({ contractVersion: 1, kind: "exit", sessionId: FIRST_SESSION,
      hostGeneration: "1", code: 0, finalOutputSeq: "0", signal: null, reason: "natural" })).toBe(false);
    plane.route({ ptyId: "terminal", runSeq: 1, hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "command" });
    plane.unroute("terminal", FIRST_SESSION);
    expect(Reflect.get(plane, "abandonedSessions").size).toBe(0);
  });

  it("does not recreate an abandoned session after host generation cleanup", () => {
    const { plane } = createPlane();
    plane.route({ ptyId: "terminal", runSeq: 1, hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "command" });
    plane.hostExited("1");
    plane.unroute("terminal", FIRST_SESSION);
    expect(Reflect.get(plane, "abandonedSessions").size).toBe(0);
  });

  it("forgets completed sessions when main unroutes them", () => {
    const { plane } = createPlane();
    plane.route({ ptyId: "terminal", runSeq: 1, hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "command" });
    plane.holdExit({ contractVersion: 1, kind: "exit", sessionId: FIRST_SESSION,
      hostGeneration: "1", code: 0, finalOutputSeq: "0", signal: null, reason: "natural" });
    plane.unroute("terminal", FIRST_SESSION);
    // Inspect retention because completed session IDs must not accumulate on a live host.
    expect(Reflect.get(plane, "abandonedSessions").size).toBe(0);
  });
  it("releases an already-held exit when its failed session is abandoned", () => {
    const { plane, releasedExits } = createPlane();
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "early"));
    expect(plane.holdExit({
      contractVersion: 1, kind: "exit", sessionId: FIRST_SESSION, hostGeneration: "1",
      code: 7, finalOutputSeq: "1", signal: null, reason: "natural",
    })).toBe(true);
    plane.unroute("terminal", FIRST_SESSION);
    expect(releasedExits).toEqual([`${FIRST_SESSION}:7`]);
  });
  it("discards output after abandoning an unrouted session so its late exit is not fenced", () => {
    const { plane } = createPlane();
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "early"));
    plane.unroute("terminal", FIRST_SESSION);
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 2, "late"));
    expect(plane.holdExit({
      contractVersion: 1, kind: "exit", sessionId: FIRST_SESSION,
      hostGeneration: "1", code: 0, finalOutputSeq: "2", signal: null, reason: "natural",
    })).toBe(false);
  });
  it("continues one terminal's seq across a host restart, so reattach replays without a gap", () => {
    const { plane, delivered } = createPlane();
    plane.open("terminal");
    plane.resume("terminal");
    plane.route({ ptyId: "terminal", runSeq: 1, hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "shell" });
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "a"));
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 2, "b"));
    // The first generation dies; the replacement host numbers its output from 1 again.
    plane.hostExited("1");
    plane.unroute("terminal", FIRST_SESSION);
    plane.route({ ptyId: "terminal", runSeq: 1, hostSessionId: SECOND_SESSION, hostGeneration: "2", phase: "shell" });
    plane.hostOutput(hostOutput(SECOND_SESSION, "2", 1, "c"));
    // A late batch from the dead generation must not land in the new session.
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 3, "stale"));

    expect(delivered).toEqual([
      { seq: 1, text: "a" },
      { seq: 2, text: "b" },
      { seq: 3, text: "c" },
    ]);
    const { chunks, result } = plane.reattach("terminal", 1);
    expect(chunks.map(({ seq, bytes }) => ({ seq, text: Buffer.from(decodeTerminalDataFrame(bytes).payload).toString() }))).toEqual([
      { seq: 2, text: "b" },
      { seq: 3, text: "c" },
    ]);
    expect(result).toEqual({ mode: "delta", replayThrough: 3 });
  });

  it("drops a host batch it has already recorded", () => {
    const { plane, delivered } = createPlane();
    plane.open("terminal");
    plane.resume("terminal");
    plane.route({ ptyId: "terminal", runSeq: 1, hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "shell" });
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "a"));
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "a"));
    expect(delivered).toEqual([{ seq: 1, text: "a" }]);
  });
});
