import { vi } from "vitest";
import { ProcessStartWorkerClient, type ProcessStartWorkerInbound, type ProcessStartWorkerOutbound } from "../../../runtime/process/process-start-worker-client.js";

/** Exercise the process client's shutdown protocol without starting an OS process. */
export function fakeProcessWorker(): ProcessStartWorkerClient {
  const events = new EventTarget();
  const pid = 91001;
  let running = false;
  const reply = (data: ProcessStartWorkerOutbound) => {
    queueMicrotask(() => events.dispatchEvent(new MessageEvent("message", { data })));
  };
  const worker = Object.assign(events, {
    onmessage: null,
    onmessageerror: null,
    onerror: null,
    terminate: () => {},
    postMessage: (message: ProcessStartWorkerInbound) => {
      if (message.kind === "open") {
        running = true;
        reply({ id: message.id, pid });
      } else if (message.kind === "stop") {
        running = false;
        reply({ id: message.id, exited: true });
      } else {
        throw new Error("Unexpected process worker request");
      }
    },
  });
  vi.spyOn(process, "kill").mockImplementation((target) => {
    if (target !== pid) throw new Error("Unexpected process id");
    if (running) return true;
    throw Object.assign(new Error("Process exited"), { code: "ESRCH" });
  });
  return new ProcessStartWorkerClient(() => worker);
}
