import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { IntegrityKeys } from '../../../src/domain/integrity-keys.js';

// Security review SR-19: keyed fingerprints. Fictional secret only.
const secret = 'synthetic-integrity-secret-'.padEnd(48, 'x');
const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

describe('IntegrityKeys fingerprints (SR-19)', () => {
  it('keys the content hash to the server secret and the record', () => {
    const keys = IntegrityKeys.fromSecret(secret);
    const hash = sha256('yes');
    const keyed = keys.fingerprint('notion', 'page-001', hash);
    expect(keyed).toMatch(/^[0-9a-f]{64}$/u);
    expect(keyed).not.toBe(hash);
    expect(keys.fingerprint('notion', 'page-001', hash)).toBe(keyed);
    expect(keys.fingerprint('notion', 'page-002', hash)).not.toBe(keyed);
    expect(
      IntegrityKeys.fromSecret(`${secret}-other`).fingerprint(
        'notion',
        'page-001',
        hash,
      ),
    ).not.toBe(keyed);
  });

  it('refuses a short or blank secret', () => {
    expect(() => IntegrityKeys.fromSecret('short')).toThrow(TypeError);
    expect(() => IntegrityKeys.fromSecret(' '.repeat(40))).toThrow(TypeError);
  });
});
