import * as NodeTest from "node:test";
import * as NodeAssertStrict from "node:assert/strict";
import { parseReplayArguments } from "../agent-replay.mjs";

NodeTest.test("replay commands map CLI arguments to replay RPC parameters", () => {
  const cases = [
    [["list"], { method: "replay.list", params: {} }],
    [["status", "sample"], { method: "replay.status", params: { fixtureId: "sample" } }],
  ];
  for (const [args, expected] of cases) {
    NodeAssertStrict.default.deepEqual(parseReplayArguments(args), expected);
  }
  const commands = [
    [["play"], { type: "play" }], [["pause"], { type: "pause" }],
    [["restart"], { type: "restart" }], [["unloop"], { type: "clearLoop" }],
    [["seek", "1234"], { type: "seek", offsetMs: 1234 }],
    [["seek", "2:03"], { type: "seek", offsetMs: 123000 }],
    [["step", "+1"], { type: "step", direction: 1 }],
    [["step", "-1"], { type: "step", direction: -1 }],
    [["speed", "0.5"], { type: "setSpeed", speed: 0.5 }],
    [["speed", "8"], { type: "setSpeed", speed: 8 }],
    [["loop", "2:100", "5:100"], { type: "setLoop", a: { cursor: 2, offsetMs: 100 }, b: { cursor: 5, offsetMs: 100 } }],
  ];
  for (const [[command, ...values], expected] of commands) {
    NodeAssertStrict.default.deepEqual(parseReplayArguments([command, "sample", ...values]), {
      method: "replay.command", params: { fixtureId: "sample", command: expected },
    });
  }
});

NodeTest.test("replay rejects malformed arguments before contacting a server", () => {
  for (const args of [
    [], ["unknown"], ["list", "extra"], ["status"], ["play", ""],
    ["pause", "sample", "extra"], ["seek", "sample", "notanumber"],
    ["seek", "sample", "-1"], ["seek", "sample", "1:60"],
    ["seek", "sample", "1.5"], ["seek", "sample", "9007199254740992"],
    ["step", "sample", "0"], ["step", "sample", "2"],
    ["speed", "sample", "0.49"], ["speed", "sample", "8.1"],
    ["speed", "sample", "Infinity"], ["speed", "sample", ""],
    ["loop", "sample", "1:0", "1:100"], ["loop", "sample", "2:100", "1:200"],
    ["loop", "sample", "1:200", "2:100"], ["loop", "sample", "1:0", "2:no"],
  ]) {
    NodeAssertStrict.default.throws(() => parseReplayArguments(args), { name: "Error" }, JSON.stringify(args));
  }
});
