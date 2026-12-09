import { expect, spyOn, test } from "bun:test";
import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { createFramePacer, startVideoRecording } from "./record-video.mjs";
import { openSession } from "./session.mjs";
import { buildPortsContract } from "../runtime-contract.mjs";

test("records under the opened worktree when cwd belongs elsewhere", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-recording-root-"));
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const scratch = NodePath.join(root, ".dev", "playwright-scratch");
  NodeFS.mkdirSync(NodePath.join(scratch, "node_modules", "playwright"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, ".dev", "ports.json"), JSON.stringify(buildPortsContract({
    repoRoot: root, mode: "web", serverPort: server.port, webPort: server.port, instanceToken: "a".repeat(32),
    seedLogin: { email: "agent@seed.local", token: "fixture-token", authHeader: "Bearer fixture-token", cookieName: "mcode-auth" },
  })));
  NodeFS.writeFileSync(NodePath.join(scratch, "node_modules", "playwright", "index.js"), `
    const { EventEmitter } = require("node:events");
    const cdp = new EventEmitter();
    cdp.send = async (method) => {
      if (method === "Page.startScreencast") cdp.emit("Page.screencastFrame", {
        sessionId: 1, data: Buffer.from("frame").toString("base64"), metadata: { timestamp: Date.now() / 1000 }
      });
    };
    const context = { addCookies: async () => {}, newCDPSession: async () => cdp };
    const page = { goto: async () => {}, getByTestId: () => ({ waitFor: async () => {} }), context: () => context };
    context.newPage = async () => page;
    exports.chromium = { launch: async () => ({ newContext: async () => context, close: async () => {} }) };
  `);
  const ffmpeg = new NodeEvents.EventEmitter();
  ffmpeg.exitCode = 0;
  ffmpeg.stdin = new NodeStream.Writable({ write(chunk, encoding, callback) { callback(); } });
  const spawn = spyOn(NodeChildProcess, "spawn").mockReturnValue(ffmpeg);
  let session;
  try {
    session = await openSession({ repoRoot: root, host: "web" });
    const recording = await startVideoRecording(session, { ffmpegPath: "ffmpeg" });
    const output = await recording.stop();
    expect(NodePath.dirname(output)).toBe(NodePath.join(root, ".dev", "verification"));
    expect(NodePath.extname(output)).toBe(".mp4");
  } finally {
    await session?.close();
    spawn.mockRestore();
    server.stop(true);
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

test("records an openSession page through its Playwright context", async () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-recording-"));
  const frames = [];
  const ffmpeg = new NodeEvents.EventEmitter();
  ffmpeg.exitCode = 0;
  ffmpeg.stdin = new NodeStream.Writable({
    write(chunk, encoding, callback) { frames.push(chunk); callback(); },
  });
  const spawn = spyOn(NodeChildProcess, "spawn").mockReturnValue(ffmpeg);
  const cdp = new NodeEvents.EventEmitter();
  cdp.send = async (method) => {
    if (method === "Page.startScreencast") {
      cdp.emit("Page.screencastFrame", {
        sessionId: 1, data: Buffer.from("captured frame").toString("base64"),
        metadata: { timestamp: Date.now() / 1000 },
      });
    }
  };
  const page = { context: () => ({ newCDPSession: async () => cdp }) };
  const output = NodePath.join(root, "clip.mp4");
  try {
    const recording = await startVideoRecording({ host: "electron", page }, { outPath: output, ffmpegPath: "ffmpeg" });
    expect(await recording.stop()).toBe(output);
    expect(frames[0]).toEqual(Buffer.from("captured frame"));
    expect(await recording.stop()).toBe(output);
  } finally {
    spawn.mockRestore();
    NodeFS.rmSync(root, { recursive: true, force: true });
  }
});

test("holds the previous frame across an idle gap", () => {
  const pacer = createFramePacer(25);
  const a = Buffer.from("A");
  const b = Buffer.from("B");

  const output = [
    ...pacer.push({ image: a, at: 100.0 }),
    ...pacer.push({ image: b, at: 102.0 }),
    ...pacer.finish(102.0),
  ];

  expect(output).toEqual([...Array(50).fill(a), b]);
});

test("holds the last frame across an idle tail", () => {
  const pacer = createFramePacer(25);
  const a = Buffer.from("A");

  const output = [
    ...pacer.push({ image: a, at: 100.0 }),
    ...pacer.finish(103.0),
  ];

  expect(output).toEqual(Array(75).fill(a));
});

test("reduces a burst to one frame per elapsed slot, then the newest image", () => {
  const pacer = createFramePacer(25);
  const frames = Array.from({ length: 30 }, (_, index) => Buffer.from(String(index)));
  const output = [];

  for (let index = 0; index < frames.length; index += 1) {
    output.push(...pacer.push({ image: frames[index], at: 100.0 + index / 29 * 0.1 }));
  }
  output.push(...pacer.finish(100.1));

  expect(output).toEqual([Buffer.from("0"), Buffer.from("11"), Buffer.from("23"), Buffer.from("29")]);
});

test("accepts a late frame and uses it for the remaining slots", () => {
  const pacer = createFramePacer(25);
  const a = Buffer.from("A");
  const b = Buffer.from("B");

  const first = pacer.push({ image: a, at: 101.0 });
  const late = pacer.push({ image: b, at: 100.9 });
  const tail = pacer.finish(101.2);

  expect(first).toEqual([]);
  expect(late).toEqual([]);
  expect(tail).toEqual(Array(5).fill(b));
});

test("absorbs floating-point noise at a slot boundary", () => {
  const pacer = createFramePacer(10);
  const a = Buffer.from("A");
  const b = Buffer.from("B");

  const output = [
    ...pacer.push({ image: a, at: 0 }),
    ...pacer.push({ image: b, at: 0.3 }),
    ...pacer.finish(0.3),
  ];

  expect(output).toEqual([a, a, a, b]);
});

test("returns no output when no frames arrived", () => {
  const pacer = createFramePacer(25);

  expect(pacer.finish(1.0)).toEqual([]);
});
