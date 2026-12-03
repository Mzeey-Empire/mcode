import {
  PullRequestSavedCopySchema,
  type PullRequestSavedCopy,
} from "@mcode/contracts/pull-request-saved-copy";

/** Most pull requests kept in the browser; the least recently visited go first. */
export const SAVED_COPY_MAX_PULL_REQUESTS = 20;

/** Most serialized UTF-8 bytes kept across every saved copy. */
export const SAVED_COPY_MAX_BYTES = 40 * 1024 * 1024;

const DATABASE_NAME = "mcode-pr-detail";
const DATABASE_VERSION = 1;
const STORE_NAME = "copies";
/** Index over [lastAccessedAt, bytes], so the catalog is read without loading a single saved page. */
const CATALOG_INDEX = "catalog";
/** The serialized size is measured with `bytes` at 0, so leave room for its real digits. */
const BYTES_FIELD_MARGIN = 16;

/** Who a saved copy belongs to. A copy is only ever shown to the viewer, on the host and server it came from. */
export interface SavedCopyKeyParts {
  /** Names the Mcode server, so two servers reached from one browser origin never share copies. */
  serverOrigin: string;
  /** The GitHub host the viewer signed in to; the pull request identity has none. */
  host: string;
  viewerNodeId: string;
  repositoryNodeId: string;
  number: number;
}

/** What the catalog knows of one saved copy without reading it. */
export interface SavedCopyCatalogEntry {
  key: string;
  lastAccessedAt: number;
  bytes: number;
}

/**
 * The storage the saved copies live in. Everything above it is storage-agnostic, so tests use an in-memory
 * implementation and the browser uses IndexedDB.
 */
export interface SavedCopyBackend {
  /** Every saved copy's key, last visit and size, without the copies themselves. */
  catalog(): Promise<SavedCopyCatalogEntry[]>;
  /** The stored value for a key, unvalidated, or undefined when there is none. */
  get(key: string): Promise<unknown>;
  /** Rejects with an error named `QuotaExceededError` when the browser has no room. */
  put(record: PullRequestSavedCopy): Promise<void>;
  delete(keys: readonly string[]): Promise<void>;
}

/** The record key for one pull request as one viewer saw it. */
export function savedCopyKey(parts: SavedCopyKeyParts): string {
  return JSON.stringify([parts.serverOrigin, parts.host, parts.viewerNodeId, parts.repositoryNodeId, parts.number]);
}

function parseSavedCopyKey(key: string): SavedCopyKeyParts | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 5) return null;
    const [serverOrigin, host, viewerNodeId, repositoryNodeId, number] = parsed as unknown[];
    if (
      typeof serverOrigin !== "string" ||
      typeof host !== "string" ||
      typeof viewerNodeId !== "string" ||
      typeof repositoryNodeId !== "string" ||
      typeof number !== "number"
    ) {
      return null;
    }
    return { serverOrigin, host, viewerNodeId, repositoryNodeId, number };
  } catch {
    return null;
  }
}

function serializedBytes(copy: PullRequestSavedCopy): number {
  return new TextEncoder().encode(JSON.stringify(copy)).byteLength;
}

function isQuotaError(error: unknown): boolean {
  return error instanceof Error && error.name === "QuotaExceededError";
}

/** The saved-copy operations the pull request stores use. */
export interface SavedCopyStore {
  /** The validated copy for a key, or null. A malformed record is deleted so it is not read again. */
  load(key: string): Promise<PullRequestSavedCopy | null>;
  /**
   * Write one copy, evicting the least recently visited to stay inside the count and byte limits. A copy that is
   * too large on its own is skipped, and a full browser store evicts once more and retries once before giving up.
   */
  save(copy: Omit<PullRequestSavedCopy, "bytes">): Promise<void>;
  remove(key: string): Promise<void>;
  /** Delete every copy on this server and host that belongs to a viewer other than the one given. */
  retainOnlyViewer(server: { serverOrigin: string; host: string; viewerNodeId: string }): Promise<void>;
}

/** Create the saved-copy operations over a backend. Operations run one at a time, in the order they were asked. */
export function createSavedCopyStore(backend: SavedCopyBackend): SavedCopyStore {
  let queue: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task);
    // A failed task rejects its own caller only; the next task still runs.
    queue = run.catch(() => undefined);
    return run;
  };

  // Deletes the least recently visited copies until the incoming one fits the count and byte limits.
  async function evictFor(incomingKey: string, incomingBytes: number): Promise<void> {
    const others = (await backend.catalog())
      .filter((entry) => entry.key !== incomingKey)
      .sort((left, right) => left.lastAccessedAt - right.lastAccessedAt);
    let count = others.length + 1;
    let bytes = others.reduce((total, entry) => total + entry.bytes, 0) + incomingBytes;
    const doomed: string[] = [];
    for (const entry of others) {
      if (count <= SAVED_COPY_MAX_PULL_REQUESTS && bytes <= SAVED_COPY_MAX_BYTES) break;
      doomed.push(entry.key);
      count -= 1;
      bytes -= entry.bytes;
    }
    if (doomed.length > 0) await backend.delete(doomed);
  }

  async function evictOldestOther(incomingKey: string): Promise<boolean> {
    const oldest = (await backend.catalog())
      .filter((entry) => entry.key !== incomingKey)
      .sort((left, right) => left.lastAccessedAt - right.lastAccessedAt)[0];
    if (!oldest) return false;
    await backend.delete([oldest.key]);
    return true;
  }

  async function write(copy: PullRequestSavedCopy): Promise<void> {
    await evictFor(copy.key, copy.bytes);
    try {
      await backend.put(copy);
    } catch (error) {
      if (!isQuotaError(error)) throw error;
      // The browser can be fuller than our own count says, since other pages share the quota.
      if (!(await evictOldestOther(copy.key))) return;
      try {
        await backend.put(copy);
      } catch (retryError) {
        if (!isQuotaError(retryError)) throw retryError;
      }
    }
  }

  return {
    load: (key) =>
      enqueue(async () => {
        const raw = await backend.get(key);
        if (raw === undefined) return null;
        const parsed = PullRequestSavedCopySchema().safeParse(raw);
        if (parsed.success && parsed.data.key === key) return parsed.data;
        await backend.delete([key]);
        return null;
      }),
    save: (copy) =>
      enqueue(async () => {
        const measured = serializedBytes({ ...copy, bytes: 0 });
        const bytes = measured + BYTES_FIELD_MARGIN;
        if (bytes > SAVED_COPY_MAX_BYTES) return;
        await write({ ...copy, bytes });
      }),
    remove: (key) => enqueue(() => backend.delete([key])),
    retainOnlyViewer: ({ serverOrigin, host, viewerNodeId }) =>
      enqueue(async () => {
        const foreign = (await backend.catalog())
          .filter((entry) => {
            const parts = parseSavedCopyKey(entry.key);
            return parts !== null && parts.serverOrigin === serverOrigin && parts.host === host && parts.viewerNodeId !== viewerNodeId;
          })
          .map((entry) => entry.key);
        if (foreign.length > 0) await backend.delete(foreign);
      }),
  };
}

function request<T>(source: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    source.onsuccess = () => resolve(source.result);
    source.onerror = () => reject(source.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error ?? new Error("IndexedDB transaction failed"));
    transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB transaction aborted"));
  });
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const opening = factory.open(DATABASE_NAME, DATABASE_VERSION);
    opening.onupgradeneeded = () => {
      const database = opening.result;
      // A shape change is a fresh start: saved pages are a cache, so an old shape is dropped, never migrated.
      if (database.objectStoreNames.contains(STORE_NAME)) database.deleteObjectStore(STORE_NAME);
      const store = database.createObjectStore(STORE_NAME, { keyPath: "key" });
      store.createIndex(CATALOG_INDEX, ["lastAccessedAt", "bytes"]);
    };
    opening.onsuccess = () => resolve(opening.result);
    opening.onerror = () => reject(opening.error ?? new Error("IndexedDB open failed"));
    opening.onblocked = () => reject(new Error("IndexedDB open blocked"));
  });
}

function catalogFromIndex(index: IDBIndex): Promise<SavedCopyCatalogEntry[]> {
  return new Promise((resolve, reject) => {
    const entries: SavedCopyCatalogEntry[] = [];
    const cursorRequest = index.openKeyCursor();
    cursorRequest.onsuccess = () => {
      const cursor = cursorRequest.result;
      if (!cursor) return resolve(entries);
      const [lastAccessedAt, bytes] = cursor.key as [number, number];
      entries.push({ key: String(cursor.primaryKey), lastAccessedAt, bytes });
      cursor.continue();
    };
    cursorRequest.onerror = () => reject(cursorRequest.error ?? new Error("IndexedDB cursor failed"));
  });
}

/** Build the backend over one open IndexedDB database. */
function indexedDbBackend(database: IDBDatabase): SavedCopyBackend {
  return {
    catalog: () =>
      catalogFromIndex(database.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).index(CATALOG_INDEX)),
    get: (key) => request(database.transaction(STORE_NAME, "readonly").objectStore(STORE_NAME).get(key)),
    put: async (record) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      transaction.objectStore(STORE_NAME).put(record);
      await transactionDone(transaction);
    },
    delete: async (keys) => {
      const transaction = database.transaction(STORE_NAME, "readwrite");
      for (const key of keys) transaction.objectStore(STORE_NAME).delete(key);
      await transactionDone(transaction);
    },
  };
}

/**
 * Open the browser's saved-copy database, or return null when the browser has none or refuses it (a private window,
 * a blocked profile). The pull request pages then load as they always did.
 */
export async function openIndexedDbSavedCopyBackend(
  factory: IDBFactory | undefined = typeof indexedDB === "undefined" ? undefined : indexedDB,
): Promise<SavedCopyBackend | null> {
  if (!factory) return null;
  try {
    return indexedDbBackend(await openDatabase(factory));
  } catch (error) {
    console.warn("Pull request saved copies are unavailable in this browser", error);
    return null;
  }
}

let configured: Promise<SavedCopyStore | null> | null = null;

/** The saved-copy store for this page, opened on first use; null when the browser has no usable storage. */
export function getSavedCopyStore(): Promise<SavedCopyStore | null> {
  configured ??= openIndexedDbSavedCopyBackend().then((backend) => (backend ? createSavedCopyStore(backend) : null));
  return configured;
}

/**
 * Replace the store for tests: pass a store, or null to turn saving off. `undefined` returns to the browser's own
 * IndexedDB on the next use.
 */
export function setSavedCopyStoreForTests(store: SavedCopyStore | null | undefined): void {
  configured = store === undefined ? null : Promise.resolve(store);
}
