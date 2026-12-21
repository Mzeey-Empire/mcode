import * as NodeFS from "node:fs";
import * as NodeFSPromises from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it, beforeAll, afterAll, beforeEach, vi } from "vitest";
import {
  BoundedToolOutputBuffer,
  TOOL_OUTPUT_HEAD_BYTES,
  TOOL_OUTPUT_PREVIEW_BYTES,
  boundToolOutput,
  pruneStaleToolOutputArtifacts,
  resolveToolOutputArtifactPath,
  toolOutputWireBytes,
} from "@mcode/providers";
import { CodexEventMapper } from "../private/codex/codex-event-mapper.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs/promises")>();
  return { ...original, appendFile: vi.fn(original.appendFile) };
});

const TOOL_OUTPUT_TAIL_BYTES = TOOL_OUTPUT_PREVIEW_BYTES - TOOL_OUTPUT_HEAD_BYTES;

describe("bounded tool output", () => {
  let originalDataDir: string | undefined;
  let testDataDir: string;

  beforeAll(() => {
    originalDataDir = process.env.MCODE_DATA_DIR;
    testDataDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-bounded-output-"));
    process.env.MCODE_DATA_DIR = testDataDir;
  });

  afterAll(() => {
    if (originalDataDir === undefined) {
      delete process.env.MCODE_DATA_DIR;
    } else {
      process.env.MCODE_DATA_DIR = originalDataDir;
    }
    NodeFS.rmSync(testDataDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    NodeFS.rmSync(NodePath.join(testDataDir, "artifacts", "tool-output"), {
      recursive: true,
      force: true,
    });
  });

  it("keeps small output inline without an artifact reference", async () => {
    const result = await boundToolOutput({
      threadId: "thread-1",
      toolCallId: "tool-1",
      output: "hello",
    });

    expect(result).toEqual({
      output: "hello",
      outputTruncated: false,
      outputTotalBytes: 5,
    });
  });

  it("waits for the artifact append before publishing a readable reference", async () => {
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const { appendFile } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const write = vi.mocked(NodeFSPromises.appendFile).mockImplementation(async (...args) => {
      await barrier;
      return appendFile(...args);
    });
    let published = false;
    const output = "A".repeat(100 * 1024) + "Z";
    const result = Promise.resolve(boundToolOutput({
      threadId: "thread-1", toolCallId: "publication", output,
    })).then(async (value) => {
      published = true;
      expect(await NodeFSPromises.readFile(value.outputArtifactPath!, "utf8")).toBe(output);
      return value;
    });
    try {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      expect(published).toBe(false);
    } finally {
      release();
      await result;
      write.mockImplementation(appendFile);
    }
  });

  it("replaces a spooled stream before appending its final suffix", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "replacement", { forceArtifact: true });
    await buffer.append("old".repeat(40 * 1024));
    await buffer.replaceWith("new".repeat(40 * 1024));
    await buffer.append("final");
    const result = await buffer.finalize();

    expect(result.output === "new".repeat(24 * 1024) + "w" + "new".repeat(8 * 1024 - 2) + "final").toBe(true);
    expect(result.outputTotalBytes).toBe(120 * 1024 + 5);
    expect(await NodeFSPromises.readFile(result.outputArtifactPath!, "utf8")).toBe("new".repeat(40 * 1024) + "final");
  });

  it("publishes complete child artifacts with metadata received during their final flush", async () => {
    const mapper = new CodexEventMapper("thread-1", "native-main");
    await mapper.mapNotification({ method: "item/started", params: { threadId: "native-main", item: {
      id: "spawn", type: "collabAgentToolCall", tool: "spawnAgent", receiverThreadIds: ["native-child"],
    } } });
    await mapper.mapNotification({ method: "turn/started", params: {
      threadId: "native-child", turn: { id: "child-turn" },
    } });
    const output = "A".repeat(100 * 1024);
    for (const delta of [output, "tail"]) {
      await mapper.mapNotification({ method: "item/agentMessage/delta", params: {
        threadId: "native-child", turnId: "child-turn", itemId: "answer", delta,
      } });
    }

    let release!: () => void;
    let enter!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const entered = new Promise<void>((resolve) => { enter = resolve; });
    const { appendFile } = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    const write = vi.mocked(NodeFSPromises.appendFile).mockImplementation(async (...args) => {
      enter();
      await barrier;
      return appendFile(...args);
    });
    const completion = mapper.mapNotification({ method: "turn/completed", params: {
      threadId: "native-child", turn: { id: "child-turn", status: "completed" },
    } });
    let events: Awaited<ReturnType<CodexEventMapper["mapNotification"]>>;
    try {
      const boundary = await Promise.race([entered.then(() => "writing"), completion.then(() => "published")]);
      expect(boundary).toBe("writing");
      mapper.applyChildThreadMetadata("native-child", { identity: "Updated child" });
    } finally {
      release();
      try { events = await completion; }
      finally { write.mockImplementation(appendFile); }
    }
    const result = events.find(({ event }) => event.type === "toolResult" && event.toolCallId === "spawn");
    if (!result || result.event.type !== "toolResult") throw new Error("Expected child artifact result");
    expect(result.extension?.collaboration?.agentName).toBe("Updated child");
    expect(result.event.outputTotalBytes).toBe(100 * 1024 + 4);
    expect(await NodeFSPromises.readFile(result.event.outputArtifactPath!, "utf8")).toBe(output + "tail");
  });

  it.each(["create", "append", "reset"])("rejects %s when the artifact destination is a directory", async (operation) => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "blocked", { forceArtifact: true });
    const artifactPath = resolveToolOutputArtifactPath("thread-1", "blocked");
    if (operation !== "create") await buffer.append("queued");
    await NodeFSPromises.rm(artifactPath, { force: true });
    await NodeFSPromises.mkdir(artifactPath, { recursive: true });

    const writing = operation === "reset"
      ? buffer.replaceWith("replacement")
      : buffer.append("x".repeat(100 * 1024));
    await expect(writing).rejects.toMatchObject({ code: "EISDIR" });
    expect(await NodeFSPromises.readdir(artifactPath)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("keeps artifact files and directories private", async () => {
    const result = await boundToolOutput({
      threadId: "thread-1", toolCallId: "permissions", output: "x".repeat(100 * 1024),
    });
    const file = await NodeFSPromises.stat(result.outputArtifactPath!);
    const directory = await NodeFSPromises.stat(NodePath.dirname(result.outputArtifactPath!));

    expect(file.mode & 0o777).toBe(0o600);
    expect(directory.mode & 0o777).toBe(0o700);
  });

  it("rejects finalization when a temporary artifact cannot be removed", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "blocked-removal", { forceArtifact: true });
    await buffer.append("small");
    const artifactPath = resolveToolOutputArtifactPath("thread-1", "blocked-removal");
    await NodeFSPromises.rm(artifactPath);
    await NodeFSPromises.mkdir(artifactPath);

    await expect(buffer.finalize()).rejects.toMatchObject({ code: "ERR_FS_EISDIR" });
    expect(await NodeFSPromises.readdir(artifactPath)).toEqual([]);
  });

  it("keeps head and tail preview while spooling the full output", async () => {
    const fullOutput =
      "A".repeat(200 * 1024)
      + "M".repeat(16 * 1024)
      + "Z".repeat(80 * 1024);
    const result = await boundToolOutput({
      threadId: "thread-1",
      toolCallId: "tool-1",
      output: fullOutput,
    });

    expect(result.outputTruncated).toBe(true);
    expect(result.outputTotalBytes).toBe(Buffer.byteLength(fullOutput, "utf8"));
    expect(Buffer.byteLength(JSON.stringify(result.output), "utf8") - 2).toBe(TOOL_OUTPUT_PREVIEW_BYTES);
    expect(result.output.startsWith("A".repeat(1024))).toBe(true);
    expect(result.output.endsWith("Z".repeat(1024))).toBe(true);
    expect(NodeFS.readFileSync(result.outputArtifactPath!, "utf8")).toBe(fullOutput);
  });

  it("preserves split surrogate pairs across artifact flushes", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "split-surrogates", {
      forceArtifact: true,
    });
    const prefix = "x".repeat(64 * 1024 - 3);
    const input = `${prefix}😀`.repeat(3);

    for (let index = 0; index < 3; index++) {
      await buffer.append(`${prefix}\uD83D`);
      await buffer.append("\uDE00");
    }
    const result = await buffer.finalize();

    expect(result.outputTruncated).toBe(true);
    expect(NodeFS.readFileSync(result.outputArtifactPath!, "utf8") === input).toBe(true);
    expect(result.outputTotalBytes).toBe(Buffer.byteLength(input));
  });

  it("counts split pairs as four wire bytes at the preview limit", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "split-wire-limit");
    const prefix = "x".repeat(TOOL_OUTPUT_PREVIEW_BYTES - 4);
    await buffer.append(prefix + "\ud83d");
    await buffer.append("");
    await buffer.append("\ude00");

    expect(await buffer.finalize()).toEqual({
      output: prefix + "😀",
      outputTruncated: false,
      outputTotalBytes: TOOL_OUTPUT_PREVIEW_BYTES,
    });
  });

  it("finalizes a lone high surrogate before considering fallback", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "lone-surrogate");
    await buffer.append("\ud83d");

    expect(await buffer.finalize("fallback")).toEqual({
      output: "\ud83d",
      outputTruncated: false,
      outputTotalBytes: 3,
    });
  });

  it("saves a lone high surrogate at the end of a fallback", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "fallback-surrogate");

    expect(await buffer.finalize("\ud83d")).toEqual({
      output: "\ud83d",
      outputTruncated: false,
      outputTotalBytes: 3,
    });
  });

  it("discards a pending high surrogate when replacing output", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "replace-surrogate");
    await buffer.append("old\ud83d");
    await buffer.replaceWith("new😀");

    expect(await buffer.finalize()).toEqual({
      output: "new😀",
      outputTruncated: false,
      outputTotalBytes: 7,
    });
  });

  it("bounds JSON escapes while preserving raw full-output bytes", async () => {
    const output = "\u0001".repeat(100_000);
    const result = await boundToolOutput({ threadId: "thread-1", toolCallId: "controls", output });

    expect(result.outputTruncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result.output)) - 2).toBeLessThanOrEqual(TOOL_OUTPUT_PREVIEW_BYTES);
    expect(result.outputTotalBytes).toBe(100_000);
    expect(NodeFS.readFileSync(result.outputArtifactPath!, "utf8")).toBe(output);
  });

  it("keeps an escaped character that exceeds the remaining head capacity", async () => {
    const output = "a".repeat(TOOL_OUTPUT_HEAD_BYTES - 1) + "\n" + "b".repeat(TOOL_OUTPUT_TAIL_BYTES - 1);
    const result = await boundToolOutput({ threadId: "thread-1", toolCallId: "head-boundary", output });

    expect(result.output === output).toBe(true);
    expect(result.outputTruncated).toBe(false);
  });

  it("seeds the artifact losslessly after an escaped head boundary", async () => {
    const head = "a".repeat(TOOL_OUTPUT_HEAD_BYTES - 1);
    const tail = "\n" + "b".repeat(TOOL_OUTPUT_TAIL_BYTES - 1);
    const buffer = new BoundedToolOutputBuffer("thread-1", "stream-boundary");
    await buffer.append(head);
    await buffer.append(tail);
    await buffer.append("c");
    const result = await buffer.finalize();

    expect(result.outputTruncated).toBe(true);
    expect(NodeFS.readFileSync(result.outputArtifactPath!, "utf8") === head + tail + "c").toBe(true);
  });

  it("retains a lone surrogate at the tail boundary without splitting an emoji", async () => {
    const head = "a".repeat(TOOL_OUTPUT_HEAD_BYTES - 1);
    const tail = "\ud800😀" + "b".repeat(TOOL_OUTPUT_TAIL_BYTES - 9);
    const result = await boundToolOutput({
      threadId: "thread-1",
      toolCallId: "surrogate-boundary",
      output: head + "\n" + tail,
    });

    expect(toolOutputWireBytes(result.output)).toBeLessThanOrEqual(TOOL_OUTPUT_PREVIEW_BYTES);
    expect(result.output === head + tail).toBe(true);
    expect(result.output.replace("\ud800", "").isWellFormed()).toBe(true);
  });

  it("preserves deterministic mixed outputs around the wire budget", async () => {
    let seed = 2468;
    const characters = ["a", "é", "中", "\n", '"', "\\", "\u0001", "\b", "\f", "\r", "\t", "😀"];
    const fragment = Array.from({ length: 128 }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return characters[seed % characters.length];
    }).join("");
    const fragmentBytes = Buffer.byteLength(JSON.stringify(fragment), "utf8") - 2;

    for (const size of [64, TOOL_OUTPUT_HEAD_BYTES, TOOL_OUTPUT_PREVIEW_BYTES - 1, TOOL_OUTPUT_PREVIEW_BYTES, TOOL_OUTPUT_PREVIEW_BYTES + 1, TOOL_OUTPUT_PREVIEW_BYTES + 7]) {
      const head = size > TOOL_OUTPUT_HEAD_BYTES ? "a".repeat(TOOL_OUTPUT_HEAD_BYTES - 1) + "\n" : "";
      const remaining = size - (Buffer.byteLength(JSON.stringify(head), "utf8") - 2);
      const repeats = Math.floor(remaining / fragmentBytes);
      const output = head + fragment.repeat(repeats) + "b".repeat(remaining - repeats * fragmentBytes);
      const result = await boundToolOutput({ threadId: "thread-1", toolCallId: `generated-${size}`, output });

      expect(result.outputTruncated).toBe(size > TOOL_OUTPUT_PREVIEW_BYTES);
      if (!result.outputTruncated) {
        expect(result.output === output).toBe(true);
      } else {
        expect(NodeFS.readFileSync(result.outputArtifactPath!, "utf8") === output).toBe(true);
        expect(toolOutputWireBytes(result.output)).toBeLessThanOrEqual(TOOL_OUTPUT_PREVIEW_BYTES);
      }
    }
  });

  it("sanitizes artifact path segments", () => {
    const path = resolveToolOutputArtifactPath("../thread", "../tool");
    const dotPath = resolveToolOutputArtifactPath("..", ".");

    expect(path).toContain(NodePath.join("artifacts", "tool-output"));
    expect(path).not.toContain("..");
    expect(dotPath).toContain(NodePath.join("artifacts", "tool-output"));
    expect(NodePath.basename(NodePath.dirname(dotPath))).toMatch(/^thread-[a-f0-9]{24}$/);
    expect(NodePath.basename(dotPath)).toMatch(/^tool-[a-f0-9]{24}\.txt$/);
  });

  it("drops forced artifacts for small untruncated output", async () => {
    const result = await boundToolOutput({
      threadId: "thread-1",
      toolCallId: "tool-1",
      output: "small",
      forceArtifact: true,
    });

    expect(result).toEqual({
      output: "small",
      outputTruncated: false,
      outputTotalBytes: 5,
    });
  });

  it("retains only the tail when a single chunk exceeds the tail budget", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "tool-1");
    const fullOutput =
      "A".repeat(200 * 1024)
      + "M".repeat(16 * 1024)
      + "Z".repeat(80 * 1024);

    await buffer.append(fullOutput);
    const result = await buffer.finalize();

    expect(result.outputTruncated).toBe(true);
    expect(result.output.endsWith("Z".repeat(TOOL_OUTPUT_TAIL_BYTES))).toBe(true);
    expect(result.output.includes("M".repeat(1024))).toBe(false);
  });

  it("recreates the artifact directory before flushing queued chunks", async () => {
    const buffer = new BoundedToolOutputBuffer("thread-1", "tool-1", {
      forceArtifact: true,
    });
    const artifactPath = resolveToolOutputArtifactPath("thread-1", "tool-1");
    const largeOutput = "x".repeat(300 * 1024);

    await buffer.append("small");
    NodeFS.rmSync(NodePath.dirname(artifactPath), { recursive: true, force: true });
    await buffer.append(largeOutput);
    const result = await buffer.finalize();

    expect(NodeFS.readFileSync(result.outputArtifactPath!, "utf8")).toBe(`small${largeOutput}`);
  });

  it("prunes stale artifacts and keeps fresh artifacts", async () => {
    const stale = await boundToolOutput({
      threadId: "thread-1",
      toolCallId: "old",
      output: "x".repeat(300 * 1024),
    });
    const fresh = await boundToolOutput({
      threadId: "thread-1",
      toolCallId: "new",
      output: "y".repeat(300 * 1024),
    });
    const oldTime = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000);
    NodeFS.utimesSync(stale.outputArtifactPath!, oldTime, oldTime);

    const removed = pruneStaleToolOutputArtifacts();

    expect(removed).toBe(1);
    expect(NodeFS.existsSync(stale.outputArtifactPath!)).toBe(false);
    expect(NodeFS.existsSync(fresh.outputArtifactPath!)).toBe(true);
    expect(NodeFS.statSync(fresh.outputArtifactPath!).isFile()).toBe(true);
  });
});
