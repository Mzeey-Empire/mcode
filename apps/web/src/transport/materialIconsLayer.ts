import { runBoundary, startBoundary, type BoundaryRunner } from "@mcode/shared/effect";
import { Context, Data, Effect, Exit, Layer, Scope } from "effect";
import type { LucideIcon } from "lucide-react";
import type { ResolvedIcon } from "@/lib/material-icons";

class IconLoadFailed extends Data.TaggedError("IconLoadFailed")<{ readonly cause: unknown }> {}

/** Owns shared icon requests and the blob URLs they create. */
export interface MaterialIconsControl {
  readonly resolve: (name: string, url: string, fallback: LucideIcon) => Promise<ResolvedIcon>;
  readonly clear: () => void;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Material icon resources within the renderer's existing runtime. */
export class MaterialIcons extends Context.Service<MaterialIcons, MaterialIconsControl>()("mcode/web/MaterialIcons") {}

let activeIcons: MaterialIconsControl | null = null;

function timerWait(milliseconds: number): Effect.Effect<void> {
  return Effect.scoped(Effect.gen(function* () {
    let finish = () => {};
    yield* Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => finish(), milliseconds)),
      (timer) => Effect.sync(() => clearTimeout(timer)),
    );
    yield* Effect.callback<void>((resume) => { finish = () => resume(Effect.void); });
  }));
}

/** Supports standalone Promise consumers without another ManagedRuntime. */
export function materialIcons(): MaterialIconsControl {
  if (!activeIcons) activeIcons = makeControl(Scope.makeUnsafe(), { run: runBoundary, start: startBoundary }, timerWait);
  return activeIcons;
}

/** Composes lazy icon loading into renderer shutdown; tests inject Effect.sleep. */
export function makeMaterialIconsLayer(
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void> = timerWait,
) {
  return Layer.effect(MaterialIcons, Effect.gen(function* () {
    if (activeIcons) yield* activeIcons.dispose;
    const scope = yield* Scope.fork(yield* Effect.scope);
    const control = makeControl(scope, runner, wait);
    activeIcons = control;
    yield* Effect.addFinalizer(() => Effect.sync(control.closeAdmission));
    return control;
  }));
}

function makeControl(
  scope: Scope.Closeable,
  runner: BoundaryRunner<never>,
  wait: (milliseconds: number) => Effect.Effect<void>,
): MaterialIconsControl {
  let closed = false;
  const blobs = new Map<string, string>();
  const failed = new Set<string>();
  const requests = new Map<string, { promise: Promise<ResolvedIcon>; cancel: () => void }>();
  const clear = () => {
    for (const request of requests.values()) request.cancel();
    requests.clear();
    for (const url of blobs.values()) URL.revokeObjectURL(url);
    blobs.clear();
    failed.clear();
  };
  const closeAdmission = () => {
    if (closed) return;
    closed = true;
    clear();
  };
  return {
    resolve(name, url, fallback) {
      const missing: ResolvedIcon = { type: "lucide", icon: fallback };
      if (closed) return Promise.resolve(missing);
      const cached = blobs.get(name);
      if (cached) return Promise.resolve({ type: "image", url: cached });
      if (failed.has(name)) return Promise.resolve(missing);
      const existing = requests.get(name);
      if (existing) return existing.promise;
      let active = true;
      let interrupt = () => {};
      let finish: (result: ResolvedIcon) => void = () => {};
      const promise = new Promise<ResolvedIcon>((resolve) => { finish = resolve; });
      const cancel = () => {
        active = false;
        finish(missing);
        interrupt();
      };
      requests.set(name, { promise, cancel });
      const load = Effect.scoped(Effect.gen(function* () {
        const controller = yield* Effect.acquireRelease(
          Effect.sync(() => new AbortController()),
          (acquired) => Effect.sync(() => acquired.abort()),
        );
        const fetchBlob = Effect.tryPromise({
          try: async () => {
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const blob = await response.blob();
            if (!blob.type.startsWith("image/")) throw new Error(`Unexpected MIME type: ${blob.type}`);
            return blob;
          },
          catch: (cause) => new IconLoadFailed({ cause }),
        });
        const blob = yield* Effect.raceFirst(fetchBlob, wait(5_000).pipe(
          Effect.andThen(Effect.fail(new IconLoadFailed({ cause: "timeout" }))),
        ));
        if (closed || !active) return missing;
        const blobUrl = yield* Effect.try({
          try: () => URL.createObjectURL(blob),
          catch: (cause) => new IconLoadFailed({ cause }),
        });
        blobs.set(name, blobUrl);
        return { type: "image", url: blobUrl } satisfies ResolvedIcon;
      })).pipe(
        Effect.catchTag("IconLoadFailed", () => Effect.sync(() => {
          if (!closed && active) failed.add(name);
          return missing;
        })),
        Effect.andThen((result) => Effect.sync(() => finish(result))),
        Effect.ensuring(Effect.sync(() => {
          finish(missing);
          if (requests.get(name)?.promise === promise) requests.delete(name);
        })),
      );
      runner.start(Effect.forkIn(load, scope, { startImmediately: true }).pipe(
        Effect.map((fiber) => { interrupt = () => fiber.interruptUnsafe(); }),
      ));
      return promise;
    },
    clear,
    closeAdmission,
    dispose: Effect.sync(closeAdmission).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
  };
}
