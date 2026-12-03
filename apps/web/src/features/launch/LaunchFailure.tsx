import {
  launchFailureFacts,
  launchFailureRetryable,
  launchFixInstallable,
  type LaunchBridge,
  type LaunchFailure,
  type LaunchFailureFacts,
  type LaunchFix,
} from "@mcode/contracts/launch";
import { Check, ChevronRight, Copy, FolderOpen } from "lucide-react";
import { Fragment, useEffect, useId, useRef, useState } from "react";
import { AnimatedCollapsible } from "@/components/ui/animated-collapsible";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { failureCopy, installLabel } from "./failure-copy";

/** What the failure card needs from the desktop. */
export type FailureControls = Pick<LaunchBridge, "animatesResize" | "quit" | "copyDetails" | "openDataFolder" | "retry" | "installUpdate">;

const COPIED_MS = 2000;

/** The whole card is a window drag handle, so everything the user presses or selects opts out. */
const NO_DRAG = "[-webkit-app-region:no-drag]";

/** A backup's file name, with its timestamp and id, is wider than the 480 px window, so it alone may break inside. */
function PathWrappedAtSeparators({ path }: { readonly path: string }) {
  const folders = path.split(/(?<=[\\/])(?![\\/])/);
  const file = folders.pop() ?? "";
  return (
    <>
      {folders.map((folder, index) => (
        <Fragment key={index}>
          {folder}
          <wbr />
        </Fragment>
      ))}
      <span className="inline-block max-w-full wrap-anywhere">{file}</span>
    </>
  );
}

interface FailureViewProps {
  readonly failure: LaunchFailure;
  /** Whether a newer version can get past the failure, and how far installing it has gone; null when none can. */
  readonly fix: LaunchFix | null;
  readonly controls: FailureControls;
}

/** The button the card leads with; null while Mcode is checking for or installing a fix, so only Quit is left, quietly. */
type Primary = "install" | "retry" | "quit" | null;

function primaryFor(failure: LaunchFailure, fix: LaunchFix | null): Primary {
  if (launchFixInstallable(fix)) return "install";
  if (launchFailureRetryable(failure)) return "retry";
  return fix?.kind === "checking" || fix?.kind === "installing" ? null : "quit";
}

interface CopyProps {
  readonly copied: boolean;
  readonly onCopy: () => void;
}

/** Scrolls inside the card when the window is shorter than the card (see LaunchSurface). */
function Facts({ error, backupPath }: LaunchFailureFacts) {
  return (
    <div
      className={cn("flex flex-col gap-3 rounded-control bg-hover p-3 select-text in-data-[scrolling]:scroll-fade-y", NO_DRAG)}
    >
      <p className="flex flex-col gap-0.5">
        <span className="font-mono text-code wrap-anywhere [font-variant-ligatures:none]">{error}</span>
      </p>
      {backupPath ? (
        <p className="flex flex-col gap-0.5">
          <span className="text-body-small text-muted">Backup</span>
          <span className="font-mono text-code wrap-normal [font-variant-ligatures:none]">
            <PathWrappedAtSeparators path={backupPath} />
          </span>
        </p>
      ) : null}
    </div>
  );
}

function CopyTool({ copied, onCopy }: CopyProps) {
  return (
    <Button
      variant="ghost"
      className={cn("h-7 min-w-0 gap-1.5 px-2 text-muted hover:text-ink", copied && "text-ink", NO_DRAG)}
      onClick={onCopy}
    >
      {copied ? <Check data-icon="inline-start" /> : <Copy data-icon="inline-start" />}
      <span>{copied ? "Copied" : "Copy details"}</span>
    </Button>
  );
}

interface PrimaryButtonProps {
  readonly primary: "install" | "retry";
  readonly installLabel: string | null;
  readonly controls: FailureControls;
}

function PrimaryButton({ primary, installLabel: label, controls }: PrimaryButtonProps) {
  return (
    <Button variant="ink" className={NO_DRAG} onClick={() => void (primary === "retry" ? controls.retry() : controls.installUpdate())}>
      {primary === "retry" ? "Try again" : label}
    </Button>
  );
}

/**
 * The failure card's content: what happened and what to do, a Details panel with the error, the backup and the tools
 * (Copy details, Open data folder), and the button row. The primary button is Install when a newer version can be
 * installed, else Try again when starting again can help, else Quit; nothing is primary while Mcode checks for or
 * installs a newer version. The caller supplies the card around it.
 */
export function FailureView({ failure, fix, controls }: FailureViewProps) {
  const { title, sentence, working } = failureCopy(failure, fix);
  const primary = primaryFor(failure, fix);
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const panelId = useId();

  useEffect(() => () => clearTimeout(copiedTimer.current), []);

  async function copyDetails() {
    await controls.copyDetails();
    setCopied(true);
    clearTimeout(copiedTimer.current);
    copiedTimer.current = setTimeout(() => setCopied(false), COPIED_MS);
  }

  return (
    <>
      <div className="flex flex-col gap-2">
        <h1 className="text-lg font-semibold">{title}</h1>
        <p className="text-body text-pretty">
          {sentence}
          {working ? <Spinner size={16} role="status" aria-label={working} className="ml-2 inline-block align-[-3px] text-muted" /> : null}
        </p>
      </div>
      <AnimatedCollapsible
        open={open}
        // Where the window resizes in one step, animating the panel's height would resize it every frame; the card fades its contents instead.
        className={cn(
          // While the window is shorter than the card, the panel gives up height and its error box scrolls (see LaunchSurface).
          "in-data-[scrolling]:min-h-0 in-data-[scrolling]:[&>div]:flex in-data-[scrolling]:[&>div]:flex-col",
          controls.animatesResize
            ? "[&>div]:transition-opacity [&>div]:duration-(--duration-standard) [&>div]:ease-(--ease-standard) motion-reduce:[&>div]:duration-(--duration-fast)"
            : "transition-none",
          controls.animatesResize && !open && "[&>div]:opacity-0",
        )}
      >
        <div id={panelId} className="flex flex-col gap-3 pt-4 in-data-[scrolling]:min-h-0">
          <Facts {...launchFailureFacts(failure)} />
          <div className="-ml-2 flex flex-wrap gap-1">
            <CopyTool copied={copied} onCopy={() => void copyDetails()} />
            <Button
              variant="ghost"
              className={cn("h-7 gap-1.5 px-2 text-muted hover:text-ink", NO_DRAG)}
              onClick={() => void controls.openDataFolder()}
            >
              <FolderOpen data-icon="inline-start" />
              Open data folder
            </Button>
          </div>
        </div>
      </AnimatedCollapsible>
      <div className="mt-4 flex items-center justify-end gap-2 border-t border-border pt-4">
        <Button
          variant="ghost"
          className={cn("mr-auto pl-2 text-muted hover:text-ink", NO_DRAG)}
          aria-expanded={open}
          aria-controls={panelId}
          onClick={() => setOpen((wasOpen) => !wasOpen)}
        >
          <ChevronRight
            className={cn(
              "transition-[transform] duration-(--duration-fast) ease-(--ease-standard) motion-reduce:transition-none",
              open && "transform-[rotate(90deg)]",
            )}
          />
          <span>Details</span>
        </Button>
        <Button variant={primary === "quit" ? "ink" : "ghost"} className={NO_DRAG} onClick={() => void controls.quit()}>
          Quit
        </Button>
        {primary === "install" || primary === "retry" ? <PrimaryButton primary={primary} installLabel={installLabel(fix)} controls={controls} /> : null}
      </div>
    </>
  );
}