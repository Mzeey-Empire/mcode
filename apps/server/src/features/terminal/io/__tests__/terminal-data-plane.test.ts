import { describe, expect, it } from "vitest";
import { TerminalDataPlane, type TerminalDataSinks } from "../terminal-data-plane.js";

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
  const sinks: TerminalDataSinks = {
    output: (_ptyId, seq, bytes) => delivered.push({ seq, text: Buffer.from(bytes).toString() }),
    exit: () => undefined,
    actionOutput: () => undefined,
    releaseExit: () => undefined,
    overflow: () => {
      throw new Error("unexpected fence overflow");
    },
  };
  const plane = new TerminalDataPlane(sinks, { scrollback: 1_000, highBytes: 1_048_576, lowBytes: 524_288 });
  return { plane, delivered };
}

describe("TerminalDataPlane", () => {
  it("continues one terminal's seq across a host restart, so reattach replays without a gap", () => {
    const { plane, delivered } = createPlane();
    plane.open("terminal");
    plane.resume("terminal");
    plane.route({ ptyId: "terminal", hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "shell" });
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "a"));
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 2, "b"));
    // The first generation dies; the replacement host numbers its output from 1 again.
    plane.hostExited("1");
    plane.unroute("terminal", FIRST_SESSION);
    plane.route({ ptyId: "terminal", hostSessionId: SECOND_SESSION, hostGeneration: "2", phase: "shell" });
    plane.hostOutput(hostOutput(SECOND_SESSION, "2", 1, "c"));
    // A late batch from the dead generation must not land in the new session.
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 3, "stale"));

    expect(delivered).toEqual([
      { seq: 1, text: "a" },
      { seq: 2, text: "b" },
      { seq: 3, text: "c" },
    ]);
    const { chunks, result } = plane.reattach("terminal", 1);
    expect(chunks.map(({ seq, bytes }) => ({ seq, text: Buffer.from(bytes).toString() }))).toEqual([
      { seq: 2, text: "b" },
      { seq: 3, text: "c" },
    ]);
    expect(result).toEqual({ mode: "delta", replayThrough: 3 });
  });

  it("drops a host batch it has already recorded", () => {
    const { plane, delivered } = createPlane();
    plane.open("terminal");
    plane.resume("terminal");
    plane.route({ ptyId: "terminal", hostSessionId: FIRST_SESSION, hostGeneration: "1", phase: "shell" });
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "a"));
    plane.hostOutput(hostOutput(FIRST_SESSION, "1", 1, "a"));
    expect(delivered).toEqual([{ seq: 1, text: "a" }]);
  });
});
