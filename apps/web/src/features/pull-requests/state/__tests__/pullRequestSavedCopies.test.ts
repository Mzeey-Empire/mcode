import { describe, expect, it } from "vitest";
import {
  SAVED_COPY_MAX_BYTES,
  SAVED_COPY_MAX_PULL_REQUESTS,
  createSavedCopyStore,
  savedCopyKey,
} from "../pullRequestSavedCopies";
import { createMemorySavedCopyBackend } from "./memorySavedCopyBackend";
import { keyPartsFor, makeSavedCopy } from "./savedCopyFixtures";

const VISITED_AT = Date.parse("2026-07-11T11:00:00.000Z");

function copyFor(number: number, visitedAt = VISITED_AT + number) {
  return makeSavedCopy("viewer-a", { number, lastAccessedAt: visitedAt });
}

describe("saved pull request copies", () => {
  it("keeps the 20 most recently visited pull requests and drops the least recent when a 21st is saved", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    for (let number = 1; number <= SAVED_COPY_MAX_PULL_REQUESTS + 1; number += 1) {
      await store.save(copyFor(number));
    }

    expect(backend.records.size).toBe(SAVED_COPY_MAX_PULL_REQUESTS);
    expect(await store.load(savedCopyKey(keyPartsFor("viewer-a", 1)))).toBeNull();
    expect((await store.load(savedCopyKey(keyPartsFor("viewer-a", 2))))?.detail.identity.number).toBe(2);
    expect((await store.load(savedCopyKey(keyPartsFor("viewer-a", 21))))?.detail.identity.number).toBe(21);
  });

  it("evicts by last visit, not by the order copies were written", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    // Pull request 1 was written first but visited last, so it outlives the ones written after it.
    await store.save(copyFor(1, VISITED_AT + 1_000));
    for (let number = 2; number <= SAVED_COPY_MAX_PULL_REQUESTS + 1; number += 1) {
      await store.save(copyFor(number));
    }

    expect(await store.load(savedCopyKey(keyPartsFor("viewer-a", 1)))).not.toBeNull();
    expect(await store.load(savedCopyKey(keyPartsFor("viewer-a", 2)))).toBeNull();
  });

  it("ignores a record that does not match the saved shape, and deletes it so it is not read again", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    const key = savedCopyKey(keyPartsFor("viewer-a"));
    backend.records.set(key, { key, detail: "not a pull request", savedAt: "yesterday" });

    expect(await store.load(key)).toBeNull();
    expect(backend.records.has(key)).toBe(false);
  });

  it("ignores a record saved under another key than the one asked for", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    const asked = savedCopyKey(keyPartsFor("viewer-a"));
    const other = makeSavedCopy("viewer-b");
    backend.records.set(asked, { ...other, bytes: 10 });

    expect(await store.load(asked)).toBeNull();
    expect(backend.records.has(asked)).toBe(false);
  });

  it("skips a copy larger than the whole budget instead of failing or emptying the store", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    await store.save(copyFor(1));
    const oversized = makeSavedCopy("viewer-a", { number: 2 });
    oversized.detail = { ...oversized.detail, body: "x".repeat(SAVED_COPY_MAX_BYTES + 1) };

    await expect(store.save(oversized)).resolves.toBeUndefined();

    expect(backend.records.size).toBe(1);
    expect(await store.load(savedCopyKey(keyPartsFor("viewer-a", 1)))).not.toBeNull();
  });

  it("evicts the oldest copy and retries once when the browser reports a full store", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    await store.save(copyFor(1));
    await store.save(copyFor(2));
    backend.failNextPuts(1);

    await store.save(copyFor(3));

    expect([...backend.records.keys()].sort()).toEqual(
      [savedCopyKey(keyPartsFor("viewer-a", 2)), savedCopyKey(keyPartsFor("viewer-a", 3))].sort(),
    );
  });

  it("goes on without saving when the browser is still full after the retry", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    await store.save(copyFor(1));
    backend.failNextPuts(2);

    await expect(store.save(copyFor(2))).resolves.toBeUndefined();

    expect(await store.load(savedCopyKey(keyPartsFor("viewer-a", 2)))).toBeNull();
  });

  it("deletes only the other viewers' copies on the same server and host", async () => {
    const backend = createMemorySavedCopyBackend();
    const store = createSavedCopyStore(backend);
    await store.save(makeSavedCopy("viewer-a"));
    await store.save(makeSavedCopy("viewer-b"));
    const otherHost = makeSavedCopy("viewer-b", {
      key: savedCopyKey({ ...keyPartsFor("viewer-b"), host: "ghe.example.com" }),
    });
    await store.save(otherHost);

    await store.retainOnlyViewer({ serverOrigin: "local", host: "github.com", viewerNodeId: "viewer-a" });

    expect(await store.load(savedCopyKey(keyPartsFor("viewer-a")))).not.toBeNull();
    expect(await store.load(savedCopyKey(keyPartsFor("viewer-b")))).toBeNull();
    expect(await store.load(otherHost.key)).not.toBeNull();
  });
});
