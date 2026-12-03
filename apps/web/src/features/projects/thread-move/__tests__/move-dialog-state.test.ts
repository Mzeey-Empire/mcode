import { describe, expect, it } from "vitest";
import { chosenProjectId, currentView, initialMoveDialogState, isAtRoot, moveDialogReducer } from "../move-dialog-state";

describe("move dialog state", () => {
  it("opens on the projects, or on the new project when there are none to choose", () => {
    expect(currentView(initialMoveDialogState(null, true))).toEqual({ kind: "projects" });
    expect(currentView(initialMoveDialogState(null, false))).toEqual({ kind: "new" });
  });

  it("opens a drop on the project's confirm step, one step back from the list", () => {
    const dropped = initialMoveDialogState("ws-a", true);

    expect(currentView(dropped)).toEqual({ kind: "confirm", projectId: "ws-a" });
    expect(chosenProjectId(dropped)).toBe("ws-a");
    expect(isAtRoot(dropped)).toBe(false);
    expect(currentView(moveDialogReducer(dropped, { type: "pop" }))).toEqual({ kind: "projects" });
    expect(isAtRoot(moveDialogReducer(dropped, { type: "pop" }))).toBe(true);
  });

  it("pushes the confirm step over the list and pops back to it with the search cleared", () => {
    const typed = moveDialogReducer(initialMoveDialogState(null, true), { type: "query", query: "al" });
    const pushed = moveDialogReducer(typed, { type: "push", view: { kind: "confirm", projectId: "ws-a" } });

    expect(chosenProjectId(pushed)).toBe("ws-a");
    expect(pushed.query).toBe("");

    const popped = moveDialogReducer(pushed, { type: "pop" });

    expect(currentView(popped)).toEqual({ kind: "projects" });
    expect(chosenProjectId(popped)).toBeNull();
    expect(popped.query).toBe("");
  });

  it("goes back to the list from anywhere on root", () => {
    const dropped = initialMoveDialogState("ws-a", true);

    const root = moveDialogReducer(dropped, { type: "root" });

    expect(currentView(root)).toEqual({ kind: "projects" });
    expect(isAtRoot(root)).toBe(true);
  });

  it("does not pop below the first step", () => {
    const first = initialMoveDialogState(null, true);

    expect(moveDialogReducer(first, { type: "pop" })).toBe(first);
  });
});
