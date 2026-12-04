import { afterEach, expect, it, vi } from "vitest";
import type { LaunchFailure, LaunchState } from "@mcode/contracts/launch";
import type { ApplicationUpdates, UpdateStatus } from "../../application-updates/index.js";
import { LaunchFixDriver } from "../launch-fix.js";
import { reduceLaunch, type LaunchEvent, type LaunchMachine } from "../launch-state.js";

const migration: LaunchFailure = { kind: "refused", refusal: { kind: "migration-failed", databasePath: "/db", sqliteMessage: "broken", backupPath: null } };
const newer: LaunchFailure = { kind: "refused", refusal: { kind: "database-newer", databasePath: "/db", raisedBy: "future" } };
const downloaded: UpdateStatus = { state: "downloaded", version: "9.0.0", installWhenIdle: false };
function setup() {
  let machine: LaunchMachine = { startupId: null, state: { kind: "starting" } };
  let status: UpdateStatus = { state: "idle" };
  const listeners = new Set<(status: UpdateStatus) => void>();
  const publish = (next: UpdateStatus) => { status = next; for (const listener of listeners) listener(next); };
  const updates = {
    initialize: vi.fn(),
    subscribe: (listener: (status: UpdateStatus) => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    getUpdateStatus: () => status,
    checkForUpdatesNow: vi.fn(async (): Promise<UpdateStatus> => status),
    downloadUpdate: vi.fn(async () => { publish(downloaded); }),
    installUpdate: vi.fn<ApplicationUpdates["installUpdate"]>(async () => ({ kind: "started" })),
  };
  const launch = {
    getState: (): LaunchState => machine.state,
    dispatch: (event: LaunchEvent) => { machine = reduceLaunch(machine, event); driver.observe(machine.state); },
  };
  const driver = new LaunchFixDriver(launch, updates);
  const fail = (failure = migration) => launch.dispatch({ type: "failed", failure });
  return { updates, publish, launch, driver, fail };
}
afterEach(() => { vi.useRealTimers(); });

it("waits for an existing download without starting another", async () => {
  const current = setup();
  current.fail(newer);
  current.publish({ state: "downloading", percent: 50 });
  const install = current.driver.installUpdate();
  expect(current.updates.installUpdate).not.toHaveBeenCalled();
  current.publish(downloaded);
  await install;
  expect(current.updates.downloadUpdate).not.toHaveBeenCalled();
  expect(current.updates.installUpdate).toHaveBeenCalledExactlyOnceWith({ confirmed: true });
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "installing", version: "9.0.0" } });
});

it("ends a download that never completes", async () => {
  vi.useFakeTimers();
  const current = setup();
  current.fail(newer);
  current.publish({ state: "downloading", percent: 50 });
  const install = current.driver.installUpdate();
  await vi.advanceTimersByTimeAsync(15 * 60_000);
  await install;
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "install-failed" } });
});

it.each([
  [{ state: "available", version: "9.0.0" }, { kind: "found", version: "9.0.0" }],
  [downloaded, { kind: "found", version: "9.0.0" }],
  [{ state: "not-available", version: "1.0.0" }, { kind: "none" }],
  [{ state: "error", failedOperation: "check", message: "offline" }, { kind: "check-failed" }],
] satisfies [UpdateStatus, unknown][])("maps a completed check %j", async (result, fix) => {
  const current = setup();
  current.updates.checkForUpdatesNow.mockResolvedValue(result);
  current.fail();
  await vi.waitFor(() => expect(current.launch.getState()).toMatchObject({ fix }));
});

it.each(["none", "check-failed"])("upgrades %s to found and never downgrades found", async (kind) => {
  const current = setup();
  current.fail();
  current.launch.dispatch({ type: "fix", fix: kind === "none" ? { kind: "none" } : { kind: "check-failed" } });
  current.publish({ state: "available", version: "9.0.0" });
  current.publish({ state: "not-available", version: "1.0.0" });
  current.publish({ state: "error", failedOperation: "check", message: "offline" });
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "found", version: "9.0.0" } });
});

it("ends quiet network errors and hung checks, ignoring download noise", async () => {
  vi.useFakeTimers();
  const current = setup();
  current.updates.checkForUpdatesNow.mockReturnValue(new Promise(() => {}));
  current.fail();
  current.publish({ state: "downloading", percent: 10 });
  current.publish({ state: "error", failedOperation: "download", message: "offline" });
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "checking" } });
  await vi.advanceTimersByTimeAsync(120_000);
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "check-failed" } });
  current.launch.dispatch({ type: "spawned", startupId: "retry" });
  current.updates.checkForUpdatesNow.mockResolvedValue({ state: "idle" });
  current.fail();
  await vi.advanceTimersByTimeAsync(0);
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "check-failed" } });
});

it.each([downloaded, { state: "available", version: "9.0.0" } satisfies UpdateStatus])("installs from %j with confirmation", async (status) => {
  const current = setup();
  current.fail(newer);
  current.publish(status);
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "latest" } });
  await current.driver.installUpdate();
  expect(current.updates.installUpdate).toHaveBeenCalledExactlyOnceWith({ confirmed: true });
  expect(current.updates.downloadUpdate).toHaveBeenCalledTimes(status.state === "available" ? 1 : 0);
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "installing", version: "9.0.0" } });
});

it("checks latest on Install and ignores a second press", async () => {
  const current = setup();
  current.fail(newer);
  expect(current.updates.checkForUpdatesNow).not.toHaveBeenCalled();
  current.updates.checkForUpdatesNow.mockResolvedValue({ state: "available", version: "9.0.0" });
  await Promise.all([current.driver.installUpdate(), current.driver.installUpdate()]);
  expect(current.updates.checkForUpdatesNow).toHaveBeenCalledTimes(1);
  expect(current.updates.installUpdate).toHaveBeenCalledExactlyOnceWith({ confirmed: true });
});

it.each([
  { state: "not-available", version: "1.0.0" },
  { state: "error", failedOperation: "check", message: "offline" },
  { state: "idle" },
] satisfies UpdateStatus[])("ends an unsuccessful install check %j", async (result) => {
  const current = setup();
  current.fail(newer);
  current.updates.checkForUpdatesNow.mockResolvedValue(result);
  await current.driver.installUpdate();
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "install-failed" } });
  expect(current.updates.installUpdate).not.toHaveBeenCalled();
});

it("fails a refused install and a failed download", async () => {
  const current = setup();
  current.fail(newer);
  current.publish(downloaded);
  current.updates.installUpdate.mockResolvedValue({ kind: "refused", message: "dev app" });
  await current.driver.installUpdate();
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "install-failed" } });
  current.launch.dispatch({ type: "fix", fix: { kind: "found", version: "9.0.0" } });
  current.publish({ state: "available", version: "9.0.0" });
  current.updates.downloadUpdate.mockImplementation(async () => { current.publish({ state: "error", failedOperation: "download", message: "offline" }); });
  await current.driver.installUpdate();
  expect(current.launch.getState()).toMatchObject({ fix: { kind: "install-failed" } });
  expect(current.updates.installUpdate).toHaveBeenCalledTimes(1);
});

it.each([false, true])("initializes once with failure first=%s, including a retry", (failureFirst) => {
  const current = setup();
  if (failureFirst) current.fail({ kind: "unexpected", message: "exited" });
  else current.launch.dispatch({ type: "ready" });
  current.launch.dispatch({ type: "spawned", startupId: "retry" });
  current.launch.dispatch({ type: "ready" });
  expect(current.updates.initialize).toHaveBeenCalledTimes(1);
});

it("sets initial fixes and ignores fix events outside eligible failures", () => {
  const start: LaunchMachine = { startupId: "a", state: { kind: "starting" } };
  for (const state of [{ kind: "starting" }, { kind: "ready" }, { kind: "updating", stage: "saving", done: 0, total: 1 }] satisfies LaunchState[]) {
    const machine = { ...start, state };
    expect(reduceLaunch(machine, { type: "fix", fix: { kind: "none" } })).toBe(machine);
  }
  const failed = reduceLaunch(start, { type: "failed", failure: migration });
  expect(failed.state).toMatchObject({ fix: { kind: "checking" } });
  expect(reduceLaunch(start, { type: "failed", failure: newer }).state).toMatchObject({ fix: { kind: "latest" } });
  const unexpected = reduceLaunch(start, { type: "failed", failure: { kind: "unexpected", message: "exited" } });
  expect(reduceLaunch(unexpected, { type: "fix", fix: { kind: "none" } })).toBe(unexpected);
  expect(reduceLaunch(failed, { type: "spawned", startupId: "b" }).state).toEqual({ kind: "starting" });
});
