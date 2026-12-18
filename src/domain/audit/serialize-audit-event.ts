import { z } from 'zod';

import { DomainError, domainErrorCodes } from '../errors.js';
import { brainOperationNames } from '../operations.js';
import { knowledgeProviderNames } from '../records.js';

const identifier = z.string().min(1).max(512);
const auditMetadata = z.object({
  eventType: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z][a-z0-9_.]*$/u),
  requestId: identifier,
  principalId: identifier,
  clientId: identifier.optional(),
  operationId: identifier.optional(),
  operation: z.enum(brainOperationNames),
  provider: z.enum(knowledgeProviderNames).optional(),
  brainRecordId: identifier.optional(),
  providerRecordId: identifier.optional(),
  approvalRequestId: identifier.optional(),
  policyVersion: z.string().min(1).max(256).optional(),
  providerVersion: z.string().min(1).max(1024).optional(),
  integrityHash: z.string().min(1).max(256).optional(),
  reasonCode: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[a-z][a-z0-9_.]*$/u)
    .optional(),
  outcome: z.enum([
    'RECEIVED',
    'AUTHORIZATION_REQUIRED',
    'APPROVAL_PENDING',
    'ELEVATION_PENDING',
    'EXECUTING',
    'COMPLETED',
    'FAILED',
    'OUTCOME_UNKNOWN',
    'CANCELLED',
    'SUPERSEDED',
    'DENIED',
  ]),
  timestamp: z.date(),
});

const operationState = auditMetadata.shape.outcome.exclude(['DENIED']);
const auditedTransition = auditMetadata
  .pick({
    operationId: true,
    provider: true,
    providerRecordId: true,
    providerVersion: true,
    policyVersion: true,
  })
  .extend({
    operationId: identifier,
    expectedStates: z.array(operationState),
    nextState: operationState,
    errorCode: z.enum(domainErrorCodes).optional(),
    transitionedAt: z
      .date()
      .transform((date) => Date.prototype.toISOString.call(date)),
  });

/** Snapshot primitive transition metadata before a storage driver can coerce it. */
export function parseAuditedTransition(request: unknown) {
  try {
    return auditedTransition.parse(request);
  } catch {
    throw new DomainError('invalid_request', false, {
      reason: 'invalid_audit_event',
    });
  }
}

/**
 * Connector sign-in and confirmation events (14b design, section 6): no
 * Brain operation, and a principal only once one is known. Brain fields are
 * refused, so the two kinds never blur.
 */
const authMetadata = z.strictObject({
  eventType: z
    .string()
    .max(128)
    .regex(/^auth\.(oauth|confirm)\.[a-z][a-z_]*$/u),
  requestId: identifier,
  clientId: identifier,
  principalId: identifier.optional(),
  grantId: z.string().min(1).max(128).optional(),
  replacedGrantIds: z.array(z.string().min(1).max(128)).max(10).optional(),
  confirmationId: z.string().min(1).max(128).optional(),
  reasonCode: auditMetadata.shape.reasonCode,
  timestamp: z.date(),
});

/**
 * A parent's safety review (amendment 2026-11-21, 4.6; security review
 * SR-10, T-24). Strict: any unknown key, the reason or a title among them,
 * refuses the event, so they can never reach the log or the alert email.
 */
const reviewDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const safetyReviewMetadata = z.strictObject({
  eventType: z.enum([
    'safety_review.started',
    'safety_review.ended',
    'safety_review.record_read',
  ]),
  requestId: identifier,
  clientId: identifier.optional(),
  safetyReviewId: z.string().regex(/^srv_[A-Za-z0-9_-]{22}$/u),
  parentPrincipalId: identifier,
  childPrincipalId: identifier,
  grantId: z.string().min(1).max(128).optional(),
  rootRefs: z.array(z.string().min(1).max(512)).min(1).max(20).optional(),
  rangeStart: reviewDay.optional(),
  rangeEnd: reviewDay.optional(),
  startedAt: z
    .date()
    .transform((date) => Date.prototype.toISOString.call(date))
    .optional(),
  expiresAt: z
    .date()
    .transform((date) => Date.prototype.toISOString.call(date))
    .optional(),
  endedReason: z
    .enum(['stopped', 'expired', 'grant_revoked', 'signed_out'])
    .optional(),
  brainRecordId: identifier.optional(),
  readVia: z.enum(['search_brain', 'fetch_record']).optional(),
  timestamp: z.date(),
});

type BrainMetadata = Omit<z.output<typeof auditMetadata>, 'timestamp'>;
type AuthMetadata = Omit<z.output<typeof authMetadata>, 'timestamp'>;
type SafetyReviewMetadata = Omit<
  z.output<typeof safetyReviewMetadata>,
  'timestamp'
>;

export type SerializedAuditEvent =
  | (BrainMetadata & { readonly timestamp: string })
  | (AuthMetadata & { readonly timestamp: string })
  | (SafetyReviewMetadata & { readonly timestamp: string });

const authEventKeys: ReadonlySet<string> = new Set(
  Object.keys(authMetadata.shape),
);

/** The same metadata-only boundary applies before persistence and before output. */
export function serializeAuditEvent(event: unknown): SerializedAuditEvent {
  try {
    const eventType: unknown =
      typeof event === 'object' && event !== null
        ? Reflect.get(event, 'eventType')
        : undefined;
    if (
      typeof eventType === 'string' &&
      eventType.startsWith('safety_review.')
    ) {
      // Drop keys explicitly set to undefined, then refuse anything unknown.
      const defined = Object.fromEntries(
        Object.entries(event as Record<string, unknown>).filter(
          ([, value]) => value !== undefined,
        ),
      );
      const metadata = safetyReviewMetadata.parse(defined);
      return {
        ...metadata,
        timestamp: Date.prototype.toISOString.call(metadata.timestamp),
      };
    }
    if (typeof eventType === 'string' && eventType.startsWith('auth.')) {
      // Known auth keys only: unknown keys are dropped, Brain keys refused.
      const candidate = event as Record<string, unknown>;
      const brainKeys = Object.keys(auditMetadata.shape).filter(
        (key) => !authEventKeys.has(key),
      );
      if (brainKeys.some((key) => candidate[key] !== undefined)) {
        throw new TypeError('brain_field_on_auth_event');
      }
      const known = Object.fromEntries(
        [...authEventKeys]
          .filter((key) => candidate[key] !== undefined)
          .map((key) => [key, candidate[key]]),
      );
      const metadata = authMetadata.parse(known);
      return {
        ...metadata,
        timestamp: Date.prototype.toISOString.call(metadata.timestamp),
      };
    }
    // Strip unknown keys; reject non-primitive known values before JSON can
    // invoke serialization hooks or preserve nested provider payloads.
    const metadata = auditMetadata.parse(event);
    return {
      ...metadata,
      timestamp: Date.prototype.toISOString.call(metadata.timestamp),
    };
  } catch {
    throw new DomainError('invalid_request', false, {
      reason: 'invalid_audit_event',
    });
  }
}
