import type { WorkspaceMoveFrame, WorkspaceMoveResult } from "@mcode/contracts/ws/workspace-move";
import { describe, expect, it } from "vitest";
import { describeFieldRefusal } from "../new-project-fields";
import { FORM_RUN, cancellableOperation, failureIsAboutLocation, followedOperation, followsMove, newProjectRunReducer, type NewProjectRun, type NewProjectRunAction } from "../new-project-run";

function frame(revision: number, result?: WorkspaceMoveResult, operationId = "op-1"): WorkspaceMoveFrame {
  return { operationId, revision, phase: result ? "done" : "renamed", copiedBytes: null, totalBytes: null, ...(result ? { result } : {}) };
}

function copyFrame(revision: number, phase: WorkspaceMoveFrame["phase"], bytes: { copied: number; total: number } | null): WorkspaceMoveFrame {
  return { operationId: "op-1", revision, phase, copiedBytes: bytes?.copied ?? null, totalBytes: bytes?.total ?? null };
}

function run(...actions: NewProjectRunAction[]): NewProjectRun {
  return actions.reduce(newProjectRunReducer, FORM_RUN);
}

const SUBMITTED: NewProjectRunAction = { type: "submitted", destination: "demo" };
const STARTED: NewProjectRunAction[] = [SUBMITTED, { type: "started", operationId: "op-1" }];

describe("newProjectRunReducer", () => {
  it("follows no operation until the server names one", () => {
    expect(followedOperation(run(SUBMITTED))).toBeNull();
    expect(followedOperation(run(...STARTED))).toBe("op-1");
  });

  it("keeps the higher revision when two reads of one operation arrive out of order", () => {
    const ended = run(...STARTED, { type: "frame", frame: frame(3, { status: "failed", error: "EBUSY", cause: { kind: "other" }, copy: null }) });
    const afterOlder = newProjectRunReducer(ended, { type: "frame", frame: frame(1) });

    expect(afterOlder).toEqual({ kind: "failed", error: "EBUSY", cause: { kind: "other" }, copy: null });
  });

  it("does not let a running frame replace a newer running one", () => {
    const afterTwo = run(...STARTED, { type: "frame", frame: frame(2) }, { type: "frame", frame: frame(1) });

    expect(afterTwo).toEqual({ kind: "moving", operationId: "op-1", revision: 2, phase: "renamed", copy: null, destination: "demo" });
  });

  it("ignores frames of an operation the run does not follow", () => {
    const before = run(...STARTED);

    expect(newProjectRunReducer(before, { type: "frame", frame: frame(5, { status: "created", workspaceId: "ws" }, "op-2") })).toBe(before);
  });

  it("accepts the last known revision only while the result is unknown", () => {
    const unknownResult = run(
      ...STARTED,
      { type: "frame", frame: frame(7) },
      { type: "result-unreadable", operationId: "op-1" },
    );
    expect(newProjectRunReducer(unknownResult, { type: "frame", frame: frame(6) }))
      .toMatchObject({ kind: "result-unknown", operationId: "op-1", revision: 7 });

    const moving = newProjectRunReducer(unknownResult, { type: "frame", frame: frame(7) });
    expect(moving).toMatchObject({ kind: "moving", operationId: "op-1", revision: 7 });
    expect(newProjectRunReducer(moving, { type: "frame", frame: frame(7, { status: "created", workspaceId: "ws-1" }) }))
      .toMatchObject({ kind: "moving", operationId: "op-1", revision: 7 });
  });

  it("adopts a move found at open from whatever the run shows by then", () => {
    const created = frame(4, { status: "created", workspaceId: "ws-1" });

    expect(run({ type: "adopted", frame: created })).toEqual({ kind: "created", workspaceId: "ws-1" });
    expect(run(SUBMITTED, { type: "adopted", frame: frame(1) })).toEqual({ kind: "moving", operationId: "op-1", revision: 1, phase: "renamed", copy: null, destination: "demo" });
  });

  it("does not let an adopted frame replace a newer one of the operation the run follows", () => {
    const afterTwo = run(...STARTED, { type: "frame", frame: frame(2) });

    expect(newProjectRunReducer(afterTwo, { type: "adopted", frame: frame(1) })).toBe(afterTwo);
  });

  it.each([
    ["a Windows marker path", "D:\\.mcode\\no-project\\a\\.mcode-move.json", "D:\\.mcode\\no-project\\a"],
    ["a POSIX marker path", "/home/.mcode/no-project/a/.mcode-move.json", "/home/.mcode/no-project/a"],
    ["no recorded marker", null, null],
  ])("reports the folder that holds the files from %s", (_name, markerPath, folder) => {
    const pending = run(...STARTED, { type: "frame", frame: frame(2, { status: "rollback-pending", error: "EPERM", markerPath, cause: { kind: "permission" }, copyPath: null }) });

    expect(pending).toMatchObject({ kind: "rollback-pending", error: "EPERM", folder });
  });

  it.each([null, "D:/projects/.mcode-copy-op-1"])("keeps the blocked copy path when the rollback fails (%s)", (copyPath) => {
    const pending = run(...STARTED, { type: "frame", frame: frame(2, { status: "rollback-pending", error: "EPERM", markerPath: null, cause: { kind: "permission" }, copyPath }) });

    expect(pending).toMatchObject({ kind: "rollback-pending", copyPath });
  });

  it("draws the bar from each frame's own byte counts, through the published and converted frames", () => {
    const copying = run(...STARTED, { type: "frame", frame: copyFrame(2, "copying", { copied: 30, total: 100 }) });
    expect(copying).toMatchObject({ kind: "moving", copy: { copiedBytes: 30, totalBytes: 100 } });

    const published = newProjectRunReducer(copying, { type: "frame", frame: copyFrame(3, "published", { copied: 100, total: 100 }) });
    expect(published).toMatchObject({ kind: "moving", copy: { copiedBytes: 100, totalBytes: 100 } });
    const converted = newProjectRunReducer(published, { type: "frame", frame: copyFrame(4, "converted", { copied: 100, total: 100 }) });
    expect(converted).toMatchObject({ kind: "moving", copy: { copiedBytes: 100, totalBytes: 100 } });
  });

  it("shows no bar for a frame without byte counts, whatever an earlier frame carried", () => {
    const copying = run(...STARTED, { type: "frame", frame: copyFrame(2, "copying", { copied: 30, total: 100 }) });

    expect(newProjectRunReducer(copying, { type: "frame", frame: copyFrame(3, "published", null) })).toMatchObject({ kind: "moving", copy: null });
  });

  it("keeps the phase the server reports, which the steps follow", () => {
    const copying = run(...STARTED, { type: "frame", frame: copyFrame(2, "copying", { copied: 1, total: 4 }) });
    expect(copying).toMatchObject({ kind: "moving", phase: "copying" });
    expect(newProjectRunReducer(copying, { type: "frame", frame: copyFrame(3, "copied", { copied: 4, total: 4 }) })).toMatchObject({ kind: "moving", phase: "copied" });
  });

  it("keeps the name the user asked for through frames, a lost status read and a rollback that cannot finish", () => {
    const moving = run(...STARTED, { type: "frame", frame: frame(2) });
    const unreadable = newProjectRunReducer(moving, { type: "result-unreadable", operationId: "op-1" });
    const pending = newProjectRunReducer(moving, { type: "frame", frame: frame(3, { status: "rollback-pending", error: "EPERM", markerPath: null, cause: { kind: "permission" }, copyPath: null }) });

    expect(moving).toMatchObject({ destination: "demo" });
    expect(unreadable).toMatchObject({ kind: "result-unknown", destination: "demo" });
    expect(pending).toMatchObject({ kind: "rollback-pending", destination: "demo" });
    expect(run({ type: "adopted", frame: frame(1) })).toMatchObject({ kind: "moving", destination: null });
  });

  it("offers a cancel only for an operation the server named, while its copy is in the copying checkpoint", () => {
    expect(cancellableOperation(run(SUBMITTED))).toBeNull();
    expect(cancellableOperation(run(...STARTED, { type: "frame", frame: copyFrame(2, "renamed", null) }))).toBeNull();
    const copying = run(...STARTED, { type: "frame", frame: copyFrame(2, "copying", { copied: 1, total: 4 }) });
    expect(cancellableOperation(copying)).toBe("op-1");
    expect(cancellableOperation(newProjectRunReducer(copying, { type: "frame", frame: copyFrame(3, "copied", { copied: 4, total: 4 }) }))).toBeNull();
  });

  it("shows no copy for a same-drive move, whose frames never carry byte counts", () => {
    const renamed = run(...STARTED, { type: "frame", frame: copyFrame(2, "renamed", null) });
    const converted = newProjectRunReducer(renamed, { type: "frame", frame: copyFrame(3, "converted", null) });

    expect(converted).toMatchObject({ kind: "moving", copy: null });
  });

  it("shows a full bar when the dialog opens on a published frame that carries the full counts", () => {
    expect(run({ type: "adopted", frame: copyFrame(5, "published", { copied: 100, total: 100 }) })).toMatchObject({ kind: "moving", copy: { copiedBytes: 100, totalBytes: 100 } });
  });

  it("keeps the typed cause of every failure, and a copy only when the server says the move copied", () => {
    const copied = run(...STARTED, { type: "frame", frame: frame(3, { status: "failed", error: "ENOSPC", cause: { kind: "no-space", drive: "D:" }, copy: { kind: "removed" } }) });
    const renamed = run(...STARTED, { type: "frame", frame: frame(3, { status: "failed", error: "EBUSY", cause: { kind: "in-use" }, copy: null }) });

    expect(copied).toMatchObject({ kind: "failed", cause: { kind: "no-space", drive: "D:" }, copy: { kind: "removed" } });
    expect(renamed).toMatchObject({ kind: "failed", cause: { kind: "in-use" }, copy: null });
  });

  it("keeps the dialog on a move whose thread has left No project until the move has a result to show", () => {
    const rollbackPending = run(...STARTED, { type: "frame", frame: frame(2, { status: "rollback-pending", error: "EPERM", markerPath: null, cause: { kind: "permission" }, copyPath: null }) });
    const resultUnknown = run(...STARTED, { type: "result-unreadable", operationId: "op-1" });

    expect(followsMove(run(...STARTED))).toBe(true);
    expect(followsMove(rollbackPending)).toBe(true);
    expect(followsMove(resultUnknown)).toBe(true);
    expect(followsMove(run(...STARTED, { type: "frame", frame: frame(3, { status: "created", workspaceId: "ws-1" }) }))).toBe(false);
    expect(followsMove(run(...STARTED, { type: "frame", frame: frame(3, { status: "failed", error: "EBUSY", cause: { kind: "in-use" }, copy: null }) }))).toBe(false);
    expect(followsMove(FORM_RUN)).toBe(false);
  });

  it("leaves a move that is running alone when the user picks another destination", () => {
    const moving = run(...STARTED);

    expect(newProjectRunReducer(moving, { type: "reset" })).toBe(moving);
    expect(newProjectRunReducer(run({ type: "failed", error: "x", cause: { kind: "other" } }), { type: "reset" })).toBe(FORM_RUN);
  });

  it("keeps a refusal of one field through a reset, since it already stops applying when its values change, and drops a busy one", () => {
    const values = { name: "demo", location: "~/src" };
    const fieldRefusal = run({ type: "refused", refusal: { kind: "field", problem: { field: "name", message: ["taken"] }, values } });
    const busyRefusal = run({ type: "refused", refusal: { kind: "busy", threadId: "t-2", reason: "running" } });

    expect(newProjectRunReducer(fieldRefusal, { type: "reset" })).toBe(fieldRefusal);
    expect(newProjectRunReducer(busyRefusal, { type: "reset" })).toBe(FORM_RUN);
  });
});

describe("failureIsAboutLocation", () => {
  const failed = (result: Extract<WorkspaceMoveResult, { status: "failed" }>) => {
    const ended = run(...STARTED, { type: "frame", frame: frame(3, result) });
    if (ended.kind !== "failed") throw new Error("the move did not fail");
    return ended;
  };

  it.each([
    ["a full drive with no copy", { status: "failed", error: "x", cause: { kind: "no-space", drive: "D:" }, copy: null }, true],
    ["a refused write with no copy", { status: "failed", error: "x", cause: { kind: "permission" }, copy: null }, true],
    ["an unknown failure with no copy", { status: "failed", error: "x", cause: { kind: "other" }, copy: null }, false],
    ["an unknown failure of a copy", { status: "failed", error: "x", cause: { kind: "other" }, copy: { kind: "removed" } }, true],
    ["a file in use with no copy", { status: "failed", error: "x", cause: { kind: "in-use" }, copy: null }, false],
    ["a file in use during a copy", { status: "failed", error: "x", cause: { kind: "in-use" }, copy: { kind: "removed" } }, false],
  ] satisfies [string, Extract<WorkspaceMoveResult, { status: "failed" }>, boolean][])("tells %s", (_name, result, aboutLocation) => {
    expect(failureIsAboutLocation(failed(result))).toBe(aboutLocation);
  });
});

describe("describeFieldRefusal", () => {
  const values = { name: "notes", location: "~/src" };

  it("leaves a refusal that is not about one field to the failed-move notice", () => {
    expect(describeFieldRefusal("The thread has no managed No project folder", values)).toBeNull();
  });

  it("words a taken folder by the Location and the name that is taken in it", () => {
    expect(describeFieldRefusal("Project destination already exists", { name: "notes", location: " D:\\work\\ " })).toEqual({
      field: "name",
      message: [{ code: "D:\\work\\" }, " already has a ", { code: "notes" }, " folder. Pick another name or location."],
    });
  });
});
