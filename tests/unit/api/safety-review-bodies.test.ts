import { describe, expect, it } from 'vitest';

import { recordBody, summaryBody } from '../../../src/api/schemas/records.js';
import {
  brainReadRecord,
  brainReadSummary,
} from '../../support/brain-read-fixtures.js';

// Fictional values only (amendment 2026-11-21, 4.6).
describe('safety review wire marking', () => {
  it('marks a record reached through a safety review, with the session', () => {
    const summary = {
      ...brainReadSummary('notion', 'reviewed', 'personal'),
      area: 'personal:participant',
      safetyReviewId: 'srv_AAAAAAAAAAAAAAAAAAAAAA',
    };
    for (const body of [
      summaryBody(summary),
      recordBody(brainReadRecord(summary)),
    ]) {
      expect(body['reachedThrough']).toEqual({
        kind: 'safety_review',
        safetyReviewId: 'srv_AAAAAAAAAAAAAAAAAAAAAA',
        note:
          "Read through a parent's safety review: read-only, audited, and " +
          'shown to both parents. Do not save or copy it elsewhere.',
      });
    }
  });

  it('says nothing for an ordinary read', () => {
    expect(summaryBody(brainReadSummary('notion', 'plain'))).not.toHaveProperty(
      'reachedThrough',
    );
  });
});
