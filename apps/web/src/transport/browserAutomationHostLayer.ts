import type { BoundaryRunner } from "@mcode/shared/effect";
import { Context, Effect, Exit, Layer, Scope } from "effect";
import { BrowserAutomationHostSupervisor, type BrowserAutomationHostSupervisorOptions } from "@/features/preview/automation/services/browserAutomationHostSupervisor";

/** Owns mounted browser host lifetimes inside the renderer runtime. */
export interface BrowserAutomationHostsControl {
  readonly create: (options: BrowserAutomationHostSupervisorOptions) => BrowserAutomationHostSupervisor;
  readonly closeAdmission: () => void;
  readonly dispose: Effect.Effect<void>;
}

/** Lazy browser host registrations and heartbeat subscriptions. */
export class BrowserAutomationHosts extends Context.Service<BrowserAutomationHosts, BrowserAutomationHostsControl>()("mcode/web/BrowserAutomationHosts") {}

let activeHosts: BrowserAutomationHostsControl | null = null;

function heartbeatOptions(options: BrowserAutomationHostSupervisorOptions): BrowserAutomationHostSupervisorOptions {
  const desktop = window.desktopBridge?.preview?.automation;
  return {
    ...options,
    webHeartbeat: !desktop,
    subscribeHeartbeat: (pulse) => {
      const releaseDesktop = desktop?.onHostHeartbeat(pulse);
      const onVisible = () => { if (document.visibilityState === "visible") pulse(); };
      window.addEventListener("focus", pulse);
      document.addEventListener("visibilitychange", onVisible);
      return () => {
        releaseDesktop?.();
        window.removeEventListener("focus", pulse);
        document.removeEventListener("visibilitychange", onVisible);
      };
    },
  };
}

/** Mount adapter; standalone React tests retain scoped DOM timer compatibility. */
export function createBrowserAutomationHostSupervisor(options: BrowserAutomationHostSupervisorOptions): BrowserAutomationHostSupervisor {
  const input = heartbeatOptions(options);
  return activeHosts ? activeHosts.create(input) : new BrowserAutomationHostSupervisor(input);
}

/** Composes browser host ownership without acquiring browser resources before mount. */
export function makeBrowserAutomationHostLayer(runner: BoundaryRunner<never>, wait: (milliseconds: number) => Effect.Effect<void> = Effect.sleep) {
  return Layer.effect(BrowserAutomationHosts, Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope);
    const hosts = new Set<BrowserAutomationHostSupervisor>();
    let closed = false;
    const closeAdmission = () => {
      closed = true;
      for (const host of hosts) host.stop();
      hosts.clear();
    };
    const control: BrowserAutomationHostsControl = {
      create: (options) => {
        if (closed) {
          const stopped = new BrowserAutomationHostSupervisor(options);
          stopped.stop();
          return stopped;
        }
        const host = new BrowserAutomationHostSupervisor(options, { scope, runner, wait, onStop: () => { hosts.delete(host); } });
        hosts.add(host);
        return host;
      },
      closeAdmission,
      dispose: Effect.sync(closeAdmission).pipe(Effect.andThen(Scope.close(scope, Exit.void))),
    };
    activeHosts = control;
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      closeAdmission();
      if (activeHosts === control) activeHosts = null;
    }));
    return control;
  }));
}
