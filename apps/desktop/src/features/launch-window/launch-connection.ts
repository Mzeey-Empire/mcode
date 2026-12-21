import { Effect } from "effect";
import { runBoundary } from "@mcode/shared/effect";
import { LaunchOperationFailed } from "../launch-record/scope.js";

/** Keep startup pending while the failure card waits for the user's next attempt. */
export class LaunchConnection {
  private resume: (() => void) | undefined;

  constructor(private readonly options: {
    connect(): Promise<number>;
    retryStart(): void;
    failed(error: unknown): void;
    beforeAttempt?(retry: boolean): Effect.Effect<void>;
  }) {}

  /** Consume at most one press for each failed attempt. */
  retry(): void {
    const resume = this.resume;
    this.resume = undefined;
    resume?.();
  }

  /** Return only once a connection succeeds; interruption releases the retry waiter. */
  connectEffect(): Effect.Effect<number> {
    return Effect.gen({ self: this }, function* () {
      let retry = false;
      for (;;) {
        if (this.options.beforeAttempt) yield* this.options.beforeAttempt(retry);
        if (retry) this.options.retryStart();
        const result = yield* Effect.tryPromise({
          try: () => this.options.connect(),
          catch: (cause) => new LaunchOperationFailed({ operation: "connect", cause }),
        }).pipe(Effect.result);
        if (result._tag === "Success") return result.success;
        yield* Effect.callback<void>((resume) => {
          this.resume = () => resume(Effect.void);
          this.options.failed(result.failure.cause);
          return Effect.sync(() => { this.resume = undefined; });
        });
        retry = true;
      }
    });
  }

  /** Promise facade for callers without a desktop runtime. */
  connect(): Promise<number> {
    return runBoundary(this.connectEffect());
  }
}
