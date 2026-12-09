import { Database } from "bun:sqlite";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AgentEventSchema } from "@mcode/contracts/events/agent-event";
import { captureReplay } from "../capture.js";
import { obfuscateReplay } from "../obfuscate.js";
import { scanReplay } from "../scan.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) NodeFS.rmSync(directory, { recursive: true, force: true });
});

function snapshot() {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "replay-capture-"));
  directories.push(directory);
  const path = NodePath.join(directory, "source.sqlite");
  const db = new Database(path);
  db.exec("CREATE TABLE threads (id TEXT, parent_thread_id TEXT, delegation_coordinator_thread_id TEXT, status TEXT); CREATE TABLE canonical_agent_events (thread_id TEXT, envelope_json TEXT)");
  for (const row of [["root", null, "grandchild"], ["child", "root", null], ["delegated", null, "root"], ["grandchild", "child", "root"], ["unrelated", null, null]]) {
    db.query("INSERT INTO threads VALUES (?, ?, ?, 'interrupted')").run(...row);
  }
  for (const [index, threadId] of ["root", "child", "delegated", "grandchild"].entries()) {
    const envelope = {
      eventId: `event-${index}`, routing: { threadId, itemId: `item-${index}`, executionId: `00000000-0000-4000-8000-00000000000${index}` },
      sourceProviderId: "codex", sourceIdentities: [], acceptedSequence: 1, durableRevision: 1,
      serverTimestamps: { acceptedAt: "2025-01-01T00:00:00.000Z" },
      payload: { type: "item.content-appended", offset: 12, text: "# Private 😀\nmail@example.org C:/private/source TOKEN=secret", updatedAt: "2025-01-01T00:00:00.000Z" },
    };
    db.query("INSERT INTO canonical_agent_events VALUES (?, ?)").run(threadId, JSON.stringify(envelope));
  }
  db.close();
  return path;
}

describe("recorded replay capture", () => {
  it("rejects a nonexistent source without creating a database", () => {
    const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "replay-capture-"));
    directories.push(directory);
    const path = NodePath.join(directory, "missing.sqlite");

    expect(() => captureReplay(path, "root")).toThrow();
    expect(NodeFS.existsSync(path)).toBe(false);
  });

  it("captures both descendant relations once despite cycles, with stable tied order and a read-only source", () => {
    const path = snapshot();
    const before = Bun.file(path).size;
    const capture = captureReplay(path, "root");
    expect(capture.threads.map((thread) => thread.id)).toEqual(["root", "child", "delegated", "grandchild"]);
    expect(capture.threads.map((thread) => thread.savedStatus)).toEqual(["interrupted", "interrupted", "interrupted", "interrupted"]);
    expect(capture.events.map((event) => [event.atMs, event.order, event.envelope.routing.threadId])).toEqual([
      [0, 0, "root"], [0, 1, "child"], [0, 2, "delegated"], [0, 3, "grandchild"],
    ]);
    expect(Bun.file(path).size).toBe(before);
    expect(captureReplay(path, "root")).toEqual(capture);
  });

  it("obfuscates deterministically while retaining linked identities, UTF-16 lengths, markdown and offsets", () => {
    const capture = captureReplay(snapshot(), "root");
    const first = obfuscateReplay(capture, "synthetic", "test-key");
    expect(JSON.stringify(obfuscateReplay(capture, "synthetic", "test-key"))).toBe(JSON.stringify(first));
    expect(first.threads[1]?.parentThreadId).toBe(first.rootThreadId);
    expect(first.events[0]?.envelope.routing.threadId).toBe(first.rootThreadId);
    expect(first.events[0]?.envelope.serverTimestamps.acceptedAt).toBe("2000-01-01T00:00:00.000Z");
    const payload = first.events[0]!.envelope.payload;
    expect(payload.type).toBe("item.content-appended");
    if (payload.type !== "item.content-appended") throw new Error("Unexpected synthetic payload");
    expect(payload.offset).toBe(12);
    expect(payload.text.length).toBe(60);
    expect(payload.text.startsWith("# ")).toBe(true);
    expect(payload.text.split("\n").map((line) => line.length)).toEqual([12, 47]);
    expect(JSON.stringify(first)).not.toMatch(/Private|example|private|TOKEN|secret/);
    expect(() => scanReplay(first)).not.toThrow();
  });

  it("rejects unknown opaque payload fields and kinds without echoing private values", () => {
    const capture = captureReplay(snapshot(), "root");
    const envelope = capture.events[0]!.envelope;
    envelope.payload = { type: "publication.recorded", publicationId: "1", event: { type: "toolUse", threadId: "root", toolCallId: "call", toolName: "shell", toolInput: { surprise: "do-not-echo" } } };
    expect(() => obfuscateReplay(capture, "synthetic", "test-key")).toThrow(/toolInput/);
    try { obfuscateReplay(capture, "synthetic", "test-key"); } catch (error) { expect(String(error)).not.toContain("do-not-echo"); }
    envelope.payload.event.type = "private-unknown-kind";
    expect(() => obfuscateReplay(capture, "synthetic", "test-key")).toThrow(/event.type/);
  });

  it("preserves assistant text identity contracts and links across publications and routing", () => {
    const capture = captureReplay(snapshot(), "root");
    const textItemId = `assistant-text:${"a".repeat(64)}`;
    capture.events[0]!.envelope.routing.itemId = textItemId;
    capture.events[0]!.envelope.payload = {
      type: "publication.recorded", publicationId: "1", event: {
        type: "assistantMessageBoundary", threadId: "root", textItemId, isFinalResponse: true,
      },
    };
    capture.events[1]!.envelope.payload = {
      type: "publication.recorded", publicationId: "2", event: {
        type: "assistantMessageBoundary", threadId: "root", textItemId, isFinalResponse: false,
      },
    };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const publications = output.events.flatMap(({ envelope }) => envelope.payload.type === "publication.recorded"
      ? [AgentEventSchema().parse(envelope.payload.event)] : []);
    expect(publications.map((event) => event.type)).toEqual(["assistantMessageBoundary", "assistantMessageBoundary"]);
    const boundary = publications[0];
    const earlierBoundary = publications[1];
    if (boundary?.type !== "assistantMessageBoundary" || earlierBoundary?.type !== "assistantMessageBoundary") {
      throw new Error("Unexpected synthetic publication");
    }
    expect(boundary.textItemId).toMatch(/^assistant-text:[a-f0-9]{64}$/);
    expect(boundary.textItemId).not.toBe(textItemId);
    expect(earlierBoundary.textItemId).toBe(boundary.textItemId);
    expect(output.events[0]?.envelope.routing.itemId).toBe(boundary.textItemId);
  });

  it("reports only the canonical field path when schema validation rejects an unknown field", () => {
    const capture = captureReplay(snapshot(), "root");
    const malformed = { ...capture, events: capture.events.map((event) => ({ ...event,
      envelope: { ...event.envelope, payload: { ...event.envelope.payload, unclassified: "do-not-echo" } },
    })) };
    expect(() => obfuscateReplay(malformed, "synthetic", "test-key")).toThrow(/envelope.payload/);
    try { obfuscateReplay(malformed, "synthetic", "test-key"); } catch (error) { expect(String(error)).not.toContain("do-not-echo"); }
  });

  it.each(["constructor", "toString", "hasOwnProperty"])("rejects an inherited publication kind (%s)", (kind) => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = {
      type: "publication.recorded", publicationId: "1", event: { type: kind, threadId: "root" },
    };

    expect(() => obfuscateReplay(capture, "synthetic", "test-key"))
      .toThrow(/^Unclassified replay field: envelope\.payload\.event\.type$/);
  });

  it.each(["constructor", "toString", "hasOwnProperty"])("rejects an inherited payload projection (%s)", (projection) => {
    const capture = captureReplay(snapshot(), "root");
    const envelope = capture.events[0]!.envelope;
    envelope.payload = {
      type: "item.recorded", item: { id: "item", threadId: "root", turnId: "turn", kind: "message", providerIdentities: [],
        createdAt: envelope.serverTimestamps.acceptedAt, updatedAt: envelope.serverTimestamps.acceptedAt, payload: { projection } },
    };

    expect(() => obfuscateReplay(capture, "synthetic", "test-key"))
      .toThrow(/^Unclassified replay field: envelope\.payload\.item\.payload\.projection$/);
  });

  it.each(["constructor", "toString", "hasOwnProperty"])("rejects an inherited field policy without echoing its value (%s)", (field) => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = {
      type: "publication.recorded", publicationId: "1", event: { type: "turnStarted", threadId: "root", [field]: "do-not-echo" },
    };

    expect(() => obfuscateReplay(capture, "synthetic", "test-key"))
      .toThrow(/^Unclassified replay field: envelope\.payload\.event\.<unknown-field>$/);
  });

  it("keeps a split surrogate append coherent with a later complete item replacement", () => {
    const capture = captureReplay(snapshot(), "root");
    const first = capture.events[0]!.envelope;
    const item = { id: first.routing.itemId!, threadId: first.routing.threadId, turnId: "turn", kind: "message", providerIdentities: [],
      createdAt: first.serverTimestamps.acceptedAt, updatedAt: first.serverTimestamps.acceptedAt,
      payload: { projection: "assistantText", content: "Hi \ud83d", isStreaming: true } };
    first.payload = { type: "item.recorded", item: { ...item, kind: "message" } };
    const second = capture.events[1]!.envelope;
    second.payload = { type: "item.content-appended", offset: 4, text: "\ude00 there", updatedAt: first.serverTimestamps.acceptedAt };
    second.routing.itemId = item.id;
    capture.events[2]!.envelope.payload = { type: "item.recorded", item: { ...item, kind: "message", payload: { ...item.payload, content: "Hi 😀 there" } } };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    const base = output.events[0]!.envelope.payload;
    const append = output.events[1]!.envelope.payload;
    const final = output.events[2]!.envelope.payload;
    if (base.type !== "item.recorded" || append.type !== "item.content-appended" || final.type !== "item.recorded") throw new Error("Unexpected synthetic event");
    expect(base.item.payload.content).toBe("xx x");
    expect(append.offset).toBe(4);
    expect(append.text).toBe("x xxxxx");
    expect(final.item.payload.content).toBe("xx xx xxxxx");
    expect(output.events[1]!.envelope.routing.itemId).toBe(base.item.id);
  });

  it("retains safe executable names while replacing every command argument with a keyed digest", () => {
    const capture = captureReplay(snapshot(), "root");
    capture.events[0]!.envelope.payload = { type: "publication.recorded", publicationId: "1", event: { type: "toolUse", threadId: "root", toolCallId: "call", toolName: "command_execution", toolInput: { command: "git show private-token" } } };
    const output = obfuscateReplay(capture, "synthetic", "test-key");
    expect(JSON.stringify(output)).toMatch(/git args-[a-f0-9]{24}/);
    expect(JSON.stringify(output)).not.toContain("private-token");
    const differentKey = obfuscateReplay(capture, "synthetic", "different-key");
    const command = JSON.stringify(output).match(/git args-[a-f0-9]{24}/)?.[0];
    const differentCommand = JSON.stringify(differentKey).match(/git args-[a-f0-9]{24}/)?.[0];
    expect(differentCommand).toMatch(/^git args-[a-f0-9]{24}$/);
    expect(differentCommand).not.toBe(command);
  });

  it.each(["sk-proj-abcdefghijklmnopqrstuvwxyz", "person@example.org", "C:/Users/private", "/home/private/file", "TOKEN=private", "https://private.example"]) ("rejects unsafe output without echoing its contents (%#)", (content) => {
    expect(() => scanReplay({ content })).toThrow("Unsafe replay output");
    try { scanReplay({ content }); } catch (error) { expect(String(error)).not.toContain(content); }
  });
});
