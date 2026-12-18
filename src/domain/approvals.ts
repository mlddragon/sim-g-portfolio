import type {
  ApprovalRequestId,
  OperationId,
  PrincipalId,
  ProviderRecordId,
} from './identifiers.js';

export type ApprovalStatus =
  | 'pending'
  | 'approved'
  | 'declined'
  | 'cancelled'
  | 'superseded'
  | 'impossible'
  /** A parent request a parent has taken care of (amendment 2026-11-21, 4.7). */
  | 'done';

export type ApprovalResolution = 'approve' | 'decline' | 'cancel' | 'done';

/**
 * A held Brain mutation waiting for a parent, or a parent request: a person
 * asking a parent to act (a ride, a form). A parent request is not a Brain
 * change; it lives only in PostgreSQL (amendment 2026-11-21, sections 3.4
 * and 4.7).
 */
export type ApprovalKind = 'held_mutation' | 'parent_request';

/** The record type that makes `persist_knowledge` queue a parent request. */
export const parentRequestRecordType = 'parent_request';

/** What the person asked for; shown only to parents, and only while pending. */
export interface ParentRequestDetails {
  readonly title: string;
  readonly details: string;
}

export interface SafeApprovalSummary {
  readonly requestedByDisplayName: string;
  readonly action: string;
  readonly safeTargetDescription: string;
}

export interface ApprovalRequest {
  readonly id: ApprovalRequestId;
  readonly operationId: OperationId;
  /** Absent for a held mutation, the original kind. */
  readonly kind?: ApprovalKind;
  readonly requestedByPrincipalId: PrincipalId;
  readonly familyInboxRecordId?: ProviderRecordId;
  readonly status: ApprovalStatus;
  readonly projectionSyncStatus: 'pending' | 'synced';
  readonly summary: SafeApprovalSummary;
  readonly createdAt: Date;
  readonly resolvedAt?: Date;
  readonly resolvedByPrincipalId?: PrincipalId;
  readonly resolutionReason?: string;
  /**
   * A parent request's text, until its purge (security review SR-13). Never
   * projected to Family Inbox, logged or audited.
   */
  readonly parentRequest?: ParentRequestDetails;
}

export interface ResolveApprovalRequest {
  readonly approvalRequestId: ApprovalRequestId;
  readonly resolution: ApprovalResolution;
  readonly reason?: string;
}

export interface ApprovalListItem {
  readonly approvalRequestId: ApprovalRequestId;
  readonly operationId: OperationId;
  readonly kind: ApprovalKind;
  readonly status: ApprovalStatus;
  readonly summary: SafeApprovalSummary;
  readonly createdAt: Date;
  readonly resolvedAt?: Date;
  /** Parents only, while pending; the creator and everyone else never get it. */
  readonly parentRequest?: ParentRequestDetails & {
    /** The creator's display name: the text is theirs, not an instruction. */
    readonly author: string;
  };
}

export interface ListApprovalsResponse {
  readonly approvals: readonly ApprovalListItem[];
  /**
   * Parents only: safety reviews either parent started in the last 30
   * days, with the stated reason (owner decision 2026-11-22) and the record
   * IDs read (security review SR-9 item 2, SR-10 item 3). Never a title.
   */
  readonly safetyReviews?: readonly import('../ports/safety-review-store.js').SafetyReviewReadout[];
}

export interface ResolveApprovalResponse {
  readonly approvalRequestId: ApprovalRequestId;
  readonly operationId: OperationId;
  readonly approvalStatus: Exclude<ApprovalStatus, 'pending'>;
  readonly operationState: import('./operations.js').OperationState;
}
