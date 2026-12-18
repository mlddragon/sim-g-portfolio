import type { Pool, PoolClient, QueryResultRow } from 'pg';

import { serializeAuditEvent } from '../../../domain/audit/serialize-audit-event.js';
import { DomainError } from '../../../domain/errors.js';
import {
  brainRecordId,
  principalId,
  type PrincipalId,
  type RequestId,
} from '../../../domain/identifiers.js';
import type {
  SafetyReviewAuditEvent,
  SafetyReviewEndedReason,
} from '../../../ports/audit-sink.js';
import type {
  ActiveSafetyReview,
  BeginSafetyReviewSignIn,
  PendingSafetyReviewSignIn,
  RecordSafetyReviewReads,
  RecordSafetyReviewSignIn,
  SafetyReviewOptions,
  SafetyReviewReadout,
  SafetyReviewRefusal,
  SafetyReviewStore,
  SignedInSafetyReviewer,
  StartSafetyReview,
  StartSafetyReviewOutcome,
} from '../../../ports/safety-review-store.js';

const reviewDurationMs = 20 * 60_000;
const dayMs = 86_400_000;
/** Unauthenticated sign-ins pending at once, across everyone. */
const maximumPendingSignIns = 20;
const parentRoles = ['owner_operator', 'parent_steward'];

function unavailable(): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'safety_review_state_unavailable',
  });
}

interface ReviewRow {
  readonly id: string;
  readonly parent_principal_id: string;
  readonly child_principal_id: string;
  readonly child_key: string;
  readonly grant_id: string;
  readonly root_refs: string[];
  readonly range_start: string;
  readonly range_end: string;
  readonly started_at: Date;
  readonly expires_at: Date;
}

const reviewColumns = `r.id, r.parent_principal_id, r.child_principal_id,
  c.principal_key AS child_key, r.grant_id, r.root_refs,
  to_char(r.range_start, 'YYYY-MM-DD') AS range_start,
  to_char(r.range_end, 'YYYY-MM-DD') AS range_end,
  r.started_at, r.expires_at`;

function dayStart(day: string): Date {
  return new Date(`${day}T00:00:00.000Z`);
}

function mapReview(row: ReviewRow): ActiveSafetyReview {
  return {
    id: row.id,
    parentPrincipalId: principalId(row.parent_principal_id),
    childPrincipalId: principalId(row.child_principal_id),
    childKey: row.child_key,
    grantId: row.grant_id,
    rootRefs: row.root_refs,
    rangeStart: dayStart(row.range_start),
    rangeEnd: new Date(dayStart(row.range_end).getTime() + dayMs),
    startedAt: row.started_at,
    expiresAt: row.expires_at,
  };
}

async function enqueue(
  client: PoolClient,
  event: SafetyReviewAuditEvent,
): Promise<void> {
  await client.query('INSERT INTO audit_outbox (event) VALUES ($1::jsonb)', [
    JSON.stringify(serializeAuditEvent(event)),
  ]);
}

/**
 * Safety review state (amendment 2026-11-21, 3.3 and 4.6). Every change is
 * one transaction with its audit rows; starting a review also writes the
 * other parent's notice and locks the parent's principal row, so the
 * one-active, cooldown and cap checks cannot race (SR-9, SR-22).
 */
export class PostgresSafetyReviewStore implements SafetyReviewStore {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    let client: PoolClient | undefined;
    let discard = false;
    try {
      client = await this.pool.connect();
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      if (client !== undefined) {
        try {
          await client.query('ROLLBACK');
        } catch {
          discard = true;
        }
      }
      if (error instanceof DomainError) throw error;
      throw unavailable();
    } finally {
      client?.release(discard);
    }
  }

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

  async startReview(
    request: StartSafetyReview,
  ): Promise<StartSafetyReviewOutcome> {
    const refused = (
      reason: SafetyReviewRefusal,
    ): StartSafetyReviewOutcome => ({
      kind: 'refused',
      reason,
    });
    return this.transaction(async (client) => {
      const { now } = request;
      const parent = await client.query<{ role: string; status: string }>(
        'SELECT role, status FROM principals WHERE id = $1 FOR UPDATE',
        [request.parentPrincipalId],
      );
      const signIn = await client.query(
        `SELECT id FROM safety_review_signins
         WHERE id = $1 AND principal_id = $2 AND signed_in_at IS NOT NULL
           AND consumed_at IS NULL AND expires_at > $3
         FOR UPDATE`,
        [request.signInId, request.parentPrincipalId, now],
      );
      if (signIn.rows.length !== 1) return refused('signin_expired');
      const role = parent.rows[0];
      if (
        role === undefined ||
        role.status !== 'active' ||
        !parentRoles.includes(role.role)
      ) {
        return refused('not_parent');
      }
      // A lapsed review of this parent ends first, with its audit row.
      await this.endLapsed(
        client,
        request.requestId,
        now,
        request.parentPrincipalId,
      );

      const child = await client.query(
        `SELECT id FROM principals
         WHERE id = $1 AND minor AND status = 'active'
           AND role = 'family_participant' AND id <> $2`,
        [request.childPrincipalId, request.parentPrincipalId],
      );
      if (child.rows.length !== 1) return refused('not_minor');
      const grant = await client.query(
        `SELECT id FROM oauth_grants
         WHERE id = $1 AND principal_id = $2 AND revoked_at IS NULL
           AND absolute_expires_at > $3`,
        [request.grantId, request.parentPrincipalId, now],
      );
      if (grant.rows.length !== 1) return refused('grant_not_live');
      const active = await client.query(
        `SELECT id FROM safety_reviews
         WHERE parent_principal_id = $1 AND ended_at IS NULL`,
        [request.parentPrincipalId],
      );
      if (active.rows.length > 0) return refused('already_active');
      const history = await client.query<{
        last_end: Date | null;
        today: string;
      }>(
        `SELECT max(least(coalesce(ended_at, expires_at), expires_at)) AS last_end,
                count(*) FILTER (WHERE started_at > $3) AS today
         FROM safety_reviews
         WHERE parent_principal_id = $1 AND child_principal_id = $2`,
        [
          request.parentPrincipalId,
          request.childPrincipalId,
          new Date(now.getTime() - dayMs),
        ],
      );
      const lastEnd = history.rows[0]?.last_end ?? null;
      if (
        lastEnd !== null &&
        now.getTime() < lastEnd.getTime() + request.cooldownMs
      ) {
        return refused('cooldown');
      }
      if (Number(history.rows[0]?.today ?? 0) >= request.dailyCap) {
        return refused('daily_cap');
      }
      const others = await client.query<{ id: string }>(
        `SELECT id FROM principals
         WHERE role = ANY($1::text[]) AND status = 'active' AND id <> $2
         ORDER BY id`,
        [parentRoles, request.parentPrincipalId],
      );
      if (others.rows.length === 0) return refused('no_other_parent');

      const expiresAt = new Date(now.getTime() + reviewDurationMs);
      const inserted = await client.query<ReviewRow>(
        `WITH inserted AS (
           INSERT INTO safety_reviews
             (id, parent_principal_id, child_principal_id, grant_id, root_refs,
              range_start, range_end, reason, started_at, expires_at)
           VALUES ($1, $2, $3, $4, $5::jsonb, $6::date, $7::date, $8, $9, $10)
           RETURNING *
         )
         SELECT ${reviewColumns}
         FROM inserted r JOIN principals c ON c.id = r.child_principal_id`,
        [
          request.id,
          request.parentPrincipalId,
          request.childPrincipalId,
          request.grantId,
          JSON.stringify(request.rootRefs),
          request.rangeStart,
          request.rangeEnd,
          request.reason,
          now,
          expiresAt,
        ],
      );
      const row = inserted.rows[0];
      if (row === undefined) throw unavailable();
      const review = mapReview(row);
      for (const other of others.rows) {
        await client.query(
          `INSERT INTO safety_review_notices
             (safety_review_id, recipient_principal_id, created_at)
           VALUES ($1, $2, $3)`,
          [review.id, other.id, now],
        );
      }
      await enqueue(client, {
        eventType: 'safety_review.started',
        requestId: request.requestId,
        clientId: request.clientId,
        safetyReviewId: review.id,
        parentPrincipalId: review.parentPrincipalId,
        childPrincipalId: review.childPrincipalId,
        grantId: review.grantId,
        rootRefs: review.rootRefs,
        rangeStart: request.rangeStart,
        rangeEnd: request.rangeEnd,
        startedAt: review.startedAt,
        expiresAt: review.expiresAt,
        timestamp: now,
      });
      await client.query(
        'UPDATE safety_review_signins SET consumed_at = $2 WHERE id = $1',
        [request.signInId, now],
      );
      return { kind: 'started', review };
    });
  }

  /** Ends lapsed reviews (one parent's, or all), each with its audit row. */
  private async endLapsed(
    client: PoolClient,
    requestId: RequestId,
    now: Date,
    parent?: PrincipalId,
  ): Promise<number> {
    const ended = await client.query<
      ReviewRow & { ended_reason: SafetyReviewEndedReason }
    >(
      `WITH lapsed AS (
         SELECT r.id,
           CASE
             WHEN r.expires_at <= $1 THEN 'expired'
             WHEN g.revoked_at IS NOT NULL OR g.absolute_expires_at <= $1
               THEN 'grant_revoked'
             ELSE 'signed_out'
           END AS reason
         FROM safety_reviews r
         JOIN oauth_grants g ON g.id = r.grant_id
         JOIN principals p ON p.id = r.parent_principal_id
         WHERE r.ended_at IS NULL
           AND ($2::text IS NULL OR r.parent_principal_id = $2)
           AND (
             r.expires_at <= $1
             OR g.revoked_at IS NOT NULL OR g.absolute_expires_at <= $1
             OR p.status <> 'active'
             OR NOT EXISTS (
               SELECT 1 FROM identity_bindings b
               WHERE b.principal_id = p.id AND b.enabled
             )
           )
         FOR UPDATE OF r
       ),
       updated AS (
         UPDATE safety_reviews r
         SET ended_at = CASE WHEN l.reason = 'expired'
                          THEN r.expires_at ELSE $1 END,
             ended_reason = l.reason
         FROM lapsed l WHERE r.id = l.id
         RETURNING r.*
       )
       SELECT ${reviewColumns}, r.ended_reason
       FROM updated r JOIN principals c ON c.id = r.child_principal_id`,
      [now, parent ?? null],
    );
    for (const row of ended.rows) {
      await this.auditEnded(
        client,
        mapReview(row),
        row.ended_reason,
        requestId,
        undefined,
        now,
      );
    }
    return ended.rows.length;
  }

  private async auditEnded(
    client: PoolClient,
    review: ActiveSafetyReview,
    endedReason: SafetyReviewEndedReason,
    requestId: RequestId,
    clientId: string | undefined,
    now: Date,
  ): Promise<void> {
    await enqueue(client, {
      eventType: 'safety_review.ended',
      requestId,
      ...(clientId === undefined ? {} : { clientId }),
      safetyReviewId: review.id,
      parentPrincipalId: review.parentPrincipalId,
      childPrincipalId: review.childPrincipalId,
      grantId: review.grantId,
      startedAt: review.startedAt,
      expiresAt: review.expiresAt,
      endedReason,
      timestamp: now,
    });
  }

  async stopReview(request: {
    readonly parentPrincipalId: PrincipalId;
    readonly requestId: RequestId;
    readonly clientId: string;
    readonly now: Date;
  }): Promise<ActiveSafetyReview | null> {
    return this.transaction(async (client) => {
      await this.endLapsed(
        client,
        request.requestId,
        request.now,
        request.parentPrincipalId,
      );
      const stopped = await client.query<ReviewRow>(
        `WITH updated AS (
           UPDATE safety_reviews SET ended_at = $2, ended_reason = 'stopped'
           WHERE parent_principal_id = $1 AND ended_at IS NULL
             AND expires_at > $2
           RETURNING *
         )
         SELECT ${reviewColumns}
         FROM updated r JOIN principals c ON c.id = r.child_principal_id`,
        [request.parentPrincipalId, request.now],
      );
      const row = stopped.rows[0];
      if (row === undefined) return null;
      const review = mapReview(row);
      await this.auditEnded(
        client,
        review,
        'stopped',
        request.requestId,
        request.clientId,
        request.now,
      );
      return review;
    });
  }

  async endLapsedReviews(requestId: RequestId, now: Date): Promise<number> {
    return this.transaction(async (client) => {
      const count = await this.endLapsed(client, requestId, now);
      await client.query(
        `DELETE FROM safety_review_signins
         WHERE expires_at < $1 OR consumed_at < $1 OR failed_at < $1`,
        [new Date(now.getTime() - dayMs)],
      );
      return count;
    });
  }

  private async activeReview(
    where: string,
    values: readonly unknown[],
  ): Promise<ActiveSafetyReview | null> {
    const rows = await this.query<ReviewRow>(
      `SELECT ${reviewColumns}
       FROM safety_reviews r
       JOIN principals c ON c.id = r.child_principal_id
       JOIN principals p ON p.id = r.parent_principal_id
       JOIN oauth_grants g ON g.id = r.grant_id
       WHERE ${where}
         AND r.ended_at IS NULL AND r.expires_at > $2
         AND g.revoked_at IS NULL AND g.absolute_expires_at > $2
         AND p.status = 'active' AND c.status = 'active' AND c.minor
         AND EXISTS (
           SELECT 1 FROM identity_bindings b
           WHERE b.principal_id = p.id AND b.enabled
         )`,
      values,
    );
    const row = rows[0];
    return row === undefined ? null : mapReview(row);
  }

  findActiveReview(
    parentPrincipalId: PrincipalId,
    grantId: string,
    now: Date,
  ): Promise<ActiveSafetyReview | null> {
    return this.activeReview('r.parent_principal_id = $1 AND r.grant_id = $3', [
      parentPrincipalId,
      now,
      grantId,
    ]);
  }

  findActiveReviewForParent(
    parentPrincipalId: PrincipalId,
    now: Date,
  ): Promise<ActiveSafetyReview | null> {
    return this.activeReview('r.parent_principal_id = $1', [
      parentPrincipalId,
      now,
    ]);
  }

  async recordReviewReads(request: RecordSafetyReviewReads): Promise<void> {
    if (request.reads.length === 0) return;
    await this.transaction(async (client) => {
      const live = await client.query(
        `SELECT id FROM safety_reviews
         WHERE id = $1 AND ended_at IS NULL AND expires_at > $2
         FOR SHARE`,
        [request.review.id, request.now],
      );
      // A review that ended in between returns nothing (fail closed).
      if (live.rows.length !== 1) throw unavailable();
      for (const read of request.reads) {
        await client.query(
          `INSERT INTO safety_review_reads
             (safety_review_id, brain_record_id, read_via, first_read_at,
              last_read_at, read_count)
           VALUES ($1, $2, $3, $4, $4, 1)
           ON CONFLICT (safety_review_id, brain_record_id, read_via)
           DO UPDATE SET last_read_at = greatest(
                           safety_review_reads.last_read_at, EXCLUDED.last_read_at),
                         read_count = safety_review_reads.read_count + 1`,
          [request.review.id, read.brainRecordId, read.operation, request.now],
        );
        await enqueue(client, {
          eventType: 'safety_review.record_read',
          requestId: request.requestId,
          ...(request.clientId === undefined
            ? {}
            : { clientId: request.clientId }),
          safetyReviewId: request.review.id,
          parentPrincipalId: request.review.parentPrincipalId,
          childPrincipalId: request.review.childPrincipalId,
          brainRecordId: read.brainRecordId,
          readVia: read.operation,
          timestamp: request.now,
        });
      }
    });
  }

  async listReviewReadouts(
    viewer: PrincipalId,
    since: Date,
  ): Promise<readonly SafetyReviewReadout[]> {
    const rows = await this.query<{
      id: string;
      parent_principal_id: string;
      parent_name: string;
      child_principal_id: string;
      child_name: string;
      reason: string;
      root_refs: string[];
      range_start: string;
      range_end: string;
      started_at: Date;
      expires_at: Date;
      ended_at: Date | null;
      ended_reason: SafetyReviewEndedReason | null;
      reads: {
        brain_record_id: string;
        read_via: 'search_brain' | 'fetch_record';
        first_read_at: string;
        read_count: number;
      }[];
    }>(
      `SELECT r.id, r.parent_principal_id, p.display_name AS parent_name,
              r.child_principal_id, c.display_name AS child_name, r.reason,
              r.root_refs,
              to_char(r.range_start, 'YYYY-MM-DD') AS range_start,
              to_char(r.range_end, 'YYYY-MM-DD') AS range_end,
              r.started_at, r.expires_at, r.ended_at, r.ended_reason,
              coalesce((
                SELECT jsonb_agg(jsonb_build_object(
                  'brain_record_id', d.brain_record_id,
                  'read_via', d.read_via,
                  'first_read_at', d.first_read_at,
                  'read_count', d.read_count
                ) ORDER BY d.first_read_at, d.brain_record_id)
                FROM safety_review_reads d WHERE d.safety_review_id = r.id
              ), '[]'::jsonb) AS reads
       FROM safety_reviews r
       JOIN principals p ON p.id = r.parent_principal_id
       JOIN principals c ON c.id = r.child_principal_id
       JOIN principals viewer ON viewer.id = $1
       WHERE r.started_at >= $2
         AND viewer.role = ANY($3::text[]) AND viewer.status = 'active'
         AND (
           r.parent_principal_id = $1
           OR EXISTS (
             SELECT 1 FROM safety_review_notices n
             WHERE n.safety_review_id = r.id AND n.recipient_principal_id = $1
           )
         )
       ORDER BY r.started_at DESC, r.id
       LIMIT 50`,
      [viewer, since, parentRoles],
    );
    return rows.map((row) => ({
      id: row.id,
      parentPrincipalId: principalId(row.parent_principal_id),
      parentDisplayName: row.parent_name,
      childPrincipalId: principalId(row.child_principal_id),
      childDisplayName: row.child_name,
      reason: row.reason,
      rootRefs: row.root_refs,
      rangeStart: row.range_start,
      rangeEnd: row.range_end,
      startedAt: row.started_at,
      expiresAt: row.expires_at,
      ...(row.ended_at === null ? {} : { endedAt: row.ended_at }),
      ...(row.ended_reason === null ? {} : { endedReason: row.ended_reason }),
      recordsRead: row.reads.map((read) => ({
        brainRecordId: brainRecordId(read.brain_record_id),
        readVia: read.read_via,
        firstReadAt: new Date(read.first_read_at),
        readCount: read.read_count,
      })),
    }));
  }

  async listReviewOptions(
    parentPrincipalId: PrincipalId,
    now: Date,
  ): Promise<SafetyReviewOptions> {
    const minors = await this.query<{
      id: string;
      principal_key: string;
      display_name: string;
    }>(
      `SELECT id, principal_key, display_name FROM principals
       WHERE minor AND status = 'active' AND role = 'family_participant'
         AND id <> $1
       ORDER BY display_name, id`,
      [parentPrincipalId],
    );
    const grants = await this.query<{
      id: string;
      client_id: string;
      created_at: Date;
      last_used_at: Date | null;
    }>(
      `SELECT id, client_id, created_at, last_used_at FROM oauth_grants
       WHERE principal_id = $1 AND revoked_at IS NULL
         AND absolute_expires_at > $2
       ORDER BY created_at DESC, id`,
      [parentPrincipalId, now],
    );
    return {
      minors: minors.map((row) => ({
        principalId: principalId(row.id),
        key: row.principal_key,
        displayName: row.display_name,
      })),
      grants: grants.map((row) => ({
        grantId: row.id,
        clientId: row.client_id,
        createdAt: row.created_at,
        ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
      })),
    };
  }

  async beginSignIn(request: BeginSafetyReviewSignIn): Promise<boolean> {
    if (
      !Number.isInteger(request.lifetimeSeconds) ||
      request.lifetimeSeconds < 60 ||
      request.lifetimeSeconds > 1_800
    ) {
      throw new TypeError('invalid_safety_review_signin_lifetime');
    }
    const rows = await this.query<{ id: string }>(
      `INSERT INTO safety_review_signins
         (id, browser_binding_hash, google_state_hash, google_nonce_hash,
          google_code_verifier, created_at, expires_at)
       SELECT $1, $2, $3, $4, $5, $6::timestamptz,
              $6::timestamptz + make_interval(secs => $7::double precision)
       WHERE (
         SELECT count(*) FROM safety_review_signins
         WHERE signed_in_at IS NULL AND failed_at IS NULL
           AND expires_at > $6::timestamptz
       ) < $8
       RETURNING id`,
      [
        request.id,
        request.browserBindingHash,
        request.googleStateHash,
        request.googleNonceHash,
        request.googleCodeVerifier,
        request.now,
        request.lifetimeSeconds,
        maximumPendingSignIns,
      ],
    );
    return rows.length === 1;
  }

  async findPendingSignIn(
    googleStateHash: string,
    browserBindingHash: string,
    now: Date,
  ): Promise<PendingSafetyReviewSignIn | null> {
    const rows = await this.query<{
      id: string;
      google_nonce_hash: string;
      google_code_verifier: string;
    }>(
      `SELECT id, google_nonce_hash, google_code_verifier
       FROM safety_review_signins
       WHERE google_state_hash = $1 AND browser_binding_hash = $2
         AND signed_in_at IS NULL AND failed_at IS NULL
         AND google_code_verifier IS NOT NULL AND expires_at > $3`,
      [googleStateHash, browserBindingHash, now],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          id: row.id,
          googleNonceHash: row.google_nonce_hash,
          googleCodeVerifier: row.google_code_verifier,
        };
  }

  async failSignIn(id: string, now: Date): Promise<void> {
    await this.query(
      `UPDATE safety_review_signins
       SET failed_at = $2, google_code_verifier = NULL
       WHERE id = $1 AND signed_in_at IS NULL AND failed_at IS NULL`,
      [id, now],
    );
  }

  async recordSignIn(request: RecordSafetyReviewSignIn): Promise<boolean> {
    const rows = await this.query<{ id: string }>(
      `UPDATE safety_review_signins
       SET principal_id = $3, google_auth_time = $4, csrf_token_hash = $5,
           signed_in_at = $6, google_code_verifier = NULL
       WHERE id = $1 AND browser_binding_hash = $2
         AND signed_in_at IS NULL AND failed_at IS NULL AND expires_at > $6
       RETURNING id`,
      [
        request.id,
        request.browserBindingHash,
        request.principalId,
        request.authTime,
        request.csrfTokenHash,
        request.now,
      ],
    );
    return rows.length === 1;
  }

  async findSignedIn(
    browserBindingHash: string,
    now: Date,
  ): Promise<SignedInSafetyReviewer | null> {
    const rows = await this.query<{
      id: string;
      principal_id: string;
      display_name: string;
      google_auth_time: Date;
      expires_at: Date;
      consumed: boolean;
    }>(
      `SELECT s.id, s.principal_id, p.display_name, s.google_auth_time,
              s.expires_at, s.consumed_at IS NOT NULL AS consumed
       FROM safety_review_signins s
       JOIN principals p ON p.id = s.principal_id
       WHERE s.browser_binding_hash = $1 AND s.signed_in_at IS NOT NULL
         AND s.expires_at > $2
         AND p.status = 'active'
       ORDER BY s.signed_in_at DESC
       LIMIT 1`,
      [browserBindingHash, now],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          id: row.id,
          principalId: principalId(row.principal_id),
          displayName: row.display_name,
          authTime: row.google_auth_time,
          expiresAt: row.expires_at,
          consumed: row.consumed,
        };
  }
}
