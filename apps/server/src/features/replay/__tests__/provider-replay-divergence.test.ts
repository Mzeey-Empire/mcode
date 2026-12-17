import { expect, it } from "vitest";
import * as NodeEvents from "node:events";
import { ReplayChild } from "../replay-child.js";
import { RecordedProcessPort } from "../provider-recording.js";
import { ProviderReplayDriver } from "../provider-replay-driver.js";

const RECORDED_INPUT = JSON.stringify({ type: "user", message: { role: "user", content: "recorded question" } });

function driverFor(id: string) {
  const children: ReplayChild[] = [];
  const driver = new ProviderReplayDriver({
    list: async () => [{ id, rootThread: "source", title: "Divergence", durationMs: 1_000 }],
    start: async (_id, pacing) => {
      const threadId = `root-${children.length}`;
      const port = new RecordedProcessPort({ header: { v: 1, id, rootThread: "source", projectRoot: "/source", wallStart: new Date().toISOString(), complete: true, appRevision: "test", providers: [] }, entries: [
        { kind: "spawn", seq: 0, t: 0, lane: "root", provider: "claude", purpose: "session", thread: "source", argvShape: [] },
        { kind: "in", seq: 1, t: 0, lane: "root", line: RECORDED_INPUT },
        { kind: "out", seq: 2, t: 500, lane: "root", line: '{"type":"result"}' },
      ] }, "/replay", undefined, pacing);
      port.bindRootThread(threadId);
      const child = port.spawnStdio({ command: "never", args: [], provider: "claude", purpose: "session", threadId }) as ReplayChild;
      // The adapter's SDK handles this error; the test only needs it not to be unhandled.
      child.stdin.on("error", () => {});
      children.push(child);
      return { threadId, port };
    },
    retire: async () => {}, publish: () => {},
  });
  return { driver, children };
}

it("says playback stopped because the input no longer matches, without echoing either input", async () => {
  const id = crypto.randomUUID();
  const { driver, children } = driverFor(id);
  try {
    await driver.command(id, { type: "play" });
    expect(driver.status(id).errorCause).toBeUndefined();
    const exited = NodeEvents.once(children[0]!, "exit");
    children[0]!.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: "recorded question (tampered)" } }) + "\n");
    await exited;
    const status = driver.status(id);
    expect(status.errorCause).toBe("diverged");
    expect(JSON.stringify(status)).not.toMatch(/tampered|recorded question/);
    // The next command clears `error`, but the failed turn is still on screen and keeps its cause.
    await driver.command(id, { type: "pause" });
    expect(driver.status(id).errorCause).toBe("diverged");
    // A restart builds a fresh family, so the old cause does not follow it.
    await driver.command(id, { type: "restart" });
    expect(driver.status(id).errorCause).toBeUndefined();
  } finally { driver.dispose(); }
});

it("does not blame the recording when playback is stopped from outside", async () => {
  const id = crypto.randomUUID();
  const { driver, children } = driverFor(id);
  try {
    await driver.command(id, { type: "play" });
    const exited = NodeEvents.once(children[0]!, "exit");
    children[0]!.kill("SIGTERM");
    await exited;
    expect(driver.status(id).errorCause).toBeUndefined();
  } finally { driver.dispose(); }
});
