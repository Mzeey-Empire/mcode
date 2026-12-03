import { createContext, useContext, useId, useState, type ReactNode } from "react";
import { ChevronDown, ChevronUp, CircleAlert, Info } from "lucide-react";
import { FadePresence, Reveal } from "@/components/palette/motion/Reveal";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { FailureCopy, FailureText } from "./move-failure-copy";

/** A sentence that may name a path in the code font, which breaks after a separator and never inside a name. */
export function FailureSentence({ text }: { readonly text: FailureText }) {
  return (
    <>
      {text.lead}
      {text.path ? <>{" "}<span className="font-mono text-code-small">{text.path.split(/(?<=[\\/])/).map((part, index) => <span key={`${index}:${part}`}>{part}<wbr /></span>)}</span></> : null}
      {text.tail}
    </>
  );
}

/** The server's own words, verbatim. A word with a backslash breaks only at the backslashes, so a path stays readable. */
function RawText({ text }: { readonly text: string }) {
  return (
    <>
      {text.split(" ").map((word, index) => (
        <span key={`${index}:${word}`}>
          {index > 0 ? " " : null}
          {word.includes("\\")
            ? word.split("\\").map((part, partIndex) => <span key={`${partIndex}:${part}`}>{partIndex > 0 ? <>{"\\"}<wbr /></> : null}<span className="whitespace-nowrap">{part}</span></span>)
            : word}
        </span>
      ))}
    </>
  );
}

interface DetailsState {
  readonly raw: string;
  readonly open: boolean;
  readonly toggle: () => void;
  readonly rawId: string;
}

const DetailsContext = createContext<DetailsState | null>(null);

/**
 * Holds whether Details is open for a failure, so the button in the footer and the words under the outcome agree. The
 * words toggle in place, so they keep the controls above them. A new failure starts closed, because what is open is
 * remembered by the failure it was opened for. With no failure there is nothing to open, and the children are the same
 * step either way, so a failure that goes does not rebuild it.
 */
export function FailureDetails({ copy, children }: { readonly copy: FailureCopy | null; readonly children: ReactNode }) {
  const [openFor, setOpenFor] = useState<FailureCopy | null>(null);
  const rawId = useId();
  const open = copy !== null && openFor === copy;
  const value = copy?.raw == null ? null : { raw: copy.raw, open, toggle: () => setOpenFor(open ? null : copy), rawId };
  return <DetailsContext.Provider value={value}>{children}</DetailsContext.Provider>;
}

/** Details at the footer's left edge when the failure has the server's words to show; nothing otherwise. */
export function DetailsButton() {
  const details = useContext(DetailsContext);
  if (!details) return null;
  const Chevron = details.open ? ChevronUp : ChevronDown;
  return (
    <FadePresence>
      <Button
        type="button"
        variant="ghost"
        className="-ml-[9px] h-8 gap-1.5 px-2 text-muted hover:text-ink aria-expanded:bg-transparent max-[560px]:h-10"
        aria-expanded={details.open}
        aria-controls={details.rawId}
        onClick={details.toggle}
      >
        {details.open ? "Hide details" : "Details"}
        <Chevron aria-hidden className="size-3.5" />
      </Button>
    </FadePresence>
  );
}

function RawDetails() {
  const details = useContext(DetailsContext);
  if (!details?.open) return null;
  return (
    <Reveal>
      <div
        id={details.rawId}
        role="region"
        aria-label="Error details"
        // Focusable so a keyboard can scroll words that run past the four lines.
        tabIndex={0}
        className="mr-2.5 mb-2 ml-[34px] max-h-16 overflow-auto font-mono text-caption text-muted select-text [font-variant-ligatures:none]"
      >
        <RawText text={details.raw} />
      </div>
    </Reveal>
  );
}

/**
 * The one outcome every failure uses: an icon, a lead in ink that says what happened, a muted line for where things
 * are now and what to do, and the server's words behind Details. A result the user chose, such as a cancelled copy,
 * takes a neutral info icon and is a status, not an alert.
 */
export function OutcomeBlock({ copy }: { readonly copy: FailureCopy }) {
  const Icon = copy.tone === "info" ? Info : CircleAlert;
  return (
    <>
      <Reveal>
        <div role={copy.tone === "info" ? "status" : "alert"} className="flex items-start gap-2 px-2.5 pt-1.5 pb-2 text-body-small select-text">
          <span className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center", copy.tone === "info" ? "text-muted" : "text-error")}>
            <Icon aria-hidden className="size-4" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-medium text-ink"><FailureSentence text={copy.lead} /></span>
            {copy.sub ? <span className="block text-muted"><FailureSentence text={copy.sub} /></span> : null}
          </span>
        </div>
      </Reveal>
      <RawDetails />
    </>
  );
}
