import type { StackMergeScope } from "@mcode/contracts/models/pull-request-stack";
import type { PullRequestMergeMethod } from "@mcode/contracts/pull-requests";
import { CircleCheck, CircleX, GitPullRequestDraft, Info, Layers, Shield } from "lucide-react";
import { useId, type ReactElement, type ReactNode, type Ref } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenuGroup,
  DropdownMenuGroupLabel,
  DropdownMenuItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { Spinner } from "@/components/ui/spinner";
import { SplitButton } from "@/components/ui/split-button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { ArmedMerge } from "../hooks/useMergeArming";
import {
  pullRequestArmedMergeLabel,
  type PullRequestMergeBarAction,
  type PullRequestMergeBarStack,
  type PullRequestMergeBarStatus,
  type PullRequestMergeMethodCopy,
} from "../lib/pull-request-merge-bar";

function Glyph({ glyph, tone }: Pick<PullRequestMergeBarStatus, "glyph" | "tone">): ReactElement {
  const base = "size-3.5 shrink-0";
  if (glyph === "running") return <Spinner size={12} className="text-muted" />;
  if (glyph === "draft") return <GitPullRequestDraft aria-hidden className={cn(base, "text-muted")} />;
  if (glyph === "info") return <Info aria-hidden className={cn(base, "text-muted")} />;
  if (glyph === "ready") return <CircleCheck aria-hidden className={cn(base, "text-success")} />;
  if (glyph === "stack") return <Layers aria-hidden className={cn(base, "text-success")} />;
  return <CircleX aria-hidden className={cn(base, tone === "error" ? "text-(--pr-fail)" : "text-muted")} />;
}

/** The bar's left side: an icon, what the pull request is waiting on, and a quieter line beneath. */
export function PullRequestMergeBarStatusView({
  status,
  stale,
}: {
  status: PullRequestMergeBarStatus;
  stale: boolean;
}): ReactElement {
  // A stale view mutes the failure's text and keeps its icon, so the bar never shouts about data it cannot vouch for.
  const textTone = stale && status.tone === "error" ? "text-muted" : "text-ink";
  return (
    <span role="status" className="flex min-w-0 flex-1 items-center gap-2.5">
      <Glyph glyph={status.glyph} tone={status.tone} />
      <span className="flex min-w-0 flex-col">
        <span className={cn("min-w-0 text-fade text-compact leading-4.5 font-medium", textTone)}>{status.text}</span>
        {status.subText ? <span className="min-w-0 text-fade text-caption text-muted">{status.subText}</span> : null}
      </span>
    </span>
  );
}

/**
 * Explains a disabled action on hover, since a disabled button takes no pointer events itself, and in its
 * accessible description for keyboard and screen reader users.
 */
function Reasoned({ reason, children }: { reason: string | null; children: (describedBy: string | undefined) => ReactNode }): ReactElement {
  const reasonId = useId();
  if (!reason) return <>{children(undefined)}</>;
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="inline-flex shrink-0" />}>{children(reasonId)}</TooltipTrigger>
      <TooltipContent>{reason}</TooltipContent>
      <span id={reasonId} hidden>
        {reason}
      </span>
    </Tooltip>
  );
}

interface MergeMenuProps {
  methods: readonly PullRequestMergeMethodCopy[];
  method: PullRequestMergeMethod;
  onSelectMethod: (method: PullRequestMergeMethod) => void;
  /** Present only for a viewer who can bypass while Merge when ready is the button. */
  onMergeNow: (() => void) | null;
  /** Present only for a merge of a pull request in a GitHub stack, which can take this pull request or the stack. */
  scope: { stack: PullRequestMergeBarStack; onSelect: (scope: StackMergeScope) => void } | null;
}

/** The choice of what a stacked merge takes. Naming the pull requests lets the viewer confirm them before the click. */
function ScopeGroup({ stack, onSelect }: { stack: PullRequestMergeBarStack; onSelect: (scope: StackMergeScope) => void }): ReactElement {
  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuGroupLabel>Merge</DropdownMenuGroupLabel>
        <DropdownMenuItem
          label="This pull request"
          description={stack.ownText}
          checked={stack.scope === "pull-request"}
          onClick={() => onSelect("pull-request")}
        />
        <DropdownMenuItem
          label="The whole stack"
          description={stack.wholeDisabledReason ?? stack.wholeText}
          checked={stack.scope === "stack"}
          disabledReason={stack.wholeDisabledReason}
          onClick={() => onSelect("stack")}
        />
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
    </>
  );
}

function MergeMenu({ methods, method, onSelectMethod, onMergeNow, scope }: MergeMenuProps): ReactElement {
  return (
    <>
      {scope ? <ScopeGroup stack={scope.stack} onSelect={scope.onSelect} /> : null}
      <DropdownMenuGroup>
        <DropdownMenuGroupLabel>Method</DropdownMenuGroupLabel>
        {methods.map((entry) => (
          <DropdownMenuItem
            key={entry.method}
            label={entry.menu}
            description={entry.description}
            checked={entry.method === method}
            onClick={() => onSelectMethod(entry.method)}
          />
        ))}
      </DropdownMenuGroup>
      {onMergeNow ? (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuGroup>
            <DropdownMenuItem label="Merge now, without waiting" icon={<Shield />} onClick={onMergeNow} />
          </DropdownMenuGroup>
        </>
      ) : null}
    </>
  );
}

type SplitAction = Extract<PullRequestMergeBarAction, { kind: "merge" | "schedule" | "merge-now" }>;

function splitLabel(action: SplitAction, armed: ArmedMerge | null): string {
  if (!armed) return action.label;
  return pullRequestArmedMergeLabel(action.label, armed.now);
}

function splitVariant(action: SplitAction): "default" | "outline" {
  if (action.kind === "merge-now") return "outline";
  return action.kind === "merge" && action.style === "bypass" ? "outline" : "default";
}

/** The shape of {@link PullRequestMergeBarActionView}'s props. */
export interface PullRequestMergeBarActionViewProps {
  action: PullRequestMergeBarAction;
  method: PullRequestMergeMethod;
  methods: readonly PullRequestMergeMethodCopy[];
  armed: ArmedMerge | null;
  /** Why the action cannot be used right now, or null when it can. */
  blockedReason: string | null;
  /** The action is blocked with no explanation to give, such as while a failure notice waits above the bar. */
  held: boolean;
  /** The action's mutation is in flight. */
  busy: boolean;
  mainRef: Ref<HTMLButtonElement>;
  onMain: () => void;
  onSelectMethod: (method: PullRequestMergeMethod) => void;
  /** What a merge of a stacked pull request takes, or null when it is not stacked. */
  stack: PullRequestMergeBarStack | null;
  onSelectScope: (scope: StackMergeScope) => void;
  onMergeNow: () => void;
  onCancelAutoMerge: () => void;
  onReadyForReview: () => void;
}

function SplitAction(props: PullRequestMergeBarActionViewProps & { action: SplitAction }): ReactElement {
  const { action, armed, busy, held, blockedReason } = props;
  const disabledReason = blockedReason ?? (action.kind === "merge" ? action.disabledReason : null);
  const disabled = held || disabledReason !== null;
  return (
    <>
      <Reasoned reason={disabledReason}>
        {(describedBy) => (
          <SplitButton
            variant={splitVariant(action)}
            size="compact"
            disabled={disabled}
            menuDisabled={armed !== null}
            loading={busy}
            onClick={props.onMain}
            menuLabel="Merge options"
            actionProps={{ ref: props.mainRef, "aria-describedby": describedBy }}
            menu={
              <MergeMenu
                methods={props.methods}
                method={props.method}
                onSelectMethod={props.onSelectMethod}
                onMergeNow={action.kind === "schedule" && action.allowMergeNow ? props.onMergeNow : null}
                scope={action.kind === "merge" && props.stack ? { stack: props.stack, onSelect: props.onSelectScope } : null}
              />
            }
          >
            {splitLabel(action, armed)}
          </SplitButton>
        )}
      </Reasoned>
      <span className="sr-only" aria-live="polite">
        {armed ? "Press again to merge" : ""}
      </span>
    </>
  );
}

/** The bar's right side: a split button, Cancel, or Ready for review, according to the row. */
export function PullRequestMergeBarActionView(props: PullRequestMergeBarActionViewProps): ReactElement | null {
  const { action } = props;
  if (action.kind === "none") return null;
  const disabled = props.held || props.blockedReason !== null;
  if (action.kind === "ready-for-review") {
    return (
      <Reasoned reason={props.blockedReason}>
        {(describedBy) => (
          <Button
            variant="secondary"
            size="compact"
            disabled={disabled}
            loading={props.busy}
            aria-describedby={describedBy}
            onClick={props.onReadyForReview}
          >
            Ready for review
          </Button>
        )}
      </Reasoned>
    );
  }
  if (action.kind === "cancel-auto-merge") {
    return (
      <Reasoned reason={props.blockedReason}>
        {(describedBy) => (
          <Button
            variant="ghost"
            size="compact"
            disabled={disabled}
            loading={props.busy}
            aria-describedby={describedBy}
            onClick={props.onCancelAutoMerge}
          >
            Cancel
          </Button>
        )}
      </Reasoned>
    );
  }
  return <SplitAction {...props} action={action} />;
}
