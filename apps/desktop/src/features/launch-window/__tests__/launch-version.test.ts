import { expect, it } from "vitest";
import { classifyLaunch } from "../launch-version.js";
it.each([
  ["1", "1", true, "same"], ["1", "2", true, "updated"], [null, "2", false, "fresh"], [null, "2", true, "updated"],
] as const)("classifies %s -> %s, database %s as %s", (recordedVersion, currentVersion, databaseExists, expected) => {
  expect(classifyLaunch({ recordedVersion, currentVersion, databaseExists })).toBe(expected);
});
