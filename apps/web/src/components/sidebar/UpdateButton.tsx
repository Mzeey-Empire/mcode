import { useEffect, useRef, useState, type ReactElement } from "react";
import { Check, CircleAlert, CircleArrowDown, CircleArrowUp, RefreshCw } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger, type PopoverRootChangeEventDetails } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { friendlyUpdateError } from "@/lib/update-error-message";
import { cn } from "@/lib/utils";
import { useUpdateStore } from "@/stores/updateStore";
import { isNightlyVersion } from "@mcode/contracts/build-stage";
import { deriveUpdateButtonView, updateVersionLabel, type FailedUpdateOperation } from "@/features/updates/update-button-state";
import { MAX_WHATS_NEW_ITEMS } from "@/features/updates/release-notes";
import { decideWhatsNew } from "@/features/updates/whats-new";
import { useWhatsNewStore } from "@/features/updates/whats-new-store";
import { useInstallUpdate, type DesktopAppBridge } from "@/features/updates/use-install-update";
import { ReleaseNotesCard } from "./ReleaseNotesCard";

/** How long "Up to date" holds after a user-started check finds nothing. */
export const UP_TO_DATE_FLASH_MS = 3_000;
/** Hover delay before the release notes card opens. */
export const RELEASE_NOTES_HOVER_DELAY_MS = 300;

// The slot shares the footer with fixed icons, so a narrow sidebar shrinks the label and fades its end.
const SHRINK_CLASS = "min-w-0 max-w-full shrink";
// A hover card or menu sets aria-expanded; the pill keeps its fill instead of the darker toggled-on fill.
const FILLED_CLASS = cn(SHRINK_CLASS, "gap-1.5 px-2 text-caption aria-expanded:bg-selected");
const GHOST_TEXT_CLASS = cn(SHRINK_CLASS, "gap-1.5 px-2 text-caption font-normal text-muted");

/**
 * Sidebar footer update control. One slot walks the whole update lifecycle:
 * check, download, install (asking first when agents are running), retry.
 * Renders nothing outside the desktop shell.
 */
export function UpdateButton() {
  const app = window.desktopBridge?.app;
  if (!app) return null;
  return <DesktopUpdateButton app={app} />;
}

function DesktopUpdateButton({ app }: { app: DesktopAppBridge }) {
  const status = useUpdateStore((s) => s.status);
  const pendingVersion = useUpdateStore((s) => s.pendingVersion);
  const [upToDateFlash, setUpToDateFlash] = useState(false);
  const { install, installing, dialog } = useInstallUpdate(app);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (flashTimer.current) clearTimeout(flashTimer.current);
  }, []);

  // Only a check the user started may flash "Up to date"; background checks resolve silently.
  const check = async () => {
    const result = await app.checkForUpdates();
    if (result.state !== "not-available") return;
    if (flashTimer.current) clearTimeout(flashTimer.current);
    setUpToDateFlash(true);
    flashTimer.current = setTimeout(() => setUpToDateFlash(false), UP_TO_DATE_FLASH_MS);
  };

  const retry = (operation: FailedUpdateOperation) => {
    if (operation === "check") return void check();
    if (operation === "download") return void app.downloadUpdate();
    return void install();
  };

  const view = deriveUpdateButtonView(status, { upToDateFlash, pendingVersion });
  const whatsNew = useWhatsNewPill(app);

  return (
    <>
      {renderSlot()}
      {dialog}
    </>
  );

  function renderSlot(): ReactElement {
    if (installing) {
      return (
        <span
          role="status"
          aria-label="Installing update"
          className={cn("inline-flex h-8 items-center rounded-control bg-selected", FILLED_CLASS)}
        >
          <Spinner size={16} className="text-muted" />
          <span className="text-fade">Installing…</span>
        </span>
      );
    }
    // The pill takes only a resting slot. A background check starts soon after launch, so it must not swap the pill
    // for a spinner and close its card.
    if (whatsNew && (view.kind === "rest" || view.kind === "checking")) return <WhatsNewPill {...whatsNew} />;
    return renderView();
  }

  function renderView(): ReactElement {
    switch (view.kind) {
      case "rest":
        return (
          <IconButton aria-label="Check for updates" shape="round" variant="ghost" onClick={() => void check()}>
            <RefreshCw aria-hidden />
          </IconButton>
        );
      case "checking":
        return (
          <span role="status" aria-label="Checking for updates" className="flex size-8 items-center justify-center">
            <Spinner size={16} className="text-muted" />
          </span>
        );
      case "up-to-date":
        return (
          <span role="status" className={cn("inline-flex h-8 items-center", GHOST_TEXT_CLASS)}>
            <Check className="size-4 shrink-0" aria-hidden />
            <span className="text-fade">Up to date</span>
          </span>
        );
      case "download":
        return (
          <ReleaseNotesHover version={view.version} notes={view.releaseNotes} nightlyTooltip={`Download ${view.version}`}>
            <Button variant="subtle" className={FILLED_CLASS} onClick={() => void app.downloadUpdate()}>
              <CircleArrowDown aria-hidden />
              <span className="flex gap-1.5 text-fade">
                Download
                <VersionText>{view.versionLabel}</VersionText>
              </span>
            </Button>
          </ReleaseNotesHover>
        );
      case "downloading":
        return (
          <span
            role="status"
            aria-label={`Downloading update, ${Math.round(view.percent)}%`}
            className={cn("inline-flex h-8 items-center rounded-control bg-selected", FILLED_CLASS)}
          >
            <ProgressRing percent={view.percent} />
            <span className="text-fade">
              <VersionText>{view.progressLabel}</VersionText>
            </span>
          </span>
        );
      case "install":
        return (
          <ReleaseNotesHover version={view.version} notes={view.releaseNotes} nightlyTooltip={`Install ${view.version}`}>
            <Button variant="subtle" className={FILLED_CLASS} onClick={() => void install()}>
              <CircleArrowUp aria-hidden />
              <span className="flex gap-1.5 text-fade">
                Install
                <VersionText>{view.versionLabel}</VersionText>
              </span>
            </Button>
          </ReleaseNotesHover>
        );
      case "armed":
        return (
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button variant="subtle" className={FILLED_CLASS} />}>
              <CircleArrowUp aria-hidden />
              <span className="text-fade">Installs when idle</span>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="top" align="end">
              <DropdownMenuItem label="Cancel scheduled install" onClick={() => void app.cancelInstallWhenIdle()} />
            </DropdownMenuContent>
          </DropdownMenu>
        );
      case "failed": {
        const friendly = friendlyUpdateError(view.message);
        const operation = view.failedOperation;
        return (
          <Tooltip>
            <TooltipTrigger render={<Button variant="ghost" className={GHOST_TEXT_CLASS} onClick={() => retry(operation)} />}>
              <CircleAlert aria-hidden />
              <span className="text-fade">Retry update</span>
            </TooltipTrigger>
            <TooltipContent className="flex-col items-start gap-0.5">
              <span className="font-medium">{friendly.title}</span>
              <span className="text-muted">{friendly.body}</span>
            </TooltipContent>
          </Tooltip>
        );
      }
    }
  }
}

/** What the sidebar needs to draw the "Updated to" pill. */
interface WhatsNewPillProps {
  readonly version: string;
  readonly notes: string | null;
}

/**
 * The pill and its card for the version that just installed, or null when there is nothing to tell. Opening the card
 * records the version as seen; the pill goes on the next render after the card closes.
 */
function useWhatsNewPill(app: DesktopAppBridge): WhatsNewPillProps | null {
  const version = useUpdateStore((s) => s.version);
  const stage = useUpdateStore((s) => s.stage);
  const previousVersion = useWhatsNewStore((s) => s.previousVersion);
  const notes = useWhatsNewStore((s) => s.notes);
  const seenVersion = useWhatsNewStore((s) => s.seenVersion);
  const acknowledged = useWhatsNewStore((s) => s.acknowledged);
  const load = useWhatsNewStore((s) => s.load);
  const recordSeen = useWhatsNewStore((s) => s.recordSeen);

  // A dev build has no release to tell about, so it neither asks the desktop nor records anything. Until the app
  // version and the build stage arrive there is nothing to decide.
  const release = version !== "" && stage !== null && stage !== "dev";
  useEffect(() => {
    if (release) void load(app);
  }, [app, load, release]);

  const decision = release && previousVersion !== undefined
    ? decideWhatsNew({ seen: seenVersion, previous: previousVersion, current: version, acknowledged })
    : { show: false, record: false };

  useEffect(() => {
    if (decision.record) recordSeen(version);
  }, [decision.record, recordSeen, version]);

  return decision.show ? { version, notes } : null;
}

function WhatsNewPill({ version, notes }: WhatsNewPillProps) {
  const recordSeen = useWhatsNewStore((s) => s.recordSeen);
  const acknowledge = useWhatsNewStore((s) => s.acknowledge);
  return (
    <ReleaseNotesHover
      version={version}
      notes={notes}
      installed
      nightlyTooltip={`Updated to ${version}`}
      onOpenChange={(open) => (open ? recordSeen(version) : acknowledge())}
    >
      <Button variant="ghost" aria-label={`Updated to ${updateVersionLabel(version)}`} className={cn(GHOST_TEXT_CLASS, "justify-normal border-0 whitespace-normal select-auto aria-expanded:bg-selected")}>
        <Check aria-hidden />
        <span className="flex gap-1.5 text-fade">
          <span>Updated to</span>
          <VersionText>{updateVersionLabel(version)}</VersionText>
        </span>
      </Button>
    </ReleaseNotesHover>
  );
}

function VersionText({ children }: { children: string }) {
  return <span className="font-mono text-caption font-normal text-muted [font-variant-ligatures:none]">{children}</span>;
}

interface ReleaseNotesHoverProps {
  readonly version: string;
  readonly notes: string | null;
  /** Full-version tooltip, shown only for nightly builds whose label hides the version. */
  readonly nightlyTooltip: string;
  /** True for the notes of the installed version: the heading names it, it sits centred on its pill, and its list may scroll. */
  readonly installed?: boolean;
  /** Called when the card opens or closes. */
  readonly onOpenChange?: (open: boolean) => void;
  readonly children: ReactElement;
}

function ReleaseNotesHover({ version, notes, nightlyTooltip, installed = false, onOpenChange: onChange, children }: ReleaseNotesHoverProps) {
  const [open, setOpen] = useState(false);
  // Escape from inside the card hands focus back to the trigger; that focus must not reopen it.
  const escaped = useRef(false);
  // The trigger's click downloads or installs; only hover and dismissals move the card.
  const change = (next: boolean) => {
    setOpen(next);
    onChange?.(next);
  };
  const onOpenChange = (next: boolean, details: PopoverRootChangeEventDetails) => {
    if (details.reason === "trigger-press") return;
    escaped.current = details.reason === "escape-key";
    change(next);
  };
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Tooltip disabled={!isNightlyVersion(version)}>
        <TooltipTrigger
          render={
            <PopoverTrigger
              openOnHover
              delay={RELEASE_NOTES_HOVER_DELAY_MS}
              closeDelay={150}
              // Focus opens the card that hover opens, so keyboard users reach it and can Tab into it.
              // A click also focuses, but its download, dialog, or restart replaces the trigger anyway.
              onFocus={() => {
                if (!escaped.current && !open) change(true);
                escaped.current = false;
              }}
              onBlur={() => {
                escaped.current = false;
              }}
              render={children}
            />
          }
        />
        <TooltipContent side="right" className="font-mono">
          {nightlyTooltip}
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        side="top"
        align={installed ? "center" : "end"}
        sideOffset={8}
        collisionPadding={8}
        // The installed card must stay above its pill like the prototype; a short window scrolls its list instead of flipping.
        collisionAvoidance={installed ? { side: "none", align: "shift" } : undefined}
        initialFocus={false}
        data-testid="release-notes-card"
        aria-label={installed ? `What’s new in ${updateVersionLabel(version)}` : undefined}
        className="flex max-h-(--available-height) w-[340px] text-base max-w-(--available-width) flex-col gap-3 rounded-dialog p-4"
      >
        <ReleaseNotesCard version={version} notes={notes} titled={installed} maxItems={installed ? MAX_WHATS_NEW_ITEMS : undefined} />
      </PopoverContent>
    </Popover>
  );
}

const RING_RADIUS = 6;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

function ProgressRing({ percent }: { percent: number }) {
  const clamped = Math.min(100, Math.max(0, percent));
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-4 -rotate-90">
      <circle cx="8" cy="8" r={RING_RADIUS} fill="none" strokeWidth="1.5" className="stroke-control-border" />
      <circle
        cx="8"
        cy="8"
        r={RING_RADIUS}
        fill="none"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={RING_CIRCUMFERENCE * (1 - clamped / 100)}
        className="stroke-ink"
      />
    </svg>
  );
}
