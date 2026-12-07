import { expect, it, vi } from "vitest";
import { LaunchConnection } from "../launch-connection.js";
import { LaunchController } from "../launch-controller.js";
import { ServerStartupRefusedError } from "../../server-runtime/process/startup-failure.js";

it.each(["same", "fresh", "updated"] as const)("retries %s failures repeatedly and completes the launch once", async (classification) => {
  const calls: string[] = [];
  const controller = new LaunchController({
    classification, createMain: () => {}, hideMain: () => {},
    revealMain: () => calls.push("main"), writeVersion: () => calls.push("version"),
    showCard: () => calls.push("card"), closeCard: () => calls.push("close"), publish: () => {},
  });
  let fail!: (error: Error) => void;
  let succeed!: (port: number) => void;
  let starts = 0;
  const connection = new LaunchConnection({
    connect: () => new Promise<number>((resolve, reject) => { starts++; succeed = resolve; fail = reject; }),
    retryStart: () => controller.dispatch({ type: "spawned", startupId: String(starts) }),
    failed: (error) => controller.dispatch({ type: "failed", failure: error instanceof ServerStartupRefusedError
      ? { kind: "refused", refusal: error.refusal } : { kind: "unexpected", message: String(error) } }),
  });
  const connected = connection.connect().then(() => controller.dispatch({ type: "ready" }));
  const refusal = { kind: "disk-full", databasePath: "/data/db", detail: "SQLITE_FULL: database or disk is full" } as const;
  fail(new ServerStartupRefusedError(refusal));
  await vi.waitFor(() => expect(controller.getState()).toEqual({ kind: "failed", fix: null, failure: { kind: "refused", refusal } }));
  connection.retry(); connection.retry();
  await vi.waitFor(() => expect(starts).toBe(2));
  expect(controller.getState()).toEqual({ kind: "starting" });
  expect(calls).toEqual(["card"]);
  fail(new Error("second"));
  await vi.waitFor(() => expect(controller.getState()).toEqual({ kind: "failed", fix: null, failure: { kind: "unexpected", message: "Error: second" } }));
  connection.retry();
  await vi.waitFor(() => expect(starts).toBe(3));
  succeed(12345);
  await connected;
  connection.retry(); controller.dispatch({ type: "ready" });
  expect(calls).toEqual(["card", "version", "main", "close"]);
  expect(starts).toBe(3);
});
