import { createHash } from 'node:crypto';

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresOAuthStateStore } from '../../src/adapters/state/postgres/postgres-oauth-state-store.js';
import { principalId } from '../../src/domain/identifiers.js';
import {
  defaultOAuthSweepRetention,
  type NewAuthorizationRequest,
  type NewGrantTokens,
} from '../../src/ports/oauth-state-store.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional values only.
const connectionString = requireTestDatabaseUrl();
const googleIssuer = 'https://accounts.google.com';
const clientId = 'fbg-chatgpt-synthetic-0001';
const redirectUri =
  'https://chatgpt.com/connector/oauth/synthetic-callback-0001';
const resource = 'https://brain-dev.example.invalid/mcp';
const operator = principalId('prn_operator');
const participant = principalId('prn_participant');
const t0 = new Date('2045-05-06T07:00:00.000Z');
const minutes = (count: number) => new Date(t0.getTime() + count * 60_000);
const days = (count: number) => minutes(count * 1_440);

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function s256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

const chatgptVerifier = 'synthetic-chatgpt-verifier-0123456789abcdefghijk';
const googleVerifier = 'synthetic-google-verifier-0123456789abcdefghijklm';

function request(
  name: string,
  overrides: Partial<NewAuthorizationRequest> = {},
): NewAuthorizationRequest {
  return {
    id: `oar_${name}`,
    clientId,
    redirectUri,
    chatgptState: `chatgpt-state-${name}`,
    codeChallenge: s256(chatgptVerifier),
    resource,
    scope: 'family_brain',
    browserBindingHash: hash(`cookie-${name}`),
    clientAddressHash: hash('address-a'),
    googleStateHash: hash(`google-state-${name}`),
    googleNonceHash: hash(`nonce-${name}`),
    googleCodeVerifier: googleVerifier,
    createdAt: t0,
    expiresAt: minutes(10),
    ...overrides,
  };
}

const limits = { perAddress: 3, total: 200 };

function tokens(name: string, at = t0): NewGrantTokens {
  return {
    grantId: `ogr_${name}`,
    grantAbsoluteExpiresAt: new Date(at.getTime() + 30 * 86_400_000),
    refreshTokenHash: hash(`refresh-${name}-1`),
    refreshIdleExpiresAt: new Date(at.getTime() + 14 * 86_400_000),
    accessTokenHash: hash(`access-${name}-1`),
    accessExpiresAt: new Date(at.getTime() + 15 * 60_000),
  };
}

describe('PostgresOAuthStateStore', () => {
  const pool = createTestPool(connectionString);
  const store = new PostgresOAuthStateStore(pool);

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    await pool.query(
      `INSERT INTO identity_bindings (id, principal_id, issuer, external_subject, email)
       VALUES
         ('idb_operator', 'prn_operator', $1, 'synthetic-subject-operator', 'operator@example.invalid'),
         ('idb_participant', 'prn_participant', $1, 'synthetic-subject-participant', 'participant@example.invalid')`,
      [googleIssuer],
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  /** Creates, signs in and consents; returns the stored code's raw value. */
  async function linked(
    name: string,
    who: { id: typeof operator; subject: string } = {
      id: operator,
      subject: 'synthetic-subject-operator',
    },
    at = t0,
  ): Promise<string> {
    const created = request(name, {
      createdAt: at,
      expiresAt: new Date(at.getTime() + 600_000),
      clientAddressHash: hash(`address-${name}`),
    });
    await store.createAuthorizationRequest(created, limits);
    expect(
      await store.recordSignIn({
        id: created.id,
        browserBindingHash: created.browserBindingHash,
        principalId: who.id,
        googleIssuer,
        googleSubject: who.subject,
        googleAuthenticatedAt: at,
        csrfTokenHash: hash(`csrf-${name}`),
        now: at,
      }),
    ).toBe(true);
    const code = `code-${name}`;
    const completed = await store.completeConsent({
      id: created.id,
      browserBindingHash: created.browserBindingHash,
      csrfTokenHash: hash(`csrf-${name}`),
      outcome: {
        decision: 'granted',
        codeHash: hash(code),
        codeExpiresAt: new Date(at.getTime() + 60_000),
      },
      now: at,
    });
    expect(completed).toEqual({
      decision: 'granted',
      redirectUri,
      chatgptState: `chatgpt-state-${name}`,
    });
    return code;
  }

  function redeem(code: string, name: string, at = t0, overrides = {}) {
    return store.redeemAuthorizationCode({
      codeHash: hash(code),
      clientId,
      redirectUri,
      resource,
      verifierChallenge: s256(chatgptVerifier),
      issue: tokens(name, at),
      now: at,
      ...overrides,
    });
  }

  function rotate(
    fromName: string,
    fromGeneration: number,
    at: Date,
    overrides = {},
  ) {
    const next = fromGeneration + 1;
    return store.rotateRefreshToken({
      refreshTokenHash: hash(`refresh-${fromName}-${String(fromGeneration)}`),
      clientId,
      predecessorWindowMs: 60_000,
      next: {
        refreshTokenHash: hash(`refresh-${fromName}-${String(next)}`),
        refreshIdleExpiresAt: new Date(at.getTime() + 14 * 86_400_000),
        accessTokenHash: hash(`access-${fromName}-${String(next)}`),
        accessExpiresAt: new Date(at.getTime() + 15 * 60_000),
      },
      now: at,
      ...overrides,
    });
  }

  describe('authorization requests and sign-in', () => {
    it('finds a pending request only by Google state and the same cookie, while live', async () => {
      const created = request('a');
      await store.createAuthorizationRequest(created, limits);

      expect(
        await store.findPendingSignIn(
          created.googleStateHash,
          created.browserBindingHash,
          minutes(1),
        ),
      ).toEqual({
        id: 'oar_a',
        googleCodeVerifier: googleVerifier,
        googleNonceHash: created.googleNonceHash,
      });
      expect(
        await store.findPendingSignIn(
          created.googleStateHash,
          hash('another-cookie'),
          minutes(1),
        ),
      ).toBeNull();
      expect(
        await store.findPendingSignIn(
          created.googleStateHash,
          created.browserBindingHash,
          minutes(10),
        ),
      ).toBeNull();
    });

    it('records sign-in once, clears the verifier and stops state replay', async () => {
      const created = request('a');
      await store.createAuthorizationRequest(created, limits);
      const signIn = {
        id: created.id,
        browserBindingHash: created.browserBindingHash,
        principalId: operator,
        googleIssuer,
        googleSubject: 'synthetic-subject-operator',
        googleAuthenticatedAt: minutes(1),
        csrfTokenHash: hash('csrf-a'),
        now: minutes(1),
      };

      expect(await store.recordSignIn(signIn)).toBe(true);
      expect(await store.recordSignIn(signIn)).toBe(false);
      expect(
        await store.findPendingSignIn(
          created.googleStateHash,
          created.browserBindingHash,
          minutes(1),
        ),
      ).toBeNull();
      const rows = await queryRows<{ google_code_verifier: string | null }>(
        pool,
        'SELECT google_code_verifier FROM oauth_authorization_requests',
      );
      expect(rows).toEqual([{ google_code_verifier: null }]);
    });

    it('refuses sign-in from another browser or after expiry', async () => {
      const created = request('a');
      await store.createAuthorizationRequest(created, limits);
      const base = {
        id: created.id,
        principalId: operator,
        googleIssuer,
        googleSubject: 'synthetic-subject-operator',
        googleAuthenticatedAt: minutes(1),
        csrfTokenHash: hash('csrf-a'),
      };

      expect(
        await store.recordSignIn({
          ...base,
          browserBindingHash: hash('other'),
          now: minutes(1),
        }),
      ).toBe(false);
      expect(
        await store.recordSignIn({
          ...base,
          browserBindingHash: created.browserBindingHash,
          now: minutes(11),
        }),
      ).toBe(false);
    });

    it('evicts the oldest pending request over the per-address limit', async () => {
      for (const [index, name] of ['a', 'b', 'c', 'd'].entries()) {
        const result = await store.createAuthorizationRequest(
          request(name, { createdAt: minutes(index) }),
          limits,
        );
        expect(result.evicted).toBe(index === 3 ? 1 : 0);
      }

      const rows = await queryRows<{ id: string; outcome: string | null }>(
        pool,
        'SELECT id, outcome FROM oauth_authorization_requests ORDER BY id',
      );
      expect(rows).toEqual([
        { id: 'oar_a', outcome: 'evicted' },
        { id: 'oar_b', outcome: null },
        { id: 'oar_c', outcome: null },
        { id: 'oar_d', outcome: null },
      ]);
      expect(
        await store.findPendingSignIn(
          hash('google-state-a'),
          hash('cookie-a'),
          minutes(4),
        ),
      ).toBeNull();
    });

    it('evicts the oldest pending request over the total limit, any address', async () => {
      const small = { perAddress: 3, total: 2 };
      await store.createAuthorizationRequest(
        request('a', { clientAddressHash: hash('x') }),
        small,
      );
      await store.createAuthorizationRequest(
        request('b', { clientAddressHash: hash('y'), createdAt: minutes(1) }),
        small,
      );
      const result = await store.createAuthorizationRequest(
        request('c', { clientAddressHash: hash('z'), createdAt: minutes(2) }),
        small,
      );

      expect(result.evicted).toBe(1);
      const rows = await queryRows<{ id: string }>(
        pool,
        `SELECT id FROM oauth_authorization_requests
         WHERE outcome IS NULL ORDER BY id`,
      );
      expect(rows.map((row) => row.id)).toEqual(['oar_b', 'oar_c']);
    });

    it('never evicts a request that has already signed in', async () => {
      const first = request('a');
      await store.createAuthorizationRequest(first, limits);
      await store.recordSignIn({
        id: first.id,
        browserBindingHash: first.browserBindingHash,
        principalId: operator,
        googleIssuer,
        googleSubject: 'synthetic-subject-operator',
        googleAuthenticatedAt: t0,
        csrfTokenHash: hash('csrf-a'),
        now: t0,
      });
      // With room for one pending request per address, only pending ones
      // compete: b is evicted by c, and the signed-in a is never touched.
      for (const [index, name] of ['b', 'c'].entries()) {
        await store.createAuthorizationRequest(
          request(name, { createdAt: minutes(index + 1) }),
          { perAddress: 1, total: 200 },
        );
      }

      expect(
        await store.findConsentRequest(first.browserBindingHash, minutes(5)),
      ).not.toBeNull();
    });

    it('ends a failed sign-in and clears its verifier', async () => {
      const created = request('a');
      await store.createAuthorizationRequest(created, limits);

      await store.markAuthorizationRequestFailed(created.id, minutes(1));

      const rows = await queryRows<{
        outcome: string;
        google_code_verifier: string | null;
      }>(
        pool,
        'SELECT outcome, google_code_verifier FROM oauth_authorization_requests',
      );
      expect(rows).toEqual([{ outcome: 'failed', google_code_verifier: null }]);
    });
  });

  describe('consent', () => {
    async function signedIn(name: string) {
      const created = request(name);
      await store.createAuthorizationRequest(created, limits);
      await store.recordSignIn({
        id: created.id,
        browserBindingHash: created.browserBindingHash,
        principalId: operator,
        googleIssuer,
        googleSubject: 'synthetic-subject-operator',
        googleAuthenticatedAt: t0,
        csrfTokenHash: hash(`csrf-${name}`),
        now: t0,
      });
      return created;
    }

    it('shows the principal and the connection it would replace', async () => {
      const first = await linked('old');
      await redeem(first, 'old');
      const created = await signedIn('a');

      expect(
        await store.findConsentRequest(created.browserBindingHash, minutes(1)),
      ).toEqual({
        id: 'oar_a',
        principalId: operator,
        principalDisplayName: 'Operator',
        clientId,
        replacesGrantCreatedAt: t0,
      });
    });

    it('completes once, only with the matching cookie and CSRF token', async () => {
      const created = await signedIn('a');
      const consent = {
        id: created.id,
        browserBindingHash: created.browserBindingHash,
        csrfTokenHash: hash('csrf-a'),
        outcome: {
          decision: 'granted' as const,
          codeHash: hash('code-a'),
          codeExpiresAt: minutes(2),
        },
        now: minutes(1),
      };

      expect(
        await store.completeConsent({ ...consent, csrfTokenHash: hash('x') }),
      ).toBeNull();
      expect(
        await store.completeConsent({
          ...consent,
          browserBindingHash: hash('x'),
        }),
      ).toBeNull();
      expect(await store.completeConsent(consent)).toMatchObject({
        decision: 'granted',
      });
      expect(await store.completeConsent(consent)).toBeNull();
      expect(
        await store.findConsentRequest(created.browserBindingHash, minutes(1)),
      ).toBeNull();
    });

    it('records a cancellation without a code', async () => {
      const created = await signedIn('a');

      expect(
        await store.completeConsent({
          id: created.id,
          browserBindingHash: created.browserBindingHash,
          csrfTokenHash: hash('csrf-a'),
          outcome: { decision: 'cancelled' },
          now: minutes(1),
        }),
      ).toEqual({
        decision: 'cancelled',
        redirectUri,
        chatgptState: 'chatgpt-state-a',
      });
      const codes = await queryRows(
        pool,
        'SELECT 1 FROM oauth_authorization_codes',
      );
      expect(codes).toEqual([]);
    });

    it('refuses consent after the request expires', async () => {
      const created = await signedIn('a');

      expect(
        await store.completeConsent({
          id: created.id,
          browserBindingHash: created.browserBindingHash,
          csrfTokenHash: hash('csrf-a'),
          outcome: { decision: 'cancelled' },
          now: minutes(10),
        }),
      ).toBeNull();
    });
  });

  describe('authorization codes', () => {
    it('issues a grant, refresh token and access token once', async () => {
      const code = await linked('a');

      expect(await redeem(code, 'a')).toEqual({
        status: 'issued',
        grantId: 'ogr_a',
        principalId: operator,
        scope: 'family_brain',
        replacedGrantIds: [],
      });
      expect(
        await store.resolveAccessToken(
          hash('access-a-1'),
          resource,
          minutes(1),
        ),
      ).toEqual({
        grantId: 'ogr_a',
        principalId: operator,
        clientId,
        scope: 'family_brain',
        googleIssuer,
        googleSubject: 'synthetic-subject-operator',
        googleAuthenticatedAt: t0,
      });
    });

    it.each([
      [
        'a wrong verifier',
        { verifierChallenge: s256('wrong-verifier-000000000000000000000000') },
      ],
      ['another client', { clientId: 'fbg-chatgpt-synthetic-9999' }],
      [
        'another redirect',
        { redirectUri: 'https://chatgpt.com/connector/oauth/other' },
      ],
      ['another resource', { resource: 'https://other.example.invalid/mcp' }],
    ])('refuses %s without consuming the code', async (_label, overrides) => {
      const code = await linked('a');

      expect(await redeem(code, 'a', t0, overrides)).toEqual({
        status: 'invalid',
      });
      expect((await redeem(code, 'a')).status).toBe('issued');
    });

    it('refuses an expired or unknown code', async () => {
      const code = await linked('a');

      expect(await redeem(code, 'a', minutes(1))).toEqual({
        status: 'invalid',
      });
      expect(await redeem('never-issued', 'b')).toEqual({ status: 'invalid' });
    });

    it('revokes the grant when a code is used twice', async () => {
      const code = await linked('a');
      await redeem(code, 'a');

      expect(await redeem(code, 'b')).toEqual({
        status: 'reused',
        revokedGrantId: 'ogr_a',
      });
      expect(
        await store.resolveAccessToken(
          hash('access-a-1'),
          resource,
          minutes(1),
        ),
      ).toBeNull();
      const rows = await queryRows<{ revoke_reason: string }>(
        pool,
        'SELECT revoke_reason FROM oauth_grants',
      );
      expect(rows).toEqual([{ revoke_reason: 'code_reuse' }]);
    });

    it('refuses a code whose identity binding was disabled meanwhile', async () => {
      const code = await linked('a');
      await pool.query(
        `UPDATE identity_bindings SET enabled = false WHERE id = 'idb_operator'`,
      );

      expect(await redeem(code, 'a')).toEqual({ status: 'invalid' });
    });

    it('keeps one live grant per principal: a new link revokes the old one', async () => {
      const first = await linked('first');
      await redeem(first, 'first');
      const second = await linked('second', undefined, minutes(5));

      expect(await redeem(second, 'second', minutes(5))).toMatchObject({
        status: 'issued',
        replacedGrantIds: ['ogr_first'],
      });
      expect(
        await store.resolveAccessToken(
          hash('access-first-1'),
          resource,
          minutes(6),
        ),
      ).toBeNull();
      expect(
        await store.resolveAccessToken(
          hash('access-second-1'),
          resource,
          minutes(6),
        ),
      ).not.toBeNull();
    });

    it('keeps grants of different principals independent', async () => {
      await redeem(await linked('m'), 'm');
      const code = await linked('ad', {
        id: participant,
        subject: 'synthetic-subject-participant',
      });

      expect(await redeem(code, 'ad')).toMatchObject({
        status: 'issued',
        principalId: participant,
        replacedGrantIds: [],
      });
    });
  });

  describe('refresh tokens', () => {
    beforeEach(async () => {
      await redeem(await linked('a'), 'a');
    });

    it('rotates, issuing a new access token and recording use', async () => {
      expect(await rotate('a', 1, minutes(20))).toEqual({
        status: 'rotated',
        grantId: 'ogr_a',
        principalId: operator,
        scope: 'family_brain',
      });
      expect(
        await store.resolveAccessToken(
          hash('access-a-2'),
          resource,
          minutes(21),
        ),
      ).not.toBeNull();
      const rows = await queryRows<{ last_used_at: Date }>(
        pool,
        'SELECT last_used_at FROM oauth_grants',
      );
      expect(rows[0]?.last_used_at).toEqual(minutes(20));
    });

    it.each([
      ['another client', { clientId: 'fbg-chatgpt-synthetic-9999' }],
      ['another resource', { resource: 'https://other.example.invalid/mcp' }],
    ])('refuses %s', async (_label, overrides) => {
      expect(await rotate('a', 1, minutes(20), overrides)).toEqual({
        status: 'invalid',
      });
    });

    it('accepts the grant resource stated explicitly', async () => {
      expect((await rotate('a', 1, minutes(20), { resource })).status).toBe(
        'rotated',
      );
    });

    it('rejects a lost-response retry inside the window without revoking', async () => {
      await rotate('a', 1, minutes(20));

      const retry = await rotate(
        'a',
        1,
        new Date(minutes(20).getTime() + 30_000),
        {
          next: {
            refreshTokenHash: hash('refresh-a-retry'),
            refreshIdleExpiresAt: days(14),
            accessTokenHash: hash('access-a-retry'),
            accessExpiresAt: minutes(40),
          },
        },
      );

      expect(retry).toEqual({ status: 'retry_rejected' });
      expect((await rotate('a', 2, minutes(21))).status).toBe('rotated');
    });

    it('revokes on predecessor reuse after the window', async () => {
      await rotate('a', 1, minutes(20));

      expect(
        await rotate('a', 1, minutes(22), {
          next: {
            refreshTokenHash: hash('refresh-a-late'),
            refreshIdleExpiresAt: days(14),
            accessTokenHash: hash('access-a-late'),
            accessExpiresAt: minutes(40),
          },
        }),
      ).toEqual({ status: 'reused_revoked', revokedGrantId: 'ogr_a' });
      expect(
        await store.resolveAccessToken(
          hash('access-a-2'),
          resource,
          minutes(22),
        ),
      ).toBeNull();
    });

    it('revokes on predecessor reuse once the newer token was used', async () => {
      await rotate('a', 1, minutes(20));
      await rotate('a', 2, minutes(20));

      expect(
        await rotate('a', 1, new Date(minutes(20).getTime() + 10_000), {
          next: {
            refreshTokenHash: hash('refresh-a-thief'),
            refreshIdleExpiresAt: days(14),
            accessTokenHash: hash('access-a-thief'),
            accessExpiresAt: minutes(40),
          },
        }),
      ).toEqual({ status: 'reused_revoked', revokedGrantId: 'ogr_a' });
    });

    it('serializes concurrent refreshes: exactly one rotates', async () => {
      const at = minutes(20);
      const outcomes = await Promise.all([
        rotate('a', 1, at),
        rotate('a', 1, at, {
          next: {
            refreshTokenHash: hash('refresh-a-race'),
            refreshIdleExpiresAt: days(14),
            accessTokenHash: hash('access-a-race'),
            accessExpiresAt: minutes(35),
          },
        }),
      ]);

      expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
        'retry_rejected',
        'rotated',
      ]);
    });

    it('refuses an idle-expired token and an expired or revoked grant', async () => {
      expect(await rotate('a', 1, days(14))).toEqual({ status: 'invalid' });

      await rotate('a', 1, days(13));
      expect(await rotate('a', 2, days(30))).toEqual({ status: 'invalid' });

      await store.revokeGrants({ grantId: 'ogr_a' }, 'operator', days(13));
      expect(await rotate('a', 2, days(13))).toEqual({ status: 'invalid' });
    });

    it('revokes the grant when the identity binding is disabled', async () => {
      await pool.query(
        `UPDATE identity_bindings SET enabled = false WHERE id = 'idb_operator'`,
      );

      expect(await rotate('a', 1, minutes(20))).toEqual({ status: 'invalid' });
      const rows = await queryRows<{ revoke_reason: string }>(
        pool,
        'SELECT revoke_reason FROM oauth_grants',
      );
      expect(rows).toEqual([{ revoke_reason: 'binding_disabled' }]);
    });

    it('refuses an unknown refresh token', async () => {
      expect(
        await store.rotateRefreshToken({
          refreshTokenHash: hash('never-issued'),
          clientId,
          predecessorWindowMs: 60_000,
          next: {
            refreshTokenHash: hash('n'),
            refreshIdleExpiresAt: days(14),
            accessTokenHash: hash('n-access'),
            accessExpiresAt: minutes(15),
          },
          now: minutes(1),
        }),
      ).toEqual({ status: 'invalid' });
    });
  });

  describe('access tokens and revocation', () => {
    beforeEach(async () => {
      await redeem(await linked('a'), 'a');
      await redeem(
        await linked('ad', {
          id: participant,
          subject: 'synthetic-subject-participant',
        }),
        'ad',
      );
    });

    it('resolves only a live token for the right resource', async () => {
      expect(
        await store.resolveAccessToken(
          hash('access-a-1'),
          resource,
          minutes(15),
        ),
      ).toBeNull();
      expect(
        await store.resolveAccessToken(
          hash('access-a-1'),
          'https://other.example.invalid/mcp',
          minutes(1),
        ),
      ).toBeNull();
      expect(
        await store.resolveAccessToken(hash('unknown'), resource, minutes(1)),
      ).toBeNull();
    });

    it('revokes by grant, by principal and all, and lists grants safely', async () => {
      expect(
        await store.revokeGrants(
          { principalId: participant },
          'operator',
          minutes(1),
        ),
      ).toBe(1);
      expect(
        await store.resolveAccessToken(
          hash('access-ad-1'),
          resource,
          minutes(2),
        ),
      ).toBeNull();
      expect(
        await store.revokeGrants({ grantId: 'ogr_a' }, 'operator', minutes(2)),
      ).toBe(1);
      expect(
        await store.revokeGrants({ all: true }, 'restore', minutes(3)),
      ).toBe(0);

      expect(await store.listGrants()).toEqual([
        {
          grantId: 'ogr_a',
          principalKey: 'operator',
          clientId,
          createdAt: t0,
          absoluteExpiresAt: days(30),
          revokedAt: minutes(2),
          revokeReason: 'operator',
        },
        {
          grantId: 'ogr_ad',
          principalKey: 'participant',
          clientId,
          createdAt: t0,
          absoluteExpiresAt: days(30),
          revokedAt: minutes(1),
          revokeReason: 'operator',
        },
      ]);
    });

    it('revokes every live grant for a restore', async () => {
      expect(
        await store.revokeGrants({ all: true }, 'restore', minutes(1)),
      ).toBe(2);
      const rows = await queryRows<{ revoke_reason: string }>(
        pool,
        'SELECT DISTINCT revoke_reason FROM oauth_grants',
      );
      expect(rows).toEqual([{ revoke_reason: 'restore' }]);
    });
  });

  describe('sweep (O9)', () => {
    const retention = defaultOAuthSweepRetention;
    const none = {
      requests: 0,
      codes: 0,
      accessTokens: 0,
      refreshTokens: 0,
      grants: 0,
    };

    async function count(table: string): Promise<number> {
      const rows = await queryRows<{ n: number }>(
        pool,
        `SELECT count(*)::int AS n FROM ${table}`,
      );
      return rows[0]?.n ?? -1;
    }

    it('keeps everything still needed, including reuse detection', async () => {
      await redeem(await linked('a'), 'a');
      expect(await rotate('a', 1, minutes(20))).toMatchObject({
        status: 'rotated',
      });
      await store.createAuthorizationRequest(
        request('p', { createdAt: minutes(25), expiresAt: minutes(35) }),
        limits,
      );

      expect(await store.sweepExpired(minutes(30), retention)).toEqual({
        ...none,
        accessTokens: 1,
      });

      expect(await count('oauth_authorization_requests')).toBe(2);
      expect(await count('oauth_authorization_codes')).toBe(1);
      expect(await count('oauth_refresh_tokens')).toBe(2);
      expect(
        await store.resolveAccessToken(
          hash('access-a-2'),
          resource,
          minutes(30),
        ),
      ).toMatchObject({ grantId: 'ogr_a' });
      // The rotated token is still known, so its replay still revokes.
      expect(await rotate('a', 1, minutes(31))).toEqual({
        status: 'reused_revoked',
        revokedGrantId: 'ogr_a',
      });
      expect(await redeem('code-a', 'a2', minutes(31))).toEqual({
        status: 'reused',
        revokedGrantId: 'ogr_a',
      });
    });

    it('removes a code and its request once the reuse window has passed', async () => {
      await redeem(await linked('a'), 'a');
      const windowEnd = new Date(minutes(1).getTime() + retention.codeReuseMs);

      expect(
        await store.sweepExpired(new Date(windowEnd.getTime() - 1), retention),
      ).toMatchObject({ codes: 0, requests: 0 });
      expect(await store.sweepExpired(windowEnd, retention)).toMatchObject({
        codes: 1,
        requests: 1,
      });
      expect(await count('oauth_authorization_codes')).toBe(0);
      expect(await count('oauth_authorization_requests')).toBe(0);
      expect(await count('oauth_grants')).toBe(1);
    });

    it('removes expired, failed, cancelled and evicted requests at once', async () => {
      await store.createAuthorizationRequest(request('failed'), limits);
      await store.markAuthorizationRequestFailed('oar_failed', minutes(1));
      const cancelled = request('cancelled', {
        clientAddressHash: hash('address-b'),
      });
      await store.createAuthorizationRequest(cancelled, limits);
      await store.recordSignIn({
        id: cancelled.id,
        browserBindingHash: cancelled.browserBindingHash,
        principalId: operator,
        googleIssuer,
        googleSubject: 'synthetic-subject-operator',
        googleAuthenticatedAt: t0,
        csrfTokenHash: hash('csrf-cancelled'),
        now: t0,
      });
      await store.completeConsent({
        id: cancelled.id,
        browserBindingHash: cancelled.browserBindingHash,
        csrfTokenHash: hash('csrf-cancelled'),
        outcome: { decision: 'cancelled' },
        now: minutes(1),
      });
      for (const name of ['e1', 'e2', 'e3', 'e4']) {
        await store.createAuthorizationRequest(
          request(name, { clientAddressHash: hash('address-c') }),
          limits,
        );
      }
      await store.createAuthorizationRequest(
        request('old', {
          clientAddressHash: hash('address-d'),
          createdAt: minutes(-20),
          expiresAt: minutes(-10),
        }),
        limits,
      );

      // failed, cancelled, the evicted e1 and the expired request.
      expect(await store.sweepExpired(minutes(2), retention)).toEqual({
        ...none,
        requests: 4,
      });
      const left = await queryRows<{ id: string }>(
        pool,
        'SELECT id FROM oauth_authorization_requests ORDER BY id',
      );
      expect(left).toEqual([
        { id: 'oar_e2' },
        { id: 'oar_e3' },
        { id: 'oar_e4' },
      ]);
    });

    it("drops an ended grant's tokens at once and the grant after the audit period", async () => {
      await redeem(await linked('a'), 'a');
      await redeem(
        await linked('ad', {
          id: participant,
          subject: 'synthetic-subject-participant',
        }),
        'ad',
      );
      await rotate('a', 1, minutes(20));
      await store.revokeGrants({ grantId: 'ogr_a' }, 'operator', minutes(30));

      // The revoked grant's tokens go, live or not; the grant row stays.
      expect(await store.sweepExpired(minutes(31), retention)).toEqual({
        ...none,
        accessTokens: 3,
        refreshTokens: 2,
      });
      expect(await count('oauth_refresh_tokens')).toBe(1);
      expect((await store.listGrants()).map((grant) => grant.grantId)).toEqual([
        'ogr_a',
        'ogr_ad',
      ]);

      // Participant's grant ends at its absolute expiry; its tokens go then.
      expect(await store.sweepExpired(days(30), retention)).toEqual({
        ...none,
        codes: 2,
        requests: 2,
        refreshTokens: 1,
      });

      const auditEnd = new Date(minutes(30).getTime() + retention.endedGrantMs);
      expect(
        await store.sweepExpired(new Date(auditEnd.getTime() - 1), retention),
      ).toEqual(none);
      expect(await store.sweepExpired(auditEnd, retention)).toEqual({
        ...none,
        grants: 1,
      });
      expect((await store.listGrants()).map((grant) => grant.grantId)).toEqual([
        'ogr_ad',
      ]);
      expect(
        await store.sweepExpired(
          new Date(days(30).getTime() + retention.endedGrantMs),
          retention,
        ),
      ).toEqual({ ...none, grants: 1 });
      for (const table of [
        'oauth_authorization_requests',
        'oauth_authorization_codes',
        'oauth_grants',
        'oauth_refresh_tokens',
        'oauth_access_tokens',
      ]) {
        expect(await count(table), table).toBe(0);
      }
    });

    it('refuses a retention shorter than the reuse window or audit period', async () => {
      for (const bad of [
        { ...retention, codeReuseMs: 3_599_999 },
        { ...retention, endedGrantMs: 90 * 86_400_000 - 1 },
        { ...retention, codeReuseMs: Number.NaN },
        { ...retention, endedGrantMs: 1.5 * 365 * 86_400_000 },
      ]) {
        await expect(store.sweepExpired(minutes(1), bad)).rejects.toThrow(
          'invalid_oauth_sweep_retention',
        );
      }
    });
  });

  it('stores no raw code, token, state, nonce, cookie or CSRF value', async () => {
    const code = await linked('a');
    await redeem(code, 'a');
    await rotate('a', 1, minutes(20));
    const dump = JSON.stringify(
      await queryRows(
        pool,
        `SELECT to_jsonb(r) AS row FROM oauth_authorization_requests r
         UNION ALL SELECT to_jsonb(c) FROM oauth_authorization_codes c
         UNION ALL SELECT to_jsonb(g) FROM oauth_grants g
         UNION ALL SELECT to_jsonb(f) FROM oauth_refresh_tokens f
         UNION ALL SELECT to_jsonb(a) FROM oauth_access_tokens a`,
      ),
    );

    for (const raw of [
      code,
      'refresh-a-1',
      'refresh-a-2',
      'access-a-1',
      'google-state-a',
      'nonce-a',
      'cookie-a-',
      'csrf-a',
      chatgptVerifier,
      googleVerifier,
    ]) {
      expect(dump).not.toContain(raw);
    }
  });
});
