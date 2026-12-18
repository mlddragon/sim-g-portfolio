import { createHmac, hkdfSync } from 'node:crypto';

/**
 * Record fingerprint keying (security review SR-19). Derived with its own
 * HKDF label from the owner-provisioned `fetchReferences` secret, whose
 * other derivation seals fetch references (PR #170), so neither key can
 * stand in for the other. The secret never leaves this module.
 */

const minimumSecretLength = 32;
const hexHash = /^[0-9a-f]{64}$/u;

export class IntegrityKeys {
  readonly #fingerprintKey: Buffer;

  private constructor(secret: string) {
    this.#fingerprintKey = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret, 'utf8'),
        Buffer.from('sim-g', 'utf8'),
        Buffer.from('record-fingerprints-v1', 'utf8'),
        32,
      ),
    );
  }

  static fromSecret(secret: string): IntegrityKeys {
    if (
      typeof secret !== 'string' ||
      secret.length < minimumSecretLength ||
      secret.length > 4_096 ||
      secret.trim() !== secret
    ) {
      throw new TypeError('invalid_integrity_secret');
    }
    return new IntegrityKeys(secret);
  }

  /**
   * The stored form of a content hash: an HMAC bound to the provider and
   * record, so a database or backup reader cannot confirm a guessed body.
   */
  fingerprint(
    provider: string,
    providerRecordId: string,
    contentHash: string,
  ): string {
    if (!hexHash.test(contentHash)) {
      throw new TypeError('invalid_content_hash');
    }
    return createHmac('sha256', this.#fingerprintKey)
      .update(`${provider}\n${providerRecordId}\n${contentHash}`, 'utf8')
      .digest('hex');
  }
}
