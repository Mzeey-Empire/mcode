import { expect, it } from "vitest";
import { registerLaunchIpc } from "../launch-ipc.js";
it("rejects other senders on every launch channel and validates card height", () => {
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
  });
  for (const handler of handlers.values()) expect(() => handler({ sender: {} }, { height: 120 })).toThrow();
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
