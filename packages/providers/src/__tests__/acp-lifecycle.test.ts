import { makeBoundaryRunner } from "@mcode/shared/effect";
import { Effect, ManagedRuntime, Scope } from "effect";
import { expect, it } from "vitest";
import { AcpLifecycle, makeAcpLifecycleLayer } from "../acp-lifecycle.js";

it("starts Devin teardown while Cursor teardown is held, then closes the shared scope", async () => {
  const runtime = ManagedRuntime.make(makeAcpLifecycleLayer());
  const lifecycle = await makeBoundaryRunner(runtime).run(AcpLifecycle);
  const events: string[] = [];
  let releaseCursor!: () => void;
  const cursorReleased = new Promise<void>((resolve) => { releaseCursor = resolve; });
  lifecycle.own(async () => {
    events.push("Cursor started");
    await cursorReleased;
    events.push("Cursor stopped");
  });
  lifecycle.own(async () => { events.push("Devin stopped"); });
  await lifecycle.runner.run(Scope.addFinalizer(lifecycle.scope, Effect.sync(() => { events.push("scope closed"); })));
  try {
    const closing = lifecycle.close();
    expect(events).toEqual(["Cursor started", "Devin stopped"]);
    expect(lifecycle.close()).toBe(closing);
    releaseCursor();
    await closing;
    expect(events).toEqual(["Cursor started", "Devin stopped", "Cursor stopped", "scope closed"]);
  } finally {
    releaseCursor();
    await runtime.dispose();
  }
});
