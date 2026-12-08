import { beforeEach, describe, expect, it } from "vitest";
import { usePullRequestFileTreeStore } from "../pullRequestFileTreeStore";

describe("pullRequestFileTreeStore", () => {
  beforeEach(() => {
    usePullRequestFileTreeStore.getState().reset();
  });

  it("starts shown on the Pull requests screen and hidden in the panel", () => {
    expect(usePullRequestFileTreeStore.getState().visible).toEqual({ screen: true, panel: false });
  });

  it("toggles each surface on its own", () => {
    usePullRequestFileTreeStore.getState().toggle("panel");
    expect(usePullRequestFileTreeStore.getState().visible).toEqual({ screen: true, panel: true });
    usePullRequestFileTreeStore.getState().toggle("screen");
    expect(usePullRequestFileTreeStore.getState().visible).toEqual({ screen: false, panel: true });
  });

  it("restores the defaults on reset, the way an app restart does", () => {
    usePullRequestFileTreeStore.getState().toggle("screen");
    usePullRequestFileTreeStore.getState().toggle("panel");
    usePullRequestFileTreeStore.getState().reset();
    expect(usePullRequestFileTreeStore.getState().visible).toEqual({ screen: true, panel: false });
  });
});
