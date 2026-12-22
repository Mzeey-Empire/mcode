import { startTimeout } from "@mcode/shared/effect";
import { useEffect, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { Check, CircleAlert, CircleArrowDown, CircleArrowUp, RefreshCw } from "lucide-react";
import { Button, IconButton } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger, type PopoverRootChangeEventDetails } from "@/components/ui/popover";
import { Spinner } from "@/components/ui/spinner";
import { SETTINGS_SIDEBAR_ROW_CLASS } from "@/components/settings/settings-sidebar-row";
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
const FILLED_CLASS = cn(SHRINK_CLASS, "gap-1.5 px-2 text-body-small aria-expanded:bg-selected");
const GHOST_TEXT_CLASS = cn(SHRINK_CLASS, "gap-1.5 px-2 text-body-small font-normal text-muted");
// In the Settings sidebar the control is a full-width row on the nav rows' own padding and icon column.
// A hover card or menu keeps the hover fill while it is open.
const SETTINGS_ROW_CLASS = cn(SETTINGS_SIDEBAR_ROW_CLASS, "aria-expanded:bg-hover aria-expanded:text-ink [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4");
// A row that reports progress and takes no click.
const SETTINGS_STATUS_ROW_CLASS = cn(SETTINGS_ROW_CLASS, "cursor-default hover:bg-transparent hover:text-muted");

/** Where the control sits: the app footer's compact icon strip, or a full-width row of the Settings sidebar. */
export type UpdateButtonPresentation = "compact" | "settings";

/**
 * Sidebar footer update control. One slot walks the whole update lifecycle:
 * check, download, install (asking first when agents are running), retry.
 * Renders nothing outside the desktop shell.
 */
export function UpdateButton({ presentation = "compact" }: { readonly presentation?: UpdateButtonPresentation }) {
  const app = window.desktopBridge?.app;
  if (!app) return null;
  return <DesktopUpdateButton app={app} presentation={presentation} />;
}

/** A Settings-sidebar row that acts. An update waiting on the person shows a primary dot, not a separate pill shape. */
function SettingsRowButton({ icon, label, offer = false, className, ...props }: Omit<ComponentProps<"button">, "children"> & {
  readonly icon: ReactNode;
  readonly label: string;
  readonly offer?: boolean;
}) {
  return (
    <button type="button" className={cn(SETTINGS_ROW_CLASS, offer && "text-ink", className)} {...props}>
      {icon}
      <span className="min-w-0 text-fade">{label}</span>
      {offer ? <span aria-hidden className="ml-auto size-1.5 shrink-0 rounded-full bg-primary" /> : null}
    </button>
  );
}

/** A Settings-sidebar row that only reports what is happening. */
function SettingsRowStatus({ icon, label, ...props }: Omit<ComponentProps<"span">, "children"> & {
  readonly icon: ReactNode;
  readonly label: string;
}) {
  return (
    <span role="status" className={SETTINGS_STATUS_ROW_CLASS} {...props}>
      {icon}
      <span className="min-w-0 text-fade">{label}</span>
    </span>
  );
}

function DesktopUpdateButton({ app, presentation }: { app: DesktopAppBridge; presentation: UpdateButtonPresentation }) {
  const status = useUpdateStore((s) => s.status);
  const pendingVersion = useUpdateStore((s) => s.pendingVersion);
  const [upToDateFlash, setUpToDateFlash] = useState(false);
  const { install, installing, dialog } = useInstallUpdate(app);
  const cancelFlashTimer = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    cancelFlashTimer.current?.();
  }, []);

  // Only a check the user started may flash "Up to date"; background checks resolve silently.
  const check = async () => {
    const result = await app.checkForUpdates();
    if (result.state !== "not-available") return;
    cancelFlashTimer.current?.();
    setUpToDateFlash(true);
    cancelFlashTimer.current = startTimeout(UP_TO_DATE_FLASH_MS, () => setUpToDateFlash(false));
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
    if (installing && presentation === "settings") {
      return <SettingsRowStatus aria-label="Installing update" icon={<Spinner size={16} className="text-muted" />} label="Installing…" />;
    }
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
    // A background check starts soon after launch; swapping the pill for its spinner would close an open card.
    if (whatsNew && (view.kind === "rest" || view.kind === "checking")) return <WhatsNewPill {...whatsNew} presentation={presentation} />;
    return presentation === "settings" ? renderSettingsView() : renderView();
  }

  function renderSettingsView(): ReactElement {
    switch (view.kind) {
      case "rest":
        return <SettingsRowButton icon={<RefreshCw aria-hidden />} label="Check for updates" onClick={() => void check()} />;
      case "checking":
        return <SettingsRowStatus aria-label="Checking for updates" icon={<Spinner size={16} className="text-muted" />} label="Checking for updates…" />;
      case "up-to-date":
        return <SettingsRowStatus icon={<Check aria-hidden />} label="Up to date" />;
      case "download":
        return (
          <ReleaseNotesHover version={view.version} notes={view.releaseNotes} nightlyTooltip={`Download ${view.version}`}>
            <SettingsRowButton offer icon={<CircleArrowDown aria-hidden />} label={`Download ${view.versionLabel}`} onClick={() => void app.downloadUpdate()} />
          </ReleaseNotesHover>
        );
      case "downloading":
        return (
          <SettingsRowStatus
            aria-label={`Downloading update, ${Math.round(view.percent)}%`}
            icon={<ProgressRing percent={view.percent} />}
            label={view.progressLabel}
          />
        );
      case "install":
        return (
          <ReleaseNotesHover version={view.version} notes={view.releaseNotes} nightlyTooltip={`Install ${view.version}`}>
            <SettingsRowButton offer icon={<CircleArrowUp aria-hidden />} label={`Install ${view.versionLabel}`} onClick={() => void install()} />
          </ReleaseNotesHover>
        );
      case "armed":
        return (
          <DropdownMenu>
            <DropdownMenuTrigger render={<SettingsRowButton offer icon={<CircleArrowUp aria-hidden />} label="Installs when idle" />} />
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
            <TooltipTrigger render={<SettingsRowButton icon={<CircleAlert aria-hidden />} label="Retry update" onClick={() => retry(operation)} />} />
            <TooltipContent className="flex-col items-start gap-0.5">
              <span className="font-medium">{friendly.title}</span>
              <span className="text-muted">{friendly.body}</span>
            </TooltipContent>
          </Tooltip>
        );
      }
    }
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

interface WhatsNewPillProps {
  readonly version: string;
  readonly notes: string | null;
}

/** The "What's new" pill, plus where it sits. */
interface WhatsNewPillViewProps extends WhatsNewPillProps {
  readonly presentation: UpdateButtonPresentation;
}

function useWhatsNewPill(app: DesktopAppBridge): WhatsNewPillProps | null {
  const version = useUpdateStore((s) => s.version);
  const stage = useUpdateStore((s) => s.stage);
  const freshInstall = useWhatsNewStore((s) => s.freshInstall);
  const notes = useWhatsNewStore((s) => s.notes);
  const seenVersion = useWhatsNewStore((s) => s.seenVersion);
  const acknowledged = useWhatsNewStore((s) => s.acknowledged);
  const load = useWhatsNewStore((s) => s.load);
  const recordSeen = useWhatsNewStore((s) => s.recordSeen);

  const release = version !== "" && stage !== null && stage !== "dev";
  useEffect(() => {
    if (release) void load(app);
  }, [app, load, release]);

  const decision = release && freshInstall !== undefined
    ? decideWhatsNew({ seen: seenVersion, freshInstall, current: version, acknowledged })
    : { show: false, record: false };

  useEffect(() => {
    if (decision.record) recordSeen(version);
  }, [decision.record, recordSeen, version]);

  return decision.show ? { version, notes } : null;
}

function WhatsNewPill({ version, notes, presentation }: WhatsNewPillViewProps) {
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
      {presentation === "settings" ? (
        <SettingsRowButton icon={<Check aria-hidden />} label={`Updated to ${updateVersionLabel(version)}`} />
      ) : (
        <Button variant="ghost" aria-label={`Updated to ${updateVersionLabel(version)}`} className={cn(GHOST_TEXT_CLASS, "justify-normal border-0 whitespace-normal select-auto aria-expanded:bg-selected")}>
          <Check aria-hidden />
          <span className="flex gap-1.5 text-fade">
            <span>Updated to</span>
            <VersionText>{updateVersionLabel(version)}</VersionText>
          </span>
        </Button>
      )}
    </ReleaseNotesHover>
  );
}

function VersionText({ children }: { children: string }) {
  return <span className="font-mono text-body-small font-normal text-muted [font-variant-ligatures:none]">{children}</span>;
}

interface ReleaseNotesHoverProps {
  readonly version: string;
  readonly notes: string | null;
  /** Full-version tooltip, shown only for nightly builds whose label hides the version. */
  readonly nightlyTooltip: string;
  readonly installed?: boolean;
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
        // A short window scrolls the installed card's list rather than flipping the card below its pill.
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
