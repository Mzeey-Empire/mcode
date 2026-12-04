import type { LaunchFailure } from "@mcode/contracts/launch";
import type { StartupRefusal } from "@mcode/contracts/startup-failure";

/** What the failure card says about one cause: a title, and one sentence on the state of the data and what to do next. */
export interface FailureCopy {
  readonly title: string;
  readonly sentence: string;
}

const REPORT_IT = "Copy the details and report the problem.";

const FAILURE_COPY = {
  "migration-failed": {
    title: "Mcode couldn’t update your data",
    sentence: `Your data is unchanged. ${REPORT_IT}`,
  },
  "database-newer": {
    title: "Mcode cannot open this data",
    sentence: "A newer version of Mcode updated this data. Install it to open your data here.",
  },
  "database-busy": {
    title: "Mcode couldn’t update your data",
    sentence: "Another Mcode is using your data. Quit it, then try again.",
  },
  "disk-full": {
    title: "Mcode couldn’t update your data",
    sentence: "Your disk is full. Free some space, then try again.",
  },
  "database-unreadable": {
    title: "Mcode cannot read your data",
    sentence: `Your data is unchanged. ${REPORT_IT}`,
  },
  "database-unknown-history": {
    title: "Mcode cannot open this data",
    sentence: `Mcode cannot tell which version made this data, so it left it unchanged. ${REPORT_IT}`,
  },
  "migration-mismatch": {
    title: "Mcode cannot open this data",
    sentence: `A different build of Mcode updated this data, so it was left unchanged. ${REPORT_IT}`,
  },
  "ledger-damaged": {
    title: "Mcode couldn’t update your data",
    sentence: `The record of past updates is damaged, so your data was left unchanged. ${REPORT_IT}`,
  },
  unexpected: {
    title: "Mcode couldn’t start",
    sentence: "Something went wrong while starting. Try again, or copy the details and report the problem.",
  },
} as const satisfies Record<StartupRefusal["kind"] | "unexpected", FailureCopy>;

/** The title and sentence the failure card shows for a failure. */
export function failureCopy(failure: LaunchFailure): FailureCopy {
  return FAILURE_COPY[failure.kind === "unexpected" ? "unexpected" : failure.refusal.kind];
}
