import { Effect, Result } from "effect";
import { recoveryDelay, runRecoveryOperation } from "./effect.js";
import { consoleRecoveryLogger, type RecoveryLogger } from "./logger.js";

const SERVER_HEALTH_RESTART_LIMIT = 3;

/** Require several failed probes before killing a live server. */
const SERVER_HEALTH_FAILURE_CONFIRMATIONS = 3;

/** Delay between confirmation probes so a busy event loop can recover. */
const SERVER_HEALTH_RETRY_DELAY_MS = 750;

interface ServerHealthRecoveryDeps {
  isHealthy: () => Promise<boolean>;
  restart: () => Promise<void>;
  showError: () => Promise<void> | void;
  sleep?: (ms: number) => Promise<void>;
  logger?: RecoveryLogger;
  run?: typeof runRecoveryOperation;
}

/** Coalesces health checks and performs bounded silent server recovery. */
export class ServerHealthRecovery {
  private readonly isHealthy: () => Promise<boolean>;
  private readonly restart: () => Promise<void>;
  private readonly showError: () => Promise<void> | void;
  private readonly sleep: (ms: number) => Effect.Effect<void>;
  private readonly run: typeof runRecoveryOperation;
  private readonly logger: RecoveryLogger;
  private restartAttempts = 0;
  private inFlight: Promise<void> | null = null;

  constructor(deps: ServerHealthRecoveryDeps) {
    this.isHealthy = deps.isHealthy;
    this.restart = deps.restart;
    this.showError = deps.showError;
    const sleep = deps.sleep;
    this.sleep = sleep ? (ms) => Effect.promise(() => sleep(ms)) : recoveryDelay;
    this.run = deps.run ?? runRecoveryOperation;
    this.logger = deps.logger ?? consoleRecoveryLogger;
  }

  ensureServerRunning(): Promise<void> {
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.run(Effect.gen({ self: this }, function* () {
      if (yield* this.confirmUnhealthy()) {
        yield* this.restartUnhealthyServer();
      } else {
        this.restartAttempts = 0;
      }
    })).finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  /** Returns true only after consecutive failed probes, not a single blip. */
  private confirmUnhealthy() {
    return Effect.gen({ self: this }, function* () {
      for (
        let attempt = 1;
        attempt <= SERVER_HEALTH_FAILURE_CONFIRMATIONS;
        attempt += 1
      ) {
        if (yield* Effect.tryPromise({ try: this.isHealthy, catch: (error) => error })) return false;
        this.logger.log(
          `[main] Server health probe failed (${attempt}/${SERVER_HEALTH_FAILURE_CONFIRMATIONS})`,
        );
        if (attempt < SERVER_HEALTH_FAILURE_CONFIRMATIONS) {
          yield* this.sleep(SERVER_HEALTH_RETRY_DELAY_MS);
        }
      }
      return true;
    });
  }

  private restartUnhealthyServer() {
    return Effect.gen({ self: this }, function* () {
      // Count consecutive attempts, not a time window: a restart blocked on a
      // healthy owner's startup can outlast any fixed window, so spaced-out
      // attempts must still escalate once the server never recovers.
      if (this.restartAttempts >= SERVER_HEALTH_RESTART_LIMIT) {
        this.restartAttempts = 0;
        yield* Effect.tryPromise({ try: async () => this.showError(), catch: (error) => error });
        return;
      }
      this.restartAttempts += 1;

      this.logger.log("[main] Server unhealthy, restarting silently");
      const result = yield* Effect.result(Effect.tryPromise({ try: this.restart, catch: (error) => error }));
      if (Result.isFailure(result)) {
        this.logger.error("[main] Silent server restart failed:", result.failure);
      }
    });
  }
}
