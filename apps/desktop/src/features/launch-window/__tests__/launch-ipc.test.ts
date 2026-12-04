import { expect, it, vi } from "vitest";
import type { LaunchState } from "@mcode/contracts/launch";
import * as NodePath from "node:path";
import { registerLaunchIpc } from "../launch-ipc.js";
it("rejects other senders on every launch channel and validates card height", async () => {
  const handlers = new Map<string, (event: { sender: unknown }, value?: unknown) => unknown>();
  const contents = {};
  const heights: number[] = [];
  let quits = 0;
  registerLaunchIpc({
    ipc: {
      handle: (channel, listener) => { handlers.set(channel, listener); },
      on: (channel, listener) => { handlers.set(channel, listener); return undefined; },
    },
    getContents: () => contents, getState: () => ({ kind: "starting" }), resize: (height) => heights.push(height), quit: () => { quits++; },
    dataDir: "data", writeClipboard: vi.fn(), openPath: vi.fn(async () => ""),
  });
  for (const [channel, handler] of handlers) {
    if (channel === "launch:open-data-folder") await expect(handler({ sender: {} })).rejects.toThrow();
    else expect(() => handler({ sender: {} }, { height: 120 })).toThrow();
  }
  expect(quits).toBe(0);
  expect(heights).toEqual([]);
  const resize = handlers.get("launch:content-size")!;
  for (const height of [NaN, Infinity, 79, "120"]) resize({ sender: contents }, { height });
  resize({ sender: contents }, { height: 120 });
  resize({ sender: contents }, { height: 1200.1 });
  expect(heights).toEqual([120, 1201]);
  expect(handlers.get("launch:get-state")!({ sender: contents })).toEqual({ kind: "starting" });
  handlers.get("launch:quit")!({ sender: contents });
  expect(quits).toBe(1);
});

it("copies only the current failure and opens its database folder, falling back to the data directory for unexpected errors", async () => {
  const handlers = new Map<string, (event: { sender: unknown }, value?: unknown) => unknown>();
  const contents = {};
  let state: LaunchState = { kind: "starting" };
  const writeClipboard = vi.fn();
  const openPath = vi.fn(async () => "");
  registerLaunchIpc({
    ipc: { handle: (channel, listener) => { handlers.set(channel, listener); }, on: () => {} },
    getContents: () => contents, getState: () => state, resize: () => {}, quit: () => {},
    dataDir: "default-data", writeClipboard, openPath,
  });
  const copy = () => handlers.get("launch:copy-details")!({ sender: contents });
  const open = () => handlers.get("launch:open-data-folder")!({ sender: contents });
  for (const kind of ["starting", "ready"] as const) {
    state = { kind };
    await copy(); await open();
  }
  expect(writeClipboard).not.toHaveBeenCalled();
  expect(openPath).not.toHaveBeenCalled();
  state = { kind: "failed", failure: { kind: "refused", refusal: { kind: "migration-failed", databasePath: NodePath.join("custom-data", "mcode.db"), sqliteMessage: "SQLITE_FULL", backupPath: NodePath.join("custom-data", "backup.db") } } };
  await copy(); await open();
  expect(writeClipboard).toHaveBeenLastCalledWith(`SQLITE_FULL\nBackup: ${NodePath.join("custom-data", "backup.db")}`);
  expect(openPath).toHaveBeenLastCalledWith("custom-data");
  state = { kind: "failed", failure: { kind: "unexpected", message: "Server exited" } };
  await copy(); await open();
  expect(writeClipboard).toHaveBeenLastCalledWith("Server exited");
  expect(openPath).toHaveBeenLastCalledWith("default-data");
  expect(() => handlers.get("launch:copy-details")!({ sender: {} })).toThrow();
  await expect(handlers.get("launch:open-data-folder")!({ sender: {} })).rejects.toThrow();
  expect(writeClipboard).toHaveBeenCalledTimes(2);
  expect(openPath).toHaveBeenCalledTimes(2);
});
