import { describe, expect, it } from 'vitest';

import {
  OAuthAuthorizationService,
  type OAuthServiceDependencies,
} from '../../../src/application/oauth-authorization-service.js';
import { principalId } from '../../../src/domain/identifiers.js';
import type {
  NewAuthorizationRequest,
  OAuthStateStore,
  RedeemAuthorizationCode,
  RotateRefreshToken,
} from '../../../src/ports/oauth-state-store.js';
import { apiHarness, apiNow } from '../../support/api-harness.js';
import {
  RecordingAudit,
  authorizeQuery,
  basicAuth,
  chatgptClientId,
  chatgptClientSecret,
  chatgptRedirectUri,
  chatgptVerifier,
  form,
  formHeaders,
  googleCallback,
  googleClientId,
  hostedDomain,
  oauthConfig,
  oauthResource,
  recordingStore,
  s256,
  sha256Hex,
} from '../../support/oauth-fixtures.js';

const operator = principalId('prn_operator');

async function oauthHarness(
  store: OAuthStateStore = recordingStore(),
  overrides: Partial<OAuthServiceDependencies> = {},
) {
  const audit = new RecordingAudit();
  let now = apiNow;
  const service = new OAuthAuthorizationService(oauthConfig, {
    store,
    googleCodes: {
      exchangeCode: () => Promise.reject(new Error('unused')),
    },
    signIn: {
      verifySignIn: () => Promise.reject(new Error('unused')),
    },
    bindings: { findPrincipalByExternalIdentity: () => Promise.resolve(null) },
    audit,
    clock: { now: () => now },
    ...overrides,
  });
  const harness = await apiHarness(
    { oauth: service, clock: { now: () => now } },
    {},
  );
  return {
    ...harness,
    audit,
    advance(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

function location(response: { headers: Record<string, unknown> }): URL {
  return new URL(String(response.headers['location']));
}

describe('GET /oauth/authorize (14b design, 5.3 steps 1 to 3)', () => {
  it('stores a valid request by hashes only and sends the browser to Google', async () => {
    const store = recordingStore();
    const { app, audit } = await oauthHarness(store);

    const response = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${authorizeQuery()}`,
      remoteAddress: '203.0.113.7',
    });

    expect(response.statusCode).toBe(303);
    const google = location(response);
    expect(google.origin + google.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    const params = Object.fromEntries(google.searchParams);
    expect(Object.keys(params).sort()).toEqual([
      'client_id',
      'code_challenge',
      'code_challenge_method',
      'hd',
      'nonce',
      'prompt',
      'redirect_uri',
      'response_type',
      'scope',
      'state',
    ]);
    expect(params).toMatchObject({
      client_id: googleClientId,
      redirect_uri: googleCallback,
      response_type: 'code',
      scope: 'openid email',
      code_challenge_method: 'S256',
      hd: hostedDomain,
      prompt: 'select_account',
    });

    const cookie = String(response.headers['set-cookie']);
    const match =
      /^__Host-fbg_oauth=([A-Za-z0-9_-]{43}); Path=\/; Max-Age=600; Secure; HttpOnly; SameSite=Lax$/u.exec(
        cookie,
      );
    expect(match).not.toBeNull();
    const cookieValue = match?.[1] ?? '';

    const creates = store.calls.filter(
      (call) => call.method === 'createAuthorizationRequest',
    );
    expect(creates).toHaveLength(1);
    const [stored, limits] = creates[0]?.args as [
      NewAuthorizationRequest,
      unknown,
    ];
    expect(limits).toEqual({ perAddress: 3, total: 200 });
    expect(stored).toMatchObject({
      clientId: chatgptClientId,
      redirectUri: chatgptRedirectUri,
      chatgptState: 'chatgpt-state-synthetic-0001',
      codeChallenge: s256(chatgptVerifier),
      resource: oauthResource,
      scope: 'family_brain',
      browserBindingHash: sha256Hex(cookieValue),
      googleStateHash: sha256Hex(params['state'] ?? ''),
      googleNonceHash: sha256Hex(params['nonce'] ?? ''),
      createdAt: apiNow,
      expiresAt: new Date(apiNow.getTime() + 600_000),
    });
    expect(stored.id).toMatch(/^oar_[A-Za-z0-9_-]{22,}$/u);
    expect(stored.clientAddressHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(JSON.stringify(stored)).not.toContain('203.0.113.7');
    expect(s256(stored.googleCodeVerifier)).toBe(params['code_challenge']);
    for (const raw of [cookieValue, params['state'], params['nonce']]) {
      expect(JSON.stringify(stored)).not.toContain(raw);
    }

    expect(audit.events).toEqual([
      {
        eventType: 'auth.oauth.authorization_started',
        requestId: expect.any(String) as string,
        clientId: chatgptClientId,
        timestamp: apiNow,
      },
    ]);
  });

  it.each([
    ['a missing client_id', { client_id: null }],
    ['another client_id', { client_id: 'fbg-chatgpt-synthetic-9999' }],
    ['a repeated client_id', { client_id: [chatgptClientId, chatgptClientId] }],
    ['a missing redirect_uri', { redirect_uri: null }],
    [
      'another callback',
      { redirect_uri: 'https://chatgpt.com/connector/oauth/other-callback' },
    ],
    [
      'the shared redirect',
      { redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect' },
    ],
    ['a trailing slash', { redirect_uri: `${chatgptRedirectUri}/` }],
    [
      'a repeated redirect_uri',
      { redirect_uri: [chatgptRedirectUri, chatgptRedirectUri] },
    ],
  ])(
    'shows an error page for %s, never redirecting or storing',
    async (_label, overrides) => {
      const store = recordingStore();
      const { app, audit } = await oauthHarness(store);

      const response = await app.inject({
        method: 'GET',
        url: `/oauth/authorize?${authorizeQuery(overrides)}`,
      });

      expect(response.statusCode).toBe(400);
      expect(response.headers['location']).toBeUndefined();
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(response.headers['content-type']).toMatch(/^text\/html/u);
      expect(response.body).toContain('Return to ChatGPT');
      expect(store.calls).toEqual([]);
      expect(audit.events).toEqual([]);
    },
  );

  it.each([
    ['a missing response_type', { response_type: null }, 'invalid_request'],
    [
      'response_type token',
      { response_type: 'token' },
      'unsupported_response_type',
    ],
    ['a missing challenge', { code_challenge: null }, 'invalid_request'],
    [
      'a short challenge',
      { code_challenge: 'a'.repeat(42) },
      'invalid_request',
    ],
    ['a long challenge', { code_challenge: 'a'.repeat(44) }, 'invalid_request'],
    [
      'a non-base64url challenge',
      { code_challenge: `${'a'.repeat(42)}=` },
      'invalid_request',
    ],
    ['the plain method', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['a missing method', { code_challenge_method: null }, 'invalid_request'],
    ['a missing resource', { resource: null }, 'invalid_target'],
    [
      'another resource',
      { resource: 'https://brain.example.invalid/mcp' },
      'invalid_target',
    ],
    [
      'the issuer as resource',
      { resource: 'https://brain-dev.example.invalid' },
      'invalid_target',
    ],
    ['another scope', { scope: 'openid' }, 'invalid_scope'],
    ['an extra scope', { scope: 'family_brain email' }, 'invalid_scope'],
    [
      'a repeated scope',
      { scope: ['family_brain', 'family_brain'] },
      'invalid_request',
    ],
    [
      'a repeated challenge',
      { code_challenge: [s256('x'.repeat(43)), s256(chatgptVerifier)] },
      'invalid_request',
    ],
  ])(
    'returns %s to ChatGPT as %s, with its state',
    async (_label, overrides, error) => {
      const store = recordingStore();
      const { app, audit } = await oauthHarness(store);

      const response = await app.inject({
        method: 'GET',
        url: `/oauth/authorize?${authorizeQuery(overrides)}`,
      });

      expect(response.statusCode).toBe(303);
      const back = location(response);
      expect(back.origin + back.pathname).toBe(chatgptRedirectUri);
      expect(Object.fromEntries(back.searchParams)).toEqual({
        error,
        state: 'chatgpt-state-synthetic-0001',
      });
      expect(response.headers['set-cookie']).toBeUndefined();
      expect(store.calls).toEqual([]);
      expect(audit.events).toEqual([]);
    },
  );

  it('accepts an absent scope', async () => {
    const { app } = await oauthHarness();
    const response = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${authorizeQuery({ scope: null })}`,
    });
    expect(location(response).origin).toBe('https://accounts.google.com');
  });

  it.each([
    ['a missing state', { state: null }],
    ['an empty state', { state: '' }],
    ['an oversized state', { state: 's'.repeat(513) }],
    ['a state with a control character', { state: 'bad\nstate' }],
    ['a repeated state', { state: ['one', 'two'] }],
  ])('omits an unusable state: %s', async (_label, overrides) => {
    const { app } = await oauthHarness();
    const response = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${authorizeQuery(overrides)}`,
    });
    expect(response.statusCode).toBe(303);
    expect(Object.fromEntries(location(response).searchParams)).toEqual({
      error: 'invalid_request',
    });
  });

  it('answers temporarily_unavailable when the store is down', async () => {
    const store = recordingStore({
      createAuthorizationRequest: () =>
        Promise.reject(new Error('synthetic outage')),
    });
    const { app } = await oauthHarness(store);
    const response = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${authorizeQuery()}`,
    });
    expect(Object.fromEntries(location(response).searchParams)).toEqual({
      error: 'temporarily_unavailable',
      state: 'chatgpt-state-synthetic-0001',
    });
    expect(response.headers['set-cookie']).toBeUndefined();
  });

  it('sends the page security headers on its error page', async () => {
    const { app } = await oauthHarness();
    const response = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${authorizeQuery({ client_id: null })}`,
    });
    expect(response.headers).toMatchObject({
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
    });
    const csp = String(response.headers['content-security-policy']);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("form-action 'self' https://chatgpt.com");
    expect(csp).not.toMatch(/script-src|unsafe-inline/u);
  });
});

describe('OAuth routes when the connector is not configured', () => {
  it('are not registered', async () => {
    const { app } = await apiHarness();
    for (const [method, url] of [
      ['GET', `/oauth/authorize?${authorizeQuery()}`],
      ['GET', '/oauth/google/callback?state=x&code=y'],
      ['GET', '/oauth/consent'],
      ['POST', '/oauth/consent'],
      ['POST', '/oauth/token'],
    ] as const) {
      const response = await app.inject({ method, url });
      expect(response.statusCode, url).toBe(404);
    }
  });
});

describe('POST /oauth/token client authentication (14b design, 5.2 and 5.4)', () => {
  const codeGrant = {
    grant_type: 'authorization_code',
    code: 'synthetic-authorization-code',
    redirect_uri: chatgptRedirectUri,
    code_verifier: chatgptVerifier,
    resource: oauthResource,
  };
  const postAuth = {
    client_id: chatgptClientId,
    client_secret: chatgptClientSecret,
  };

  async function token(
    body: Record<string, string | readonly string[] | null>,
    headers: Record<string, string> = {},
    store: OAuthStateStore = recordingStore(),
  ) {
    const harness = await oauthHarness(store);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { ...formHeaders, ...headers },
      payload: form(body),
    });
    return { response, ...harness };
  }

  it('sends no-store JSON on every answer', async () => {
    const { response } = await token({ ...codeGrant });
    expect(response.headers['content-type']).toMatch(/^application\/json/u);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['pragma']).toBe('no-cache');
  });

  it.each([
    ['no client authentication', {}, {}],
    ['a wrong secret in the body', { ...postAuth, client_secret: 'wrong' }, {}],
    [
      'another client in the body',
      { ...postAuth, client_id: 'fbg-chatgpt-synthetic-9999' },
      {},
    ],
    ['an ID without a secret', { client_id: chatgptClientId }, {}],
  ])('refuses %s with invalid_client', async (_label, auth, headers) => {
    const store = recordingStore();
    const { response } = await token({ ...codeGrant, ...auth }, headers, store);
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'invalid_client' });
    expect(store.calls).toEqual([]);
  });

  it('challenges a wrong Basic credential with WWW-Authenticate', async () => {
    const store = recordingStore();
    const { response } = await token(
      { ...codeGrant },
      { authorization: basicAuth(chatgptClientId, 'wrong-secret') },
      store,
    );
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe(
      'Basic realm="family-brain"',
    );
    expect(response.json()).toEqual({ error: 'invalid_client' });
    expect(store.calls).toEqual([]);
  });

  it.each([
    ['malformed Basic', 'Basic not-base64!'],
    [
      'Basic without a colon',
      `Basic ${Buffer.from('nocolon').toString('base64')}`,
    ],
    ['another scheme', 'Bearer something'],
  ])('refuses %s', async (_label, authorization) => {
    const { response } = await token({ ...codeGrant }, { authorization });
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ error: 'invalid_client' });
  });

  it('refuses two authentication methods at once', async () => {
    const { response } = await token(
      { ...codeGrant, ...postAuth },
      { authorization: basicAuth(chatgptClientId, chatgptClientSecret) },
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_request' });
  });

  it('accepts Basic with a matching client_id in the body', async () => {
    const store = recordingStore();
    const { response } = await token(
      { ...codeGrant, client_id: chatgptClientId },
      { authorization: basicAuth(chatgptClientId, chatgptClientSecret) },
      store,
    );
    expect(response.json()).toEqual({ error: 'invalid_grant' });
    expect(store.calls.map((call) => call.method)).toEqual([
      'redeemAuthorizationCode',
    ]);
  });

  it.each([
    ['a missing grant_type', { grant_type: null }, 'invalid_request'],
    [
      'the password grant',
      { grant_type: 'password' },
      'unsupported_grant_type',
    ],
    ['a missing code', { code: null }, 'invalid_request'],
    ['a missing verifier', { code_verifier: null }, 'invalid_request'],
    ['a short verifier', { code_verifier: 'a'.repeat(42) }, 'invalid_request'],
    [
      'a verifier with a bad character',
      { code_verifier: `${'a'.repeat(42)}+` },
      'invalid_request',
    ],
    ['a missing redirect_uri', { redirect_uri: null }, 'invalid_request'],
    [
      'another redirect_uri',
      { redirect_uri: `${chatgptRedirectUri}x` },
      'invalid_grant',
    ],
    ['a missing resource', { resource: null }, 'invalid_target'],
    [
      'another resource',
      { resource: 'https://brain.example.invalid/mcp' },
      'invalid_target',
    ],
    ['a repeated code', { code: ['one', 'two'] }, 'invalid_request'],
  ])(
    'answers %s with %s before touching the store',
    async (_label, overrides, error) => {
      const store = recordingStore();
      const { response } = await token(
        { ...codeGrant, ...postAuth, ...overrides },
        {},
        store,
      );
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error });
      expect(store.calls).toEqual([]);
    },
  );

  it('accepts only a form body, up to 4 KiB', async () => {
    const { app } = await oauthHarness();
    const json = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({ ...codeGrant, ...postAuth }),
    });
    expect(json.statusCode).toBe(415);
    const large = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form({ ...codeGrant, ...postAuth, padding: 'p'.repeat(4_096) }),
    });
    expect(large.statusCode).toBe(413);
  });
});

describe('POST /oauth/token exchanges (14b design, 5.4)', () => {
  const postAuth = {
    client_id: chatgptClientId,
    client_secret: chatgptClientSecret,
  };
  const codeGrant = {
    grant_type: 'authorization_code',
    code: 'synthetic-authorization-code',
    redirect_uri: chatgptRedirectUri,
    code_verifier: chatgptVerifier,
    resource: oauthResource,
    ...postAuth,
  };
  const refreshGrant = {
    grant_type: 'refresh_token',
    refresh_token: 'synthetic-refresh-token-value',
    ...postAuth,
  };

  it('issues opaque tokens for a valid code and stores only their hashes', async () => {
    const store = recordingStore({
      redeemAuthorizationCode: () =>
        Promise.resolve({
          status: 'issued',
          grantId: 'ogr_synthetic',
          principalId: operator,
          scope: 'family_brain',
          replacedGrantIds: ['ogr_older'],
        }),
    });
    const harness = await oauthHarness(store);

    const response = await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form(codeGrant),
    });

    expect(response.statusCode).toBe(200);
    const body = response.json<Record<string, unknown>>();
    expect(Object.keys(body).sort()).toEqual([
      'access_token',
      'expires_in',
      'refresh_token',
      'scope',
      'token_type',
    ]);
    expect(body).toMatchObject({
      token_type: 'Bearer',
      expires_in: 900,
      scope: 'family_brain',
    });
    expect(body['access_token']).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(body['refresh_token']).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    const redeem = store.calls.find(
      (call) => call.method === 'redeemAuthorizationCode',
    )?.args[0] as RedeemAuthorizationCode;
    expect(redeem).toMatchObject({
      codeHash: sha256Hex('synthetic-authorization-code'),
      clientId: chatgptClientId,
      redirectUri: chatgptRedirectUri,
      resource: oauthResource,
      verifierChallenge: s256(chatgptVerifier),
      now: apiNow,
    });
    expect(redeem.issue).toMatchObject({
      accessTokenHash: sha256Hex(String(body['access_token'])),
      refreshTokenHash: sha256Hex(String(body['refresh_token'])),
      accessExpiresAt: new Date(apiNow.getTime() + 900_000),
      refreshIdleExpiresAt: new Date(apiNow.getTime() + 1_209_600_000),
      grantAbsoluteExpiresAt: new Date(apiNow.getTime() + 2_592_000_000),
    });
    expect(redeem.issue.grantId).toMatch(/^ogr_[A-Za-z0-9_-]{22,}$/u);
    expect(harness.audit.events).toEqual([
      {
        eventType: 'auth.oauth.token_issued',
        requestId: expect.any(String) as string,
        clientId: chatgptClientId,
        principalId: operator,
        grantId: 'ogr_synthetic',
        replacedGrantIds: ['ogr_older'],
        timestamp: apiNow,
      },
    ]);
    expect(
      harness
        .logs()
        .map((line) => JSON.stringify(line))
        .join('\n'),
    ).not.toMatch(
      new RegExp(
        [
          String(body['access_token']),
          String(body['refresh_token']),
          chatgptClientSecret,
        ].join('|'),
        'u',
      ),
    );
  });

  it('refuses a reused code and audits the revocation', async () => {
    const store = recordingStore({
      redeemAuthorizationCode: () =>
        Promise.resolve({ status: 'reused', revokedGrantId: 'ogr_synthetic' }),
    });
    const harness = await oauthHarness(store);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form(codeGrant),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({ error: 'invalid_grant' });
    expect(harness.audit.events.map((event) => event.eventType)).toEqual([
      'auth.oauth.code_reuse_detected',
    ]);
    expect(harness.audit.events[0]).toMatchObject({
      grantId: 'ogr_synthetic',
      reasonCode: 'code_reuse',
    });
  });

  it('rotates a refresh token, the resource defaulting to the grant', async () => {
    const store = recordingStore({
      rotateRefreshToken: () =>
        Promise.resolve({
          status: 'rotated',
          grantId: 'ogr_synthetic',
          principalId: operator,
          scope: 'family_brain',
        }),
    });
    const harness = await oauthHarness(store);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form(refreshGrant),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json<Record<string, unknown>>();
    const rotate = store.calls.find(
      (call) => call.method === 'rotateRefreshToken',
    )?.args[0] as RotateRefreshToken;
    expect(rotate).toEqual({
      refreshTokenHash: sha256Hex('synthetic-refresh-token-value'),
      clientId: chatgptClientId,
      predecessorWindowMs: 60_000,
      next: {
        refreshTokenHash: sha256Hex(String(body['refresh_token'])),
        refreshIdleExpiresAt: new Date(apiNow.getTime() + 1_209_600_000),
        accessTokenHash: sha256Hex(String(body['access_token'])),
        accessExpiresAt: new Date(apiNow.getTime() + 900_000),
      },
      now: apiNow,
    });
    expect(harness.audit.events.map((event) => event.eventType)).toEqual([
      'auth.oauth.token_refreshed',
    ]);
  });

  it.each([
    [
      'another resource',
      { resource: 'https://brain.example.invalid/mcp' },
      'invalid_target',
    ],
    ['another scope', { scope: 'openid' }, 'invalid_scope'],
    ['a missing refresh token', { refresh_token: null }, 'invalid_request'],
  ])('refuses a refresh with %s', async (_label, overrides, error) => {
    const store = recordingStore();
    const harness = await oauthHarness(store);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form({ ...refreshGrant, ...overrides }),
    });
    expect(response.json()).toEqual({ error });
    expect(store.calls).toEqual([]);
  });

  it('passes the configured resource through when ChatGPT sends it', async () => {
    const store = recordingStore();
    const harness = await oauthHarness(store);
    await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form({
        ...refreshGrant,
        resource: oauthResource,
        scope: 'family_brain',
      }),
    });
    expect((store.calls[0]?.args[0] as RotateRefreshToken).resource).toBe(
      oauthResource,
    );
  });

  it.each([
    ['retry_rejected', { status: 'retry_rejected' as const }, []],
    [
      'reused_revoked',
      { status: 'reused_revoked' as const, revokedGrantId: 'ogr_synthetic' },
      ['auth.oauth.refresh_reuse_detected'],
    ],
    ['invalid', { status: 'invalid' as const }, []],
  ])(
    'answers a %s refresh with invalid_grant',
    async (_label, outcome, events) => {
      const store = recordingStore({
        rotateRefreshToken: () => Promise.resolve(outcome),
      });
      const harness = await oauthHarness(store);
      const response = await harness.app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: formHeaders,
        payload: form(refreshGrant),
      });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toEqual({ error: 'invalid_grant' });
      expect(harness.audit.events.map((event) => event.eventType)).toEqual(
        events,
      );
    },
  );

  it('answers a store outage with a retryable error and no tokens', async () => {
    const store = recordingStore({
      rotateRefreshToken: () => Promise.reject(new Error('synthetic outage')),
    });
    const harness = await oauthHarness(store);
    const response = await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form(refreshGrant),
    });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ error: 'temporarily_unavailable' });
  });

  it('withholds tokens when the audit record cannot be written', async () => {
    const store = recordingStore({
      rotateRefreshToken: () =>
        Promise.resolve({
          status: 'rotated',
          grantId: 'ogr_synthetic',
          principalId: operator,
          scope: 'family_brain',
        }),
    });
    const harness = await oauthHarness(store);
    harness.audit.fail = true;
    const response = await harness.app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form(refreshGrant),
    });
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain('access_token');
  });

  it('sweeps expired rows after a successful exchange, at most hourly (O9)', async () => {
    const store = recordingStore({
      rotateRefreshToken: () =>
        Promise.resolve({
          status: 'rotated',
          grantId: 'ogr_synthetic',
          principalId: operator,
          scope: 'family_brain',
        }),
    });
    const harness = await oauthHarness(store);
    const refresh = () =>
      harness.app.inject({
        method: 'POST',
        url: '/oauth/token',
        headers: formHeaders,
        payload: form(refreshGrant),
      });
    const sweeps = () =>
      store.calls.filter((call) => call.method === 'sweepExpired');

    await refresh();
    await refresh();
    expect(sweeps()).toHaveLength(1);
    expect(sweeps()[0]?.args[0]).toEqual(apiNow);
    harness.advance(3_600_000);
    await refresh();
    expect(sweeps()).toHaveLength(2);
  });
});
