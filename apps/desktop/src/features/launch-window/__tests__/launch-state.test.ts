import { describe, expect, it } from "vitest";
import { reduceLaunch, type LaunchEvent, type LaunchMachine } from "../launch-state.js";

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
  describe("pull request link repair", () => {
    const work = (event: Extract<LaunchEvent, { type: "work" }>["work"], machine: LaunchMachine) => reduceLaunch(machine, { type: "work", startupId: "a", work: event });
    const applying = work({ kind: "working", stage: "applying", done: 4, total: 4 }, start);
    const updated = work({ kind: "done", pullRequestLinks: { repaired: 18, removed: 2 } }, applying);

    it("advances from applying to repairing, and ignores applying once repairing has begun", () => {
      const repairing = work({ kind: "working", stage: "repairing", done: 3, total: 20 }, applying);
      expect(repairing.state).toEqual({ kind: "updating", stage: "repairing", done: 3, total: 20 });
      expect(work({ kind: "working", stage: "applying", done: 4, total: 4 }, repairing)).toEqual(repairing);
      expect(work({ kind: "working", stage: "checking", done: 20, total: 20 }, repairing).state).toEqual({ kind: "updating", stage: "checking", done: 20, total: 20 });
    });
    it("moves from updating to updated when the database work finishes with counts", () => {
      expect(updated.state).toEqual({ kind: "updated", pullRequestLinks: { repaired: 18, removed: 2 } });
    });
    it("leaves the state as it was when the database work finishes without counts", () => {
      expect(work({ kind: "done" }, applying)).toEqual(applying);
    });
    it("ignores later progress and a second summary once updated", () => {
      expect(work({ kind: "working", stage: "checking", done: 4, total: 4 }, updated)).toEqual(updated);
      expect(work({ kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } }, updated)).toEqual(updated);
    });
    it("lets ready end the launch from updated", () => {
      expect(reduceLaunch(updated, { type: "ready" }).state).toEqual({ kind: "ready" });
    });
    it("fails, and restarts on spawn or retry, as from updating", () => {
      const failure = { kind: "unexpected", message: "Server exited" } as const;
      const failed = reduceLaunch(updated, { type: "failed", failure });
      expect(failed.state).toMatchObject({ kind: "failed", failure });
      expect(reduceLaunch(failed, { type: "retry" })).toEqual({ startupId: null, state: { kind: "starting" } });
      expect(reduceLaunch(updated, { type: "spawned", startupId: "b" })).toEqual({ startupId: "b", state: { kind: "starting" } });
    });
    it("ignores a summary for another startup", () => {
      expect(reduceLaunch(applying, { type: "work", startupId: "b", work: { kind: "done", pullRequestLinks: { repaired: 1, removed: 0 } } })).toEqual(applying);
    });
  });
  it("is terminal once the server answers, until another spawn", () => {
    const ready = reduceLaunch(start, { type: "ready" });
    expect(ready.state).toEqual({ kind: "ready" });
    expect(reduceLaunch(ready, { type: "work", startupId: "a", work: { kind: "working", stage: "saving", done: 0, total: 4 } })).toEqual(ready);
    expect(reduceLaunch(ready, { type: "spawned", startupId: "b" })).toEqual({ startupId: "b", state: { kind: "starting" } });
  });
});
