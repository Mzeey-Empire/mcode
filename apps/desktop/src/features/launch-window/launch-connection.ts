/** Keep startup pending while the failure card waits for the user's next attempt. */
export class LaunchConnection {
  private resume: (() => void) | undefined;

  constructor(private readonly options: {
    connect(): Promise<number>;
    retryStart(): void;
    failed(error: unknown): void;
  }) {}

  /** Consume at most one press for each failed attempt. */
  retry(): void {
    const resume = this.resume;
    this.resume = undefined;
    resume?.();
  }

  /** Return only once a connection succeeds; each failure waits for another press. */
  async connect(): Promise<number> {
    let retry = false;
    for (;;) {
      try {
        if (retry) this.options.retryStart();
        return await this.options.connect();
      } catch (error) {
        const pressed = new Promise<void>((resolve) => { this.resume = resolve; });
        this.options.failed(error);
        await pressed;
        retry = true;
      }
    }
  }
}
