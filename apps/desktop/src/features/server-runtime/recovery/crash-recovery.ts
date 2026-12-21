import { Effect, Result } from "effect";
import { recoveryDelay, runRecoveryOperation } from "./effect.js";
import { consoleRecoveryLogger, type RecoveryLogger } from "./logger.js";

const SERVER_CRASH_BACKOFF_MS = [1_000, 5_000, 15_000] as const;

const SERVER_CRASH_WINDOW_MS = 5 * 60_000;

interface ServerCrashRecoveryDeps {
  restart: () => Promise<void>;
  notifyRecovered: (code: number | null) => void;
  showError: (code: number | null) => Promise<void> | void;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: RecoveryLogger;
  run?: typeof runRecoveryOperation;
}

/** Handles bounded backend restart attempts after abnormal server exits. */
export class ServerCrashRecovery {
  private readonly restart: () => Promise<void>;
  private readonly notifyRecovered: (code: number | null) => void;
  private readonly showError: (code: number | null) => Promise<void> | void;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Effect.Effect<void>;
  private readonly run: typeof runRecoveryOperation;
  private readonly logger: RecoveryLogger;
  private crashTimestamps: number[] = [];
  private inFlight: Promise<void> | null = null;

  constructor(deps: ServerCrashRecoveryDeps) {
    this.restart = deps.restart;
    this.notifyRecovered = deps.notifyRecovered;
    this.showError = deps.showError;
    this.now = deps.now ?? Date.now;
    const sleep = deps.sleep;
    this.sleep = sleep ? (ms) => Effect.promise(() => sleep(ms)) : recoveryDelay;
    this.run = deps.run ?? runRecoveryOperation;
    this.logger = deps.logger ?? consoleRecoveryLogger;
  }

  handleUnexpectedExit(code: number | null): Promise<void> {
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.run(this.recover(code)).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private recover(code: number | null) {
    return Effect.gen({ self: this }, function* () {
      const now = this.now();
      this.crashTimestamps = this.crashTimestamps.filter(
        (timestamp) => now - timestamp < SERVER_CRASH_WINDOW_MS,
      );

      const attemptIndex = this.crashTimestamps.length;
      if (attemptIndex >= SERVER_CRASH_BACKOFF_MS.length) {
        this.logger.error(
          `[main] Server crashed (code ${code ?? "unknown"}); restart budget exhausted, giving up`,
        );
        yield* Effect.tryPromise({ try: async () => this.showError(code), catch: (error) => error });
        return;
      }

      this.crashTimestamps.push(now);
      this.logger.log(
        `[main] Server exited unexpectedly (code ${code ?? "unknown"}), restarting (attempt ${attemptIndex + 1}/${SERVER_CRASH_BACKOFF_MS.length})`,
      );
      yield* this.sleep(SERVER_CRASH_BACKOFF_MS[attemptIndex]);

      const result = yield* Effect.result(Effect.tryPromise({ try: this.restart, catch: (error) => error }));
      if (Result.isSuccess(result)) {
        this.logger.log(
          `[main] Server restarted successfully after crash (code ${code ?? "unknown"})`,
        );
        this.notifyRecovered(code);
      } else {
        this.logger.error("[main] Server restart after crash failed:", result.failure);
        yield* Effect.tryPromise({ try: async () => this.showError(code), catch: (error) => error });
      }
    });
  }
}
