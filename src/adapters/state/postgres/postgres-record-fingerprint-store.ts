import type { Pool, QueryResultRow } from 'pg';

import { DomainError } from '../../../domain/errors.js';
import { operationId } from '../../../domain/identifiers.js';
import type {
  FingerprintAdoption,
  FingerprintProvider,
  FingerprintRebaseline,
  ListFingerprintsRequest,
  RecordFingerprint,
  RecordFingerprintStore,
  RecordFingerprintWrite,
} from '../../../ports/record-fingerprint-store.js';

function unavailable(): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'fingerprint_state_unavailable',
  });
}

interface FingerprintRow extends QueryResultRow {
  provider: FingerprintProvider;
  provider_record_id: string;
  content_hash: string;
  provider_version: string;
  adopted_how: FingerprintAdoption;
  adopted_by_operation_id: string;
  last_operation_id: string;
  last_finding_id: string | null;
  recorded_at: Date;
  updated_at: Date;
}

const columns = `provider, provider_record_id, content_hash, provider_version,
  adopted_how, adopted_by_operation_id, last_operation_id, last_finding_id,
  recorded_at, updated_at`;

function fingerprint(row: FingerprintRow): RecordFingerprint {
  return {
    provider: row.provider,
    providerRecordId: row.provider_record_id,
    contentHash: row.content_hash,
    providerVersion: row.provider_version,
    adoptedHow: row.adopted_how,
    adoptedByOperationId: operationId(row.adopted_by_operation_id),
    lastOperationId: operationId(row.last_operation_id),
    ...(row.last_finding_id === null
      ? {}
      : { lastFindingId: row.last_finding_id }),
    recordedAt: row.recorded_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Record fingerprints (Brain adoption amendment, section 4.3). The runtime
 * holds SELECT, INSERT and UPDATE only: fingerprints are never deleted, so a
 * trashed or moved record keeps its last verified state.
 */
export class PostgresRecordFingerprintStore implements RecordFingerprintStore {
  constructor(private readonly pool: Pool) {}

  private async query(
    text: string,
    values: readonly unknown[],
  ): Promise<readonly FingerprintRow[]> {
    try {
      return (await this.pool.query<FingerprintRow>(text, [...values])).rows;
    } catch {
      throw unavailable();
    }
  }

  async findFingerprint(
    provider: FingerprintProvider,
    providerRecordId: string,
  ): Promise<RecordFingerprint | null> {
    const rows = await this.query(
      `SELECT ${columns} FROM record_fingerprints
       WHERE provider = $1 AND provider_record_id = $2`,
      [provider, providerRecordId],
    );
    return rows[0] === undefined ? null : fingerprint(rows[0]);
  }

  async recordFingerprint(
    write: RecordFingerprintWrite,
  ): Promise<RecordFingerprint> {
    const rows = await this.query(
      `INSERT INTO record_fingerprints (${columns})
       VALUES ($1, $2, $3, $4, $5, $6, $6, NULL, $7, $7)
       ON CONFLICT (provider, provider_record_id) DO UPDATE
       SET content_hash = EXCLUDED.content_hash,
           provider_version = EXCLUDED.provider_version,
           last_operation_id = EXCLUDED.last_operation_id,
           last_finding_id = NULL,
           updated_at = GREATEST(record_fingerprints.updated_at, EXCLUDED.updated_at)
       RETURNING ${columns}`,
      [
        write.provider,
        write.providerRecordId,
        write.contentHash,
        write.providerVersion,
        write.adoptedHow,
        write.operationId,
        write.at,
      ],
    );
    if (rows[0] === undefined) throw unavailable();
    return fingerprint(rows[0]);
  }

  async rebaselineFingerprint(
    request: FingerprintRebaseline,
  ): Promise<RecordFingerprint | null> {
    const rows = await this.query(
      `UPDATE record_fingerprints
       SET content_hash = $3,
           provider_version = $4,
           last_finding_id = $5,
           updated_at = GREATEST(updated_at, $6)
       WHERE provider = $1 AND provider_record_id = $2
       RETURNING ${columns}`,
      [
        request.provider,
        request.providerRecordId,
        request.contentHash,
        request.providerVersion,
        request.findingId,
        request.at,
      ],
    );
    return rows[0] === undefined ? null : fingerprint(rows[0]);
  }

  async listFingerprints(
    request: ListFingerprintsRequest,
  ): Promise<readonly RecordFingerprint[]> {
    if (
      !Number.isInteger(request.limit) ||
      request.limit < 1 ||
      request.limit > 1_000
    ) {
      throw new DomainError('invalid_request', false, {
        reason: 'invalid_fingerprint_page',
      });
    }
    const rows = await this.query(
      `SELECT ${columns} FROM record_fingerprints
       WHERE provider = $1 AND ($2::text IS NULL OR provider_record_id > $2)
       ORDER BY provider_record_id
       LIMIT $3`,
      [request.provider, request.after ?? null, request.limit],
    );
    return rows.map(fingerprint);
  }
}
