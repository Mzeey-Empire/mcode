import type { LaunchState } from "@mcode/contracts/launch";
import { startTimeout } from "@mcode/shared/effect";
import { reduceLaunch, type LaunchEvent, type LaunchMachine } from "./launch-state.js";

/** Avoid flashing a card for short updates. */
export const SHOW_CARD_DELAY_MS = 400;
/**
 * An update launch whose server has not answered by now shows the card anyway. The main window is
 * still hidden, and the server may wait minutes for another process that holds the database.
 */
export const SHOW_UNANSWERED_CARD_MS = 2000;
/**
 * How long the card keeps a pull request link repair summary on screen, counted from when the card is visible. The
 * summary is the only place a removed link is reported, so a server that answers right after the repair must not take
 * it away before the user can read it. It is also how long a card that never becomes visible may wait to be closed.
 */
export const SUMMARY_MIN_VISIBLE_MS = 2500;
/** Native operations used by the launch state machine. */
export interface LaunchControllerOptions {
  classification: "same" | "updated" | "fresh";
  createMain(show: boolean): void;
  revealMain(): void;
  hideMain(): void;
  writeVersion(): void;
  showCard(): void;
  closeCard(): void;
  publish(state: LaunchState): void;
  schedule?(callback: () => void, milliseconds: number): () => void;
}

/** Coordinate one launch without delaying launches whose version has not changed. */
export class LaunchController {
  private machine: LaunchMachine = { startupId: null, state: { kind: "starting" } };
  private cardState: LaunchState = this.machine.state;
  private timer: (() => void) | undefined;
  private unansweredTimer: (() => void) | undefined;
  /**
   * The repair summary hold. "awaiting-card" waits for the card to paint, but only for SUMMARY_MIN_VISIBLE_MS after the
   * card was created. "bound-expired" is a card still unpainted past that bound while the launch runs: it holds nothing,
   * and a late paint still gets the full visible hold, but the server's answer closes the card at once. "timed" is the
   * visible hold of SUMMARY_MIN_VISIBLE_MS. While the hold is "awaiting-card" or "timed", the server's answer waits for it.
   */
  private summaryHold: "none" | "awaiting-card" | "bound-expired" | "timed" = "none";
  /** Runs the bound on waiting for the card to paint while "awaiting-card", then the visible hold while "timed". */
  private summaryTimer: (() => void) | undefined;
  private completed = false;
  private cardShown = false;
  private cardCreatedAt = 0;
  private cardIsVisible = false;
  /** Main is revealed only if it was hidden: showing a visible main would raise it over the card. */
  private mainHidden: boolean;
  constructor(private readonly options: LaunchControllerOptions) {
    this.mainHidden = options.classification === "updated";
    options.createMain(!this.mainHidden);
    if (options.classification === "updated") {
      this.unansweredTimer = this.schedule(() => this.showCardOnce(), SHOW_UNANSWERED_CARD_MS);
    }
  }
  /** The launch's true state, which is already "ready" while the card still holds a repair summary. */
  getState(): LaunchState { return this.machine.state; }
  /**
   * State sent to a newly loaded card: the last one published to it. A card that loads during the summary hold must see
   * the summary, not the "ready" that would fade it out.
   */
  getCardState(): LaunchState { return this.cardState; }
  /** Whether the launch is done, so closing the card is not a quit even while it still holds the summary. */
  isReady(): boolean { return this.machine.state.kind === "ready"; }
  /** Release the previous attempt's scheduled card work before retrying. */
  cancelTimers(): void {
    this.cancelPendingCard();
    this.cancelUnansweredCard();
    this.endSummaryHold();
  }
  /** Stop accepting observations before the owning runtime closes the card. */
  dispose(): void {
    this.completed = true;
    this.cancelTimers();
  }
  private schedule(callback: () => void, milliseconds: number): () => void {
    if (this.options.schedule) return this.options.schedule(callback, milliseconds);
    return startTimeout(milliseconds, callback);
  }
  private cancelUnansweredCard(): void {
    this.unansweredTimer?.();
    this.unansweredTimer = undefined;
  }
  /** The card window has painted for the user; a held summary is timed from now. */
  cardVisible(): void {
    if (this.cardIsVisible) return;
    this.cardIsVisible = true;
    if (this.summaryHold === "awaiting-card" || this.summaryHold === "bound-expired") this.startVisibleHold();
  }
  /** Apply process observations and release the main window exactly once. */
  dispatch(event: LaunchEvent): void {
    if (this.completed) return;
    if (event.type === "work" && event.startupId === this.machine.startupId && event.work.kind !== "working") {
      this.cancelPendingCard();
      this.cancelUnansweredCard();
    }
    const next = reduceLaunch(this.machine, event);
    if (next === this.machine) return;
    this.machine = next;
    if (this.machine.state.kind === "ready" && this.summaryHold === "bound-expired") this.endSummaryHold();
    // The card fades out on "ready", so while it holds a summary the fade waits for the hold to end.
    if (!(this.machine.state.kind === "ready" && this.summaryHold !== "none")) this.publishState();
    this.followState();
  }
  private publishState(): void {
    this.cardState = this.machine.state;
    this.options.publish(this.cardState);
  }
  private followState(): void {
    const kind = this.machine.state.kind;
    if (kind === "ready") {
      this.complete();
    } else if (kind === "failed") {
      this.cancelPendingCard();
      this.cancelUnansweredCard();
      this.endSummaryHold();
      this.options.hideMain();
      this.mainHidden = true;
      this.showCardOnce();
    } else if (kind === "updating") this.scheduleCard();
    else if (this.reportsChangedLinks()) this.holdSummary();
  }
  private complete(): void {
    this.completed = true;
    this.cancelPendingCard();
    this.cancelUnansweredCard();
    this.options.writeVersion();
    // Revealing a hidden main window raises it over the card, so it waits for the hold with the card's close.
    if (this.summaryHold === "none") this.revealMainAndCloseCard();
  }
  private revealMainAndCloseCard(): void {
    if (this.mainHidden) this.options.revealMain();
    this.mainHidden = false;
    this.options.closeCard();
  }
  private reportsChangedLinks(): boolean {
    const state = this.machine.state;
    if (state.kind !== "updated") return false;
    return state.pullRequestLinks.repaired + state.pullRequestLinks.removed > 0;
  }
  /**
   * Show the card now, even before its delay, and keep it for SUMMARY_MIN_VISIBLE_MS once it is visible. A card that
   * has not painted by SUMMARY_MIN_VISIBLE_MS after its creation is closed anyway, so one that never paints cannot
   * keep a hidden window alive.
   */
  private holdSummary(): void {
    if (this.summaryHold !== "none") return;
    this.showCardOnce();
    if (this.cardIsVisible) return this.startVisibleHold();
    this.summaryHold = "awaiting-card";
    const waited = Date.now() - this.cardCreatedAt;
    this.summaryTimer = this.schedule(() => this.endSummaryHoldOnSchedule(), Math.max(0, SUMMARY_MIN_VISIBLE_MS - waited));
  }
  private startVisibleHold(): void {
    this.summaryTimer?.();
    this.summaryHold = "timed";
    this.summaryTimer = this.schedule(() => this.endSummaryHoldOnSchedule(), SUMMARY_MIN_VISIBLE_MS);
  }
  /**
   * Before the launch completes, a visible hold ends quietly and an unpainted card keeps waiting for a paint: closing
   * the card now would quit the app. Completion then closes the card at once.
   */
  private endSummaryHoldOnSchedule(): void {
    if (!this.completed) {
      if (this.summaryHold !== "awaiting-card") return this.endSummaryHold();
      this.summaryHold = "bound-expired";
      this.summaryTimer = undefined;
      return;
    }
    this.endSummaryHold();
    this.publishState();
    this.revealMainAndCloseCard();
  }
  private endSummaryHold(): void {
    this.summaryTimer?.();
    this.summaryTimer = undefined;
    this.summaryHold = "none";
  }
  private cancelPendingCard(): void {
    this.timer?.();
    this.timer = undefined;
  }
  private scheduleCard(): void {
    if (this.timer !== undefined || this.options.classification !== "updated") return;
    this.timer = this.schedule(() => {
      if (this.machine.state.kind === "updating") this.showCardOnce();
    }, SHOW_CARD_DELAY_MS);
  }
  private showCardOnce(): void {
    if (this.completed || this.cardShown) return;
    this.cardShown = true;
    this.cardCreatedAt = Date.now();
    this.options.showCard();
  }
}
