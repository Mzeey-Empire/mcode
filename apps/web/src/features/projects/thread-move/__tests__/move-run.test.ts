import { describe, expect, it } from "vitest";
import { moveRunOf } from "../move-run";
import { FORM_RUN, type NewProjectRun } from "../new-project-run";

const NO_EXISTING_MOVE = { moving: false, failure: null } as const;
const FAILED_COPY: NewProjectRun = {
  kind: "failed", error: "ENOSPC", outcome: "rolled-back", cause: { kind: "no-space", drive: "D:" }, copy: null,
};
const FOLLOWED: NewProjectRun = { kind: "moving", operationId: "op-1", revision: 1, copy: null };

function newProject(run: NewProjectRun, onItsSteps: boolean) {
  return { run, onItsSteps, location: "~/src", threadCount: 1 };
}

describe("moveRunOf", () => {
  it("shows a new project's failure only while the dialog is on its steps", () => {
    expect(moveRunOf(NO_EXISTING_MOVE, newProject(FAILED_COPY, true)).kind).toBe("failed");
    expect(moveRunOf(NO_EXISTING_MOVE, newProject(FAILED_COPY, false))).toEqual({ kind: "idle" });
  });

  it("lets a move into an existing project show as moving under a failure left on the new project's steps", () => {
    expect(moveRunOf({ moving: true, failure: null }, newProject(FAILED_COPY, false))).toEqual({ kind: "moving" });
  });

  it("shows a followed new-project move wherever the dialog is, since it can begin before the user reaches its steps", () => {
    expect(moveRunOf(NO_EXISTING_MOVE, newProject(FOLLOWED, false))).toEqual({ kind: "moving" });
  });

  it("shows an existing-project failure when the new project has nothing to say", () => {
    const failure = { copy: { line: { lead: "Try again in a moment." }, raw: null }, retryable: true, closeOnly: false };
    expect(moveRunOf({ moving: false, failure }, newProject(FORM_RUN, false))).toEqual({ kind: "failed", copy: failure.copy, closeOnly: false });
  });
});
