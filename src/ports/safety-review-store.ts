import type {
  BrainRecordId,
  PrincipalId,
  RequestId,
} from '../domain/identifiers.js';

/**
 * A parent's safety review of a minor's personal section (amendment
 * 2026-11-21, 3.3 and 4.6; security review SR-7 to SR-10 and SR-22). The
 * session row is the only place its reason is kept; nothing here carries it.
 */
export interface ActiveSafetyReview {
  /** `srv_` and 22 base64url characters. */
  readonly id: string;
  readonly parentPrincipalId: PrincipalId;
  readonly childPrincipalId: PrincipalId;
  /** The child's principal key, which names their personal area. */
  readonly childKey: string;
  /** The one client grant the review reads through (SR-8). */
  readonly grantId: string;
  /** The child's registered personal roots chosen as the review's categories. */
  readonly rootRefs: readonly string[];
  /** First instant of the date range (UTC midnight), inclusive. */
  readonly rangeStart: Date;
  /** The instant after the range's last day (UTC midnight), exclusive. */
  readonly rangeEnd: Date;
  readonly startedAt: Date;
  /** Always 20 minutes after the start (owner ruling 2026-11-21). */
  readonly expiresAt: Date;
}

export interface SafetyReviewRead {
  readonly brainRecordId: BrainRecordId;
  readonly operation: 'search_brain' | 'fetch_record';
}

export interface RecordSafetyReviewReads {
  readonly review: ActiveSafetyReview;
  readonly requestId: RequestId;
  readonly clientId?: string;
  readonly reads: readonly SafetyReviewRead[];
  readonly now: Date;
}

/** What the search and fetch paths need from a review. */
export interface SafetyReviewReadAccess {
  /**
   * The parent's review that is active now and bound to this grant, or
   * null. A review whose grant was revoked, or whose parent is disabled,
   * is not active.
   */
  findActiveReview(
    parentPrincipalId: PrincipalId,
    grantId: string,
    now: Date,
  ): Promise<ActiveSafetyReview | null>;
  /**
   * Records each read with the session and its `safety_review.record_read`
   * audit events, in one transaction. A failure fails the read, so nothing
   * reached through a review is returned unrecorded.
   */
  recordReviewReads(request: RecordSafetyReviewReads): Promise<void>;
}

/** Created or last edited within the review's date range (SR-8 item 2). */
export function withinReviewRange(
  review: Pick<ActiveSafetyReview, 'rangeStart' | 'rangeEnd'>,
  provenance: { readonly createdAt: Date; readonly updatedAt: Date },
): boolean {
  const inside = (instant: Date): boolean =>
    instant.getTime() >= review.rangeStart.getTime() &&
    instant.getTime() < review.rangeEnd.getTime();
  return inside(provenance.createdAt) || inside(provenance.updatedAt);
}

/** Why the store refused to start a review; nothing was written. */
export type SafetyReviewRefusal =
  /** The sign-in is not this parent's, not fresh, used or expired. */
  | 'signin_expired'
  | 'not_parent'
  /** The child is not an active minor (absent means not reviewable). */
  | 'not_minor'
  /** The grant is not this parent's, or is revoked or expired. */
  | 'grant_not_live'
  | 'already_active'
  | 'cooldown'
  | 'daily_cap'
  /** No other active parent to tell (SR-9): a review never starts unseen. */
  | 'no_other_parent';

export interface StartSafetyReview {
  readonly id: string;
  /** The fresh sign-in the review is started from; consumed with it. */
  readonly signInId: string;
  readonly parentPrincipalId: PrincipalId;
  readonly childPrincipalId: PrincipalId;
  readonly grantId: string;
  readonly rootRefs: readonly string[];
  /** `YYYY-MM-DD`, inclusive. */
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly reason: string;
  readonly requestId: RequestId;
  readonly clientId: string;
  readonly now: Date;
  /** After a review of this child by this parent ends (SR-22). */
  readonly cooldownMs: number;
  /** Reviews of this child by this parent per rolling 24 hours (SR-22). */
  readonly dailyCap: number;
}

export type StartSafetyReviewOutcome =
  | { readonly kind: 'started'; readonly review: ActiveSafetyReview }
  | { readonly kind: 'refused'; readonly reason: SafetyReviewRefusal };

/**
 * What both parents see of a review: never a record title. The reason is
 * shown to parents only (owner decision 2026-11-22), read from the session
 * row; it never reaches audit events, logs or the alert email.
 */
export interface SafetyReviewReadout {
  readonly id: string;
  readonly parentPrincipalId: PrincipalId;
  readonly parentDisplayName: string;
  readonly childPrincipalId: PrincipalId;
  readonly childDisplayName: string;
  /** The parent's stated reason, from `safety_reviews.reason`. */
  readonly reason: string;
  readonly rootRefs: readonly string[];
  readonly rangeStart: string;
  readonly rangeEnd: string;
  readonly startedAt: Date;
  readonly expiresAt: Date;
  readonly endedAt?: Date;
  readonly endedReason?: 'stopped' | 'expired' | 'grant_revoked' | 'signed_out';
  readonly recordsRead: readonly {
    readonly brainRecordId: BrainRecordId;
    readonly readVia: 'search_brain' | 'fetch_record';
    readonly firstReadAt: Date;
    readonly readCount: number;
  }[];
}

/** The choices on the start form (no content). */
export interface SafetyReviewOptions {
  readonly minors: readonly {
    readonly principalId: PrincipalId;
    readonly key: string;
    readonly displayName: string;
  }[];
  readonly grants: readonly {
    readonly grantId: string;
    readonly clientId: string;
    readonly createdAt: Date;
    readonly lastUsedAt?: Date;
  }[];
}

export interface BeginSafetyReviewSignIn {
  readonly id: string;
  readonly browserBindingHash: string;
  readonly googleStateHash: string;
  readonly googleNonceHash: string;
  readonly googleCodeVerifier: string;
  readonly now: Date;
  readonly lifetimeSeconds: number;
}

export interface PendingSafetyReviewSignIn {
  readonly id: string;
  readonly googleNonceHash: string;
  readonly googleCodeVerifier: string;
}

export interface RecordSafetyReviewSignIn {
  readonly id: string;
  readonly browserBindingHash: string;
  readonly principalId: PrincipalId;
  readonly authTime: Date;
  readonly csrfTokenHash: string;
  readonly now: Date;
}

export interface SignedInSafetyReviewer {
  readonly id: string;
  readonly principalId: PrincipalId;
  readonly displayName: string;
  readonly authTime: Date;
  readonly expiresAt: Date;
  /** True once a review was started from it; a new review needs a new one. */
  readonly consumed: boolean;
}

/** The whole PostgreSQL side of safety reviews. */
export interface SafetyReviewStore extends SafetyReviewReadAccess {
  /**
   * In one transaction: checks the sign-in, parent, minor, grant, one
   * active review, cooldown and daily cap; writes the session, an in-band
   * notice for every other active parent and the `safety_review.started`
   * audit row; consumes the sign-in. Nothing is written when any step fails
   * (SR-9 item 1, T-22).
   */
  startReview(request: StartSafetyReview): Promise<StartSafetyReviewOutcome>;
  /** Ends the parent's active review as `stopped`, with its audit row. */
  stopReview(request: {
    readonly parentPrincipalId: PrincipalId;
    readonly requestId: RequestId;
    readonly clientId: string;
    readonly now: Date;
  }): Promise<ActiveSafetyReview | null>;
  /**
   * Ends every review that expired, whose grant was revoked, or whose parent
   * signed out (disabled principal or binding), each with its audit row.
   * Also deletes sign-ins ended more than a day ago. Returns reviews ended.
   */
  endLapsedReviews(requestId: RequestId, now: Date): Promise<number>;
  /** The parent's live review on any grant, for the browser page. */
  findActiveReviewForParent(
    parentPrincipalId: PrincipalId,
    now: Date,
  ): Promise<ActiveSafetyReview | null>;
  /**
   * Reviews a parent started, or was told about, that started at or after
   * `since`, newest first, with the record IDs read in each.
   */
  listReviewReadouts(
    principalId: PrincipalId,
    since: Date,
  ): Promise<readonly SafetyReviewReadout[]>;
  /** Active minors and the parent's live grants. */
  listReviewOptions(
    parentPrincipalId: PrincipalId,
    now: Date,
  ): Promise<SafetyReviewOptions>;
  /** False when too many sign-ins are already pending (unauthenticated). */
  beginSignIn(request: BeginSafetyReviewSignIn): Promise<boolean>;
  findPendingSignIn(
    googleStateHash: string,
    browserBindingHash: string,
    now: Date,
  ): Promise<PendingSafetyReviewSignIn | null>;
  failSignIn(id: string, now: Date): Promise<void>;
  recordSignIn(request: RecordSafetyReviewSignIn): Promise<boolean>;
  findSignedIn(
    browserBindingHash: string,
    now: Date,
  ): Promise<SignedInSafetyReviewer | null>;
}
