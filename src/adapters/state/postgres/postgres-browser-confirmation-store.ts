import type { Pool, QueryResultRow } from 'pg';

import { DomainError } from '../../../domain/errors.js';
import {
  approvalRequestId,
  brainRecordId,
  principalId,
  type PrincipalId,
} from '../../../domain/identifiers.js';
import type { BrainOperationName } from '../../../domain/operations.js';
import type {
  BeginConfirmationSignIn,
  ConsumeApprovalConfirmation,
  CreateApprovalConfirmation,
  BrowserConfirmationStore,
  ConfirmationDetails,
  ConsumeReconciliationConfirmation,
  CreateReconciliationConfirmation,
  CreateElevationConfirmation,
  DecideConfirmation,
  PendingConfirmationSignIn,
  RecordConfirmationSignIn,
  UsedConfirmationQuery,
} from '../../../ports/browser-confirmation-store.js';

function unavailable(): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'confirmation_state_unavailable',
  });
}

/** An open confirmation: undecided, unconsumed and not expired at `$now`. */
const open = (now: string, table = '') => `${table}confirmed_at IS NULL
         AND ${table}cancelled_at IS NULL
         AND ${table}consumed_at IS NULL
         AND ${table}expires_at > ${now}`;

/**
 * Browser confirmations (14b design, section 4) over the Unix socket. Every
 * change is one statement; the elevation challenge's own consumption (in the
 * operational store) consumes its confirmation in the same statement.
 */
export class PostgresBrowserConfirmationStore implements BrowserConfirmationStore {
  constructor(private readonly pool: Pool) {}

  private async query<Row extends QueryResultRow>(
    text: string,
    values: readonly unknown[],
  ): Promise<readonly Row[]> {
    try {
      return (await this.pool.query<Row>(text, [...values])).rows;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw unavailable();
    }
  }

  async createElevationConfirmation(
    request: CreateElevationConfirmation,
  ): Promise<{ readonly expiresAt: Date } | null> {
    if (
      !Number.isInteger(request.lifetimeSeconds) ||
      request.lifetimeSeconds < 60 ||
      request.lifetimeSeconds > 3_600
    ) {
      throw new TypeError('invalid_confirmation_lifetime');
    }
    const rows = await this.query<{ expires_at: Date }>(
      `WITH extended AS (
         UPDATE elevation_challenges
         SET expires_at = GREATEST(
           expires_at, created_at + make_interval(secs => $4)
         )
         WHERE id = $2
           AND principal_id = $3
           AND consumed_at IS NULL
           AND superseded_at IS NULL
           AND expires_at > $5
         RETURNING id, principal_id, policy_version, expires_at
       )
       INSERT INTO browser_confirmations
         (id, kind, principal_id, elevation_challenge_id, policy_version,
          created_at, expires_at)
       SELECT $1, 'elevation', principal_id, id, policy_version, $5, expires_at
       FROM extended
       RETURNING expires_at`,
      [
        request.id,
        request.challengeId,
        request.principalId,
        request.lifetimeSeconds,
        request.now,
      ],
    );
    const row = rows[0];
    return row === undefined ? null : { expiresAt: row.expires_at };
  }

  async createApprovalConfirmation(
    request: CreateApprovalConfirmation,
  ): Promise<{ readonly expiresAt: Date } | null> {
    if (
      !Number.isInteger(request.lifetimeSeconds) ||
      request.lifetimeSeconds < 60 ||
      request.lifetimeSeconds > 3_600
    ) {
      throw new TypeError('invalid_confirmation_lifetime');
    }
    const rows = await this.query<{ expires_at: Date }>(
      `INSERT INTO browser_confirmations
         (id, kind, principal_id, approval_request_id, policy_version,
          created_at, expires_at)
       SELECT $1, 'approval', p.id, a.id,
              COALESCE(o.policy_version, 'unversioned'),
              $4, $4::timestamptz + make_interval(secs => $5)
       FROM approval_requests a
       JOIN operations o ON o.id = a.operation_id
       JOIN principals p ON p.id = $2
       WHERE a.id = $3
         AND a.status = 'pending'
         -- A parent request is marked done or declined, never approved.
         AND a.kind = 'held_mutation'
         AND a.requested_by_principal_id <> p.id
         AND p.status = 'active'
         AND p.role IN ('owner_operator', 'parent_steward')
       RETURNING expires_at`,
      [
        request.id,
        request.principalId,
        request.approvalRequestId,
        request.now,
        request.lifetimeSeconds,
      ],
    );
    const row = rows[0];
    return row === undefined ? null : { expiresAt: row.expires_at };
  }

  async consumeApprovalConfirmation(
    request: ConsumeApprovalConfirmation,
  ): Promise<boolean> {
    const rows = await this.query(
      `UPDATE browser_confirmations
       SET consumed_at = $3
       WHERE id = (
         SELECT c.id FROM browser_confirmations c
         JOIN approval_requests a ON a.id = c.approval_request_id
         WHERE c.kind = 'approval'
           AND c.approval_request_id = $2
           AND c.principal_id = $1
           AND c.confirmed_at IS NOT NULL
           AND c.cancelled_at IS NULL
           AND c.consumed_at IS NULL
           AND c.expires_at > $3
           AND a.status = 'pending'
         ORDER BY c.confirmed_at DESC
         LIMIT 1
         FOR UPDATE OF c SKIP LOCKED
       )
       RETURNING id`,
      [request.principalId, request.approvalRequestId, request.now],
    );
    return rows.length === 1;
  }

  async createReconciliationConfirmation(
    request: CreateReconciliationConfirmation,
  ): Promise<{ readonly expiresAt: Date } | null> {
    if (
      !Number.isInteger(request.lifetimeSeconds) ||
      request.lifetimeSeconds < 60 ||
      request.lifetimeSeconds > 3_600
    ) {
      throw new TypeError('invalid_confirmation_lifetime');
    }
    // Owner only (owner ruling 2026-11-10); see mayDecideReconciliation.
    const rows = await this.query<{ expires_at: Date }>(
      `INSERT INTO browser_confirmations
         (id, kind, principal_id, reconciliation_finding_id, policy_version,
          created_at, expires_at)
       SELECT $1, 'reconciliation', p.id, f.id, 'reconciliation',
              $4, $4::timestamptz + make_interval(secs => $5)
       FROM reconciliation_findings f
       JOIN principals p ON p.id = $2
       WHERE f.id = $3
         AND f.status = 'open'
         AND p.status = 'active'
         AND p.role = 'owner_operator'
       RETURNING expires_at`,
      [
        request.id,
        request.principalId,
        request.findingId,
        request.now,
        request.lifetimeSeconds,
      ],
    );
    const row = rows[0];
    return row === undefined ? null : { expiresAt: row.expires_at };
  }

  async consumeReconciliationConfirmation(
    request: ConsumeReconciliationConfirmation,
  ): Promise<boolean> {
    const rows = await this.query(
      `UPDATE browser_confirmations
       SET consumed_at = $3
       WHERE id = (
         SELECT c.id FROM browser_confirmations c
         JOIN reconciliation_findings f ON f.id = c.reconciliation_finding_id
         WHERE c.kind = 'reconciliation'
           AND c.reconciliation_finding_id = $2
           AND c.principal_id = $1
           AND c.confirmed_at IS NOT NULL
           AND c.cancelled_at IS NULL
           AND c.consumed_at IS NULL
           AND c.expires_at > $3
           AND f.status = 'open'
         ORDER BY c.confirmed_at DESC
         LIMIT 1
         FOR UPDATE OF c SKIP LOCKED
       )
       RETURNING id`,
      [request.principalId, request.findingId, request.now],
    );
    return rows.length === 1;
  }

  async hasUsedConfirmation(request: UsedConfirmationQuery): Promise<boolean> {
    // Only once the item is settled: a used confirmation never lets a still
    // pending approval or open finding through without a fresh one.
    const rows =
      request.kind === 'approval'
        ? await this.query(
            `SELECT 1 FROM browser_confirmations c
             JOIN approval_requests a ON a.id = c.approval_request_id
             WHERE c.kind = 'approval'
               AND c.approval_request_id = $1
               AND c.principal_id = $2
               AND c.confirmed_at IS NOT NULL
               AND c.cancelled_at IS NULL
               AND c.consumed_at IS NOT NULL
               AND a.status <> 'pending'
             LIMIT 1`,
            [request.approvalRequestId, request.principalId],
          )
        : await this.query(
            `SELECT 1 FROM browser_confirmations c
             JOIN reconciliation_findings f
               ON f.id = c.reconciliation_finding_id
             WHERE c.kind = 'reconciliation'
               AND c.reconciliation_finding_id = $1
               AND c.principal_id = $2
               AND c.confirmed_at IS NOT NULL
               AND c.cancelled_at IS NULL
               AND c.consumed_at IS NOT NULL
               AND f.status <> 'open'
             LIMIT 1`,
            [request.findingId, request.principalId],
          );
    return rows.length === 1;
  }

  async beginSignIn(request: BeginConfirmationSignIn): Promise<boolean> {
    const rows = await this.query(
      `UPDATE browser_confirmations c
       SET browser_binding_hash = $2,
           google_state_hash = $3,
           google_nonce_hash = $4,
           google_code_verifier = $5,
           signed_in_at = NULL,
           csrf_token_hash = NULL
       WHERE c.id = $1
         AND ${open('$6', 'c.')}
         AND (c.kind <> 'elevation' OR EXISTS (
           SELECT 1 FROM elevation_challenges e
           WHERE e.id = c.elevation_challenge_id
             AND e.consumed_at IS NULL
             AND e.superseded_at IS NULL
             AND e.expires_at > $6
         ))
         AND (c.kind <> 'reconciliation' OR EXISTS (
           SELECT 1 FROM reconciliation_findings f
           WHERE f.id = c.reconciliation_finding_id AND f.status = 'open'
         ))
       RETURNING c.id`,
      [
        request.id,
        request.browserBindingHash,
        request.googleStateHash,
        request.googleNonceHash,
        request.googleCodeVerifier,
        request.now,
      ],
    );
    return rows.length === 1;
  }

  async findPendingSignIn(
    googleStateHash: string,
    browserBindingHash: string,
    now: Date,
  ): Promise<PendingConfirmationSignIn | null> {
    const rows = await this.query<{
      id: string;
      principal_id: string;
      google_nonce_hash: string;
      google_code_verifier: string;
    }>(
      `SELECT id, principal_id, google_nonce_hash, google_code_verifier
       FROM browser_confirmations
       WHERE google_state_hash = $1
         AND browser_binding_hash = $2
         AND signed_in_at IS NULL
         AND google_code_verifier IS NOT NULL
         AND ${open('$3')}`,
      [googleStateHash, browserBindingHash, now],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          id: row.id,
          principalId: principalId(row.principal_id),
          googleNonceHash: row.google_nonce_hash,
          googleCodeVerifier: row.google_code_verifier,
        };
  }

  async failSignIn(id: string, _now: Date): Promise<void> {
    await this.query(
      `UPDATE browser_confirmations
       SET google_code_verifier = NULL, google_state_hash = NULL
       WHERE id = $1 AND signed_in_at IS NULL`,
      [id],
    );
  }

  async recordSignIn(request: RecordConfirmationSignIn): Promise<boolean> {
    const rows = await this.query(
      `UPDATE browser_confirmations
       SET signed_in_at = $4,
           csrf_token_hash = $3,
           google_code_verifier = NULL,
           google_state_hash = NULL
       WHERE id = $1
         AND browser_binding_hash = $2
         AND signed_in_at IS NULL
         AND google_code_verifier IS NOT NULL
         AND ${open('$4')}
       RETURNING id`,
      [
        request.id,
        request.browserBindingHash,
        request.csrfTokenHash,
        request.now,
      ],
    );
    return rows.length === 1;
  }

  async findSignedIn(
    browserBindingHash: string,
    now: Date,
  ): Promise<ConfirmationDetails | null> {
    const rows = await this.query<{
      id: string;
      kind: 'elevation' | 'approval' | 'reconciliation';
      principal_id: string;
      display_name: string;
      expires_at: Date;
      operation_type: string | null;
      frozen_target_ids: string[] | null;
      target_paths: string[] | null;
      safe_summary: Record<string, unknown> | null;
      finding_id: string | null;
      finding_kind: 'unmanaged' | 'drifted' | 'unknown_operation' | null;
      finding_provider: 'notion' | 'drive' | null;
      finding_root_ref: string | null;
      approval_request_id: string | null;
    }>(
      `SELECT c.id, c.kind, c.principal_id, p.display_name, c.expires_at,
              o.operation_type, e.frozen_target_ids, a.safe_summary,
              a.id AS approval_request_id,
              f.id AS finding_id, f.kind AS finding_kind,
              f.provider AS finding_provider,
              f.root_ref AS finding_root_ref,
              (SELECT array_agg(al.canonical_location->>'displayPath'
                                ORDER BY al.canonical_location->>'displayPath')
               FROM brain_record_aliases al
               WHERE e.frozen_target_ids IS NOT NULL
                 AND al.brain_record_id IN (
                   SELECT jsonb_array_elements_text(e.frozen_target_ids))
                 AND al.canonical_location ? 'displayPath') AS target_paths
       FROM browser_confirmations c
       JOIN principals p ON p.id = c.principal_id
       LEFT JOIN elevation_challenges e ON e.id = c.elevation_challenge_id
       LEFT JOIN operations o ON o.id = e.operation_id
       LEFT JOIN approval_requests a ON a.id = c.approval_request_id
       LEFT JOIN reconciliation_findings f
         ON f.id = c.reconciliation_finding_id
       WHERE c.browser_binding_hash = $1
         AND c.signed_in_at IS NOT NULL
         AND ${open('$2', 'c.')}
       ORDER BY c.signed_in_at DESC
       LIMIT 1`,
      [browserBindingHash, now],
    );
    const row = rows[0];
    if (row === undefined) return null;
    const common = {
      id: row.id,
      principalId: principalId(row.principal_id),
      principalDisplayName: row.display_name,
      expiresAt: row.expires_at,
    };
    if (row.kind === 'reconciliation') {
      if (
        row.finding_id === null ||
        row.finding_kind === null ||
        row.finding_provider === null ||
        row.finding_root_ref === null
      ) {
        return null;
      }
      return {
        ...common,
        kind: 'reconciliation',
        findingId: row.finding_id,
        findingKind: row.finding_kind,
        provider: row.finding_provider,
        rootRef: row.finding_root_ref,
      };
    }
    if (row.kind === 'approval') {
      if (row.approval_request_id === null) return null;
      const summary = row.safe_summary ?? {};
      const text = (key: string) =>
        typeof summary[key] === 'string' ? summary[key] : '';
      return {
        ...common,
        kind: 'approval',
        approvalRequestId: approvalRequestId(row.approval_request_id),
        action: text('action'),
        safeTargetDescription: text('safeTargetDescription'),
        requestedByDisplayName: text('requestedByDisplayName'),
      };
    }
    const targets = row.frozen_target_ids ?? [];
    return {
      ...common,
      kind: 'elevation',
      operation: row.operation_type as BrainOperationName,
      targetCount: targets.length,
      targetPaths: row.target_paths ?? [],
      frozenTargetIds: targets.map((id) => brainRecordId(id)),
    };
  }

  async decide(request: DecideConfirmation): Promise<{
    readonly principalId: PrincipalId;
    readonly decision: 'confirm' | 'cancel';
  } | null> {
    const column =
      request.decision === 'confirm' ? 'confirmed_at' : 'cancelled_at';
    const rows = await this.query<{ principal_id: string }>(
      `UPDATE browser_confirmations
       SET ${column} = $4
       WHERE id = $1
         AND browser_binding_hash = $2
         AND csrf_token_hash = $3
         AND signed_in_at IS NOT NULL
         AND ${open('$4')}
       RETURNING principal_id`,
      [
        request.id,
        request.browserBindingHash,
        request.csrfTokenHash,
        request.now,
      ],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          principalId: principalId(row.principal_id),
          decision: request.decision,
        };
  }

  async withdraw(id: string, now: Date): Promise<void> {
    await this.query(
      `UPDATE browser_confirmations
       SET confirmed_at = NULL, cancelled_at = $2
       WHERE id = $1 AND consumed_at IS NULL`,
      [id, now],
    );
  }
}
