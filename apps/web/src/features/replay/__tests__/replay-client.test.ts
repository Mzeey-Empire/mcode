import { describe, expect, it } from "vitest";
import type { ReplayStatus } from "@mcode/contracts/models/replay";
import { createReplayClient } from "../replay-client";

function status(generation = 1): ReplayStatus {
  return {
    fixtureId: "fixture", title: "Recording", rootThreadId: "root",
    threadIds: ["root", "child"], generation, cursor: 0, eventCount: 10, offsetMs: 0,
    durationMs: 60_000, playing: false, speed: 1, loop: null,
    replayTime: "2020-01-01T00:00:00.000Z", error: null,
  };
}

describe("replay client", () => {
  it("hydrates on connect and sends typed controls through the transport boundary", async () => {
    const sent: unknown[] = [];
    const client = createReplayClient(async (method, params) => {
      sent.push({ method, params });
      if (method === "replay.list") return [status()];
      return { ...status(), playing: true };
    });

    await client.connect();
    expect(client.state.getStatus("child")?.playing).toBe(false);
    await client.command("fixture", { type: "play" });
    expect(client.state.getStatus("root")?.playing).toBe(true);
    expect(sent).toEqual([
      { method: "replay.list", params: {} },
      { method: "replay.command", params: { fixtureId: "fixture", command: { type: "play" } } },
    ]);
  });

  it("fences delayed RPC replies and roster pushes after a generation change", async () => {
    const client = createReplayClient(async () => [status()]);
    await client.connect();
    const invalidated: string[][] = [];
    client.onGenerationChange((ids) => invalidated.push(ids));
    client.handlePush("replay.status", status(2));
    client.handlePush("replay.status", status(2));

    expect(invalidated).toEqual([["root", "child"]]);
    expect(client.acceptsReply({ fixtureId: "fixture", generation: 1 })).toBe(false);
    expect(client.acceptsPush("subagents.changed", {
      replay: { fixtureId: "fixture", generation: 1 },
    })).toBe(false);
    expect(client.acceptsPush("agent.canonical", {
      replay: { fixtureId: "fixture", generation: 1 },
    })).toBe(false);
    expect(client.acceptsPush("subagents.changed", {
      replay: { fixtureId: "fixture", generation: 2 },
    })).toBe(true);
    expect(client.acceptsReply(undefined)).toBe(true);
    expect(client.acceptsReply({ fixtureId: "fixture", generation: "invalid" })).toBe(false);
    expect(client.acceptsPush("subagents.changed", { threadId: "normal" })).toBe(true);
  });

  it("publishes status updates and rejects malformed statuses at the boundary", async () => {
    const client = createReplayClient(async () => [status()]);
    const cursors: number[] = [];
    client.subscribe(() => cursors.push(client.state.getStatus("child")?.cursor ?? -1));
    await client.connect();
    client.handlePush("replay.status", { ...status(), cursor: 7 });
    expect(cursors).toEqual([0, 7]);
    expect(() => client.handlePush("replay.status", { fixtureId: "fixture" })).toThrow();
    expect(client.state.getStatus("child")?.cursor).toBe(7);
  });
});
