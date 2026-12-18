import { describe, expect, it } from 'vitest';

import {
  FetchReferenceCodec,
  contentHash,
} from '../../../src/application/fetch-references.js';
import { brainRecordId, principalId } from '../../../src/domain/identifiers.js';

const now = new Date('2042-07-08T09:10:11.000Z');
const operator = {
  principalId: principalId('prn_operator'),
  brainRecordId: brainRecordId('brn_notion_page'),
};
const participant = {
  ...operator,
  principalId: principalId('prn_participant'),
};
const otherRecord = {
  ...operator,
  brainRecordId: brainRecordId('brn_notion_other'),
};
const secret = 'synthetic-reference-key-0123456789-abcdefghijklmnop';

const claims = {
  provider: 'notion' as const,
  providerVersion: '2042-01-03T04:05:00.000Z',
  contentHash: contentHash('Fictional body.'),
  view: 'full' as const,
  complete: true,
};

describe('FetchReferenceCodec version tokens (SR-5)', () => {
  it('mints an opaque token that opens only for the same principal and record', () => {
    const codec = FetchReferenceCodec.fromSecret(secret);
    const token = codec.mintVersion(operator, claims, now);

    expect(token).toMatch(/^ver_[A-Za-z0-9_-]+$/u);
    expect(token).not.toContain('2042');
    expect(
      Buffer.from(token.slice(4), 'base64url').toString('latin1'),
    ).not.toContain('notion');
    expect(codec.openVersion(token, operator, now)).toEqual({
      outcome: 'valid',
      claims: { ...claims, expiresAt: expect.any(Date) as unknown },
    });
    expect(codec.openVersion(token, participant, now)).toEqual({
      outcome: 'mismatch',
    });
    expect(codec.openVersion(token, otherRecord, now)).toEqual({
      outcome: 'mismatch',
    });
  });

  it('binds a reference minted through a safety review to that review (T-21)', () => {
    const codec = FetchReferenceCodec.fromSecret(secret);
    const reviewed = {
      ...operator,
      safetyReviewId: 'srv_AAAAAAAAAAAAAAAAAAAAAA',
    };
    const token = codec.mintVersion(reviewed, claims, now);

    expect(codec.openVersion(token, reviewed, now).outcome).toBe('valid');
    for (const binding of [
      operator,
      { ...operator, safetyReviewId: 'srv_BBBBBBBBBBBBBBBBBBBBBB' },
    ]) {
      expect(codec.openVersion(token, binding, now)).toEqual({
        outcome: 'mismatch',
      });
    }
    // An ordinary reference does not open inside a review either.
    expect(
      codec.openVersion(
        codec.mintVersion(operator, claims, now),
        reviewed,
        now,
      ),
    ).toEqual({ outcome: 'mismatch' });
  });

  it('refuses a forged, tampered or foreign-key token', () => {
    const codec = FetchReferenceCodec.fromSecret(secret);
    const token = codec.mintVersion(operator, claims, now);
    const tampered = `${token.slice(0, -2)}${token.endsWith('A') ? 'B' : 'A'}A`;
    const other = FetchReferenceCodec.fromSecret(`${secret}-other`);

    for (const candidate of [
      tampered,
      other.mintVersion(operator, claims, now),
      'ver_',
      'ver_%%',
      `ver_${Buffer.from(JSON.stringify(claims)).toString('base64url')}`,
      token.replace('ver_', 'sec_'),
    ]) {
      expect(codec.openVersion(candidate, operator, now)).toEqual({
        outcome: 'invalid',
      });
    }
  });

  it('expires', () => {
    const codec = FetchReferenceCodec.fromSecret(secret, { lifetimeMs: 1_000 });
    const token = codec.mintVersion(operator, claims, now);
    expect(
      codec.openVersion(token, operator, new Date(now.getTime() + 1_001)),
    ).toEqual({ outcome: 'expired' });
  });

  it('refuses a weak secret', () => {
    expect(() => FetchReferenceCodec.fromSecret('short')).toThrow(
      'invalid_fetch_reference_key',
    );
  });

  it('gives each ephemeral codec its own key', () => {
    const first = FetchReferenceCodec.ephemeral();
    const token = first.mintVersion(operator, claims, now);
    expect(
      FetchReferenceCodec.ephemeral().openVersion(token, operator, now),
    ).toEqual({ outcome: 'invalid' });
  });
});

describe('FetchReferenceCodec section and continuation references (SR-3)', () => {
  it('binds a section reference to principal, record, heading and version', () => {
    const codec = FetchReferenceCodec.fromSecret(secret);
    const section = {
      headingRef: '30000000-0000-4000-8000-000000000003',
      level: 2 as const,
      providerVersion: '2042-01-03T04:05:00.000Z',
    };
    const id = codec.mintSection(operator, section, now);

    expect(id).toMatch(/^sec_[A-Za-z0-9_-]+$/u);
    expect(id.length).toBeLessThanOrEqual(512);
    expect(id).not.toContain('30000000');
    expect(codec.openSection(id, operator, now)).toEqual({
      outcome: 'valid',
      claims: section,
    });
    expect(codec.openSection(id, participant, now)).toEqual({
      outcome: 'mismatch',
    });
    expect(codec.openSection(id, otherRecord, now)).toEqual({
      outcome: 'mismatch',
    });
    expect(codec.openContinuation(id, operator, now)).toEqual({
      outcome: 'invalid',
    });
  });

  it('round-trips continuations for every view', () => {
    const codec = FetchReferenceCodec.fromSecret(secret);
    for (const continuation of [
      { view: 'full' as const, providerVersion: '7', offset: 5 },
      { view: 'outline' as const, providerVersion: '7', offset: 200 },
      {
        view: 'section' as const,
        headingRef: 'h2',
        level: 1 as const,
        providerVersion: '7',
        offset: 20_000,
      },
    ]) {
      const cursor = codec.mintContinuation(operator, continuation, now);
      expect(cursor).toMatch(/^cnt_/u);
      expect(codec.openContinuation(cursor, operator, now)).toEqual({
        outcome: 'valid',
        claims: continuation,
      });
      expect(codec.openContinuation(cursor, participant, now)).toEqual({
        outcome: 'mismatch',
      });
    }
  });
});

describe('contentHash', () => {
  it('is the base64url SHA-256 of the UTF-8 text', () => {
    expect(contentHash('')).toBe('47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU');
  });
});
