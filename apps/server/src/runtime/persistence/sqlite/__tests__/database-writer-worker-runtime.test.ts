import "reflect-metadata";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ApplicationDatabaseWriter, DatabaseWriteOutcomeUnknown } from "../application-database-writer.js";
import type { ApplicationDatabaseWriterRequest, ApplicationDatabaseWriterResponse } from "../application-database-writer-protocol.js";
import { openMigratedTestDatabase } from "../testing/migrated-test-database.js";
import { workspaceWriteOperations } from "../../../../features/projects/persistence/workspace-write-operations.js";

const workerUrl = new URL("../../../../features/agents/canonical/canonical-agent-writer.worker.ts", import.meta.url);

describe("database writer worker runtime ownership", () => {
  let directory: string;
  let dbPath: string;
  let owner: ApplicationDatabaseWriter | undefined;
  const workers = new Set<Worker>();

  beforeEach(() => {
    directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mcode-worker-runtime-"));
    dbPath = NodePath.join(directory, "app.sqlite");
    openMigratedTestDatabase(dbPath).close(true);
  });

  async function terminate(worker: Worker): Promise<void> {
    const closed = new Promise<void>((resolve) => worker.addEventListener("close", () => resolve(), { once: true }));
    worker.terminate();
    await closed;
    workers.delete(worker);
  }

  afterEach(async () => {
    await owner?.close();
    owner = undefined;
    for (const worker of workers) await terminate(worker);
    NodeFS.rmSync(directory, { recursive: true, force: true });
  });

  async function instrumentedWorker(fault: "none" | "open" | "handler"): Promise<{ worker: Worker; releases: number[] }> {
    const script = NodePath.join(directory, "instrumented.worker.ts");
    // Instrument the SQLite boundary in the real worker, including its process-exit fallback.
    NodeFS.writeFileSync(script, `
      import { Database } from "bun:sqlite";
      const close = Database.prototype.close;
      let releases = 0;
      Database.prototype.close = function(...args) {
        const result = close.apply(this, args);
        globalThis.postMessage({ kind: "test-database-closed", count: ++releases });
        return result;
      };
      const run = Database.prototype.run;
      Database.prototype.run = function(...args) {
        if (${JSON.stringify(fault)} === "open") throw new Error("Connection policy failed");
        return run.apply(this, args);
      };
      let ordinary = false;
      globalThis.addEventListener("message", (event) => { ordinary = event.data.kind === "ordinary-write"; });
      const transaction = Database.prototype.transaction;
      Database.prototype.transaction = function(body) {
        return transaction.call(this, (...args) => {
          if (ordinary && ${JSON.stringify(fault)} === "handler") {
            throw Object.assign(new Error("Storage refused"), { code: "SQLITE_BUSY", retryAfterSeconds: 7 });
          }
          return body(...args);
        });
      };
      await import(${JSON.stringify(workerUrl.href)});
      globalThis.postMessage({ kind: "test-ready" });
    `);
    const worker = new Worker(script, { type: "module" });
    workers.add(worker);
    const releases: number[] = [];
    worker.addEventListener("message", (event: MessageEvent<ApplicationDatabaseWriterResponse | { kind: "test-database-closed"; count: number }>) => {
      if (event.data.kind === "test-database-closed") releases.push(event.data.count);
    });
    await new Promise<void>((resolve, reject) => {
      worker.addEventListener("message", (event: MessageEvent<{ kind: string }>) => {
        if (event.data.kind === "test-ready") resolve();
      });
      worker.addEventListener("error", (event) => reject(new Error(event.message)), { once: true });
    });
    return { worker, releases };
  }

  function send(worker: Worker, request: ApplicationDatabaseWriterRequest): Promise<ApplicationDatabaseWriterResponse> {
    return new Promise((resolve) => {
      const receive = (event: MessageEvent<ApplicationDatabaseWriterResponse>) => {
        if (event.data.requestId !== request.requestId || event.data.kind === "thread-activity") return;
        worker.removeEventListener("message", receive);
        resolve(event.data);
      };
      worker.addEventListener("message", receive);
      worker.postMessage(request);
    });
  }

  it.each(["none", "open"] as const)("releases the connection exactly once after %s setup and repeated close", async (fault) => {
    const { worker, releases } = await instrumentedWorker(fault);
    const opened = await send(worker, { kind: "open", requestId: "open", operationId: "open", executionId: "init", dbPath });
    expect(opened.kind).toBe(fault === "open" ? "failed" : "opened");
    if (fault === "open") expect(releases).toEqual([1]);
    for (const requestId of ["close-1", "close-2"]) {
      expect(await send(worker, { kind: "close", requestId, operationId: requestId, executionId: "init" }))
        .toEqual({ kind: "closed", requestId, operationId: requestId, executionId: "init" });
    }
    await terminate(worker);
    expect(releases).toEqual([1]);
  });

  it("preserves handler failure code, message and retry metadata across the worker boundary", async () => {
    const { worker } = await instrumentedWorker("handler");
    expect((await send(worker, { kind: "open", requestId: "open", operationId: "open", executionId: "init", dbPath })).kind)
      .toBe("opened");
    const response = await send(worker, { kind: "ordinary-write", requestId: "write", name: "workspace.create",
      input: ["Rejected", "rejected", true] });
    expect(response).toMatchObject({ kind: "ordinary-failed", requestId: "write", name: "workspace.create",
      failure: { name: "Error", code: "SQLITE_BUSY", message: "Storage refused", retryAfterSeconds: 7 } });
    const reader = new Database(dbPath, { readonly: true });
    try {
      expect(reader.query("SELECT COUNT(*) AS count FROM workspaces").get()).toEqual({ count: 0 });
    } finally { reader.close(true); }
    await send(worker, { kind: "close", requestId: "close", operationId: "close", executionId: "init" });
  });

  it("does not run migrations in a replacement after a committed reply is lost", async () => {
    let generations = 0;
    owner = new ApplicationDatabaseWriter(dbPath, () => {
      const worker = new Worker(workerUrl, { type: "module" });
      if (++generations > 1) return worker;
      return new Proxy(worker, {
        set(target, property, value) {
          if (property !== "onmessage" || typeof value !== "function") return Reflect.set(target, property, value);
          target.onmessage = (message: MessageEvent<ApplicationDatabaseWriterResponse>) => {
            if (message.data.kind === "ordinary-written") {
              const connection = new Database(dbPath);
              try { connection.run("DELETE FROM __drizzle_migrations"); } finally { connection.close(true); }
              target.terminate();
              return;
            }
            value(message);
          };
          return true;
        },
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }, { bootstrap: true });
    const lost = owner.execute(workspaceWriteOperations.create, ["Committed", "committed", true]);
    const observed = expect(lost).rejects.toBeInstanceOf(DatabaseWriteOutcomeUnknown);
    const tail = owner.execute(workspaceWriteOperations.create, ["Replacement", "replacement", true]);
    await observed;
    expect(await tail).toMatchObject({ name: "Replacement" });
    expect(generations).toBe(2);
    expect(owner.bootstrapObservations).toEqual({ migrated: false, marks: [] });
    const reader = new Database(dbPath, { readonly: true });
    try {
      expect(reader.query("SELECT COUNT(*) AS count FROM __drizzle_migrations").get()).toEqual({ count: 0 });
      expect(reader.query("SELECT name FROM workspaces ORDER BY sort_order").all())
        .toEqual([{ name: "Replacement" }, { name: "Committed" }]);
    } finally { reader.close(true); }
  });
});
