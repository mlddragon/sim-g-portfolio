import type {
  ReconciliationService,
  ScanMode,
} from '../application/reconciliation-service.js';
import { DomainError } from '../domain/errors.js';
import type { DeliveryScheduler } from './audit-delivery.js';

export interface ReconciliationLoopOptions {
  /** Delay before the first scan after startup. */
  readonly initialDelayMs: number;
  /** Pause between scans: 1 to 24 hours (owner ruling 2026-11-10: light). */
  readonly intervalMs: number;
  readonly log: (line: string) => void;
  readonly scheduler?: DeliveryScheduler;
}

const timers: DeliveryScheduler = {
  schedule: (run, ms) => {
    const handle = setTimeout(run, ms);
    // The scan never keeps the process alive on its own.
    handle.unref();
    return handle;
  },
  cancel: (handle) => {
    clearTimeout(handle as NodeJS.Timeout);
  },
};
const safeReason = /^[a-z][a-z0-9_]{0,95}$/u;
const hourMs = 60 * 60_000;

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * Runs the reconciliation scan in the gateway process
 * (docs/engineering/2026-11-10-reconciliation-design.md): shortly after
 * startup, then on a fixed interval. The service decides per root whether a
 * scan is incremental or full. One scan at a time; closing aborts it.
 */
export class ReconciliationLoop {
  readonly #service: Pick<ReconciliationService, 'runScan'>;
  readonly #options: ReconciliationLoopOptions;
  readonly #scheduler: DeliveryScheduler;
  #handle: unknown;
  #controller: AbortController | undefined;
  #current: Promise<void> | undefined;
  #started = false;
  #closed = false;

  constructor(
    service: Pick<ReconciliationService, 'runScan'>,
    options: ReconciliationLoopOptions,
  ) {
    if (
      !Number.isSafeInteger(options.initialDelayMs) ||
      options.initialDelayMs < 0 ||
      !Number.isSafeInteger(options.intervalMs) ||
      options.intervalMs < hourMs ||
      options.intervalMs > 24 * hourMs
    ) {
      throw new TypeError('invalid_reconciliation_loop_options');
    }
    this.#service = service;
    this.#options = options;
    this.#scheduler = options.scheduler ?? timers;
  }

  start(): void {
    if (this.#closed || this.#started) return;
    this.#started = true;
    this.#schedule(this.#options.initialDelayMs);
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#handle !== undefined) {
      this.#scheduler.cancel(this.#handle);
      this.#handle = undefined;
    }
    this.#controller?.abort();
    await this.#current;
  }

  #schedule(ms: number): void {
    if (this.#closed) return;
    this.#handle = this.#scheduler.schedule(() => {
      this.#handle = undefined;
      this.#tick('incremental');
    }, ms);
  }

  #tick(mode: ScanMode): void {
    if (this.#closed) return;
    const controller = new AbortController();
    this.#controller = controller;
    this.#current = Promise.resolve()
      .then(() => this.#service.runScan(mode, controller.signal))
      .then(
        () => {
          this.#schedule(this.#options.intervalMs);
        },
        (error: unknown) => {
          if (!(this.#closed && isAbort(error))) {
            const reason: unknown =
              error instanceof DomainError
                ? error.details['reason']
                : undefined;
            this.#write(
              `${JSON.stringify({
                severity: 'WARNING',
                msg: 'reconciliation_scan_failed',
                reason:
                  typeof reason === 'string' && safeReason.test(reason)
                    ? reason
                    : 'unexpected_reconciliation_failure',
              })}\n`,
            );
          }
          this.#schedule(this.#options.intervalMs);
        },
      )
      .catch(() => {
        // Scheduling must never surface as an unhandled rejection.
      });
  }

  #write(line: string): void {
    try {
      this.#options.log(line);
    } catch {
      // Diagnostics are best effort.
    }
  }
}
