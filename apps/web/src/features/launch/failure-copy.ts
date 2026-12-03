import type { LaunchFailure, LaunchFix } from "@mcode/contracts/launch";
import type { StartupRefusal } from "@mcode/contracts/startup-failure";

/** What the failure card says about one cause: a title, and one sentence on the state of the data and what to do next. */
export interface FailureCopy {
  readonly title: string;
  readonly sentence: string;
  /** The accessible name of the spinner that follows the sentence while Mcode works on a fix; null when nothing is running. */
  readonly working: string | null;
}

/** The sentence a fix state puts in place of the cause's own. `{version}` is filled from the fix. */
interface FixLine {
  readonly sentence: string;
  readonly working?: string;
}

type FixLines = { readonly [Kind in LaunchFix["kind"]]?: FixLine };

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
} as const satisfies Record<StartupRefusal["kind"] | "unexpected", Omit<FailureCopy, "working">>;

/** What each fix state says, for the two causes a newer version can fix. A fix state not listed here leaves the cause's own sentence. */
const FIX_LINES = {
  "migration-failed": {
    checking: { sentence: "Your data is unchanged. Looking for a newer version that fixes this…", working: "Checking for a newer version" },
    found: { sentence: "Your data is unchanged. Mcode {version} is out and may fix this." },
    none: { sentence: `Your data is unchanged. No fix is out yet. ${REPORT_IT}` },
    "check-failed": { sentence: `Your data is unchanged. Mcode couldn’t check for a newer version. ${REPORT_IT}` },
    installing: { sentence: "Your data is unchanged. Installing {version}…", working: "Installing {version}" },
    "install-failed": { sentence: `Your data is unchanged. Mcode couldn’t install the newer version. ${REPORT_IT}` },
  },
  "database-newer": {
    installing: { sentence: "Installing the latest version…", working: "Installing the latest version" },
    "install-failed": { sentence: "Mcode couldn’t install the latest version. Install it yourself to open your data here." },
  },
} as const satisfies Partial<Record<StartupRefusal["kind"], FixLines>>;

type FixedCause = keyof typeof FIX_LINES;

const isFixedCause = (cause: string): cause is FixedCause => cause in FIX_LINES;

function fixLine(cause: StartupRefusal["kind"] | "unexpected", fix: LaunchFix | null): FixLine | null {
  if (!fix || !isFixedCause(cause)) return null;
  const lines: FixLines = FIX_LINES[cause];
  return lines[fix.kind] ?? null;
}

const fillVersion = (text: string, fix: LaunchFix | null): string =>
  text.replace("{version}", fix && "version" in fix && fix.version ? fix.version : "the newer version");

/** The title, sentence and spinner name the failure card shows for a failure and the state of its newer-version fix. */
export function failureCopy(failure: LaunchFailure, fix: LaunchFix | null): FailureCopy {
  const cause = failure.kind === "unexpected" ? "unexpected" : failure.refusal.kind;
  const own = FAILURE_COPY[cause];
  const line = fixLine(cause, fix);
  return {
    title: own.title,
    sentence: line ? fillVersion(line.sentence, fix) : own.sentence,
    working: line?.working ? fillVersion(line.working, fix) : null,
  };
}

/** The label of the primary button that installs the version a fix offers, or null while no version is on offer. */
export function installLabel(fix: LaunchFix | null): string | null {
  if (fix?.kind === "found") return `Install ${fix.version}`;
  return fix?.kind === "latest" ? "Install latest version" : null;
}
