import { describe, expect, it } from "vitest";
import { baseTriggerLabel } from "../useMoveTarget";

const main = { name: "main", remote: null, unknown: null } as const;

describe("baseTriggerLabel", () => {
  it("names a branch as From <branch>", () => {
    expect(baseTriggerLabel({ branch: main, pullRequestNumber: undefined, fromOrigin: false })).toBe("From main");
  });

  it("prefixes origin when Start from origin is on for a local branch", () => {
    expect(baseTriggerLabel({ branch: main, pullRequestNumber: undefined, fromOrigin: true })).toBe("From origin/main");
  });

  it("does not repeat the remote of a remote-only ref", () => {
    const remote = { name: "origin/fix/sidebar-fade", remote: "origin", unknown: null } as const;

    expect(baseTriggerLabel({ branch: remote, pullRequestNumber: undefined, fromOrigin: true })).toBe("From origin/fix/sidebar-fade");
  });

  it("names a pull request by its number, never with origin", () => {
    expect(baseTriggerLabel({ branch: main, pullRequestNumber: 412, fromOrigin: true })).toBe("From PR #412");
  });

  it("says why there is no base yet", () => {
    expect(baseTriggerLabel({ branch: { name: "", remote: null, unknown: "loading" }, pullRequestNumber: undefined, fromOrigin: false })).toBe("Loading branches");
    expect(baseTriggerLabel({ branch: { name: "", remote: null, unknown: "missing" }, pullRequestNumber: undefined, fromOrigin: false })).toBe("Choose branch");
  });
});
