import type { Clock } from '../ports/clock.js';
import type { OperationalStateStore } from '../ports/operational-state-store.js';
import type { DeliveryScheduler } from './audit-delivery.js';

/**
 * Parent request text is a named exception to "PostgreSQL is not a content
 * mirror" (security review SR-13, pending owner approval): it is purged a
 * fixed time after the request is resolved. Identifiers, status and audit
 * events stay.
 */
export const defaultParentRequestRetentionDays = 30;
const dayMs = 24 * 60 * 60 * 1_000;
const hourMs = 60 * 60 * 1_000;

/** `GATEWAY_PARENT_REQUEST_RETENTION_DAYS`: a whole number, 1 to 365. */
export function parentRequestRetentionDays(value: string | undefined): number {
  if (value === undefined) return defaultParentRequestRetentionDays;
  if (!/^[1-9][0-9]{0,2}$/u.test(value) || Number(value) > 365) {
    throw new TypeError('invalid_parent_request_retention_days');
  }
  return Number(value);
}

export interface ParentRequestPurgeOptions {
  readonly retentionDays: number;
  readonly clock: Clock;
  readonly log: (line: string) => void;
  /** Pause between purges; one hour unless a test says otherwise. */
  readonly intervalMs?: number;
  readonly scheduler?: DeliveryScheduler;
}

const timers: DeliveryScheduler = {
  schedule: (run, ms) => {
    const handle = setTimeout(run, ms);
    // The purge never keeps the process alive on its own.
    handle.unref();
    return handle;
  },
  cancel: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
};

/** Purges once shortly after startup, then hourly. One run at a time. */
export class ParentRequestPurgeLoop {
  readonly #store: Pick<
    OperationalStateStore,
    'purgeResolvedParentRequestText'
  >;
  readonly #options: ParentRequestPurgeOptions;
  readonly #scheduler: DeliveryScheduler;
  readonly #intervalMs: number;
  #handle: unknown;
  #current: Promise<void> | undefined;
  #started = false;
  #closed = false;

  constructor(
    store: Pick<OperationalStateStore, 'purgeResolvedParentRequestText'>,
    options: ParentRequestPurgeOptions,
  ) {
    const intervalMs = options.intervalMs ?? hourMs;
    if (
      !Number.isSafeInteger(options.retentionDays) ||
      options.retentionDays < 1 ||
      options.retentionDays > 365 ||
      !Number.isSafeInteger(intervalMs) ||
      intervalMs < 1
    ) {
      throw new TypeError('invalid_parent_request_purge_options');
    }
    this.#store = store;
    this.#options = options;
    this.#intervalMs = intervalMs;
    this.#scheduler = options.scheduler ?? timers;
  }

  /** Clears text resolved more than the retention period ago. */
  async purgeOnce(): Promise<number> {
    return this.#store.purgeResolvedParentRequestText(
      new Date(
        this.#options.clock.now().getTime() -
          this.#options.retentionDays * dayMs,
      ),
    );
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
    this.#current = this.purgeOnce()
      .then(
        (purged) => {
          if (purged > 0) {
            this.#write({
              severity: 'INFO',
              msg: 'parent_requests_purged',
              purged,
            });
          }
        },
        () => {
          this.#write({
            severity: 'WARNING',
            msg: 'parent_request_purge_failed',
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
      // Diagnostics are best effort.
    }
  }
}
