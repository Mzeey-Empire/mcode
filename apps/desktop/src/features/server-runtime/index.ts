import { logger as fileLogger } from "@mcode/shared";
import { runBoundary, startTimeout, type BoundaryRunner } from "@mcode/shared/effect";
import { Effect, Fiber, Result, Scope } from "effect";
import type { StartupWork } from "@mcode/contracts/launch";
import type { LaunchEvent } from "../launch-window/launch-state.js";
import * as NodeHTTP from "node:http";
import { installServerAuthCookie } from "./connection/auth-cookie.js";
import { registerServerConnectionHandlers } from "./connection/handlers.js";
import { startIpcRelay } from "./connection/ipc-relay.js";
import { BusyBlocker } from "./power/busy-blocker.js";
import { ServerManager, type ServerLaunchHooks } from "./process/manager.js";
import { ServerCrashRecovery } from "./recovery/crash-recovery.js";
import { ServerHealthRecovery } from "./recovery/health-recovery.js";
import { ServerNotifications } from "./recovery/notifications.js";
import { DesktopServerSupervision } from "./supervision.js";
import {
  ReliabilityHarnessControlPlane,
  readReliabilityHarnessCapability,
  readReliabilityHarnessForwardResponse,
  type ReliabilityHarnessCommand,
  type ReliabilityHarnessForwardResult,
} from "./reliability-harness/control.js";

// A normal start settles within seconds; dev quit must not wait for the 10-minute startup timeout.
const DEV_QUIT_START_WAIT_MS = 10_000;

interface ServerRuntimeWebContents {
  isDestroyed(): boolean;
  send(channel: string, ...args: unknown[]): void;
}

interface ServerRuntimeRecoveryWindow {
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
}

interface ServerRuntimeWindow extends ServerRuntimeRecoveryWindow {
  isDestroyed(): boolean;
  webContents: ServerRuntimeWebContents;
  once(event: "closed", listener: () => void): void;
}

interface ServerRuntimeManager {
  onStartupEvent?: ((event: LaunchEvent) => void) | null;
  port: number;
  authToken: string;
  ipcPath: string;
  onUnexpectedExit: ((code: number | null) => void) | null;
  start(): Promise<{ port: number; authToken: string }>;
  retryFailedStart(): Promise<{ port: number; authToken: string }>;
  isHealthy(): Promise<boolean>;
  restart(): Promise<void>;
  restartPlanned?(): Promise<void>;
  forceReplace(): Promise<void>;
  stopStartingServer(): void;
  stopServerHeldByLock(): Promise<void>;
}

type ServerRuntimeRelayStarter = (
  ipcPath: string,
  window: ServerRuntimeWindow,
) => () => void;

interface ServerRuntimeDialog {
  showMessageBox(
    window: ServerRuntimeRecoveryWindow,
    options: {
      type: "error";
      title: string;
      message: string;
      buttons: string[];
      defaultId: number;
      cancelId: number;
    },
  ): Promise<{ response: number }>;
}

interface ServerRuntimeNotification {
  on(event: "click", listener: () => void): void;
  show(): void;
}

interface ServerRuntimeDependencies {
  launch?: ServerLaunchHooks;
  /** Platform selected by the Electron composition root. */
  platform: NodeJS.Platform;
  manager?: ServerRuntimeManager;
  relayStarter?: ServerRuntimeRelayStarter;
  runner?: BoundaryRunner<DesktopServerSupervision>;
  ipcMain: {
    handle(
      channel: string,
      listener: (event: { sender: unknown }, ...args: unknown[]) => unknown,
    ): void;
  };
  getMainWindow(): ServerRuntimeWindow | null;
  dialog: ServerRuntimeDialog;
  app: { quit(): void };
  notification: {
    isSupported(): boolean;
    create(options: { title: string; body: string }): ServerRuntimeNotification;
  };
  powerMonitor: {
    on(event: "resume", listener: () => void): void;
    removeListener?(event: "resume", listener: () => void): void;
  };
  powerSaveBlocker: {
    start(reason: "prevent-app-suspension"): number;
    stop(id: number): void;
  };
  getCookieStore(): {
    set(details: {
      url: string;
      name: string;
      value: string;
      httpOnly: true;
      sameSite: "strict";
    }): Promise<void> | void;
  };
  reliabilityHarnessCapabilityPath?: string;
}

/** Owns server process, connection, recovery, power, and window-transport behavior. */
export class ServerRuntime {
  private latestStartup: { startupId: string; work: StartupWork | null } | null = null;
  private readonly startupObservers = new Set<(event: LaunchEvent) => void>();

  /** Subscribe with a snapshot so work begun before Electron readiness is not lost. */
  observeStartup(observer: (event: LaunchEvent) => void): () => void {
    this.startupObservers.add(observer);
    if (this.latestStartup) {
      const { startupId, work } = this.latestStartup;
      observer({ type: "spawned", startupId });
      if (work) observer({ type: "work", startupId, work });
    }
    return () => this.startupObservers.delete(observer);
  }
  private readonly serverManager: ServerRuntimeManager;
  private readonly serverNotifications: ServerNotifications;
  private readonly serverCrashRecovery: ServerCrashRecovery;
  private readonly serverHealthRecovery: ServerHealthRecovery;
  private readonly serverBusyBlocker: BusyBlocker;
  private readonly dependencies: ServerRuntimeDependencies;
  private readonly relayStarter: ServerRuntimeRelayStarter;
  private readonly reliabilityHarnessControlPlane: ReliabilityHarnessControlPlane | null;
  private serverStart: Promise<number> | null = null;
  private readonly relayWindows = new WeakSet<ServerRuntimeWindow>();
  private lifecycleRegistered = false;
  private disposed = false;
  private readonly resume = () => {
    if (!this.disposed) this.recover(this.serverHealthRecovery.ensureServerRunning());
  };
  private exitBeforeLifecycle: { code: number | null } | null = null;
  private resolveConnectionReady!: () => void;
  private readonly connectionReady = new Promise<void>((resolve) => {
    this.resolveConnectionReady = resolve;
  });

  constructor(dependencies: ServerRuntimeDependencies) {
    this.dependencies = dependencies;
    this.serverManager = dependencies.manager ?? new ServerManager(dependencies.platform, dependencies.launch, dependencies.runner);
    this.serverManager.onStartupEvent = (event) => {
      if (event.type === "spawned") this.latestStartup = { startupId: event.startupId, work: null };
      else if (event.type === "work" && event.startupId === this.latestStartup?.startupId) this.latestStartup = { ...this.latestStartup, work: event.work };
      for (const observer of this.startupObservers) observer(event);
    };
    this.relayStarter = dependencies.relayStarter ?? ((path, window) => startIpcRelay(path, window, dependencies.runner));
    const capabilityPath = dependencies.reliabilityHarnessCapabilityPath;
    const capability = capabilityPath ? readReliabilityHarnessCapability(capabilityPath) : null;
    this.reliabilityHarnessControlPlane = capability && capabilityPath
      ? new ReliabilityHarnessControlPlane(capabilityPath, {
        plannedRestart: () => this.restartPlanned(),
        serverFault: (command, token) => this.forwardServerFault(command, token),
      }, dependencies.runner)
      : null;
    this.serverNotifications = new ServerNotifications({
      getMainWindow: dependencies.getMainWindow,
      dialog: dependencies.dialog,
      restart: () => this.serverManager.restart(),
      app: dependencies.app,
      notification: dependencies.notification,
    });
    this.serverCrashRecovery = new ServerCrashRecovery({
      run: dependencies.runner ? (operation) => this.runRecovery(operation) : undefined,
      restart: () => this.serverManager.restart(),
      notifyRecovered: (code) =>
        this.serverNotifications.showRecoveredNotification(code),
      showError: (code) => this.serverNotifications.showCrashDialog(code),
      logger: {
        log: (...args) => fileLogger.info(args.map(String).join(" ")),
        error: (...args) => fileLogger.error(args.map(String).join(" ")),
      },
    });
    this.serverHealthRecovery = new ServerHealthRecovery({
      run: dependencies.runner ? (operation) => this.runRecovery(operation) : undefined,
      isHealthy: () => this.serverManager.isHealthy(),
      restart: () => this.restartPlanned(),
      showError: () => this.serverNotifications.showCrashDialog(null),
      logger: {
        log: (...args) => fileLogger.info(args.map(String).join(" ")),
        error: (...args) => fileLogger.error(args.map(String).join(" ")),
      },
    });
    this.serverBusyBlocker = new BusyBlocker({
      blocker: dependencies.powerSaveBlocker,
      log: (...args) => console.log(...args),
    });
    this.serverManager.onUnexpectedExit = (code) => this.handleUnexpectedExit(code);
    if (dependencies.runner) {
      this.recover(dependencies.runner.run(Effect.gen({ self: this }, function* () {
        const { scope } = yield* DesktopServerSupervision;
        yield* this.serverBusyBlocker.acquire().pipe(Scope.provide(scope));
        yield* Scope.addFinalizer(scope, Effect.sync(() => {
          this.disposed = true;
          this.serverManager.onUnexpectedExit = null;
          this.dependencies.powerMonitor.removeListener?.("resume", this.resume);
        }));
      })));
    }
  }

  private async runRecovery(operation: Effect.Effect<void, unknown>): Promise<void> {
    const runner = this.dependencies.runner;
    if (!runner || this.disposed) return;
    const result = await runner.run(Effect.gen(function* () {
      const { scope } = yield* DesktopServerSupervision;
      const fiber = yield* Effect.forkIn(operation, scope, { startImmediately: true });
      return yield* Effect.result(Fiber.join(fiber));
    }));
    if (Result.isFailure(result)) throw result.failure;
  }

  private recover(pending: Promise<void>): void {
    void pending.catch((error: unknown) => {
      if (!this.disposed) fileLogger.error("Server recovery failed", { error: String(error) });
    });
  }

  /**
   * Read launch observations without exposing the connection credential. With `usableAt` the server holds the
   * response until its window closes. Node's `http` client sets no response deadline, unlike `fetch`, whose
   * 300-second headers timeout would drop the observations of a server stall that crosses the window's end. The read
   * ends when the server answers or its connection closes.
   */
  fetchLaunchTelemetry(usableAt?: number, signal?: AbortSignal): Promise<Response> {
    const query = usableAt === undefined ? "" : `?usableAt=${usableAt}`;
    const url = `http://127.0.0.1:${this.serverManager.port}/__mcode/launch-telemetry${query}`;
    const read = Effect.scoped(Effect.gen({ self: this }, function* () {
      let resolve!: (response: Response) => void;
      let reject!: (reason: unknown) => void;
      const response = new Promise<Response>((done, fail) => { resolve = done; reject = fail; });
      yield* Effect.acquireRelease(
        Effect.sync(() => NodeHTTP.get(url, { signal, headers: { Authorization: `Bearer ${this.serverManager.authToken}` } }, (response) => {
          let body = "";
          response.setEncoding("utf8");
          response.on("data", (chunk: string) => { body += chunk; });
          response.on("end", () => resolve(new Response(body, { status: response.statusCode })));
          response.on("error", reject);
        }).on("error", reject)),
        (request) => Effect.sync(() => { request.destroy(); }),
      );
      return yield* Effect.tryPromise({ try: () => response, catch: (error) => error });
    }));
    const runner = this.dependencies.runner ?? { run: runBoundary };
    return runner.run(Effect.result(read)).then((result) => {
      if (Result.isFailure(result)) throw result.failure;
      return result.success;
    });
  }

  /** Start the server before the app is ready. {@link connectWindow} reports a failure, because its dialogs need a ready app. */
  beginStart(): void {
    // connectWindow awaits the same promise and rethrows the failure.
    this.start().catch(() => undefined);
  }

  /** Replace the cached failed launch with a clean startup attempt. */
  retryStart(): void {
    this.latestStartup = null;
    this.exitBeforeLifecycle = null;
    this.serverStart = this.startServer(true);
    this.serverStart.catch(() => undefined);
  }

  /** Start the server once and return its listening port. Later callers share the first start, including its failure. */
  private start(): Promise<number> {
    this.serverStart ??= this.startServer();
    return this.serverStart;
  }

  /** Start the server and return its listening port. */
  private async startServer(retry = false): Promise<number> {
    const { port } = await (retry ? this.serverManager.retryFailedStart() : this.serverManager.start());
    await this.reliabilityHarnessControlPlane?.start();
    return port;
  }

  /** Start the server and prepare the window's authenticated connection before releasing renderer requests. */
  async connectWindow(): Promise<number> {
    const port = await this.start();
    await this.installAuthCookie();
    const window = this.dependencies.getMainWindow();
    if (window && !window.isDestroyed()) this.attachWindow(window);
    this.resolveConnectionReady();
    return port;
  }

  /** Register server crash recovery and sleep-resume health recovery. */
  registerLifecycle(): void {
    if (this.disposed || this.lifecycleRegistered) return;
    this.lifecycleRegistered = true;
    this.dependencies.powerMonitor.on("resume", this.resume);
    if (this.exitBeforeLifecycle) {
      const { code } = this.exitBeforeLifecycle;
      this.exitBeforeLifecycle = null;
      this.recover(this.serverCrashRecovery.handleUnexpectedExit(code));
    }
  }

  private handleUnexpectedExit(code: number | null): void {
    if (this.disposed) return;
    if (!this.lifecycleRegistered) {
      this.exitBeforeLifecycle = { code };
      return;
    }
    this.recover(this.serverCrashRecovery.handleUnexpectedExit(code));
  }

  /** Register authenticated server connection IPC handlers. */
  registerConnectionHandlers(): void {
    registerServerConnectionHandlers({
      ipcMain: this.dependencies.ipcMain,
      getMainWebContents: () => this.dependencies.getMainWindow()?.webContents ?? null,
      getConnection: () => ({
        port: this.serverManager.port,
        authToken: this.serverManager.authToken,
        ipcPath: this.serverManager.ipcPath,
      }),
      waitForConnection: () => this.connectionReady,
      ensureServerRunning: () => this.serverHealthRecovery.ensureServerRunning(),
      reportBusy: (sender, busy) => {
        this.serverBusyBlocker.report(
          sender as Parameters<BusyBlocker["report"]>[0],
          busy,
        );
      },
    });
  }

  /** Install the authenticated cookie for the local server connection. */
  private async installAuthCookie(): Promise<void> {
    await installServerAuthCookie(this.dependencies.getCookieStore(), {
      port: this.serverManager.port,
      authToken: this.serverManager.authToken,
    });
  }

  /** Attach the server IPC relay to a window and clean it up after close. */
  attachWindow(window: ServerRuntimeWindow): void {
    if (!this.serverManager.ipcPath) return;
    if (this.relayWindows.has(window)) return;

    const cleanupRelay = this.relayStarter(this.serverManager.ipcPath, window);
    this.relayWindows.add(window);
    window.once("closed", () => {
      this.relayWindows.delete(window);
      cleanupRelay();
    });
  }

  /** Force-replace the server before an application update or performance cleanup. */
  async forceReplace(): Promise<void> {
    await this.serverManager.forceReplace();
  }

  /**
   * Stop the owned server before the dev app quits, forcing a pending start after 10 seconds. Packaged builds
   * keep the detached server alive for fast relaunch; dev mode tears it down so
   * the server (and its provider subprocesses) does not leak between runs.
   */
  async stopServerForDevQuit(): Promise<void> {
    try {
      if (this.serverStart) {
        let cancelTimer: (() => void) | undefined;
        const settled = await Promise.race([
          this.serverStart.then(() => true, () => true),
          new Promise<boolean>((resolve) => {
            cancelTimer = startTimeout(DEV_QUIT_START_WAIT_MS, () => resolve(false));
          }),
        ]).finally(() => cancelTimer?.());
        if (!settled) this.serverManager.stopStartingServer();
      }
    } finally {
      await this.serverManager.stopServerHeldByLock();
    }
  }

  /** Restart the server under an explicit harness command without crash recovery. */
  async restartPlanned(): Promise<void> {
    if (this.serverManager.restartPlanned) {
      await this.serverManager.restartPlanned();
      return;
    }
    await this.serverManager.restart();
  }

  private async forwardServerFault(
    command: ReliabilityHarnessCommand,
    token: string,
  ): Promise<ReliabilityHarnessForwardResult> {
    if (command.control === "planned-restart") {
      throw new Error("Planned restart is not a server fault");
    }
    if (!this.serverManager.port || !this.serverManager.authToken) {
      throw new Error("Server is not ready for reliability control");
    }
    const response = await fetch(`http://127.0.0.1:${this.serverManager.port}/__mcode/reliability`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.serverManager.authToken}`,
        "X-Mcode-Reliability-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) throw new Error(`Reliability server control failed with HTTP ${response.status}`);
    return readReliabilityHarnessForwardResponse(response, command);
  }

  /** Return the server port used by close confirmation health checks. */
  get port(): number {
    return this.serverManager.port;
  }

  /**
   * Read the server's active-agent count.
   *
   * Rejects when the count cannot be read, so callers choose their own fallback. Closing the
   * window treats an unreadable count as zero, while installing an update treats it as busy.
   */
  async getActiveAgentCount(): Promise<number> {
    const port = this.serverManager.port;
    if (!port) throw new Error("Server port is not available");
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(3_000) });
    if (!response.ok) throw new Error(`Health check failed with HTTP ${response.status}`);
    const payload: unknown = await response.json();
    const activeAgents = typeof payload === "object" && payload !== null && "activeAgents" in payload
      ? payload.activeAgents
      : undefined;
    if (typeof activeAgents !== "number" || !Number.isSafeInteger(activeAgents) || activeAgents < 0) {
      throw new Error("Health check returned an invalid active-agent count");
    }
    return activeAgents;
  }
}
