import { expect, spyOn, test } from "bun:test";
import { openElectronForUser, parseOpenForUserArgs } from "./open-for-user.mjs";

test("desktop handoff uses the session without a record and preserves its server query", async () => {
  const events = [];
  const session = {
    page: {
      url: () => "http://localhost:4100/?server=fixture",
      goto: async (url) => { events.push(url); },
    },
    showForUser: async () => { events.push("shown"); return { foreground: true }; },
    close: async () => { events.push("disconnected"); },
  };
  await openElectronForUser("no-runtime-record", "/settings", async () => session);
  expect(events).toEqual(["http://localhost:4100/settings?server=fixture", "shown", "disconnected"]);
});

for (const foreground of [false, true]) {
  test(`desktop handoff succeeds with foreground=${foreground} and explains the resulting focus`, async () => {
    const lines = [];
    const log = spyOn(console, "log").mockImplementation((line) => lines.push(line));
    try {
      await openElectronForUser("no-runtime-record", null, async () => ({
        showForUser: async () => ({ foreground }),
        close: async () => {},
      }));
      expect(lines).toEqual(foreground
        ? ["Restored the Mcode desktop window for you."]
        : [
          "Restored the Mcode desktop window for you.",
          "Windows kept focus on another app. The Mcode window is restored behind it.",
        ]);
    } finally {
      log.mockRestore();
    }
  });
}

test("desktop handoff disconnects when showing the window fails", async () => {
  let disconnected = false;
  await expect(openElectronForUser("no-runtime-record", null, async () => ({
    showForUser: async () => { throw new Error("window unavailable"); },
    close: async () => { disconnected = true; },
  }))).rejects.toThrow("window unavailable");
  expect(disconnected).toBe(true);
});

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
