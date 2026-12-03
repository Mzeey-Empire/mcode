import type { LaunchState } from "@mcode/contracts/launch";
import { reduceLaunch, type LaunchEvent, type LaunchMachine } from "./launch-state.js";

/** Avoid flashing a card for short updates. */
export const SHOW_CARD_DELAY_MS = 400;
/**
 * An update launch whose server has not answered by now shows the card anyway. The main window is
 * still hidden, and the server may wait minutes for another process that holds the database.
 */
export const SHOW_UNANSWERED_CARD_MS = 2000;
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
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unansweredTimer: ReturnType<typeof setTimeout> | undefined;
  private completed = false;
  private cardShown = false;
  constructor(private readonly options: LaunchControllerOptions) {
    options.createMain(options.classification !== "updated");
    if (options.classification === "updated") {
      this.unansweredTimer = setTimeout(() => this.showCardOnce(), SHOW_UNANSWERED_CARD_MS);
    }
  }
  /** State sent to a newly loaded card. */
  getState(): LaunchState { return this.machine.state; }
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
    this.options.publish(this.machine.state);
    if (this.machine.state.kind === "ready") {
      this.complete();
    } else if (this.machine.state.kind === "failed") {
      this.cancelPendingCard();
      clearTimeout(this.unansweredTimer);
      this.options.hideMain();
      this.showCardOnce();
    } else if (this.machine.state.kind === "updating") this.scheduleCard();
  }
  private complete(): void {
    this.completed = true;
    this.cancelPendingCard();
    clearTimeout(this.unansweredTimer);
    this.options.writeVersion();
    if (this.options.classification === "updated" || this.cardShown) this.options.revealMain();
    this.options.closeCard();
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
