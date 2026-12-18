import type { Pool, PoolClient, QueryResultRow } from 'pg';

import { DomainError } from '../../../domain/errors.js';
import { principalId } from '../../../domain/identifiers.js';
import type {
  FindingDetector,
  FindingKind,
  FindingStatus,
  ObservationResult,
  ReconcilableProvider,
  ReconciliationFinding,
  ReconciliationStore,
  RecordObservation,
  ScanState,
} from '../../../ports/reconciliation-store.js';

function unavailable(): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'reconciliation_state_unavailable',
  });
}

interface FindingRow extends QueryResultRow {
  id: string;
  provider: ReconcilableProvider;
  provider_record_id: string;
  root_ref: string;
  kind: FindingKind;
  status: FindingStatus;
  detected_by: FindingDetector;
  observed_provider_version: string;
  observed_content_hash: string | null;
  first_detected_at: Date;
  last_detected_at: Date;
  decided_by_principal_id: string | null;
  decided_at: Date | null;
}

interface ScanRow extends QueryResultRow {
  root_ref: string;
  provider: ReconcilableProvider;
  watermark: Date | null;
  last_full_scan_at: Date | null;
  last_scan_at: Date;
  last_outcome: ScanState['lastOutcome'];
}

const columns = `id, provider, provider_record_id, root_ref, kind, status,
  detected_by, observed_provider_version, observed_content_hash,
  first_detected_at, last_detected_at, decided_by_principal_id, decided_at`;

function finding(row: FindingRow): ReconciliationFinding {
  return {
    id: row.id,
    provider: row.provider,
    providerRecordId: row.provider_record_id,
    rootRef: row.root_ref,
    kind: row.kind,
    status: row.status,
    detectedBy: row.detected_by,
    observedProviderVersion: row.observed_provider_version,
    ...(row.observed_content_hash === null
      ? {}
      : { observedContentHash: row.observed_content_hash }),
    firstDetectedAt: row.first_detected_at,
    lastDetectedAt: row.last_detected_at,
    ...(row.decided_by_principal_id === null
      ? {}
      : { decidedByPrincipalId: principalId(row.decided_by_principal_id) }),
    ...(row.decided_at === null ? {} : { decidedAt: row.decided_at }),
  };
}

/**
 * Reconciliation findings and scan state
 * (docs/engineering/2026-11-10-reconciliation-design.md). The runtime holds
 * SELECT, INSERT and UPDATE only: findings are never deleted.
 */
export class PostgresReconciliationStore implements ReconciliationStore {
  constructor(private readonly pool: Pool) {}

  private async query<Row extends QueryResultRow>(
    text: string,
    values: readonly unknown[],
    client: Pool | PoolClient = this.pool,
  ): Promise<readonly Row[]> {
    try {
      return (await client.query<Row>(text, [...values])).rows;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw unavailable();
    }
  }

  async recordObservation(
    observation: RecordObservation,
  ): Promise<ObservationResult> {
    let client: PoolClient;
    try {
      client = await this.pool.connect();
    } catch {
      throw unavailable();
    }
    try {
      await this.query('BEGIN', [], client);
      // Serialize observations of one record so the open-finding rule holds.
      await this.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        [`${observation.provider}:${observation.providerRecordId}`],
        client,
      );
      const updated = await this.query<FindingRow>(
        `UPDATE reconciliation_findings
         SET kind = $3,
             observed_provider_version = $4,
             observed_content_hash = $5,
             last_detected_at = GREATEST(last_detected_at, $6)
         WHERE provider = $1 AND provider_record_id = $2 AND status = 'open'
         RETURNING ${columns}`,
        [
          observation.provider,
          observation.providerRecordId,
          observation.kind,
          observation.providerVersion,
          observation.contentHash ?? null,
          observation.observedAt,
        ],
        client,
      );
      if (updated[0] !== undefined) {
        await this.query('COMMIT', [], client);
        return { outcome: 'updated', finding: finding(updated[0]) };
      }
      const latest = await this.query<FindingRow>(
        `SELECT ${columns} FROM reconciliation_findings
         WHERE provider = $1 AND provider_record_id = $2
           AND status IN ('adopted', 'dismissed')
         ORDER BY decided_at DESC, id DESC
         LIMIT 1`,
        [observation.provider, observation.providerRecordId],
        client,
      );
      // The owner already chose to leave this exact version as it is.
      if (
        latest[0]?.status === 'dismissed' &&
        latest[0].observed_provider_version === observation.providerVersion
      ) {
        await this.query('COMMIT', [], client);
        return { outcome: 'suppressed' };
      }
      const inserted = await this.query<FindingRow>(
        `INSERT INTO reconciliation_findings
           (id, provider, provider_record_id, root_ref, kind, status,
            detected_by, observed_provider_version, observed_content_hash,
            first_detected_at, last_detected_at)
         VALUES ($1, $2, $3, $4, $5, 'open', $6, $7, $8, $9, $9)
         RETURNING ${columns}`,
        [
          observation.candidateId,
          observation.provider,
          observation.providerRecordId,
          observation.rootRef,
          observation.kind,
          observation.detectedBy,
          observation.providerVersion,
          observation.contentHash ?? null,
          observation.observedAt,
        ],
        client,
      );
      await this.query('COMMIT', [], client);
      if (inserted[0] === undefined) throw unavailable();
      return { outcome: 'opened', finding: finding(inserted[0]) };
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      if (error instanceof DomainError) throw error;
      throw unavailable();
    } finally {
      client.release();
    }
  }

  async supersedeOpenForRecord(request: {
    readonly provider: ReconcilableProvider;
    readonly providerRecordId: string;
    readonly at: Date;
  }): Promise<boolean> {
    const rows = await this.query<{ id: string }>(
      `UPDATE reconciliation_findings
       SET status = 'superseded', decided_at = $3
       WHERE provider = $1 AND provider_record_id = $2 AND status = 'open'
       RETURNING id`,
      [request.provider, request.providerRecordId, request.at],
    );
    return rows.length > 0;
  }

  async supersedeFinding(request: {
    readonly id: string;
    readonly at: Date;
  }): Promise<boolean> {
    const rows = await this.query<{ id: string }>(
      `UPDATE reconciliation_findings
       SET status = 'superseded', decided_at = $2
       WHERE id = $1 AND status = 'open'
       RETURNING id`,
      [request.id, request.at],
    );
    return rows.length > 0;
  }

  async getFinding(id: string): Promise<ReconciliationFinding | null> {
    const rows = await this.query<FindingRow>(
      `SELECT ${columns} FROM reconciliation_findings WHERE id = $1`,
      [id],
    );
    return rows[0] === undefined ? null : finding(rows[0]);
  }

  async listOpenFindings(
    limit: number,
  ): Promise<readonly ReconciliationFinding[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new TypeError('invalid_finding_limit');
    }
    const rows = await this.query<FindingRow>(
      `SELECT ${columns} FROM reconciliation_findings
       WHERE status = 'open'
       ORDER BY first_detected_at, id
       LIMIT $1`,
      [limit],
    );
    return rows.map(finding);
  }

  async decideFinding(request: {
    readonly id: string;
    readonly status: 'adopted' | 'dismissed';
    readonly principalId: string;
    readonly at: Date;
  }): Promise<ReconciliationFinding | null> {
    const rows = await this.query<FindingRow>(
      `UPDATE reconciliation_findings
       SET status = $2, decided_by_principal_id = $3, decided_at = $4
       WHERE id = $1 AND status = 'open'
       RETURNING ${columns}`,
      [request.id, request.status, request.principalId, request.at],
    );
    return rows[0] === undefined ? null : finding(rows[0]);
  }

  async getLastReminder(): Promise<Date | null> {
    const rows = await this.query<{ last_reminder_at: Date }>(
      'SELECT last_reminder_at FROM reconciliation_alerts WHERE id = 1',
      [],
    );
    return rows[0]?.last_reminder_at ?? null;
  }

  async recordReminder(at: Date): Promise<void> {
    await this.query(
      `INSERT INTO reconciliation_alerts (id, last_reminder_at) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET last_reminder_at = EXCLUDED.last_reminder_at`,
      [at],
    );
  }

  async getScanState(rootRef: string): Promise<ScanState | null> {
    const rows = await this.query<ScanRow>(
      `SELECT root_ref, provider, watermark, last_full_scan_at, last_scan_at,
              last_outcome
       FROM reconciliation_scan_state WHERE root_ref = $1`,
      [rootRef],
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      rootRef: row.root_ref,
      provider: row.provider,
      ...(row.watermark === null ? {} : { watermark: row.watermark }),
      ...(row.last_full_scan_at === null
        ? {}
        : { lastFullScanAt: row.last_full_scan_at }),
      lastScanAt: row.last_scan_at,
      lastOutcome: row.last_outcome,
    };
  }

  async recordScan(state: ScanState): Promise<void> {
    await this.query(
      `INSERT INTO reconciliation_scan_state
         (root_ref, provider, watermark, last_full_scan_at, last_scan_at,
          last_outcome)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (root_ref) DO UPDATE
       SET provider = EXCLUDED.provider,
           watermark = COALESCE(EXCLUDED.watermark, reconciliation_scan_state.watermark),
           last_full_scan_at = COALESCE(
             EXCLUDED.last_full_scan_at, reconciliation_scan_state.last_full_scan_at
           ),
           last_scan_at = EXCLUDED.last_scan_at,
           last_outcome = EXCLUDED.last_outcome`,
      [
        state.rootRef,
        state.provider,
        state.watermark ?? null,
        state.lastFullScanAt ?? null,
        state.lastScanAt,
        state.lastOutcome,
      ],
    );
  }
}
