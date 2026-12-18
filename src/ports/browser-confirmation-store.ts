import type {
  ApprovalRequestId,
  BrainRecordId,
  ElevationChallengeId,
  PrincipalId,
} from '../domain/identifiers.js';
import type { BrainOperationName } from '../domain/operations.js';

/**
 * Browser confirmation of elevated operations (and, later, approvals)
 * reached through MCP (14b design, section 4). Hashes and metadata only.
 */
export interface CreateElevationConfirmation {
  readonly id: string;
  readonly principalId: PrincipalId;
  readonly challengeId: ElevationChallengeId;
  /**
   * The challenge's lifetime from its creation: extended to this, never
   * shortened (10 minutes on MCP instead of 5).
   */
  readonly lifetimeSeconds: number;
  readonly now: Date;
}

export interface CreateApprovalConfirmation {
  readonly id: string;
  /** The parent who called `resolve_approval`; never the requester. */
  readonly principalId: PrincipalId;
  readonly approvalRequestId: ApprovalRequestId;
  readonly lifetimeSeconds: number;
  readonly now: Date;
}

export interface ConsumeApprovalConfirmation {
  readonly principalId: PrincipalId;
  readonly approvalRequestId: ApprovalRequestId;
  readonly now: Date;
}

/**
 * The owner's decision on a reconciliation finding (2026-11-10 design).
 * Owner-only for now; a later slice may let a finding's record creator or
 * another parent confirm their own.
 */
export interface CreateReconciliationConfirmation {
  readonly id: string;
  readonly principalId: PrincipalId;
  readonly findingId: string;
  readonly lifetimeSeconds: number;
  readonly now: Date;
}

export interface ConsumeReconciliationConfirmation {
  readonly principalId: PrincipalId;
  readonly findingId: string;
  readonly now: Date;
}

export type UsedConfirmationQuery = {
  readonly principalId: PrincipalId;
} & (
  | { readonly kind: 'approval'; readonly approvalRequestId: ApprovalRequestId }
  | { readonly kind: 'reconciliation'; readonly findingId: string }
);

export interface BeginConfirmationSignIn {
  readonly id: string;
  readonly browserBindingHash: string;
  readonly googleStateHash: string;
  readonly googleNonceHash: string;
  readonly googleCodeVerifier: string;
  readonly now: Date;
}

export interface PendingConfirmationSignIn {
  readonly id: string;
  readonly principalId: PrincipalId;
  readonly googleNonceHash: string;
  readonly googleCodeVerifier: string;
}

export interface RecordConfirmationSignIn {
  readonly id: string;
  readonly browserBindingHash: string;
  readonly csrfTokenHash: string;
  readonly now: Date;
}

/** What the confirm page shows: the frozen request, never its content. */
export type ConfirmationDetails = {
  readonly id: string;
  readonly principalId: PrincipalId;
  readonly principalDisplayName: string;
  readonly expiresAt: Date;
} & (
  | {
      readonly kind: 'elevation';
      readonly operation: BrainOperationName;
      readonly targetCount: number;
      /** Display paths of the frozen targets the gateway knows, sorted. */
      readonly targetPaths: readonly string[];
      readonly frozenTargetIds: readonly BrainRecordId[];
    }
  | {
      readonly kind: 'approval';
      readonly approvalRequestId: ApprovalRequestId;
      readonly action: string;
      readonly safeTargetDescription: string;
      readonly requestedByDisplayName: string;
    }
  | {
      readonly kind: 'reconciliation';
      readonly findingId: string;
      readonly findingKind: 'unmanaged' | 'drifted' | 'unknown_operation';
      readonly provider: 'notion' | 'drive';
      readonly rootRef: string;
    }
);

export interface DecideConfirmation {
  readonly id: string;
  readonly browserBindingHash: string;
  readonly csrfTokenHash: string;
  readonly decision: 'confirm' | 'cancel';
  readonly now: Date;
}

export interface BrowserConfirmationStore {
  /**
   * Extends the principal's open challenge and records its confirmation, in
   * one statement. Null when the challenge is not the
   * principal's, or is consumed, superseded or expired.
   */
  createElevationConfirmation(
    request: CreateElevationConfirmation,
  ): Promise<{ readonly expiresAt: Date } | null>;
  /**
   * Records an approval confirmation for a parent on a pending approval they
   * did not request, bound to its operation's policy version. Null when the
   * approval is not pending, or the principal is not an active parent, or
   * requested it.
   */
  createApprovalConfirmation(
    request: CreateApprovalConfirmation,
  ): Promise<{ readonly expiresAt: Date } | null>;
  /**
   * Consumes the principal's confirmed, unexpired confirmation of this
   * approval, once. False when there is none.
   */
  consumeApprovalConfirmation(
    request: ConsumeApprovalConfirmation,
  ): Promise<boolean>;
  /**
   * Records the owner's confirmation of adopting an open finding. Null when
   * the finding is not open or the principal is not the active owner.
   */
  createReconciliationConfirmation(
    request: CreateReconciliationConfirmation,
  ): Promise<{ readonly expiresAt: Date } | null>;
  /** Consumes the owner's confirmed, unexpired confirmation, once. */
  consumeReconciliationConfirmation(
    request: ConsumeReconciliationConfirmation,
  ): Promise<boolean>;
  /**
   * Whether this principal confirmed and used a confirmation of this
   * approval or finding, and it is no longer pending or open: Confirm
   * finished it in the browser (owner decision 2026-12-10), so the model's
   * later retry only reads the outcome.
   */
  hasUsedConfirmation(request: UsedConfirmationQuery): Promise<boolean>;
  /** Starts (or restarts) sign-in for an open, undecided confirmation. */
  beginSignIn(request: BeginConfirmationSignIn): Promise<boolean>;
  findPendingSignIn(
    googleStateHash: string,
    browserBindingHash: string,
    now: Date,
  ): Promise<PendingConfirmationSignIn | null>;
  /** Ends a sign-in attempt that failed: the verifier and state are cleared. */
  failSignIn(id: string, now: Date): Promise<void>;
  recordSignIn(request: RecordConfirmationSignIn): Promise<boolean>;
  findSignedIn(
    browserBindingHash: string,
    now: Date,
  ): Promise<ConfirmationDetails | null>;
  /** Confirms or cancels once; null when nothing open matched. */
  decide(request: DecideConfirmation): Promise<{
    readonly principalId: PrincipalId;
    readonly decision: 'confirm' | 'cancel';
  } | null>;
  /** Takes back an unconsumed confirmation whose audit record failed. */
  withdraw(id: string, now: Date): Promise<void>;
}
