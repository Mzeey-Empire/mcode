import { describe, expect, it } from "vitest";
import { createMockMessage } from "../testing.js";
import { ActionStopMarkerSchema, MessageSchema } from "../models/message.js";
import { WS_METHODS } from "../ws/methods.js";

const marker = {
  actionId: "web",
  actionName: "Web",
  runId: "run-web-1",
  exitCode: 1,
  startedAt: "2026-12-08T10:00:00.000Z",
  stoppedAt: "2026-12-08T10:04:12.000Z",
  causeLine: "Address already in use",
  tail: "Starting web\nAddress already in use",
  dismissedAt: null,
};

describe("action stop evidence", () => {
  it("accepts bounded expected run ids only for Restart", () => {
    const params = { threadId: "parent", actionId: "web", expectedRunId: "r".repeat(256) };
    expect(WS_METHODS()["workspace.environment.action.restart"].params.parse(params)).toEqual(params);
    for (const expectedRunId of ["", "r".repeat(257)]) {
      expect(WS_METHODS()["workspace.environment.action.restart"].params.safeParse({ ...params, expectedRunId }).success).toBe(false);
    }
    expect(WS_METHODS()["workspace.environment.action.stop"].params.safeParse(params).success).toBe(false);
  });

  it("retains the run timing and evidence on a system message", () => {
    const message = MessageSchema().parse({
      ...createMockMessage({ role: "system", content: "Web stopped" }),
      actionStop: marker,
    });

    expect(message.actionStop).toEqual(marker);
  });

  it("accepts evidence at the character and line limits", () => {
    const bounded = {
      ...marker,
      actionName: "w".repeat(128),
      causeLine: "c".repeat(512),
      tail: Array.from({ length: 40 }, (_, index) => "x".repeat(index === 0 ? 100 : 99)).join("\n"),
    };

    expect(ActionStopMarkerSchema().parse(bounded)).toEqual(bounded);
  });

  it.each([
    { actionId: "" },
    { actionId: "x".repeat(257) },
    { runId: "" },
    { runId: "x".repeat(257) },
    { actionName: "x".repeat(129) },
    { causeLine: "x".repeat(513) },
    { tail: "x".repeat(4_001) },
    { tail: Array.from({ length: 41 }, () => "line").join("\n") },
    { exitCode: 1.5 },
    { startedAt: "invalid" },
    { stoppedAt: "invalid" },
    { dismissedAt: "invalid" },
    { unexpected: true },
  ])("rejects malformed or oversized evidence %j", (invalid) => {
    expect(ActionStopMarkerSchema().safeParse({ ...marker, ...invalid }).success).toBe(false);
  });

  it("accepts legacy and dismissed messages", () => {
    expect(MessageSchema().parse(createMockMessage()).actionStop).toBeUndefined();
    expect(ActionStopMarkerSchema().parse({ ...marker, dismissedAt: "2026-12-08T10:05:00.000Z" }).dismissedAt)
      .toBe("2026-12-08T10:05:00.000Z");
  });
});
