import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { type PullRequestCodeReveal, usePullRequestCodeReveal } from "../usePullRequestCodeReveal";

const REVEAL: PullRequestCodeReveal = { path: "src/a.ts", threadId: "T1" };

function setup(initial: {
  snapshotReady: boolean;
  filePaths: readonly string[];
  filesSettled: boolean;
}) {
  const activateFile = vi.fn();
  const onHandled = vi.fn();
  const view = renderHook(
    (props: typeof initial) =>
      usePullRequestCodeReveal({
        request: { reveal: REVEAL, onHandled },
        activateFile,
        ...props,
      }),
    { initialProps: initial },
  );
  return { activateFile, onHandled, view };
}

describe("usePullRequestCodeReveal", () => {
  it("waits for Code's own snapshot and its files, then opens the file once and clears the request", () => {
    const { activateFile, onHandled, view } = setup({ snapshotReady: false, filePaths: [], filesSettled: false });
    expect(activateFile).not.toHaveBeenCalled();

    view.rerender({ snapshotReady: true, filePaths: [], filesSettled: false });
    expect(activateFile).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();

    view.rerender({ snapshotReady: true, filePaths: ["src/a.ts", "src/b.ts"], filesSettled: true });
    view.rerender({ snapshotReady: true, filePaths: ["src/a.ts", "src/b.ts"], filesSettled: true });

    expect(activateFile).toHaveBeenCalledExactlyOnceWith("src/a.ts");
    expect(onHandled).toHaveBeenCalledOnce();
  });

  it("does not open a previous pull request's file while its snapshot is still showing", () => {
    const { activateFile, onHandled } = setup({ snapshotReady: false, filePaths: ["src/a.ts"], filesSettled: true });

    expect(activateFile).not.toHaveBeenCalled();
    expect(onHandled).not.toHaveBeenCalled();
  });

  it("clears the request without opening anything when the file is not in the change", () => {
    const { activateFile, onHandled } = setup({ snapshotReady: true, filePaths: ["src/other.ts"], filesSettled: true });

    expect(activateFile).not.toHaveBeenCalled();
    expect(onHandled).toHaveBeenCalledOnce();
  });
});
