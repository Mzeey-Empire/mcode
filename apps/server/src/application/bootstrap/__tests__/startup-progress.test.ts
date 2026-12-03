import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import { afterEach, expect, it, vi } from "vitest";
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
import { writeStartupProgress } from "../startup-progress.js";
const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-progress-writer-"));
afterEach(() => { vi.restoreAllMocks(); NodeFS.rmSync(directory, { recursive: true, force: true }); });
it("publishes by rename and leaves the previous complete record until replacement", async () => {
  NodeFS.mkdirSync(directory, { recursive: true });
  const file = NodePath.join(directory, "startup-progress.json");
  NodeFS.writeFileSync(file, "old");
  const { renameSync: rename } = await vi.importActual<typeof import("node:fs")>("node:fs");
  const observed: string[] = [];
  vi.spyOn(NodeFS, "renameSync").mockImplementation((from, to) => {
    observed.push(NodeFS.readFileSync(file, "utf8"));
    expect(JSON.parse(NodeFS.readFileSync(from, "utf8"))).toEqual({ version: 1, startupId: "a", work: { kind: "done" } });
    rename(from, to);
  });
  writeStartupProgress({ kind: "done" }, { dataDir: directory, startupId: "a" });
  expect(observed).toEqual(["old"]);
  expect(JSON.parse(NodeFS.readFileSync(file, "utf8"))).toEqual({ version: 1, startupId: "a", work: { kind: "done" } });
  expect(NodeFS.readdirSync(directory)).toEqual(["startup-progress.json"]);
});
it("does nothing without an id and never throws on an unwritable target", () => {
  NodeFS.mkdirSync(directory, { recursive: true });
  writeStartupProgress({ kind: "done" }, { dataDir: directory, startupId: undefined });
  expect(NodeFS.readdirSync(directory)).toEqual([]);
  const blocked = NodePath.join(directory, "blocked");
  NodeFS.writeFileSync(blocked, "file");
  expect(() => writeStartupProgress({ kind: "done" }, { dataDir: blocked, startupId: "a" })).not.toThrow();
  expect(NodeFS.readFileSync(blocked, "utf8")).toBe("file");
});
