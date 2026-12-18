/**
 * Paces and retries Notion API requests below the SDK (Tester's retest,
 * 2026-12-06). Notion allows an average of about three requests a second per
 * integration and answers a burst with 429 and Retry-After. A single full
 * view or search makes many requests, so even sequential tool calls tripped
 * it, and every rejection surfaced as `notion_request_failed`. With
 * `retry: false` on the SDK, this layer is the only retry.
 *
 * One pacer is shared by every Notion client in the process, because the
 * limit belongs to the integration token, not to a client object.
 */

export interface NotionRequestPacerOptions {
  /** Requests that may start at once after a quiet spell. */
  readonly burst: number;
  /** Sustained requests per second. */
  readonly perSecond: number;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

const defaultSleep = (milliseconds: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, milliseconds));

/** A token bucket with a shared pause for a 429's Retry-After. */
export class NotionRequestPacer {
  readonly #burst: number;
  readonly #perMs: number;
  readonly #now: () => number;
  readonly #sleep: (milliseconds: number) => Promise<void>;
  #tokens: number;
  #updatedAt: number;
  #pausedUntil = 0;
  #queue: Promise<void> = Promise.resolve();

  constructor(options: NotionRequestPacerOptions) {
    if (
      !Number.isInteger(options.burst) ||
      options.burst < 1 ||
      !(options.perSecond > 0)
    ) {
      throw new TypeError('invalid_notion_pacer_configuration');
    }
    this.#burst = options.burst;
    this.#perMs = options.perSecond / 1_000;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#tokens = options.burst;
    this.#updatedAt = this.#now();
  }

  /**
   * Waits, in arrival order, until a request may start. With a deadline, it
   * answers false at once, without spending a token, when the request could
   * not start before it: the caller has given up by then, and a request
   * nobody waits for must not spend the shared budget (production,
   * 2026-12-08: abandoned requests kept the queue full).
   */
  take(deadline?: number): Promise<boolean> {
    const turn = this.#queue.then(() => this.#acquire(deadline));
    this.#queue = turn.then(
      () => undefined,
      () => undefined,
    );
    return turn;
  }

  /** How long every request is held for a Retry-After, from now. */
  pausedFor(): number {
    return Math.max(0, this.#pausedUntil - this.#now());
  }

  /** Holds every request until `milliseconds` from now (a 429). */
  pause(milliseconds: number): void {
    this.#pausedUntil = Math.max(this.#pausedUntil, this.#now() + milliseconds);
  }

  async #acquire(deadline: number | undefined): Promise<boolean> {
    for (;;) {
      const now = this.#now();
      let wait: number;
      if (now < this.#pausedUntil) {
        wait = this.#pausedUntil - now;
      } else {
        this.#tokens = Math.min(
          this.#burst,
          this.#tokens + (now - this.#updatedAt) * this.#perMs,
        );
        this.#updatedAt = now;
        if (this.#tokens >= 1) {
          this.#tokens -= 1;
          return true;
        }
        wait = Math.ceil((1 - this.#tokens) / this.#perMs);
      }
      if (deadline !== undefined && now + wait > deadline) return false;
      await this.#sleep(wait);
    }
  }
}

/** The fetch shape the Notion SDK calls. */
export type NotionFetch = (
  url: string,
  init?: {
    readonly method?: string;
    readonly body?: unknown;
    readonly headers?: unknown;
    readonly signal?: unknown;
  },
) => Promise<{ readonly status: number; readonly headers: unknown }>;

export interface PacedFetchOptions {
  /** Retries after the first attempt. */
  readonly maxRetries: number;
  /** A longer Retry-After is not waited for: the response is returned. */
  readonly maxWaitMs: number;
  /**
   * The whole call, waits and retries included, ends within this: the SDK
   * gives up on a request after its own timeout, so pacing past it only
   * spends budget for nobody. A request that cannot start in time is
   * answered locally as rate limited, without reaching Notion.
   */
  readonly budgetMs?: number;
  readonly now?: () => number;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

/** Notion's own error shape, so the SDK reads it as `rate_limited`. */
function locallyRateLimited(): Response {
  return new Response(
    JSON.stringify({
      object: 'error',
      status: 429,
      code: 'rate_limited',
      message:
        'SIM-G held this request: the Notion request budget is in use. ' +
        'Retry in a few seconds.',
    }),
    { status: 429, headers: { 'content-type': 'application/json' } },
  );
}

/** Reads only: a 5xx on a write may have applied, so it is not repeated. */
function readOnly(url: string, method: string | undefined): boolean {
  const verb = (method ?? 'GET').toUpperCase();
  if (verb === 'GET') return true;
  try {
    return verb === 'POST' && new URL(url).pathname === '/v1/search';
  } catch {
    return false;
  }
}

function retryAfterMs(headers: unknown): number | undefined {
  if (
    typeof headers !== 'object' ||
    headers === null ||
    typeof (headers as { get?: unknown }).get !== 'function'
  ) {
    return undefined;
  }
  const value = (headers as { get(name: string): string | null }).get(
    'retry-after',
  );
  if (value === null) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) && seconds >= 0
    ? Math.ceil(seconds * 1_000)
    : undefined;
}

/**
 * Wraps the SDK's fetch: every attempt waits for the shared pacer; a 429 is
 * retried (and pauses everyone) for any request, since Notion did not process
 * it; a 500, 502, 503 or 504 is retried only for reads.
 */
export function pacedFetch(
  fetch: NotionFetch,
  pacer: NotionRequestPacer,
  options: PacedFetchOptions,
): NotionFetch {
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  return async (url, init) => {
    const deadline =
      options.budgetMs === undefined ? undefined : now() + options.budgetMs;
    for (let attempt = 0; ; attempt += 1) {
      if (!(await pacer.take(deadline))) return locallyRateLimited();
      const response = await fetch(url, init);
      // 529: Notion is overloaded; treated like a 429 (request limits page).
      const limited = response.status === 429 || response.status === 529;
      const transient =
        [500, 502, 503, 504].includes(response.status) &&
        readOnly(url, init?.method);
      if (!limited && !transient) return response;
      const wait =
        retryAfterMs(response.headers) ?? 250 * 2 ** attempt + 100 * attempt;
      // Every request waits out a Retry-After, even one this call will not
      // wait for itself, so nobody keeps knocking during it.
      if (limited) pacer.pause(wait);
      if (
        attempt >= options.maxRetries ||
        wait > options.maxWaitMs ||
        (deadline !== undefined && now() + wait > deadline)
      ) {
        return response;
      }
      await sleep(wait);
    }
  };
}
