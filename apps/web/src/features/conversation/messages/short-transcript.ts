import { createContext, useContext } from "react";

/** Prompt lines kept in a transcript that has room: a longer prompt would push the live work off the screen. */
const FULL_PROMPT_LINES = 8;

/** Prompt lines kept in a short transcript, where eight lines are most of the reading space. */
const SHORT_PROMPT_LINES = 3;

/** The body leading of a sent prompt, in rem: the root font size is 10px, so 2.4rem is the 24px leading. */
const PROMPT_LINE_HEIGHT_REM = 2.4;

/**
 * Whether the transcript is too short to spare a full prompt bubble. The message list publishes the same
 * measurement that collapses the pinned prompt band, so both give up space together.
 */
export const ShortTranscriptContext = createContext(false);

/** True while the surrounding transcript is short, see {@link ShortTranscriptContext}. */
export function useShortTranscript(): boolean {
  return useContext(ShortTranscriptContext);
}

/** The tallest a sent prompt grows before its toggle takes over: whole lines, so the last one stays readable. */
export function userPromptMaxHeight(short: boolean): string {
  // toFixed keeps float noise such as 7.199999 out of the style.
  return `${Number(((short ? SHORT_PROMPT_LINES : FULL_PROMPT_LINES) * PROMPT_LINE_HEIGHT_REM).toFixed(1))}rem`;
}
