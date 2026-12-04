import { describe, expect, it } from "vitest";
import { reduceLaunch, type LaunchMachine } from "../launch-state.js";

describe("launch progress", () => {
  const start: LaunchMachine = { startupId: "a", state: { kind: "starting" } };
  it("retries a failure without a spawn and ignores the old process's work", () => {
    const failed = reduceLaunch(start, { type: "failed", failure: { kind: "unexpected", message: "Server exited" } });
    const retry = reduceLaunch(failed, { type: "retry" });
    expect(retry).toEqual({ startupId: null, state: { kind: "starting" } });
    for (const kind of ["no-work", "done"] as const) {
      expect(reduceLaunch(retry, { type: "work", startupId: "a", work: { kind } })).toEqual(retry);
    }
    expect(reduceLaunch(retry, { type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 4 } })).toEqual(retry);
    expect(reduceLaunch(retry, { type: "ready" })).toEqual({ startupId: null, state: { kind: "ready" } });
  });
  it("keeps failure through late progress and ready, until another spawn", () => {
    const failed = reduceLaunch(start, { type: "failed", failure: { kind: "unexpected", message: "Server exited" } });
    expect(failed.state).toEqual({ kind: "failed", fix: null, failure: { kind: "unexpected", message: "Server exited" } });
    expect(reduceLaunch(failed, { type: "ready" })).toEqual(failed);
    for (const kind of ["no-work", "done"] as const) expect(reduceLaunch(failed, { type: "work", startupId: "a", work: { kind } })).toEqual(failed);
    expect(reduceLaunch(failed, { type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 1, total: 3 } })).toEqual(failed);
    expect(reduceLaunch(failed, { type: "spawned", startupId: "b" })).toEqual({ startupId: "b", state: { kind: "starting" } });
  });
  it("drops stale IDs and backward stages and counts", () => {
    let machine = reduceLaunch(start, { type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 2, total: 5 } });
    const expected = { startupId: "a", state: { kind: "updating", stage: "applying", done: 2, total: 5 } };
    for (const [startupId, stage, done] of [["b", "checking", 5], ["a", "saving", 3], ["a", "applying", 1]] as const) {
      machine = reduceLaunch(machine, { type: "work", startupId, work: { kind: "working", stage, done, total: 9 } });
      expect(machine).toEqual(expected);
    }
    expect(reduceLaunch(machine, { type: "work", startupId: "a", work: { kind: "working", stage: "checking", done: 5, total: 5 } }).state).toEqual({ kind: "updating", stage: "checking", done: 5, total: 5 });
  });
  it("takes a lower total once a repair has recorded migrations as applied", () => {
    const saving = reduceLaunch(start, { type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 40 } });
    const applying = reduceLaunch(saving, { type: "work", startupId: "a", work: { kind: "working", stage: "applying", done: 38, total: 38 } });
    expect(applying.state).toEqual({ kind: "updating", stage: "applying", done: 38, total: 38 });
  });
  it.each(["no-work", "done"] as const)("database %s leaves the progress until the server answers", (kind) => {
    const saving = reduceLaunch(start, { type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 4 } });
    expect(reduceLaunch(saving, { type: "work", startupId: "a", work: { kind } })).toEqual(saving);
  });
  it("is terminal once the server answers, until another spawn", () => {
    const ready = reduceLaunch(start, { type: "ready" });
    expect(ready.state).toEqual({ kind: "ready" });
    expect(reduceLaunch(ready, { type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 4 } })).toEqual(ready);
    expect(reduceLaunch(ready, { type: "spawned", startupId: "b" })).toEqual({ startupId: "b", state: { kind: "starting" } });
  });
});
