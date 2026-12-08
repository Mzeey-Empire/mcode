import { expect, test } from "bun:test";
import { parseOpenForUserArgs } from "./open-for-user.mjs";

test("accepts each host with and without an app route", () => {
  expect(parseOpenForUserArgs(["--host", "web"])).toEqual({ host: "web", path: null });
  expect(parseOpenForUserArgs(["--host", "electron", "--path", "/settings?tab=general"])).toEqual({
    host: "electron",
    path: "/settings?tab=general",
  });
  expect(parseOpenForUserArgs(["--path", "/", "--host", "web"])).toEqual({ host: "web", path: "/" });
});

for (const argv of [[], ["--host", "nope"], ["--host"], ["--host", "--path", "/"]]) {
  test(`rejects host arguments ${JSON.stringify(argv)} with the usage line`, () => {
    expect(() => parseOpenForUserArgs(argv)).toThrow("Usage: bun scripts/agent/drive/open-for-user.mjs");
  });
}

for (const path of ["settings", "https://example.com/", "/redirect?to=http://evil.test", "//evil.test", "/\\evil.test"]) {
  test(`rejects --path ${path} that leaves the worktree app`, () => {
    expect(() => parseOpenForUserArgs(["--host", "web", "--path", path])).toThrow("--path must be an app route");
  });
}

test("rejects unknown and repeated arguments", () => {
  expect(() => parseOpenForUserArgs(["--host", "web", "--visible", "true"])).toThrow("Unknown argument '--visible'");
  expect(() => parseOpenForUserArgs(["web"])).toThrow("Unknown argument 'web'");
  expect(() => parseOpenForUserArgs(["--host", "web", "--host", "electron"])).toThrow("--host was given twice");
});
