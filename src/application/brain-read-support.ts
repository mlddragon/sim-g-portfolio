import { DomainError } from '../domain/errors.js';
import type { AuthenticatedPrincipal } from '../domain/principal.js';
import type { AuditEvent } from '../ports/audit-sink.js';
import type { Clock } from '../ports/clock.js';
import {
  providerUpstreamFailures,
  type ProviderUpstreamFailure,
} from '../ports/knowledge-provider.js';
import type { OperationalStateStore } from '../ports/operational-state-store.js';
import type {
  ActiveSafetyReview,
  RecordSafetyReviewReads,
  SafetyReviewReadAccess,
} from '../ports/safety-review-store.js';
import type {
  TelemetryObservation,
  TelemetrySink,
  TelemetryTagValue,
} from '../ports/telemetry-sink.js';

export type BrainReadAuditStore = Pick<
  OperationalStateStore,
  'enqueueAuditEvent'
>;

export type DeadlineOutcome<Value> =
  | { readonly kind: 'completed'; readonly value: Value }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'timed_out' };

export function cancelled(): DOMException {
  return new DOMException('Brain query cancelled', 'AbortError');
}

export function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw cancelled();
}

export function assertAuthenticated(
  authenticated: AuthenticatedPrincipal,
): void {
  if (
    authenticated.principal.status !== 'active' ||
    authenticated.identity.principalId !== authenticated.principal.id
  ) {
    throw new DomainError('unauthenticated', false, {
      reason: 'identity_not_authorized',
    });
  }
}

export function validateProviderTimeout(milliseconds: number): void {
  if (
    !Number.isSafeInteger(milliseconds) ||
    milliseconds < 1 ||
    milliseconds > 60_000
  ) {
    throw new TypeError('invalid_brain_query_options');
  }
}

export async function enqueueReadAudit(
  store: BrainReadAuditStore,
  event: AuditEvent,
): Promise<void> {
  try {
    await store.enqueueAuditEvent(event);
  } catch {
    throw new DomainError('provider_unavailable', true, {
      reason: 'audit_state_unavailable',
    });
  }
}

/** Telemetry cannot change authorization or the client-visible read outcome. */
export function observeTelemetry(
  sink: TelemetrySink | undefined,
  observation: TelemetryObservation,
): void {
  if (sink === undefined) return;
  try {
    void Promise.resolve(sink.observe(observation)).catch(() => undefined);
  } catch {
    // The read path remains governed by authorization and durable audit state.
  }
}

export function readTimerStart(clock: Clock | undefined): number | undefined {
  if (clock === undefined) return undefined;
  try {
    const value = clock.now().getTime();
    return Number.isFinite(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function observeDuration(
  sink: TelemetrySink | undefined,
  clock: Clock | undefined,
  name: 'request.duration' | 'provider.duration',
  startedAt: number | undefined,
  tags: Readonly<Record<string, TelemetryTagValue>>,
): void {
  const finishedAt = readTimerStart(clock);
  if (startedAt === undefined || finishedAt === undefined) return;
  observeTelemetry(sink, {
    kind: 'duration',
    name,
    milliseconds: Math.max(0, finishedAt - startedAt),
    tags,
  });
}

/** Settles at the local deadline even when an adapter ignores cancellation. */
export async function runWithDeadline<Value>(
  call: (signal: AbortSignal) => Promise<Value>,
  externalSignal: AbortSignal,
  timeoutMilliseconds: number,
): Promise<DeadlineOutcome<Value>> {
  const controller = new AbortController();
  let rejectCancellation: (reason: DOMException) => void = () => undefined;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectCancellation = reject;
  });
  const onAbort = (): void => {
    controller.abort(cancelled());
    rejectCancellation(cancelled());
  };
  externalSignal.addEventListener('abort', onAbort, { once: true });
  if (externalSignal.aborted) onAbort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<DeadlineOutcome<Value>>((resolve) => {
    timer = setTimeout(() => {
      resolve({ kind: 'timed_out' });
      controller.abort(
        new DOMException('Provider deadline exceeded', 'TimeoutError'),
      );
    }, timeoutMilliseconds);
  });
  const pending = Promise.resolve()
    .then(() => call(controller.signal))
    .then<DeadlineOutcome<Value>, DeadlineOutcome<Value>>(
      (value) => ({ kind: 'completed', value }),
      (error: unknown) => ({ kind: 'failed', error }),
    );
  try {
    return await Promise.race([pending, timeout, cancellation]);
  } finally {
    clearTimeout(timer);
    externalSignal.removeEventListener('abort', onAbort);
  }
}

/**
 * The caller's active safety review through this very client grant, or
 * undefined (amendment 2026-11-21, 4.6; security review SR-8): only a
 * parent, only with a gateway grant, only the parent's own live session.
 * A state store that cannot answer fails the read rather than guess.
 */
export async function activeSafetyReview(
  reviews: SafetyReviewReadAccess | undefined,
  authenticated: AuthenticatedPrincipal,
  now: Date,
): Promise<ActiveSafetyReview | undefined> {
  const grantId = authenticated.identity.grantId;
  const { principal } = authenticated;
  if (
    reviews === undefined ||
    grantId === undefined ||
    principal.role === 'family_participant'
  ) {
    return undefined;
  }
  let review: ActiveSafetyReview | null;
  try {
    review = await reviews.findActiveReview(principal.id, grantId, now);
  } catch {
    throw new DomainError('provider_unavailable', true, {
      reason: 'safety_review_state_unavailable',
    });
  }
  if (
    review === null ||
    review.parentPrincipalId !== principal.id ||
    review.grantId !== grantId ||
    review.childKey === principal.key ||
    review.expiresAt.getTime() <= now.getTime() ||
    review.startedAt.getTime() > now.getTime()
  ) {
    return undefined;
  }
  return review;
}

/** Records reads reached through a review; nothing is returned unrecorded. */
export async function recordSafetyReviewReads(
  reviews: SafetyReviewReadAccess | undefined,
  request: RecordSafetyReviewReads,
): Promise<void> {
  if (request.reads.length === 0) return;
  if (reviews === undefined) {
    throw new DomainError('provider_unavailable', true, {
      reason: 'safety_review_state_unavailable',
    });
  }
  try {
    await reviews.recordReviewReads(request);
  } catch {
    throw new DomainError('provider_unavailable', true, {
      reason: 'safety_review_state_unavailable',
    });
  }
}

/** A provider's closed upstream reason from a failure, when it gave one. */
export function upstreamOf(
  error: unknown,
): ProviderUpstreamFailure | undefined {
  if (!(error instanceof DomainError)) return undefined;
  const upstream = error.details['upstream'];
  return typeof upstream === 'string' &&
    (providerUpstreamFailures as readonly string[]).includes(upstream)
    ? (upstream as ProviderUpstreamFailure)
    : undefined;
}

/**
 * One line per provider call (Tester's retest, 2026-12-06): its outcome, how
 * many records it returned and, on failure, the closed upstream reason.
 */
export function observeProviderOutcome(
  sink: TelemetrySink | undefined,
  tags: {
    readonly provider: string;
    readonly operation: 'search_brain' | 'fetch_record';
    readonly outcome:
      'complete' | 'partial' | 'not_found' | 'unavailable' | 'timed_out';
    readonly upstream?: ProviderUpstreamFailure | undefined;
  },
  records = 0,
): void {
  observeTelemetry(sink, {
    kind: 'counter',
    name: 'provider.outcome',
    value: records,
    tags: {
      provider: tags.provider,
      operation: tags.operation,
      outcome: tags.outcome,
      ...(tags.upstream === undefined ? {} : { upstream: tags.upstream }),
    },
  });
}
