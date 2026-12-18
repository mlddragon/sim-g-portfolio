import { describe, expect, it } from 'vitest';

import { OutboxOAuthAuditRecorder } from '../../../src/adapters/audit/outbox-oauth-audit-recorder.js';
import { CloudLoggingAuditSink } from '../../../src/adapters/audit/cloud-logging-audit-sink.js';
import { serializeAuditEvent } from '../../../src/domain/audit/serialize-audit-event.js';
import { principalId, requestId } from '../../../src/domain/identifiers.js';
import type { AuditEvent } from '../../../src/ports/audit-sink.js';

// Fictional values only (14b design, section 6).
const timestamp = new Date('2045-05-06T07:00:00.000Z');
const base = {
  requestId: requestId('req_synthetic_auth_001'),
  clientId: 'fbg-chatgpt-synthetic-0001',
  timestamp,
};

describe('sign-in audit events on the existing outbox (14b design, section 6)', () => {
  it('serializes an auth event without a principal or operation', () => {
    expect(
      serializeAuditEvent({
        ...base,
        eventType: 'auth.oauth.authorization_started',
      }),
    ).toEqual({
      eventType: 'auth.oauth.authorization_started',
      requestId: 'req_synthetic_auth_001',
      clientId: 'fbg-chatgpt-synthetic-0001',
      timestamp: '2045-05-06T07:00:00.000Z',
    });
  });

  it('keeps the grant, confirmation, replaced grants, principal and reason', () => {
    expect(
      serializeAuditEvent({
        ...base,
        eventType: 'auth.oauth.token_issued',
        principalId: principalId('prn_operator'),
        grantId: 'ogr_synthetic_0002',
        replacedGrantIds: ['ogr_synthetic_0001'],
        confirmationId: 'bcf_synthetic_0000000000000',
        reasonCode: 'synthetic_reason',
      }),
    ).toMatchObject({
      principalId: 'prn_operator',
      grantId: 'ogr_synthetic_0002',
      replacedGrantIds: ['ogr_synthetic_0001'],
      confirmationId: 'bcf_synthetic_0000000000000',
      reasonCode: 'synthetic_reason',
    });
  });

  it.each([
    ['an unknown auth event', { eventType: 'auth.other.thing' }],
    [
      'a Brain field on an auth event',
      { eventType: 'auth.oauth.signin_failed', operation: 'search_brain' },
    ],
    [
      'a missing client ID',
      { eventType: 'auth.oauth.signin_failed', clientId: undefined },
    ],
    [
      'too many replaced grants',
      {
        eventType: 'auth.oauth.token_issued',
        replacedGrantIds: Array.from(
          { length: 11 },
          (_, i) => `ogr_${String(i)}`,
        ),
      },
    ],
  ])('refuses %s', (_label, overrides) => {
    expect(() => serializeAuditEvent({ ...base, ...overrides })).toThrow();
  });

  it('drops unknown keys, so no code, token or email can ride along', () => {
    const serialized = serializeAuditEvent({
      ...base,
      eventType: 'auth.oauth.consent_granted',
      email: 'operator@example.invalid',
      code: 'synthetic-code-value',
    });
    expect(JSON.stringify(serialized)).not.toContain('example.invalid');
    expect(JSON.stringify(serialized)).not.toContain('synthetic-code-value');
  });

  it('still refuses a Brain event without its operation', () => {
    expect(() =>
      serializeAuditEvent({
        ...base,
        eventType: 'brain.query.completed',
        principalId: 'prn_operator',
        outcome: 'COMPLETED',
      }),
    ).toThrow();
  });

  it('records connector events through the outbox store', async () => {
    const enqueued: AuditEvent[] = [];
    const recorder = new OutboxOAuthAuditRecorder({
      enqueueAuditEvent: (event) => {
        enqueued.push(event);
        return Promise.resolve({} as never);
      },
    });
    await recorder.record({
      ...base,
      eventType: 'auth.confirm.confirmed',
      principalId: principalId('prn_operator'),
      confirmationId: 'bcf_synthetic_0000000000000',
    });
    expect(enqueued).toEqual([
      {
        ...base,
        eventType: 'auth.confirm.confirmed',
        principalId: 'prn_operator',
        confirmationId: 'bcf_synthetic_0000000000000',
      },
    ]);
  });

  it('writes an auth event to the audit log', async () => {
    const lines: string[] = [];
    const sink = new CloudLoggingAuditSink({
      write: (line: string) => {
        lines.push(line);
      },
    });
    await sink.emit(
      {
        ...base,
        eventType: 'auth.oauth.signin_failed',
        reasonCode: 'wrong_hd',
      },
      new AbortController().signal,
    );
    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      eventType: 'auth.oauth.signin_failed',
      reasonCode: 'wrong_hd',
      logType: 'family_brain_audit',
    });
  });
});
