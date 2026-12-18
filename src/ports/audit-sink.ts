import type {
  ApprovalRequestId,
  BrainRecordId,
  OperationId,
  PrincipalId,
  ProviderRecordId,
  RequestId,
} from '../domain/identifiers.js';
import type {
  BrainOperationName,
  OperationState,
} from '../domain/operations.js';
import type { KnowledgeProviderName } from '../domain/records.js';

/** A Brain operation event: always a principal, an operation and an outcome. */
export interface BrainAuditEvent {
  readonly eventType: string;
  readonly requestId: RequestId;
  readonly principalId: PrincipalId;
  readonly clientId?: string;
  readonly operationId?: OperationId;
  readonly operation: BrainOperationName;
  readonly provider?: KnowledgeProviderName;
  readonly brainRecordId?: BrainRecordId;
  readonly providerRecordId?: ProviderRecordId;
  readonly approvalRequestId?: ApprovalRequestId;
  readonly policyVersion?: string;
  readonly providerVersion?: string;
  readonly integrityHash?: string;
  readonly outcome: OperationState | 'DENIED';
  readonly reasonCode?: string;
  readonly timestamp: Date;
}

/**
 * A ChatGPT connector sign-in or confirmation event (14b design, section 6):
 * identifiers and reason codes only; the principal only once known.
 */
export interface AuthAuditEvent {
  readonly eventType: `auth.${'oauth' | 'confirm'}.${string}`;
  readonly requestId: RequestId;
  readonly clientId: string;
  readonly principalId?: PrincipalId;
  readonly grantId?: string;
  readonly replacedGrantIds?: readonly string[];
  readonly confirmationId?: string;
  readonly reasonCode?: string;
  readonly timestamp: Date;
}

export const safetyReviewAuditEventTypes = [
  'safety_review.started',
  'safety_review.ended',
  'safety_review.record_read',
] as const;

export type SafetyReviewEndedReason =
  'stopped' | 'expired' | 'grant_revoked' | 'signed_out';

/**
 * A parent's safety review (amendment 2026-11-21, 4.6; security review
 * SR-9 and SR-10): the session, parent, child, scope and times, never the
 * reason or a record title. Routed to their own locked log bucket.
 */
export interface SafetyReviewAuditEvent {
  readonly eventType: (typeof safetyReviewAuditEventTypes)[number];
  readonly requestId: RequestId;
  readonly clientId?: string;
  readonly safetyReviewId: string;
  readonly parentPrincipalId: PrincipalId;
  readonly childPrincipalId: PrincipalId;
  readonly grantId?: string;
  /** The child's personal roots in scope (configuration keys, no titles). */
  readonly rootRefs?: readonly string[];
  /** First and last day of the date range, `YYYY-MM-DD`, inclusive. */
  readonly rangeStart?: string;
  readonly rangeEnd?: string;
  readonly startedAt?: Date;
  readonly expiresAt?: Date;
  readonly endedReason?: SafetyReviewEndedReason;
  /** A record read through the review (`record_read` only). */
  readonly brainRecordId?: BrainRecordId;
  /** How it was read (`record_read` only). */
  readonly readVia?: 'search_brain' | 'fetch_record';
  readonly timestamp: Date;
}

export type AuditEvent =
  BrainAuditEvent | AuthAuditEvent | SafetyReviewAuditEvent;

export function isSafetyReviewAuditEvent(
  event: AuditEvent,
): event is SafetyReviewAuditEvent {
  return event.eventType.startsWith('safety_review.');
}

export function isAuthAuditEvent(event: AuditEvent): event is AuthAuditEvent {
  return event.eventType.startsWith('auth.');
}

export interface AuditSink {
  emit(event: AuditEvent, signal: AbortSignal): Promise<void>;
}
