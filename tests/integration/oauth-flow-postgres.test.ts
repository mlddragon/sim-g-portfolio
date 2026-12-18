import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresOAuthStateStore } from '../../src/adapters/state/postgres/postgres-oauth-state-store.js';
import { PostgresOperationalStateStore } from '../../src/adapters/state/postgres/postgres-operational-state-store.js';
import { GatewayAccessTokenIdentityProvider } from '../../src/adapters/identity/gateway-access-token-identity-provider.js';
import { AuthenticationService } from '../../src/application/authentication-service.js';
import { OAuthAuthorizationService } from '../../src/application/oauth-authorization-service.js';
import { requestId } from '../../src/domain/identifiers.js';
import { apiHarness } from '../support/api-harness.js';
import {
  RecordingAudit,
  authorizeQuery,
  chatgptClientId,
  chatgptClientSecret,
  chatgptRedirectUri,
  chatgptVerifier,
  fakeGoogle,
  form,
  formHeaders,
  googleCallback,
  oauthConfig,
  oauthResource,
  s256,
  type FakeGoogle,
} from '../support/oauth-fixtures.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional identities only; Google is a local key and a fake token endpoint.
const connectionString = requireTestDatabaseUrl();
const t0 = new Date('2045-05-06T07:00:00.000Z');
const operator = {
  subject: 'synthetic-subject-operator',
  email: 'operator@example.invalid',
};
const participant = {
  subject: 'synthetic-subject-participant',
  email: 'participant@example.invalid',
};

describe('ChatGPT linking flow over PostgreSQL (14b design, 5.3 and 5.4)', () => {
  const pool = createTestPool(connectionString);
  const store = new PostgresOAuthStateStore(pool);
  let now = t0;
  let google: FakeGoogle;
  let audit: RecordingAudit;
  let app: Awaited<ReturnType<typeof apiHarness>>['app'];
  let logs: Awaited<ReturnType<typeof apiHarness>>['logs'];

  beforeAll(async () => {
    await runMigrations(pool);
    google = await fakeGoogle(() => now);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    await pool.query(
      `INSERT INTO identity_bindings (id, principal_id, issuer, external_subject, email)
       VALUES
         ('idb_operator', 'prn_operator', 'https://accounts.google.com', $1, $2),
         ('idb_participant', 'prn_participant', 'https://accounts.google.com', $3, $4)`,
      [
        operator.subject,
        operator.email,
        participant.subject,
        participant.email,
      ],
    );
    now = t0;
    google.exchanges.length = 0;
    google.next = null;
    audit = new RecordingAudit();
    const service = new OAuthAuthorizationService(oauthConfig, {
      store,
      googleCodes: google.codeExchange,
      signIn: google.verifier,
      bindings: new PostgresOperationalStateStore(pool),
      audit,
      clock: { now: () => now },
    });
    ({ app, logs } = await apiHarness({
      oauth: service,
      clock: { now: () => now },
    }));
  });

  afterAll(async () => {
    await pool.end();
  });

  const later = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  function cookieFrom(response: { headers: Record<string, unknown> }) {
    const header = String(response.headers['set-cookie']);
    return /^__Host-fbg_oauth=([^;]*);/u.exec(header)?.[1] ?? '';
  }

  /** Authorize, then return the browser cookie and Google's state and nonce. */
  async function start(state = 'chatgpt-state-synthetic-0001') {
    const response = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${authorizeQuery({ state })}`,
    });
    expect(response.statusCode).toBe(303);
    const google = new URL(String(response.headers['location']));
    return {
      cookie: cookieFrom(response),
      googleState: google.searchParams.get('state') ?? '',
      nonce: google.searchParams.get('nonce') ?? '',
      challenge: google.searchParams.get('code_challenge') ?? '',
    };
  }

  function callback(
    started: { cookie: string; googleState: string },
    query: Record<string, string> = { code: 'synthetic-google-code' },
    cookie: string | null = started.cookie,
  ) {
    return app.inject({
      method: 'GET',
      url: `/oauth/google/callback?${new URLSearchParams({
        state: started.googleState,
        ...query,
      }).toString()}`,
      headers: cookie === null ? {} : { cookie: `__Host-fbg_oauth=${cookie}` },
    });
  }

  async function consentPage(cookie: string) {
    const response = await app.inject({
      method: 'GET',
      url: '/oauth/consent',
      headers: { cookie: `__Host-fbg_oauth=${cookie}` },
    });
    const csrf = /name="csrf_token" value="([^"]+)"/u.exec(response.body)?.[1];
    return { response, csrf: csrf ?? '' };
  }

  function decide(cookie: string, csrf: string, decision = 'allow') {
    return app.inject({
      method: 'POST',
      url: '/oauth/consent',
      headers: { ...formHeaders, cookie: `__Host-fbg_oauth=${cookie}` },
      payload: form({ csrf_token: csrf, decision }),
    });
  }

  function exchange(code: string) {
    return app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form({
        grant_type: 'authorization_code',
        code,
        redirect_uri: chatgptRedirectUri,
        code_verifier: chatgptVerifier,
        resource: oauthResource,
        client_id: chatgptClientId,
        client_secret: chatgptClientSecret,
      }),
    });
  }

  function refresh(refreshToken: string) {
    return app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: chatgptClientId,
        client_secret: chatgptClientSecret,
      }),
    });
  }

  /** The whole browser flow for one person; returns ChatGPT's code. */
  async function link(who = operator, state = 'chatgpt-state-synthetic-0001') {
    const started = await start(state);
    google.next = { ...who, nonce: started.nonce };
    const signedIn = await callback(started);
    expect(signedIn.statusCode).toBe(303);
    const { csrf } = await consentPage(started.cookie);
    const allowed = await decide(started.cookie, csrf);
    expect(allowed.statusCode).toBe(303);
    return (
      new URL(String(allowed.headers['location'])).searchParams.get('code') ??
      ''
    );
  }

  it('links Operator end to end and issues tokens bound to his grant', async () => {
    const started = await start();
    google.next = { ...operator, nonce: started.nonce };

    const signedIn = await callback(started);
    expect(signedIn.statusCode).toBe(303);
    expect(signedIn.headers['location']).toBe(
      'https://brain-dev.example.invalid/oauth/consent',
    );
    expect(google.exchanges).toEqual([
      {
        code: 'synthetic-google-code',
        codeVerifier: expect.any(String) as string,
        redirectUri: googleCallback,
      },
    ]);
    expect(s256(google.exchanges[0]?.codeVerifier ?? '')).toBe(
      started.challenge,
    );

    const { response: page, csrf } = await consentPage(started.cookie);
    expect(page.statusCode).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/u);
    expect(page.body).toContain('as <strong>Operator</strong>?');
    expect(page.body).not.toContain(operator.email);
    expect(page.body).not.toContain('Your current ChatGPT connection');

    const allowed = await decide(started.cookie, csrf);
    expect(allowed.statusCode).toBe(303);
    expect(String(allowed.headers['set-cookie'])).toMatch(
      /^__Host-fbg_oauth=; Path=\/; Max-Age=0;/u,
    );
    const back = new URL(String(allowed.headers['location']));
    expect(back.origin + back.pathname).toBe(chatgptRedirectUri);
    expect([...back.searchParams.keys()].sort()).toEqual(['code', 'state']);
    expect(back.searchParams.get('state')).toBe('chatgpt-state-synthetic-0001');
    const code = back.searchParams.get('code') ?? '';
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    later(5_000);
    const issued = await exchange(code);
    expect(issued.statusCode).toBe(200);
    const tokens = issued.json<{
      access_token: string;
      refresh_token: string;
    }>();
    expect(
      await store.resolveAccessToken(tokens.access_token, oauthResource, now),
    ).toBeNull(); // the store is keyed by hash, never by the raw token
    const { createHash } = await import('node:crypto');
    const hash = (value: string) =>
      createHash('sha256').update(value, 'utf8').digest('hex');
    expect(
      await store.resolveAccessToken(
        hash(tokens.access_token),
        oauthResource,
        now,
      ),
    ).toMatchObject({
      principalId: 'prn_operator',
      clientId: chatgptClientId,
      googleSubject: operator.subject,
    });

    expect(audit.events.map((event) => event.eventType)).toEqual([
      'auth.oauth.authorization_started',
      'auth.oauth.consent_granted',
      'auth.oauth.token_issued',
    ]);
    expect(audit.events[1]).toMatchObject({ principalId: 'prn_operator' });

    // Rotation, then a replay of the rotated token after the 60 s window.
    later(15 * 60_000);
    const rotated = await refresh(tokens.refresh_token);
    expect(rotated.statusCode).toBe(200);
    later(61_000);
    const replayed = await refresh(tokens.refresh_token);
    expect(replayed.json()).toEqual({ error: 'invalid_grant' });
    const next = rotated.json<{ access_token: string }>();
    expect(
      await store.resolveAccessToken(
        hash(next.access_token),
        oauthResource,
        now,
      ),
    ).toBeNull();
    expect(audit.events.map((event) => event.eventType).slice(-2)).toEqual([
      'auth.oauth.token_refreshed',
      'auth.oauth.refresh_reuse_detected',
    ]);

    const text = logs()
      .map((line) => JSON.stringify(line))
      .join('\n');
    for (const secret of [
      code,
      tokens.access_token,
      tokens.refresh_token,
      started.cookie,
      started.googleState,
      started.nonce,
      csrf,
      chatgptClientSecret,
      'synthetic-google-code',
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('refuses a replayed code and revokes what it issued', async () => {
    const code = await link();
    const first = await exchange(code);
    expect(first.statusCode).toBe(200);
    const second = await exchange(code);
    expect(second.json()).toEqual({ error: 'invalid_grant' });
    const grants = await store.listGrants();
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ revokeReason: 'code_reuse' });
    expect(audit.events.at(-1)).toMatchObject({
      eventType: 'auth.oauth.code_reuse_detected',
      grantId: grants[0]?.grantId,
    });
  });

  it('refuses a code after 60 seconds', async () => {
    const code = await link();
    later(60_000);
    expect((await exchange(code)).json()).toEqual({ error: 'invalid_grant' });
  });

  it('replaces the earlier grant and says so on the consent page', async () => {
    expect((await exchange(await link())).statusCode).toBe(200);
    later(60_000);

    const started = await start('chatgpt-state-second');
    google.next = { ...operator, nonce: started.nonce };
    await callback(started);
    const { response: page, csrf } = await consentPage(started.cookie);
    expect(page.body).toContain(
      'Your current ChatGPT connection was made on 2045-05-06 07:00 UTC.',
    );
    const allowed = await decide(started.cookie, csrf);
    const code =
      new URL(String(allowed.headers['location'])).searchParams.get('code') ??
      '';
    expect((await exchange(code)).statusCode).toBe(200);

    const grants = await store.listGrants();
    expect(grants.map((grant) => grant.revokeReason ?? 'live')).toEqual([
      'replaced',
      'live',
    ]);
    expect(audit.events.at(-1)).toMatchObject({
      eventType: 'auth.oauth.token_issued',
      replacedGrantIds: [grants[0]?.grantId],
    });
  });

  it('returns access_denied with the state when the person cancels', async () => {
    const started = await start();
    google.next = { ...operator, nonce: started.nonce };
    await callback(started);
    const { csrf } = await consentPage(started.cookie);
    const cancelled = await decide(started.cookie, csrf, 'cancel');
    expect(
      Object.fromEntries(
        new URL(String(cancelled.headers['location'])).searchParams,
      ),
    ).toEqual({
      error: 'access_denied',
      state: 'chatgpt-state-synthetic-0001',
    });
    expect(audit.events.at(-1)?.eventType).toBe('auth.oauth.consent_cancelled');
    // The request is spent: no second decision.
    expect((await decide(started.cookie, csrf)).statusCode).toBe(400);
  });

  it('refuses a consent with a wrong CSRF token, then still accepts the right one', async () => {
    const started = await start();
    google.next = { ...operator, nonce: started.nonce };
    await callback(started);
    const { csrf } = await consentPage(started.cookie);
    // Change the last character to a different one: a fixed replacement
    // equals the real token whenever it already ends in that character.
    const last = csrf.at(-1) === 'A' ? 'B' : 'A';
    const forged = await decide(started.cookie, `${csrf.slice(0, -1)}${last}`);
    expect(forged.statusCode).toBe(403);
    expect(forged.headers['location']).toBeUndefined();
    expect((await decide(started.cookie, csrf)).statusCode).toBe(303);
  });

  it('refuses a consent replayed after success', async () => {
    const started = await start();
    google.next = { ...operator, nonce: started.nonce };
    await callback(started);
    const { csrf } = await consentPage(started.cookie);
    expect((await decide(started.cookie, csrf)).statusCode).toBe(303);
    expect((await decide(started.cookie, csrf)).statusCode).toBe(400);
  });

  it.each([
    ['no cookie', null],
    ['another browser', 'A'.repeat(43)],
  ])(
    'refuses a callback from %s without calling Google',
    async (_label, cookie) => {
      const started = await start();
      google.next = { ...operator, nonce: started.nonce };
      const response = await callback(started, undefined, cookie);
      expect(response.statusCode).toBe(400);
      expect(response.body).toContain('expired or was already used');
      expect(google.exchanges).toEqual([]);
    },
  );

  it('ends the request when Google reports the sign-in was cancelled', async () => {
    const started = await start();
    const response = await callback(started, { error: 'access_denied' });
    expect(response.statusCode).toBe(403);
    expect(response.body).toContain('Google sign-in was cancelled');
    expect(audit.events.at(-1)).toMatchObject({
      eventType: 'auth.oauth.signin_failed',
      reasonCode: 'google_signin_cancelled',
    });
    google.next = { ...operator, nonce: started.nonce };
    expect((await callback(started)).statusCode).toBe(400);
  });

  it.each([
    [
      'a wrong nonce',
      { ...operator, nonce: 'synthetic-other-nonce' },
      'identity_verification_failed',
    ],
    [
      'no nonce',
      { ...operator, nonce: undefined },
      'identity_verification_failed',
    ],
    [
      'another Workspace',
      { ...operator, nonce: 'n', hostedDomain: 'other.invalid' },
      'identity_verification_failed',
    ],
    [
      'an unbound account',
      {
        subject: 'synthetic-subject-stranger',
        email: 'stranger@example.invalid',
        nonce: 'n',
      },
      'identity_not_authorized',
    ],
  ])(
    'refuses sign-in with %s and records why',
    async (_label, who, reasonCode) => {
      const started = await start();
      google.next = {
        ...who,
        nonce: who.nonce === 'n' ? started.nonce : who.nonce,
      };
      const response = await callback(started);
      expect(response.statusCode).toBe(403);
      expect(response.body).toContain('cannot connect');
      expect(audit.events.at(-1)).toMatchObject({
        eventType: 'auth.oauth.signin_failed',
        reasonCode,
      });
      expect(audit.events.at(-1)).not.toHaveProperty('principalId');
      expect((await consentPage(started.cookie)).response.statusCode).toBe(400);
    },
  );

  it('refuses sign-in for a disabled binding', async () => {
    await pool.query(
      "UPDATE identity_bindings SET enabled = false WHERE id = 'idb_participant'",
    );
    const started = await start();
    google.next = { ...participant, nonce: started.nonce };
    expect((await callback(started)).statusCode).toBe(403);
  });

  it('expires an unfinished request after 10 minutes', async () => {
    const started = await start();
    later(600_000);
    google.next = { ...operator, nonce: started.nonce };
    expect((await callback(started)).statusCode).toBe(400);
    expect(google.exchanges).toEqual([]);
  });

  it('cuts off refresh once the binding is disabled', async () => {
    const tokens = (await exchange(await link(participant))).json<{
      refresh_token: string;
    }>();
    await pool.query(
      "UPDATE identity_bindings SET enabled = false WHERE id = 'idb_participant'",
    );
    later(60_000);
    expect((await refresh(tokens.refresh_token)).json()).toEqual({
      error: 'invalid_grant',
    });
    const rows = await queryRows<{ revoke_reason: string }>(
      pool,
      'SELECT revoke_reason FROM oauth_grants',
    );
    expect(rows).toEqual([{ revoke_reason: 'binding_disabled' }]);
  });

  describe('MCP request authentication with the issued access token (step 4)', () => {
    function authenticate(accessToken: string, resource = oauthResource) {
      const authentication = new AuthenticationService(
        new GatewayAccessTokenIdentityProvider({
          store,
          resource,
          clientId: chatgptClientId,
        }),
        new PostgresOperationalStateStore(pool),
      );
      return authentication.authenticate(accessToken, {
        requestId: requestId('req_synthetic_mcp_0001'),
        receivedAt: now,
      });
    }

    async function accessTokenFor(who = operator) {
      const issued = await exchange(await link(who));
      expect(issued.statusCode).toBe(200);
      return issued.json<{ access_token: string }>().access_token;
    }

    it('authenticates the bound principal, as client chatgpt, signed in at the Google sign-in', async () => {
      const token = await accessTokenFor();
      later(60_000);
      await expect(authenticate(token)).resolves.toMatchObject({
        principal: { id: 'prn_operator', key: 'operator' },
        identity: {
          principalId: 'prn_operator',
          issuer: 'https://accounts.google.com',
          externalSubject: operator.subject,
          clientId: 'chatgpt',
          authenticatedAt: t0,
        },
      });
    });

    it('refuses the token after 15 minutes', async () => {
      const token = await accessTokenFor();
      later(15 * 60_000);
      await expect(authenticate(token)).rejects.toMatchObject({
        code: 'unauthenticated',
        details: { reason: 'gateway_token_invalid' },
      });
    });

    it('refuses the token for another resource (another environment)', async () => {
      const token = await accessTokenFor();
      await expect(
        authenticate(token, 'https://brain.example.invalid/mcp'),
      ).rejects.toMatchObject({
        code: 'unauthenticated',
        details: { reason: 'gateway_token_invalid' },
      });
    });

    it("refuses the first grant's token once a second grant replaces it", async () => {
      const first = await accessTokenFor();
      later(60_000);
      const second = await accessTokenFor();
      await expect(authenticate(first)).rejects.toMatchObject({
        code: 'unauthenticated',
      });
      await expect(authenticate(second)).resolves.toMatchObject({
        principal: { id: 'prn_operator' },
      });
    });

    it('refuses the token on the next request once the binding is disabled', async () => {
      const token = await accessTokenFor(participant);
      await expect(authenticate(token)).resolves.toMatchObject({
        principal: { id: 'prn_participant' },
      });
      await pool.query(
        "UPDATE identity_bindings SET enabled = false WHERE id = 'idb_participant'",
      );
      await expect(authenticate(token)).rejects.toMatchObject({
        code: 'unauthenticated',
        details: { reason: 'identity_not_authorized' },
      });
    });

    it('refuses the token once the binding is moved to another principal', async () => {
      const token = await accessTokenFor(participant);
      await pool.query(
        "UPDATE identity_bindings SET principal_id = 'prn_operator' WHERE id = 'idb_participant'",
      );
      await expect(authenticate(token)).rejects.toMatchObject({
        code: 'unauthenticated',
        details: { reason: 'gateway_token_invalid' },
      });
    });

    it('refuses the token after an operator revokes the grant', async () => {
      const token = await accessTokenFor();
      expect(await store.revokeGrants({ all: true }, 'operator', now)).toBe(1);
      await expect(authenticate(token)).rejects.toMatchObject({
        code: 'unauthenticated',
      });
    });
  });
});
