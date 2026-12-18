import { describe, expect, it } from 'vitest';

import { CloudLoggingAuditSink } from '../../../src/adapters/audit/cloud-logging-audit-sink.js';
import { serializeAuditEvent } from '../../../src/domain/audit/serialize-audit-event.js';
import {
  brainRecordId,
  principalId,
  requestId,
} from '../../../src/domain/identifiers.js';
import type { SafetyReviewAuditEvent } from '../../../src/ports/audit-sink.js';

// Fictional values only (amendment 2026-11-21, 4.6; security review SR-10).
const started: SafetyReviewAuditEvent = {
  eventType: 'safety_review.started',
  requestId: requestId('req_synthetic_review_001'),
  safetyReviewId: 'srv_AAAAAAAAAAAAAAAAAAAAAA',
  parentPrincipalId: principalId('prn_operator'),
  childPrincipalId: principalId('prn_participant'),
  grantId: 'ogr_synthetic_0001',
  rootRefs: ['notion.personal:participant/school'],
  rangeStart: '2042-01-01',
  rangeEnd: '2042-01-31',
  startedAt: new Date('2042-02-03T04:05:06.000Z'),
  expiresAt: new Date('2042-02-03T04:25:06.000Z'),
  timestamp: new Date('2042-02-03T04:05:06.000Z'),
};

describe('safety review audit events (SR-10, T-24)', () => {
  it('serializes the session, parent, child, scope and times', () => {
    expect(serializeAuditEvent(started)).toEqual({
      eventType: 'safety_review.started',
      requestId: 'req_synthetic_review_001',
      safetyReviewId: 'srv_AAAAAAAAAAAAAAAAAAAAAA',
      parentPrincipalId: 'prn_operator',
      childPrincipalId: 'prn_participant',
      grantId: 'ogr_synthetic_0001',
      rootRefs: ['notion.personal:participant/school'],
      rangeStart: '2042-01-01',
      rangeEnd: '2042-01-31',
      startedAt: '2042-02-03T04:05:06.000Z',
      expiresAt: '2042-02-03T04:25:06.000Z',
      timestamp: '2042-02-03T04:05:06.000Z',
    });
  });

  it('records each read with the session and the record ID only', () => {
    expect(
      serializeAuditEvent({
        eventType: 'safety_review.record_read',
        requestId: requestId('req_synthetic_review_002'),
        clientId: 'chatgpt',
        safetyReviewId: 'srv_AAAAAAAAAAAAAAAAAAAAAA',
        parentPrincipalId: principalId('prn_operator'),
        childPrincipalId: principalId('prn_participant'),
        brainRecordId: brainRecordId('brn_notion_synthetic'),
        readVia: 'fetch_record',
        timestamp: new Date('2042-02-03T04:06:00.000Z'),
      }),
    ).toMatchObject({
      brainRecordId: 'brn_notion_synthetic',
      readVia: 'fetch_record',
    });
  });

  it.each([
    ['the reason', { reason: 'Synthetic worry about a fictional child' }],
    ['a record title', { title: 'Synthetic diary page' }],
    ['an excerpt', { excerpt: 'Synthetic text' }],
    ['an email address', { email: 'parent@example.invalid' }],
    ['a Brain outcome', { outcome: 'COMPLETED' }],
    ['an unknown event', { eventType: 'safety_review.other' }],
    ['a missing session', { safetyReviewId: undefined }],
    ['a malformed session', { safetyReviewId: 'srv_short' }],
  ])('refuses an event carrying %s', (_label, change) => {
    expect(() => serializeAuditEvent({ ...started, ...change })).toThrow(
      expect.objectContaining({ code: 'invalid_request' }) as Error,
    );
  });

  it('reaches the audit log as one metadata-only line', async () => {
    const lines: string[] = [];
    const sink = new CloudLoggingAuditSink({
      write: (line) => {
        lines.push(line);
      },
    });
    await sink.emit(started, new AbortController().signal);
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      eventType: 'safety_review.started',
      logType: 'family_brain_audit',
    });
    expect(lines[0]).not.toMatch(/reason|title/u);
  });
});
