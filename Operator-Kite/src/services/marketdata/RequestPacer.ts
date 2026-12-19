/**
 * First-in-first-out request pacer: starts at most `perSecond` jobs in any one-second window.
 * Kite allows about 3 historical-candle requests per second, shared by every caller (the 09:20 and 09:25 lock reads
 * and the candle recorder), so they all queue here.
 */
export class RequestPacer {
  private queue: Array<() => void> = [];
  private running = false;
  private lastStartAt = Number.NEGATIVE_INFINITY;
  private readonly gapMs: number;

  constructor(
    perSecond = 3,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms))
  ) {
    this.gapMs = Math.ceil(1000 / perSecond);
  }

  pending(): number {
    return this.queue.length;
  }

  /** Runs `job` once its turn comes; a failing job rejects only its own promise. */
  schedule<T>(job: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push(() => {
        job().then(resolve, reject);
      });
      void this.drain();
    });
  }

  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length > 0) {
        const wait = this.lastStartAt + this.gapMs - this.now();
        if (wait > 0) await this.sleep(wait);
        this.lastStartAt = this.now();
        const start = this.queue.shift();
        start?.();
      }
    } finally {
      this.running = false;
    }
  }
}
