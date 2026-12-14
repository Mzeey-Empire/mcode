import * as NodeWorkerThreads from "node:worker_threads";
import { logger } from "@mcode/shared";
import { ServerWorkTrace } from "../../../runtime/diagnostics/server-work-trace.js";

export {
  eventApplyType,
  ServerWorkTrace,
  type EventApplyType,
  type ServerWorkPhase,
  type ServerWorkTraceReport,
} from "../../../runtime/diagnostics/server-work-trace.js";

/** Trace only the server loop; writer-worker delays are not server stalls. */
export const serverWorkTrace = NodeWorkerThreads.isMainThread && process.env.MCODE_SERVER_WORK_TRACE === "1"
  ? new ServerWorkTrace((report) => logger.warn("Server work trace", report))
  : null;

serverWorkTrace?.start();
