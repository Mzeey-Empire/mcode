import { getTransport } from "@/transport";
import { startTimeout } from "@mcode/shared/effect";
import { usePlanStore } from "@/stores/planStore";
import { planDraftSessions } from "@/transport/planDraftSessionsLayer";
import { PlanSaveScheduler } from "./plan-save-scheduler";

/** The thread's plan save scheduler, created on first use and kept for the session. */
export function planSaveScheduler(threadId: string): PlanSaveScheduler {
  return planDraftSessions().scheduler(threadId, () => new PlanSaveScheduler(threadId, {
    save: (payload) => getTransport().savePlanVersion(payload),
    onVersion: (version) => usePlanStore.getState().addPlan(threadId, version),
    newId: () => crypto.randomUUID(),
    startTimeout,
  }));
}
