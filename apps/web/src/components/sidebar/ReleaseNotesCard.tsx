import { useId, useMemo } from "react";
import { Button } from "@/components/ui/button";
import { MAX_RELEASE_NOTE_ITEMS, parseReleaseNotes } from "@/features/updates/release-notes";
import { releaseNotesUrl, updateVersionLabel } from "@/features/updates/update-button-state";

/** Props for {@link ReleaseNotesCard}. */
interface ReleaseNotesCardProps {
  /** Version the notes describe; links to its GitHub release. */
  readonly version: string;
  /** Raw release notes from the updater, HTML or markdown. Untrusted. */
  readonly notes: string | null;
  /** Names the version in the heading ("What's new in v0.14.0"), for the notes of the version that is installed. */
  readonly titled?: boolean;
  /** How many list items to show; the list scrolls when the space is short. Defaults to the offer card's digest. */
  readonly maxItems?: number;
}

/**
 * "What's new" digest shown on hover of Download, Install and the "Updated to" pill. Notes come from a GitHub
 * release body, so they are parsed to plain text and rendered as text. It renders the card's children, not the card:
 * the popover around it is a column that caps its height, and the list scrolls with fade edges inside that cap.
 */
export function ReleaseNotesCard({ version, notes, titled = false, maxItems = MAX_RELEASE_NOTE_ITEMS }: ReleaseNotesCardProps) {
  const parsed = useMemo(() => parseReleaseNotes(notes ?? "", maxItems), [notes, maxItems]);
  const headingId = useId();
  return (
    <>
      {/* The negative margin and matching padding let the fade edges reach the card's border without moving the text. */}
      <div className="scroll-fade-y -mx-4 -my-1 flex flex-1 flex-col gap-5 px-4 py-1">
        <section aria-labelledby={headingId} className="flex flex-col gap-3">
          <h3 id={headingId} className="text-base leading-[22px] font-semibold text-ink">
            What&apos;s new
            {titled ? <> in <span className="font-mono">{updateVersionLabel(version)}</span></> : null}
          </h3>
          {parsed.items.length > 0 ? (
            <ul className="flex flex-col gap-2">
              {parsed.items.map((item, index) => (
                <li key={`${index}-${item}`} className="flex gap-2.5 text-body-small text-ink">
                  <span aria-hidden className="flex h-5 w-1 shrink-0 items-center">
                    <span className="size-1 rounded-full bg-muted" />
                  </span>
                  <span className="min-w-0">{item}</span>
                </li>
              ))}
            </ul>
          ) : parsed.fallback ? (
            <p className="text-body-small text-ink">{parsed.fallback}</p>
          ) : null}
        </section>
      </div>
      <Button
        variant="link"
        className="h-auto shrink-0 self-start px-0 text-body-small font-medium"
        onClick={() => void window.desktopBridge?.openExternalUrl(releaseNotesUrl(version))}
      >
        Full release notes
      </Button>
    </>
  );
}
