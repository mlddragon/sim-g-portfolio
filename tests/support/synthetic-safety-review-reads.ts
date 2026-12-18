import type { PrincipalId } from '../../src/domain/identifiers.js';
import type {
  ActiveSafetyReview,
  RecordSafetyReviewReads,
  SafetyReviewReadAccess,
} from '../../src/ports/safety-review-store.js';

/** The read side of a safety review, in memory, for read-path tests. */
export class SyntheticSafetyReviewReads implements SafetyReviewReadAccess {
  readonly lookups: {
    parentPrincipalId: PrincipalId;
    grantId: string;
    now: Date;
  }[] = [];
  readonly recorded: RecordSafetyReviewReads[] = [];
  failRecording = false;

  constructor(public review: ActiveSafetyReview | null) {}

  findActiveReview(
    parentPrincipalId: PrincipalId,
    grantId: string,
    now: Date,
  ): Promise<ActiveSafetyReview | null> {
    this.lookups.push({ parentPrincipalId, grantId, now });
    const review = this.review;
    return Promise.resolve(
      review !== null &&
        review.parentPrincipalId === parentPrincipalId &&
        review.grantId === grantId &&
        review.expiresAt.getTime() > now.getTime()
        ? review
        : null,
    );
  }

  recordReviewReads(request: RecordSafetyReviewReads): Promise<void> {
    if (this.failRecording) {
      return Promise.reject(new Error('synthetic recording failure'));
    }
    this.recorded.push(request);
    return Promise.resolve();
  }
}
