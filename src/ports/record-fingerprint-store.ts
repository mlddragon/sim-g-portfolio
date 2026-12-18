import type { OperationId } from '../domain/identifiers.js';

/**
 * Record fingerprints (Brain adoption amendment, section 4.3): what SIM-G
 * last verified about a provider record it wrote. Identifiers, provider
 * versions and content hashes only, never titles or content (PostgreSQL is
 * not a mirror of the Brain).
 */
export type FingerprintProvider = 'notion' | 'drive';

/**
 * How the record first came under SIM-G's integrity check:
 * `created` (SIM-G created it), `adopted_on_write` (an existing page, adopted
 * by a write that carried the version the client read), `legacy_property`
 * (a gateway-database record whose property markers predate fingerprints).
 */
export type FingerprintAdoption =
  'created' | 'adopted_on_write' | 'legacy_property';

export const fingerprintAdoptions: readonly FingerprintAdoption[] = [
  'created',
  'adopted_on_write',
  'legacy_property',
];

export interface RecordFingerprint {
  readonly provider: FingerprintProvider;
  readonly providerRecordId: string;
  /** SHA-256 (hex) of the body SIM-G last verified. */
  readonly contentHash: string;
  /** The provider version that body was verified at. */
  readonly providerVersion: string;
  readonly adoptedHow: FingerprintAdoption;
  /** The operation that first brought the record under the check. */
  readonly adoptedByOperationId: OperationId;
  /** The operation that last wrote it. */
  readonly lastOperationId: OperationId;
  /** Set when the owner re-baselined it by adopting a finding. */
  readonly lastFindingId?: string;
  readonly recordedAt: Date;
  readonly updatedAt: Date;
}

/** One verified write. `adoptedHow` applies only when no fingerprint exists. */
export interface RecordFingerprintWrite {
  readonly provider: FingerprintProvider;
  readonly providerRecordId: string;
  readonly contentHash: string;
  readonly providerVersion: string;
  readonly adoptedHow: FingerprintAdoption;
  readonly operationId: OperationId;
  readonly at: Date;
}

/** The owner adopted a drift finding: the current body becomes the baseline. */
export interface FingerprintRebaseline {
  readonly provider: FingerprintProvider;
  readonly providerRecordId: string;
  readonly contentHash: string;
  readonly providerVersion: string;
  readonly findingId: string;
  readonly at: Date;
}

export interface ListFingerprintsRequest {
  readonly provider: FingerprintProvider;
  /** Exclusive cursor: the last provider record ID of the previous page. */
  readonly after?: string;
  readonly limit: number;
}

export interface RecordFingerprintStore {
  findFingerprint(
    provider: FingerprintProvider,
    providerRecordId: string,
  ): Promise<RecordFingerprint | null>;
  /**
   * Upsert after a verified provider write. An existing fingerprint keeps its
   * adoption and first operation; hash, version and last operation change.
   */
  recordFingerprint(write: RecordFingerprintWrite): Promise<RecordFingerprint>;
  /** Null when no fingerprint exists (nothing is created). */
  rebaselineFingerprint(
    request: FingerprintRebaseline,
  ): Promise<RecordFingerprint | null>;
  /** Ordered by provider record ID, for the reconciliation scan. */
  listFingerprints(
    request: ListFingerprintsRequest,
  ): Promise<readonly RecordFingerprint[]>;
}
