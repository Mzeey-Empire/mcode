import { describe, expect, it } from "vitest";
import { PullRequestWakeSchema, SystemNoticeMetadataSchema } from "../models/message.js";

const entry = { number: 412, repository: "o/r", watchInstance: "watch-1", changeKind: "checks-failed",
  failedCheckCount: 20, failedCheckNames: ["lint"], endReason: null };

describe("PR wake evidence", () => {
  it("keeps the true failure count independently of retained names", () => {
    expect(PullRequestWakeSchema().parse([entry])[0]).toEqual(entry);
  });

  it.each([
    { ...entry, changeKind: "merged" }, { ...entry, changeKind: "unknown" },
    { ...entry, failedCheckCount: -1 }, { ...entry, failedCheckNames: ["x".repeat(257)] },
    { ...entry, failedCheckNames: Array(17).fill("lint") }, { ...entry, extra: true },
  ])("rejects invalid stored evidence %j", (invalid) => {
    expect(PullRequestWakeSchema().safeParse([invalid]).success).toBe(false);
  });

  it("rejects a thirty-third entry and keeps PR data out of legacy notice metadata", () => {
    expect(PullRequestWakeSchema().safeParse(Array(33).fill(entry)).success).toBe(false);
    expect(SystemNoticeMetadataSchema().safeParse({ kind: "delegated-task", presentation: "timeline", pullRequestWake: [entry] }).success).toBe(false);
  });
});
