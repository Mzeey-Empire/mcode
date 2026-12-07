import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "vitest";
import { STARTUP_FAILURE_FILE_MAX_BYTES } from "@mcode/contracts/startup-failure";
import { readStartupWork } from "../progress-reader.js";
const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-progress-"));
afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));
it("trusts only bounded valid records belonging to the current spawn", () => {
  expect(readStartupWork(directory, "a")).toBeNull();
  NodeFS.mkdirSync(directory, { recursive: true });
  const file = NodePath.join(directory, "startup-progress.json");
  for (const text of ["x".repeat(STARTUP_FAILURE_FILE_MAX_BYTES + 1), "{", JSON.stringify({ version: 1, startupId: "a", work: { kind: "wat" } }), JSON.stringify({ version: 1, startupId: "b", work: { kind: "done" } })]) {
    NodeFS.writeFileSync(file, text);
    expect(readStartupWork(directory, "a")).toBeNull();
  }
  NodeFS.writeFileSync(file, JSON.stringify({ version: 1, startupId: "a", work: { kind: "working", stage: "checking", done: 3, total: 3 } }));
  expect(readStartupWork(directory, "a")).toEqual({ kind: "working", stage: "checking", done: 3, total: 3 });
});
