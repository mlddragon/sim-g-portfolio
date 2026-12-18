import type { Pool, PoolClient, QueryResultRow } from 'pg';

import { DomainError } from '../../../domain/errors.js';
import { principalId, type PrincipalId } from '../../../domain/identifiers.js';
import type {
  AuthorizationRequestLimits,
  CompleteConsent,
  CompletedConsent,
  ConsentRequest,
  GrantRevocationReason,
  GrantSelector,
  GrantSummary,
  NewAuthorizationRequest,
  OAuthStateStore,
  OAuthSweepResult,
  OAuthSweepRetention,
  PendingSignIn,
  RecordSignIn,
  RedeemAuthorizationCode,
  RedeemOutcome,
  ResolvedAccessToken,
  RotateOutcome,
  RotateRefreshToken,
} from '../../../ports/oauth-state-store.js';

// Serializes request creation so the pending-request limits hold under races.
const authorizationRequestLockKey = '7420116918755272';

function isConstraintViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const code: unknown = Reflect.get(error, 'code');
  return typeof code === 'string' && code.startsWith('23');
}

function mapStoreError(error: unknown): DomainError {
  if (error instanceof DomainError) return error;
  if (isConstraintViolation(error)) {
    return new DomainError('invalid_request', false, {
      reason: 'oauth_state_rejected',
    });
  }
  return new DomainError('provider_unavailable', true, {
    reason: 'oauth_state_unavailable',
  });
}

function positiveLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 10_000) {
    throw new TypeError('invalid_authorization_request_limits');
  }
  return value;
}

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;

function retentionMs(value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new TypeError('invalid_oauth_sweep_retention');
  }
  return value;
}

interface GrantRow {
  readonly id: string;
  readonly principal_id: string;
  readonly google_issuer: string;
  readonly google_subject: string;
  readonly client_id: string;
  readonly resource: string;
  readonly google_authenticated_at: Date;
  readonly absolute_expires_at: Date;
  readonly revoked_at: Date | null;
}

interface RefreshRow {
  readonly grant_id: string;
  readonly generation: number;
  readonly idle_expires_at: Date;
  readonly rotated_at: Date | null;
}

/**
 * PostgreSQL implementation of the connector's OAuth state (14b design, 5.5).
 * Every multi-row change runs in one transaction; code redemption locks the
 * code row and refresh rotation locks the grant row, so concurrent attempts
 * serialize and exactly one wins. Only the sweep deletes rows (O9).
 */
export class PostgresOAuthStateStore implements OAuthStateStore {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    let client: PoolClient | undefined;
    let discardClient = false;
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
          // A connection in an unknown transaction state never reenters the pool.
          discardClient = true;
        }
      }
      throw mapStoreError(error);
    } finally {
      client?.release(discardClient);
    }
  }

  private async query<Row extends QueryResultRow>(
    text: string,
    values: readonly unknown[],
  ): Promise<readonly Row[]> {
    try {
      const result = await this.pool.query<Row>(text, [...values]);
      return result.rows;
    } catch (error) {
      throw mapStoreError(error);
    }
  }

  async createAuthorizationRequest(
    request: NewAuthorizationRequest,
    limits: AuthorizationRequestLimits,
  ): Promise<{ readonly evicted: number }> {
    const perAddress = positiveLimit(limits.perAddress);
    const total = positiveLimit(limits.total);
    return this.transaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock($1::bigint)', [
        authorizationRequestLockKey,
      ]);
      const pending = `signed_in_at IS NULL AND consumed_at IS NULL AND expires_at > $1`;
      const evict = async (ids: readonly string[]): Promise<number> => {
        if (ids.length === 0) return 0;
        const result = await client.query(
          `UPDATE oauth_authorization_requests
           SET consumed_at = $2, outcome = 'evicted', google_code_verifier = NULL
           WHERE id = ANY($1::text[]) AND consumed_at IS NULL`,
          [ids, request.createdAt],
        );
        return result.rowCount ?? 0;
      };
      const sameAddress = await client.query<{ id: string }>(
        `SELECT id FROM oauth_authorization_requests
         WHERE ${pending} AND client_address_hash = $2
         ORDER BY created_at, id`,
        [request.createdAt, request.clientAddressHash],
      );
      let evicted = await evict(
        sameAddress.rows
          .slice(0, Math.max(0, sameAddress.rows.length - perAddress + 1))
          .map((row) => row.id),
      );
      const all = await client.query<{ id: string }>(
        `SELECT id FROM oauth_authorization_requests
         WHERE ${pending}
         ORDER BY created_at, id`,
        [request.createdAt],
      );
      evicted += await evict(
        all.rows
          .slice(0, Math.max(0, all.rows.length - total + 1))
          .map((row) => row.id),
      );
      await client.query(
        `INSERT INTO oauth_authorization_requests (
           id, client_id, redirect_uri, chatgpt_state, code_challenge, resource,
           scope, browser_binding_hash, client_address_hash, google_state_hash,
           google_nonce_hash, google_code_verifier, created_at, expires_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          request.id,
          request.clientId,
          request.redirectUri,
          request.chatgptState,
          request.codeChallenge,
          request.resource,
          request.scope,
          request.browserBindingHash,
          request.clientAddressHash,
          request.googleStateHash,
          request.googleNonceHash,
          request.googleCodeVerifier,
          request.createdAt,
          request.expiresAt,
        ],
      );
      return { evicted };
    });
  }

  async findPendingSignIn(
    googleStateHash: string,
    browserBindingHash: string,
    now: Date,
  ): Promise<PendingSignIn | null> {
    const rows = await this.query<{
      id: string;
      google_code_verifier: string;
      google_nonce_hash: string;
    }>(
      `SELECT id, google_code_verifier, google_nonce_hash
       FROM oauth_authorization_requests
       WHERE google_state_hash = $1
         AND browser_binding_hash = $2
         AND signed_in_at IS NULL
         AND consumed_at IS NULL
         AND expires_at > $3`,
      [googleStateHash, browserBindingHash, now],
    );
    const row = rows[0];
    return row === undefined
      ? null
      : {
          id: row.id,
          googleCodeVerifier: row.google_code_verifier,
          googleNonceHash: row.google_nonce_hash,
        };
  }

  async recordSignIn(signIn: RecordSignIn): Promise<boolean> {
    const rows = await this.query<{ id: string }>(
      `UPDATE oauth_authorization_requests
       SET principal_id = $3,
           google_issuer = $4,
           google_subject = $5,
           google_authenticated_at = $6,
           csrf_token_hash = $7,
           signed_in_at = $8,
           google_code_verifier = NULL
       WHERE id = $1
         AND browser_binding_hash = $2
         AND signed_in_at IS NULL
         AND consumed_at IS NULL
         AND expires_at > $8
       RETURNING id`,
      [
        signIn.id,
        signIn.browserBindingHash,
        signIn.principalId,
        signIn.googleIssuer,
        signIn.googleSubject,
        signIn.googleAuthenticatedAt,
        signIn.csrfTokenHash,
        signIn.now,
      ],
    );
    return rows.length === 1;
  }

  async markAuthorizationRequestFailed(id: string, now: Date): Promise<void> {
    await this.query(
      `UPDATE oauth_authorization_requests
       SET consumed_at = $2, outcome = 'failed', google_code_verifier = NULL
       WHERE id = $1 AND consumed_at IS NULL`,
      [id, now],
    );
  }

  async findConsentRequest(
    browserBindingHash: string,
    now: Date,
  ): Promise<ConsentRequest | null> {
    const rows = await this.query<{
      id: string;
      principal_id: string;
      display_name: string;
      client_id: string;
      replaces_created_at: Date | null;
    }>(
      `SELECT r.id, r.principal_id, p.display_name, r.client_id,
              (SELECT g.created_at FROM oauth_grants g
               WHERE g.principal_id = r.principal_id
                 AND g.client_id = r.client_id
                 AND g.revoked_at IS NULL
               ORDER BY g.created_at DESC
               LIMIT 1) AS replaces_created_at
       FROM oauth_authorization_requests r
       JOIN principals p ON p.id = r.principal_id
       WHERE r.browser_binding_hash = $1
         AND r.signed_in_at IS NOT NULL
         AND r.consumed_at IS NULL
         AND r.expires_at > $2
       ORDER BY r.signed_in_at DESC
       LIMIT 1`,
      [browserBindingHash, now],
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      id: row.id,
      principalId: principalId(row.principal_id),
      principalDisplayName: row.display_name,
      clientId: row.client_id,
      ...(row.replaces_created_at === null
        ? {}
        : { replacesGrantCreatedAt: row.replaces_created_at }),
    };
  }

  async completeConsent(
    consent: CompleteConsent,
  ): Promise<CompletedConsent | null> {
    const { outcome, now } = consent;
    return this.transaction(async (client) => {
      const consumed = await client.query<{
        redirect_uri: string;
        chatgpt_state: string;
        principal_id: string;
        google_issuer: string;
        google_subject: string;
        google_authenticated_at: Date;
        client_id: string;
        resource: string;
        scope: string;
        code_challenge: string;
      }>(
        `UPDATE oauth_authorization_requests
         SET consumed_at = $4, outcome = $5
         WHERE id = $1
           AND browser_binding_hash = $2
           AND csrf_token_hash = $3
           AND signed_in_at IS NOT NULL
           AND consumed_at IS NULL
           AND expires_at > $4
         RETURNING redirect_uri, chatgpt_state, principal_id, google_issuer,
                   google_subject, google_authenticated_at, client_id,
                   resource, scope, code_challenge`,
        [
          consent.id,
          consent.browserBindingHash,
          consent.csrfTokenHash,
          now,
          outcome.decision,
        ],
      );
      const row = consumed.rows[0];
      if (row === undefined) return null;
      if (outcome.decision === 'granted') {
        await client.query(
          `INSERT INTO oauth_authorization_codes (
             code_hash, request_id, principal_id, google_issuer, google_subject,
             google_authenticated_at, client_id, redirect_uri, resource, scope,
             code_challenge, created_at, expires_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [
            outcome.codeHash,
            consent.id,
            row.principal_id,
            row.google_issuer,
            row.google_subject,
            row.google_authenticated_at,
            row.client_id,
            row.redirect_uri,
            row.resource,
            row.scope,
            row.code_challenge,
            now,
            outcome.codeExpiresAt,
          ],
        );
      }
      return {
        decision: outcome.decision,
        redirectUri: row.redirect_uri,
        chatgptState: row.chatgpt_state,
      };
    });
  }

  /** The binding the grant was made from is still enabled and active. */
  private async bindingActive(
    client: PoolClient,
    principal: string,
    issuer: string,
    subject: string,
  ): Promise<boolean> {
    const result = await client.query(
      `SELECT 1
       FROM identity_bindings b
       JOIN principals p ON p.id = b.principal_id
       WHERE b.principal_id = $1
         AND b.issuer = $2
         AND b.external_subject = $3
         AND b.enabled
         AND p.status = 'active'`,
      [principal, issuer, subject],
    );
    return result.rows.length === 1;
  }

  private async revokeGrant(
    client: PoolClient,
    grantId: string,
    reason: 'code_reuse' | 'refresh_reuse' | 'binding_disabled',
    now: Date,
  ): Promise<void> {
    await client.query(
      `UPDATE oauth_grants SET revoked_at = $2, revoke_reason = $3
       WHERE id = $1 AND revoked_at IS NULL`,
      [grantId, now, reason],
    );
  }

  async redeemAuthorizationCode(
    redeem: RedeemAuthorizationCode,
  ): Promise<RedeemOutcome> {
    const { now, issue } = redeem;
    return this.transaction(async (client) => {
      const found = await client.query<{
        principal_id: string;
        google_issuer: string;
        google_subject: string;
        google_authenticated_at: Date;
        client_id: string;
        redirect_uri: string;
        resource: string;
        code_challenge: string;
        expires_at: Date;
        consumed_at: Date | null;
        grant_id: string | null;
      }>(
        `SELECT principal_id, google_issuer, google_subject,
                google_authenticated_at, client_id, redirect_uri, resource,
                code_challenge, expires_at, consumed_at, grant_id
         FROM oauth_authorization_codes
         WHERE code_hash = $1
         FOR UPDATE`,
        [redeem.codeHash],
      );
      const code = found.rows[0];
      if (code === undefined) return { status: 'invalid' };
      if (code.consumed_at !== null) {
        // A second use revokes everything issued from the code (OAuth 2.1).
        if (code.grant_id === null) return { status: 'reused' };
        await this.revokeGrant(client, code.grant_id, 'code_reuse', now);
        return { status: 'reused', revokedGrantId: code.grant_id };
      }
      if (
        code.expires_at.getTime() <= now.getTime() ||
        code.client_id !== redeem.clientId ||
        code.redirect_uri !== redeem.redirectUri ||
        code.resource !== redeem.resource ||
        code.code_challenge !== redeem.verifierChallenge ||
        !(await this.bindingActive(
          client,
          code.principal_id,
          code.google_issuer,
          code.google_subject,
        ))
      ) {
        return { status: 'invalid' };
      }
      const replaced = await client.query<{ id: string }>(
        `UPDATE oauth_grants SET revoked_at = $3, revoke_reason = 'replaced'
         WHERE principal_id = $1 AND client_id = $2 AND revoked_at IS NULL
         RETURNING id`,
        [code.principal_id, code.client_id, now],
      );
      await client.query(
        `INSERT INTO oauth_grants (
           id, principal_id, google_issuer, google_subject, client_id, scope,
           resource, created_at, google_authenticated_at, absolute_expires_at
         ) VALUES ($1, $2, $3, $4, $5, 'family_brain', $6, $7, $8, $9)`,
        [
          issue.grantId,
          code.principal_id,
          code.google_issuer,
          code.google_subject,
          code.client_id,
          code.resource,
          now,
          code.google_authenticated_at,
          issue.grantAbsoluteExpiresAt,
        ],
      );
      await client.query(
        `INSERT INTO oauth_refresh_tokens (
           token_hash, grant_id, generation, issued_at, idle_expires_at
         ) VALUES ($1, $2, 1, $3, $4)`,
        [
          issue.refreshTokenHash,
          issue.grantId,
          now,
          issue.refreshIdleExpiresAt,
        ],
      );
      await client.query(
        `INSERT INTO oauth_access_tokens (token_hash, grant_id, issued_at, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [issue.accessTokenHash, issue.grantId, now, issue.accessExpiresAt],
      );
      await client.query(
        `UPDATE oauth_authorization_codes SET consumed_at = $2, grant_id = $3
         WHERE code_hash = $1`,
        [redeem.codeHash, now, issue.grantId],
      );
      return {
        status: 'issued',
        grantId: issue.grantId,
        principalId: principalId(code.principal_id),
        scope: 'family_brain',
        replacedGrantIds: replaced.rows.map((row) => row.id).sort(),
      };
    });
  }

  async rotateRefreshToken(rotate: RotateRefreshToken): Promise<RotateOutcome> {
    const { now, next } = rotate;
    return this.transaction(async (client) => {
      const owner = await client.query<{ grant_id: string }>(
        'SELECT grant_id FROM oauth_refresh_tokens WHERE token_hash = $1',
        [rotate.refreshTokenHash],
      );
      const grantId = owner.rows[0]?.grant_id;
      if (grantId === undefined) return { status: 'invalid' };
      // Lock the grant first: every rotation of this grant now serializes.
      const grants = await client.query<GrantRow>(
        `SELECT id, principal_id, google_issuer, google_subject, client_id,
                resource, google_authenticated_at, absolute_expires_at, revoked_at
         FROM oauth_grants WHERE id = $1 FOR UPDATE`,
        [grantId],
      );
      const grant = grants.rows[0];
      const tokens = await client.query<RefreshRow>(
        `SELECT grant_id, generation, idle_expires_at, rotated_at
         FROM oauth_refresh_tokens WHERE token_hash = $1`,
        [rotate.refreshTokenHash],
      );
      const token = tokens.rows[0];
      if (
        grant === undefined ||
        token === undefined ||
        grant.revoked_at !== null ||
        grant.client_id !== rotate.clientId ||
        (rotate.resource !== undefined && rotate.resource !== grant.resource) ||
        grant.absolute_expires_at.getTime() <= now.getTime()
      ) {
        return { status: 'invalid' };
      }
      if (token.rotated_at !== null) {
        const newer = await client.query<{
          generation: number;
          rotated_at: Date | null;
        }>(
          `SELECT generation, rotated_at FROM oauth_refresh_tokens
           WHERE grant_id = $1 AND generation > $2
           ORDER BY generation`,
          [grant.id, token.generation],
        );
        const successor = newer.rows[0];
        const isLostResponseRetry =
          newer.rows.length === 1 &&
          successor?.rotated_at === null &&
          now.getTime() - token.rotated_at.getTime() <=
            rotate.predecessorWindowMs;
        if (isLostResponseRetry) return { status: 'retry_rejected' };
        await this.revokeGrant(client, grant.id, 'refresh_reuse', now);
        return { status: 'reused_revoked', revokedGrantId: grant.id };
      }
      if (token.idle_expires_at.getTime() <= now.getTime()) {
        return { status: 'invalid' };
      }
      if (
        !(await this.bindingActive(
          client,
          grant.principal_id,
          grant.google_issuer,
          grant.google_subject,
        ))
      ) {
        await this.revokeGrant(client, grant.id, 'binding_disabled', now);
        return { status: 'invalid' };
      }
      await client.query(
        'UPDATE oauth_refresh_tokens SET rotated_at = $2 WHERE token_hash = $1',
        [rotate.refreshTokenHash, now],
      );
      await client.query(
        `INSERT INTO oauth_refresh_tokens (
           token_hash, grant_id, generation, issued_at, idle_expires_at
         ) VALUES ($1, $2, $3, $4, $5)`,
        [
          next.refreshTokenHash,
          grant.id,
          token.generation + 1,
          now,
          next.refreshIdleExpiresAt,
        ],
      );
      await client.query(
        `INSERT INTO oauth_access_tokens (token_hash, grant_id, issued_at, expires_at)
         VALUES ($1, $2, $3, $4)`,
        [next.accessTokenHash, grant.id, now, next.accessExpiresAt],
      );
      await client.query(
        'UPDATE oauth_grants SET last_used_at = $2 WHERE id = $1',
        [grant.id, now],
      );
      return {
        status: 'rotated',
        grantId: grant.id,
        principalId: principalId(grant.principal_id),
        scope: 'family_brain',
      };
    });
  }

  async resolveAccessToken(
    accessTokenHash: string,
    resource: string,
    now: Date,
  ): Promise<ResolvedAccessToken | null> {
    const rows = await this.query<GrantRow>(
      `SELECT g.id, g.principal_id, g.google_issuer, g.google_subject,
              g.client_id, g.resource, g.google_authenticated_at,
              g.absolute_expires_at, g.revoked_at
       FROM oauth_access_tokens a
       JOIN oauth_grants g ON g.id = a.grant_id
       -- The grant is pinned to its principal: a binding moved to another
       -- principal no longer resolves (enabled and active are checked by
       -- AuthenticationService on every request).
       JOIN identity_bindings b
         ON b.issuer = g.google_issuer
        AND b.external_subject = g.google_subject
        AND b.principal_id = g.principal_id
       WHERE a.token_hash = $1
         AND a.expires_at > $3
         AND g.resource = $2
         AND g.revoked_at IS NULL
         AND g.absolute_expires_at > $3`,
      [accessTokenHash, resource, now],
    );
    const row = rows[0];
    if (row === undefined) return null;
    return {
      grantId: row.id,
      principalId: principalId(row.principal_id),
      clientId: row.client_id,
      scope: 'family_brain',
      googleIssuer: row.google_issuer,
      googleSubject: row.google_subject,
      googleAuthenticatedAt: row.google_authenticated_at,
    };
  }

  async revokeGrants(
    selector: GrantSelector,
    reason: GrantRevocationReason,
    now: Date,
  ): Promise<number> {
    let condition: string;
    let value: string | PrincipalId | null;
    if ('grantId' in selector) {
      condition = 'id = $3';
      value = selector.grantId;
    } else if ('principalId' in selector) {
      condition = 'principal_id = $3';
      value = selector.principalId;
    } else {
      condition = '$3::text IS NULL';
      value = null;
    }
    const rows = await this.query<{ id: string }>(
      `UPDATE oauth_grants SET revoked_at = $1, revoke_reason = $2
       WHERE revoked_at IS NULL AND ${condition}
       RETURNING id`,
      [now, reason, value],
    );
    return rows.length;
  }

  async listGrants(): Promise<readonly GrantSummary[]> {
    const rows = await this.query<{
      id: string;
      principal_key: string;
      client_id: string;
      created_at: Date;
      last_used_at: Date | null;
      absolute_expires_at: Date;
      revoked_at: Date | null;
      revoke_reason: string | null;
    }>(
      `SELECT g.id, p.principal_key, g.client_id, g.created_at, g.last_used_at,
              g.absolute_expires_at, g.revoked_at, g.revoke_reason
       FROM oauth_grants g
       JOIN principals p ON p.id = g.principal_id
       ORDER BY g.created_at, g.id`,
      [],
    );
    return rows.map((row) => ({
      grantId: row.id,
      principalKey: row.principal_key,
      clientId: row.client_id,
      createdAt: row.created_at,
      ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
      absoluteExpiresAt: row.absolute_expires_at,
      ...(row.revoked_at === null ? {} : { revokedAt: row.revoked_at }),
      ...(row.revoke_reason === null
        ? {}
        : { revokeReason: row.revoke_reason }),
    }));
  }

  async sweepExpired(
    now: Date,
    retention: OAuthSweepRetention,
  ): Promise<OAuthSweepResult> {
    const codeReuseMs = retentionMs(retention.codeReuseMs, hourMs, 30 * dayMs);
    const endedGrantMs = retentionMs(
      retention.endedGrantMs,
      90 * dayMs,
      400 * dayMs,
    );
    const codeCutoff = new Date(now.getTime() - codeReuseMs);
    const grantCutoff = new Date(now.getTime() - endedGrantMs);
    // A grant has ended at its revocation or its absolute expiry, if earlier.
    const ended = (at: string) =>
      `LEAST(COALESCE(revoked_at, absolute_expires_at), absolute_expires_at) <= ${at}`;
    return this.transaction(async (client) => {
      const removed = async (text: string, values: readonly unknown[]) =>
        (await client.query(text, [...values])).rowCount ?? 0;
      const accessTokens = await removed(
        `DELETE FROM oauth_access_tokens
         WHERE expires_at <= $1
            OR grant_id IN (SELECT id FROM oauth_grants WHERE ${ended('$1')})`,
        [now],
      );
      const refreshTokens = await removed(
        `DELETE FROM oauth_refresh_tokens
         WHERE grant_id IN (SELECT id FROM oauth_grants WHERE ${ended('$1')})`,
        [now],
      );
      const codes = await removed(
        `DELETE FROM oauth_authorization_codes
         WHERE expires_at <= $1
            OR grant_id IN (SELECT id FROM oauth_grants WHERE ${ended('$2')})`,
        [codeCutoff, grantCutoff],
      );
      // A granted request always has its code, which keeps it until then.
      const requests = await removed(
        `DELETE FROM oauth_authorization_requests r
         WHERE (r.expires_at <= $1 OR r.outcome IN ('cancelled', 'failed', 'evicted'))
           AND NOT EXISTS (
             SELECT 1 FROM oauth_authorization_codes c WHERE c.request_id = r.id
           )`,
        [now],
      );
      const grants = await removed(
        `DELETE FROM oauth_grants WHERE ${ended('$1')}`,
        [grantCutoff],
      );
      return { requests, codes, accessTokens, refreshTokens, grants };
    });
  }
}
