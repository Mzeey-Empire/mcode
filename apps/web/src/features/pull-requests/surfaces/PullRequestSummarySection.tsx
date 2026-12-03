import { ChevronDown, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type { PullRequestScrollRequest } from "./pull-request-scroll-request";

/** A pending request to reveal a section; see {@link PullRequestScrollRequest} for why it is a flag. */
export type PullRequestChecksJump = PullRequestScrollRequest;

/** Props for {@link PullRequestSummarySection}. */
export interface PullRequestSummarySectionProps {
  /** The heading, which also folds the section. */
  label: string;
  /** Names the heading button for assistive technology when the label alone says too little. */
  ariaLabel?: string;
  /** A count shown beside the label in the code font. */
  count?: number | null;
  /** One line shown at the right while the section is folded; null shows none. */
  summary?: string | null;
  /** Shown at the right while the section is open, such as Edit on GitHub. */
  action?: ReactNode;
  defaultOpen: boolean;
  onOpenChange?: (open: boolean) => void;
  /** Opens the section and scrolls it into view when its request is set. */
  jump?: PullRequestChecksJump;
  children: ReactNode;
}

/**
 * Opens a section and scrolls it into view when a jump is requested. It opens during render so the effect
 * scrolls to the section at its open height.
 */
function useSectionJump(
  jump: PullRequestChecksJump | undefined,
  open: boolean,
  setOpen: (open: boolean) => void,
  onOpenChange: ((open: boolean) => void) | undefined,
) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const requested = jump?.requested === true;
  const onHandled = jump?.onHandled;
  if (requested && !open) setOpen(true);
  useEffect(() => {
    if (!requested) return;
    onOpenChange?.(true);
    sectionRef.current?.scrollIntoView?.({ block: "start" });
    onHandled?.();
  }, [requested, onHandled, onOpenChange]);
  return sectionRef;
}

/** The heading's right side: the section's action while open, its one-line summary while folded. */
function HeadingAside({ open, action, summary }: { open: boolean; action: ReactNode; summary: string | null }) {
  if (open) return action;
  return summary ? <span className="text-caption text-muted">{summary}</span> : null;
}

/**
 * One Summary section: a heading that folds it, an action while open, and a one-line summary while folded.
 * Description, Checks and Comments share it so their headings line up.
 */
export function PullRequestSummarySection({
  label,
  ariaLabel,
  count = null,
  summary = null,
  action,
  defaultOpen,
  onOpenChange,
  jump,
  children,
}: PullRequestSummarySectionProps) {
  const [open, setOpen] = useState(defaultOpen);
  const sectionRef = useSectionJump(jump, open, setOpen, onOpenChange);
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <Collapsible
      ref={sectionRef}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        onOpenChange?.(next);
      }}
      className="flex flex-col gap-1 py-1"
    >
      <div className="flex h-8 items-center gap-1">
        <CollapsibleTrigger asChild>
          {/* An open section's trigger is always aria-expanded, which would keep the ghost fill on; fill on hover only. */}
          <Button type="button" variant="ghost" size="compact" className="-ml-2 gap-2 px-2 aria-expanded:not-hover:bg-transparent" aria-label={ariaLabel}>
            {label}
            {count !== null && <span className="font-mono text-caption font-normal text-muted">{count}</span>}
            <Chevron aria-hidden className="size-3 text-muted" />
          </Button>
        </CollapsibleTrigger>
        <span className="flex-1" />
        <HeadingAside open={open} action={action} summary={summary} />
      </div>
      <CollapsibleContent>{children}</CollapsibleContent>
    </Collapsible>
  );
}
