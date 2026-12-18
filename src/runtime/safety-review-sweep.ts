import { requestId } from '../domain/identifiers.js';
import type { Clock } from '../ports/clock.js';
import type { SafetyReviewStore } from '../ports/safety-review-store.js';
import type { DeliveryScheduler } from './audit-delivery.js';

const minuteMs = 60_000;

export interface SafetyReviewSweepOptions {
  readonly clock: Clock;
  readonly log: (line: string) => void;
  readonly intervalMs?: number;
  readonly scheduler?: DeliveryScheduler;
}

const timers: DeliveryScheduler = {
  schedule: (run, ms) => {
    const handle = setTimeout(run, ms);
    handle.unref();
    return handle;
  },
  cancel: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

/**
 * Ends safety reviews that expired, lost their grant or whose parent signed
 * out, each with its `safety_review.ended` audit row (amendment 4.6). Reads
 * already stop at expiry without it; the sweep makes the record and the
 * email-able event exact. Once at startup, then every minute.
 */
export class SafetyReviewSweepLoop {
  readonly #store: Pick<SafetyReviewStore, 'endLapsedReviews'>;
  readonly #options: SafetyReviewSweepOptions;
  readonly #scheduler: DeliveryScheduler;
  readonly #intervalMs: number;
  #handle: unknown;
  #current: Promise<void> | undefined;
  #started = false;
  #closed = false;
  #runs = 0;

  constructor(
    store: Pick<SafetyReviewStore, 'endLapsedReviews'>,
    options: SafetyReviewSweepOptions,
  ) {
    const intervalMs = options.intervalMs ?? minuteMs;
    if (!Number.isSafeInteger(intervalMs) || intervalMs < 1) {
      throw new TypeError('invalid_safety_review_sweep_options');
    }
    this.#store = store;
    this.#options = options;
    this.#intervalMs = intervalMs;
    this.#scheduler = options.scheduler ?? timers;
  }

  start(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#schedule(0);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#handle !== undefined) {
      this.#scheduler.cancel(this.#handle);
      this.#handle = undefined;
    }
    await this.#current;
  }

  #schedule(ms: number): void {
    if (this.#closed) return;
    this.#handle = this.#scheduler.schedule(() => {
      this.#handle = undefined;
      this.#tick();
    }, ms);
  }

  #tick(): void {
    if (this.#closed) return;
    this.#runs += 1;
    const now = this.#options.clock.now();
    this.#current = this.#store
      .endLapsedReviews(
        requestId(
          `req_safety_review_sweep_${String(now.getTime())}${String(this.#runs)}`,
        ),
        now,
      )
      .then(
        (ended) => {
          if (ended > 0) {
            this.#write({
              severity: 'INFO',
              msg: 'safety_reviews_ended',
              ended,
            });
          }
        },
        () => {
          this.#write({
            severity: 'WARNING',
            msg: 'safety_review_sweep_failed',
          });
        },
      )
      .then(() => {
        this.#schedule(this.#intervalMs);
      })
      .catch(() => {
        // Scheduling must never surface as an unhandled rejection.
      });
  }

  #write(entry: Record<string, unknown>): void {
    try {
      this.#options.log(`${JSON.stringify(entry)}\n`);
    } catch {
      // Logging never stops the sweep.
    }
  }
}
