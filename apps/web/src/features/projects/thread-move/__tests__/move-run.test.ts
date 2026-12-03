import { describe, expect, it, vi } from "vitest";
import { describeRefusal } from "../move-failure-copy";
import { finishedRun, moveRunOf, type MoveRun } from "../move-run";
import { FORM_RUN, type NewProjectRun } from "../new-project-run";

const NO_EXISTING_MOVE = { moving: false, failure: null, worktree: false, destination: "docs" } as const;
const FAILED_COPY: NewProjectRun = {
  kind: "failed", error: "ENOSPC", cause: { kind: "no-space", drive: "D:" }, copy: null,
};

function moving(phase: Extract<NewProjectRun, { kind: "moving" }>["phase"], copy: { copiedBytes: number; totalBytes: number } | null = null): NewProjectRun {
  return { kind: "moving", operationId: "op-1", revision: 1, phase, copy, destination: "demo" };
}

function newProject(run: NewProjectRun, onItsSteps: boolean, cancelCopy: (() => void) | null = null) {
  return { run, onItsSteps, location: "D:\\code\\", cancelCopy };
}

function stepsOf(run: MoveRun) {
  if (run.kind !== "running") throw new Error(`expected a running move, got ${run.kind}`);
  return run.steps.map(({ label, state, percent }) => [label, state, percent]);
}

describe("moveRunOf", () => {
  it("shows a new project's failure only while the dialog is on its steps", () => {
    expect(moveRunOf(NO_EXISTING_MOVE, newProject(FAILED_COPY, true)).kind).toBe("failed");
    expect(moveRunOf(NO_EXISTING_MOVE, newProject(FAILED_COPY, false))).toEqual({ kind: "idle" });
  });

  it("lets a move into an existing project show as running under a failure left on the new project's steps", () => {
    expect(moveRunOf({ ...NO_EXISTING_MOVE, moving: true }, newProject(FAILED_COPY, false)).kind).toBe("running");
  });

  it("shows a followed new-project move wherever the dialog is, since it can begin before the user reaches its steps", () => {
    expect(moveRunOf(NO_EXISTING_MOVE, newProject(moving("renamed"), false)).kind).toBe("running");
  });

  it("shows an existing-project failure when the new project has nothing to say", () => {
    const failure = describeRefusal({ status: "failed", cause: "other", error: "boom" }, false, null);
    expect(moveRunOf({ ...NO_EXISTING_MOVE, failure }, newProject(FORM_RUN, false))).toMatchObject({ kind: "failed", copy: failure.copy, closeOnly: false, pickBranch: false });
  });

  it("offers Pick branch only for a failure the server did not explain, of a move that asked for a new worktree", () => {
    const unexplained = describeRefusal({ status: "failed", cause: "other", error: "boom" }, true, null);
    const busy = describeRefusal({ status: "busy", reason: "running" }, true, null);

    expect(moveRunOf({ ...NO_EXISTING_MOVE, failure: unexplained }, newProject(FORM_RUN, false))).toMatchObject({ pickBranch: true });
    expect(moveRunOf({ ...NO_EXISTING_MOVE, failure: busy }, newProject(FORM_RUN, false))).toMatchObject({ pickBranch: false });
  });
});

describe("the steps of a running move", () => {
  it("shows a move into an existing project with its first step running, since nothing reports the next", () => {
    expect(stepsOf(moveRunOf({ ...NO_EXISTING_MOVE, moving: true }, newProject(FORM_RUN, false)))).toEqual([["Move thread", "running", undefined]]);
    expect(stepsOf(moveRunOf({ ...NO_EXISTING_MOVE, moving: true, worktree: true }, newProject(FORM_RUN, false)))).toEqual([
      ["Create worktree", "running", undefined],
      ["Move thread", "todo", undefined],
    ]);
  });

  it("follows the server's checkpoints for a new project", () => {
    const at = (run: NewProjectRun) => stepsOf(moveRunOf(NO_EXISTING_MOVE, newProject(run, true)));

    expect(at(moving(null))).toEqual([["Move thread", "running", undefined]]);
    expect(at(moving("renamed"))).toEqual([["Move thread", "running", undefined]]);
    expect(at(moving("copying", { copiedBytes: 42, totalBytes: 100 }))).toEqual([
      ["Copy files to D:", "running", 42],
      ["Move thread", "todo", undefined],
    ]);
    expect(at(moving("copied", { copiedBytes: 100, totalBytes: 100 }))).toEqual([
      ["Copy files to D:", "done", undefined],
      ["Move thread", "running", undefined],
    ]);
    expect(at(moving("published", { copiedBytes: 100, totalBytes: 100 }))).toEqual([
      ["Copy files to D:", "done", undefined],
      ["Move thread", "running", undefined],
    ]);
  });

  it("shows the copy at nothing until the first byte count arrives, and never at 100 before every byte is across", () => {
    const at = (run: NewProjectRun) => stepsOf(moveRunOf(NO_EXISTING_MOVE, newProject(run, true)))[0];

    expect(at(moving("copying"))).toEqual(["Copy files to D:", "running", 0]);
    expect(at(moving("copying", { copiedBytes: 999, totalBytes: 1000 }))).toEqual(["Copy files to D:", "running", 99]);
  });

  it("does not name a drive for a copy this dialog did not start, since the Location is only a suggestion there", () => {
    const adopted: NewProjectRun = { kind: "moving", operationId: "op-1", revision: 1, phase: "copying", copy: { copiedBytes: 1, totalBytes: 2 }, destination: null };

    expect(stepsOf(moveRunOf(NO_EXISTING_MOVE, newProject(adopted, true)))[0]).toEqual(["Copy files", "running", 50]);
    expect(stepsOf(moveRunOf(NO_EXISTING_MOVE, newProject({ ...adopted, phase: "copied" }, true)))[0]).toEqual(["Copy files", "done", undefined]);
  });

  it("offers Cancel only while the copy runs and the server still takes it", () => {
    const cancel = vi.fn();
    const during = moveRunOf(NO_EXISTING_MOVE, newProject(moving("copying", { copiedBytes: 1, totalBytes: 2 }), true, cancel));
    const after = moveRunOf(NO_EXISTING_MOVE, newProject(moving("copied", { copiedBytes: 2, totalBytes: 2 }), true, cancel));
    const answered = moveRunOf(NO_EXISTING_MOVE, newProject(moving("copying", { copiedBytes: 1, totalBytes: 2 }), true, null));

    expect(during).toMatchObject({ kind: "running", cancel });
    expect(after).toMatchObject({ kind: "running", cancel: null });
    expect(answered).toMatchObject({ kind: "running", cancel: null });
  });
});

describe("a failed run", () => {
  it("marks Location for a failure about the destination and for nothing else", () => {
    const failed = (cause: Extract<NewProjectRun, { kind: "failed" }>["cause"]) => moveRunOf(NO_EXISTING_MOVE, newProject({ kind: "failed", error: "x", cause, copy: { kind: "removed" } }, true));

    expect(failed({ kind: "no-space", drive: "D:" })).toMatchObject({ aboutLocation: true });
    expect(failed({ kind: "in-use" })).toMatchObject({ aboutLocation: false });
    expect(failed({ kind: "cancelled" })).toMatchObject({ aboutLocation: false, copy: { tone: "info" } });
  });

  it("leaves only closing for a result Mcode could not read, and names the project the thread may be in", () => {
    const unknown: NewProjectRun = { kind: "result-unknown", operationId: "op-1", revision: 2, destination: "demo" };

    expect(moveRunOf(NO_EXISTING_MOVE, newProject(unknown, true))).toMatchObject({
      kind: "failed",
      closeOnly: true,
      destination: "demo",
      copy: { lead: { lead: "Lost contact during the move." }, sub: { lead: expect.stringContaining("the thread is in demo") } },
    });
  });
});

describe("finishedRun", () => {
  it("shows every step the move had as done, so the last frame is a row of checks", () => {
    const run = moveRunOf({ ...NO_EXISTING_MOVE, moving: true, worktree: true }, newProject(FORM_RUN, false));
    if (run.kind !== "running") throw new Error("expected a running move");
    const finished = finishedRun(run);
    expect(finished.steps.map(({ id, state }) => [id, state])).toEqual(run.steps.map(({ id }) => [id, "done"]));
    expect(finished.destination).toBe("docs");
  });

  it("keeps naming the drive the copy went to, from the copy through the checkpoints after it to the finished row", () => {
    const labelAt = (run: NewProjectRun) => stepsOf(moveRunOf(NO_EXISTING_MOVE, newProject(run, true)))[0]?.[0];
    const afterCopy = moveRunOf(NO_EXISTING_MOVE, newProject(moving("converted", { copiedBytes: 100, totalBytes: 100 }), true));
    if (afterCopy.kind !== "running") throw new Error("expected a running move");

    expect([labelAt(moving("copying", { copiedBytes: 1, totalBytes: 2 })), labelAt(moving("copied")), labelAt(moving("converted"))]).toEqual(["Copy files to D:", "Copy files to D:", "Copy files to D:"]);
    expect(finishedRun(afterCopy).steps[0]).toMatchObject({ id: "copy", label: "Copy files to D:", state: "done" });
  });

  it("still has the thread to show for a move that was never seen running", () => {
    const finished = finishedRun(null);
    expect(finished.steps.map(({ id, state }) => [id, state])).toEqual([["thread", "done"]]);
    expect(finished.destination).toBeNull();
  });
});
