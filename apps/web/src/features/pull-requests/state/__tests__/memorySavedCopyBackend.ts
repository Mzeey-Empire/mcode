import type { PullRequestSavedCopy } from "@mcode/contracts/pull-request-saved-copy";
import type { SavedCopyBackend, SavedCopyCatalogEntry } from "../pullRequestSavedCopies";

/** An in-memory stand-in for the browser's IndexedDB database, with the hooks the tests need to make storage misbehave. */
export interface MemorySavedCopyBackend extends SavedCopyBackend {
  /** What is stored, by key. A test may put a malformed value here to stand in for a record from another version. */
  records: Map<string, unknown>;
  /** The next this-many writes fail the way a full browser does. */
  failNextPuts: (count: number) => void;
  /** Hold the next read until the returned function is called, so a test can decide what lands first. */
  holdNextGet: () => () => void;
}

function quotaError(): Error {
  const error = new Error("The quota has been exceeded.");
  error.name = "QuotaExceededError";
  return error;
}

function catalogEntry(key: string, value: unknown): SavedCopyCatalogEntry | null {
  if (typeof value !== "object" || value === null) return null;
  const { lastAccessedAt, bytes } = value as Record<string, unknown>;
  return typeof lastAccessedAt === "number" && typeof bytes === "number" ? { key, lastAccessedAt, bytes } : null;
}

/** Create an empty in-memory backend. */
export function createMemorySavedCopyBackend(): MemorySavedCopyBackend {
  const records = new Map<string, unknown>();
  let putFailures = 0;
  let release: (() => void) | null = null;
  let gate: Promise<void> | null = null;
  return {
    records,
    failNextPuts: (count) => {
      putFailures = count;
    },
    holdNextGet: () => {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      return () => release?.();
    },
    catalog: async () =>
      [...records].flatMap(([key, value]) => {
        const entry = catalogEntry(key, value);
        return entry ? [entry] : [];
      }),
    get: async (key) => {
      const pending = gate;
      gate = null;
      if (pending) await pending;
      const value = records.get(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    put: async (record: PullRequestSavedCopy) => {
      if (putFailures > 0) {
        putFailures -= 1;
        throw quotaError();
      }
      records.set(record.key, structuredClone(record));
    },
    delete: async (keys) => {
      for (const key of keys) records.delete(key);
    },
  };
}
