import { expect, it } from "vitest";
import { WS_METHODS } from "../ws/methods.js";
import { WS_CHANNELS } from "../ws/channels.js";

it("keeps replay runtime schemas out of the normal method and channel registries", () => {
  expect(Object.keys(WS_METHODS()).filter((method) => method.startsWith("replay."))).toEqual([]);
  expect(Object.keys(WS_CHANNELS).filter((channel) => channel.startsWith("replay."))).toEqual([]);
});

it("retains a replay roster notification's captured generation on the wire", () => {
  expect(WS_CHANNELS["subagents.changed"].parse({ threadId: "parent", epoch: "epoch", revision: 1,
    replay: { fixtureId: "synthetic", generation: 2 } })).toMatchObject({ replay: { fixtureId: "synthetic", generation: 2 } });
});
