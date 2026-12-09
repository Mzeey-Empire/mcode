import { Effect, Layer, ManagedRuntime } from "effect";
import { makeBoundaryRunner, runBoundary } from "../boundary.js";
import { EffectProbeLive, probeSurface } from "../probe.js";

/*
 * Compile guards: each `@ts-expect-error` below must stay an error. If one stops
 * erroring, the boundary has started accepting effects it must reject, and the
 * typecheck fails on the unused directive. This file is typechecked, never run.
 */

const runtime = ManagedRuntime.make(EffectProbeLive);
const boundary = makeBoundaryRunner(runtime);

/** An effect that still carries ProbeUnavailable, because nothing mapped it. */
const unmappedError = probeSurface("server").pipe(Effect.provide(EffectProbeLive));

/** An effect whose error is mapped but which still needs EffectProbe. */
const missingService = probeSurface("server").pipe(Effect.orDie);

/** Accepted: the error is mapped and the runtime provides the service. */
export const accepted: Promise<string> = boundary.run(missingService);

/** Accepted: nothing left to map or provide. */
export const acceptedWithoutServices: Promise<string> = runBoundary(
  unmappedError.pipe(Effect.orDie),
);

// @ts-expect-error ProbeUnavailable is not mapped, so the error channel is not never.
export const unmappedRejected: Promise<string> = boundary.run(unmappedError);

// @ts-expect-error EffectProbe is not provided, so runBoundary cannot run it.
export const missingServiceRejected: Promise<string> = runBoundary(missingService);

/** Accepted: cancellation preserves the boundary's mapped-error contract. */
export const acceptedWithSignal: Promise<string> = boundary.runWithSignal(missingService, new AbortController().signal);

// @ts-expect-error ProbeUnavailable still needs mapping when a signal is supplied.
export const unmappedSignalRejected: Promise<string> = boundary.runWithSignal(unmappedError, new AbortController().signal);

// @ts-expect-error The signal does not provide the service required by the effect.
export const missingSignalServiceRejected: Promise<string> = makeBoundaryRunner(ManagedRuntime.make(Layer.empty)).runWithSignal(missingService, new AbortController().signal);
