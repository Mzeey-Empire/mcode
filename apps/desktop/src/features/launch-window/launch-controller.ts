import type { LaunchState } from "@mcode/contracts/launch";
import { reduceLaunch, type LaunchEvent, type LaunchMachine } from "./launch-state.js";

/** Avoid flashing a card for short updates. */
export const SHOW_CARD_DELAY_MS = 400;
/**
 * An update launch whose server has not answered by now shows the card anyway. The main window is
 * still hidden, and the server may wait minutes for another process that holds the database.
 */
export const SHOW_UNANSWERED_CARD_MS = 2000;
/**
 * How long the card keeps a pull request link repair summary on screen. The summary is the only place a removed link is
 * reported, so a server that answers right after the repair must not take it away before the user can read it.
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
}

/** Coordinate one launch without delaying launches whose version has not changed. */
export class LaunchController {
  private machine: LaunchMachine = { startupId: null, state: { kind: "starting" } };
  private cardState: LaunchState = this.machine.state;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unansweredTimer: ReturnType<typeof setTimeout> | undefined;
  /** Set while the card must keep showing the repair summary; the server's answer waits for it. */
  private summaryTimer: ReturnType<typeof setTimeout> | undefined;
  private completed = false;
  private cardShown = false;
  constructor(private readonly options: LaunchControllerOptions) {
    options.createMain(options.classification !== "updated");
    if (options.classification === "updated") {
      this.unansweredTimer = setTimeout(() => this.showCardOnce(), SHOW_UNANSWERED_CARD_MS);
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
  /** Apply process observations and release the main window exactly once. */
  dispatch(event: LaunchEvent): void {
    if (this.completed) return;
    if (event.type === "work" && event.startupId === this.machine.startupId && event.work.kind !== "working") {
      this.cancelPendingCard();
      clearTimeout(this.unansweredTimer);
    }
    const next = reduceLaunch(this.machine, event);
    if (next === this.machine) return;
    this.machine = next;
    // The card fades out on "ready", so while it holds a summary the fade waits for the hold to end.
    if (!(this.machine.state.kind === "ready" && this.summaryTimer !== undefined)) this.publishState();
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
      clearTimeout(this.unansweredTimer);
      this.endSummaryHold();
      this.options.hideMain();
      this.showCardOnce();
    } else if (kind === "updating") this.scheduleCard();
    else if (this.reportsChangedLinks()) this.holdSummary();
  }
  private complete(): void {
    this.completed = true;
    this.cancelPendingCard();
    clearTimeout(this.unansweredTimer);
    this.options.writeVersion();
    if (this.options.classification === "updated" || this.cardShown) this.options.revealMain();
    if (this.summaryTimer === undefined) this.options.closeCard();
  }
  private reportsChangedLinks(): boolean {
    const state = this.machine.state;
    if (this.options.classification !== "updated" || state.kind !== "updated") return false;
    return state.pullRequestLinks.repaired + state.pullRequestLinks.removed > 0;
  }
  /** Show the card now, even before its delay, and keep it for at least SUMMARY_MIN_VISIBLE_MS. */
  private holdSummary(): void {
    this.showCardOnce();
    this.summaryTimer = setTimeout(() => {
      this.summaryTimer = undefined;
      if (!this.completed) return;
      this.publishState();
      this.options.closeCard();
    }, SUMMARY_MIN_VISIBLE_MS);
  }
  private endSummaryHold(): void {
    clearTimeout(this.summaryTimer);
    this.summaryTimer = undefined;
  }
  private cancelPendingCard(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
  private scheduleCard(): void {
    if (this.timer !== undefined || this.options.classification !== "updated") return;
    this.timer = setTimeout(() => {
      if (this.machine.state.kind === "updating") this.showCardOnce();
    }, SHOW_CARD_DELAY_MS);
  }
  private showCardOnce(): void {
    if (this.completed || this.cardShown) return;
    this.cardShown = true;
    this.options.showCard();
  }
}
