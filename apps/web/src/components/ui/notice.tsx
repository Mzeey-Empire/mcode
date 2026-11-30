import { useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  CloseIcon,
  CollapseIcon,
  ConfirmedIcon,
  ErrorIcon,
  ExpandIcon,
  InfoIcon,
  WarningIcon,
} from "@/components/ui/icon-map";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

/** The four notice tones from the Paper Feedback board. */
export type NoticeTone = "info" | "warning" | "error" | "success";

const TONE_ICON = {
  info: { Icon: InfoIcon, className: "text-info" },
  warning: { Icon: WarningIcon, className: "text-warning" },
  error: { Icon: ErrorIcon, className: "text-error" },
  success: { Icon: ConfirmedIcon, className: "text-success" },
} as const;

/** The single action a notice offers. */
export interface NoticeAction {
  label: string;
  onClick: () => void;
  /**
   * `neutral` when another control on screen is already the amber next step,
   * for example the composer's Send. `outline` is the quietest: a small bordered button for a retry
   * beside a dialog's own primary. Defaults to `primary`.
   */
  emphasis?: "primary" | "neutral" | "outline";
  /** Leads the label, such as a retry arrow. */
  icon?: ReactNode;
  /** Shows a spinner and blocks presses while the action runs. */
  loading?: boolean;
}

const ACTION_VARIANT = { primary: "default", neutral: "secondary", outline: "outline" } as const;

function NoticeActionButton({ action }: { action: NoticeAction }) {
  return (
    <Button type="button" size="compact" variant={ACTION_VARIANT[action.emphasis ?? "primary"]} loading={action.loading} onClick={action.onClick}>
      {action.icon}
      {action.label}
    </Button>
  );
}

/**
 * `card` is the bordered panel. `inline` drops the border, fill and padding so the notice sits in a
 * form like a line of text, and moves the raw `more` text behind a "Details" text button. An inline
 * notice offers no dismiss button.
 */
export type NoticeAppearance = "card" | "inline";

/** Props for {@link Notice}. */
export interface NoticeProps {
  tone: NoticeTone;
  /** Defaults to `card`. */
  appearance?: NoticeAppearance;
  title: ReactNode;
  detail?: ReactNode;
  /** One primary action. A notice never offers a second. */
  action?: NoticeAction;
  /** Replaces the tone icon with a spinner while the notice's condition resolves. */
  busy?: boolean;
  /** Hides the detail behind a disclosure button until the user opens it. */
  collapsible?: boolean;
  /**
   * Extra text, such as a raw error, kept behind a disclosure button while the detail stays visible.
   * Use `collapsible` instead when the detail itself should be hidden.
   */
  more?: ReactNode;
  onDismiss?: () => void;
  dismissLabel?: string;
  className?: string;
  "data-testid"?: string;
}

function NoticeIcon({ tone, busy }: { tone: NoticeTone; busy: boolean }) {
  const { Icon, className } = TONE_ICON[tone];
  return (
    <span className="flex size-5 shrink-0 items-center justify-center">
      {busy ? <Spinner size={16} className="text-muted" /> : <Icon size={20} aria-hidden className={className} />}
    </span>
  );
}

function NoticeDisclosure({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-compact"
      aria-expanded={open}
      aria-label={open ? "Hide details" : "Show details"}
      onClick={onToggle}
      className="text-muted"
    >
      {open ? <CollapseIcon aria-hidden /> : <ExpandIcon aria-hidden />}
    </Button>
  );
}

function NoticeAction({ action }: { action: NoticeAction }) {
  return (
    <div className="pl-8 pt-1">
      <NoticeActionButton action={action} />
    </div>
  );
}

interface NoticeHeaderProps {
  tone: NoticeTone;
  title: ReactNode;
  busy?: boolean;
  disclosure: { open: boolean; onToggle: () => void } | null;
  onDismiss?: () => void;
  dismissLabel?: string;
}

function NoticeHeader({ tone, title, busy = false, disclosure, onDismiss, dismissLabel = "Dismiss" }: NoticeHeaderProps) {
  return (
    <div className="flex items-center gap-3">
      <NoticeIcon tone={tone} busy={busy} />
      <div className="min-w-0 flex-1 text-body font-medium text-ink">{title}</div>
      {disclosure ? <NoticeDisclosure open={disclosure.open} onToggle={disclosure.onToggle} /> : null}
      {onDismiss ? (
        <Button type="button" variant="ghost" size="icon-compact" aria-label={dismissLabel} onClick={onDismiss} className="text-muted">
          <CloseIcon aria-hidden />
        </Button>
      ) : null}
    </div>
  );
}

function disclosureState({ detail, collapsible, more, open }: { detail: ReactNode; collapsible: boolean; more: ReactNode; open: boolean }) {
  const hasDetail = detail !== undefined;
  const hasMore = more !== undefined;
  return {
    canCollapse: (collapsible && hasDetail) || hasMore,
    showDetail: hasDetail && (!collapsible || open),
    showMore: hasMore && open,
  };
}

function InlineNoticeIcon({ tone, busy }: { tone: NoticeTone; busy: boolean }) {
  const { Icon, className } = TONE_ICON[tone];
  return (
    <span className="flex h-[1.4em] shrink-0 items-center text-body">
      {busy ? <Spinner size={16} className="text-muted" /> : <Icon size={16} aria-hidden className={className} />}
    </span>
  );
}

function DetailsToggle({ open, onToggle }: { open: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      className="inline-flex items-center gap-1 rounded-sm text-caption text-muted transition-colors hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
    >
      Details
      <CollapseIcon size={14} aria-hidden className={cn("transition-transform duration-(--duration-fast)", open && "rotate-180")} />
    </button>
  );
}

const RAW_TEXT_CLASS = "rounded-control bg-page px-3 py-2.5 font-mono text-caption break-all whitespace-pre-wrap text-muted";

/**
 * A Details button that opens raw text under it, for a message that is not a notice, such as the error line under a
 * field. The caller sets the indent, because the button and the text sit in the caller's own column.
 */
export function RawDetails({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <DetailsToggle open={open} onToggle={() => setOpen((value) => !value)} />
      {open ? <div className={cn("self-stretch", RAW_TEXT_CLASS)}>{children}</div> : null}
    </>
  );
}

interface InlineNoticeBodyProps {
  tone: NoticeTone;
  title: ReactNode;
  detail: ReactNode;
  busy: boolean;
  action: NoticeAction | undefined;
  more: ReactNode;
  showDetail: boolean;
  showMore: boolean;
  /** Present when a Details button should show. */
  disclosure: { open: boolean; onToggle: () => void } | null;
}

function InlineNoticeBody({ tone, title, detail, busy, action, more, showDetail, showMore, disclosure }: InlineNoticeBodyProps) {
  return (
    <>
      <div className="flex items-start gap-2">
        <InlineNoticeIcon tone={tone} busy={busy} />
        <div className="min-w-0 flex-1 text-body font-medium text-ink">{title}</div>
      </div>
      {showDetail ? <div className="pl-6 text-body-small text-pretty text-muted">{detail}</div> : null}
      {action || disclosure ? (
        <div className="flex items-center gap-3 pl-6">
          {action ? <NoticeActionButton action={action} /> : null}
          {disclosure ? <DetailsToggle open={disclosure.open} onToggle={disclosure.onToggle} /> : null}
        </div>
      ) : null}
      {showMore ? <div className={cn("ml-6", RAW_TEXT_CLASS)}>{more}</div> : null}
    </>
  );
}

/**
 * Notice: tone icon, title, detail and one action. The default `card` appearance sits on the panel
 * surface; `inline` is borderless text for use inside a form or dialog body.
 * Errors announce assertively; every other tone announces politely.
 */
export function Notice({ tone, appearance = "card", title, detail, action, busy = false, collapsible = false, more, onDismiss, dismissLabel, className, "data-testid": testId }: NoticeProps) {
  const [open, setOpen] = useState(false);
  const { canCollapse, showDetail, showMore } = disclosureState({ detail, collapsible, more, open });
  const disclosure = canCollapse ? { open, onToggle: () => setOpen((value) => !value) } : null;
  const role = tone === "error" ? "alert" : "status";

  if (appearance === "inline") {
    return (
      <div role={role} data-tone={tone} data-testid={testId} className={cn("flex flex-col gap-1.5", className)}>
        <InlineNoticeBody tone={tone} title={title} detail={detail} busy={busy} action={action} more={more} showDetail={showDetail} showMore={showMore} disclosure={disclosure} />
      </div>
    );
  }

  return (
    <div
      role={role}
      data-tone={tone}
      data-testid={testId}
      className={cn("flex flex-col gap-2 rounded-xl border border-border bg-panel p-4", className)}
    >
      <NoticeHeader
        tone={tone}
        title={title}
        busy={busy}
        disclosure={disclosure}
        onDismiss={onDismiss}
        dismissLabel={dismissLabel}
      />
      {showDetail ? <div className="pl-8 text-body-small text-muted">{detail}</div> : null}
      {showMore ? <div className="pl-8 font-mono text-caption break-words text-muted">{more}</div> : null}
      {action ? <NoticeAction action={action} /> : null}
    </div>
  );
}
