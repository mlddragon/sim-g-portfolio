import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresBrowserConfirmationStore } from '../../src/adapters/state/postgres/postgres-browser-confirmation-store.js';
import { PostgresOAuthStateStore } from '../../src/adapters/state/postgres/postgres-oauth-state-store.js';
import { PostgresOperationalStateStore } from '../../src/adapters/state/postgres/postgres-operational-state-store.js';
import { BrowserConfirmationService } from '../../src/application/browser-confirmation-service.js';
import { ElevationService } from '../../src/application/elevation-service.js';
import { OAuthAuthorizationService } from '../../src/application/oauth-authorization-service.js';
import {
  brainRecordId,
  elevationChallengeId,
  operationId,
  principalId,
  providerRecordId,
  requestId,
} from '../../src/domain/identifiers.js';
import { apiHarness } from '../support/api-harness.js';
import {
  RecordingAudit,
  chatgptClientId,
  fakeGoogle,
  form,
  formHeaders,
  googleClientId,
  hostedDomain,
  oauthConfig,
  oauthIssuer,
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
const challengeId = elevationChallengeId('elv_synthetic_confirm_001');

describe('Browser confirmation of an elevated operation over PostgreSQL (14b design, section 4)', () => {
  const pool = createTestPool(connectionString);
  const operations = new PostgresOperationalStateStore(pool);
  const confirmations = new PostgresBrowserConfirmationStore(pool);
  let now = t0;
  let google: FakeGoogle;
  let audit: RecordingAudit;
  let service: BrowserConfirmationService;
  let app: Awaited<ReturnType<typeof apiHarness>>['app'];
  let logs: Awaited<ReturnType<typeof apiHarness>>['logs'];

  beforeAll(async () => {
    await runMigrations(pool);
    google = await fakeGoogle(() => now);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    now = t0;
    google.exchanges.length = 0;
    google.next = null;
    audit = new RecordingAudit();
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
    await pool.query(
      `INSERT INTO brain_record_aliases
         (brain_record_id, provider, provider_record_id, canonical_location, created_at, updated_at)
       VALUES ('brn_synthetic_001', 'notion', 'notion-synthetic-001',
         '{"provider":"notion","containerRef":"notion://dev/shared","displayPath":"Family Shared / Synthetic garden plan"}', $1, $1)`,
      [t0],
    );
    await operations.openOperation({
      operationId: operationId('op_synthetic_001'),
      requestId: requestId('req_synthetic_001'),
      principalId: principalId('prn_operator'),
      clientId: 'chatgpt',
      operation: 'delete_record',
      requestFingerprint: 'a'.repeat(64),
      semanticMetadata: {},
      targetBrainRecordId: brainRecordId('brn_synthetic_001'),
      createdAt: t0,
    });
    await operations.transitionOperation({
      operationId: operationId('op_synthetic_001'),
      expectedStates: ['RECEIVED'],
      nextState: 'ELEVATION_PENDING',
      policyVersion: 'policy-v1',
      transitionedAt: t0,
    });
    await operations.createElevationChallenge({
      id: challengeId,
      operationId: operationId('op_synthetic_001'),
      principalId: principalId('prn_operator'),
      confirmationTokenHash: '1'.repeat(64),
      requestFingerprint: 'a'.repeat(64),
      policyVersion: 'policy-v1',
      frozenTargetIds: [brainRecordId('brn_synthetic_001')],
      createdAt: t0,
      expiresAt: new Date(t0.getTime() + 5 * 60_000),
    });

    service = new BrowserConfirmationService(
      {
        issuer: oauthIssuer,
        clientId: chatgptClientId,
        google: { clientId: googleClientId, hostedDomain },
      },
      {
        store: confirmations,
        googleCodes: google.codeExchange,
        signIn: google.verifier,
        bindings: operations,
        audit,
      },
    );
    const oauth = new OAuthAuthorizationService(oauthConfig, {
      store: new PostgresOAuthStateStore(pool),
      googleCodes: google.codeExchange,
      signIn: google.verifier,
      bindings: operations,
      audit,
      clock: { now: () => now },
    });
    ({ app, logs } = await apiHarness({
      oauth,
      confirm: service,
      clock: { now: () => now },
    }));
  });

  afterAll(async () => {
    await pool.end();
  });

  const later = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  const cookieFrom = (response: { headers: Record<string, unknown> }) =>
    /^__Host-fbg_confirm=([^;]*);/u.exec(
      String(response.headers['set-cookie']),
    )?.[1] ?? '';

  async function open() {
    const link = await service.createForElevation(
      { id: principalId('prn_operator') },
      challengeId,
      now,
    );
    expect(link.expiresAt).toEqual(new Date(t0.getTime() + 10 * 60_000));
    const started = await app.inject({
      method: 'GET',
      url: new URL(link.confirmUrl).pathname,
    });
    expect(started.statusCode).toBe(303);
    const location = new URL(String(started.headers['location']));
    return {
      link,
      cookie: cookieFrom(started),
      state: location.searchParams.get('state') ?? '',
      nonce: location.searchParams.get('nonce') ?? '',
      location,
    };
  }

  function callback(
    opened: { cookie: string; state: string },
    cookieName = '__Host-fbg_confirm',
  ) {
    return app.inject({
      method: 'GET',
      url: `/oauth/google/callback?${new URLSearchParams({
        state: opened.state,
        code: 'synthetic-google-code',
      }).toString()}`,
      headers: { cookie: `${cookieName}=${opened.cookie}` },
    });
  }

  async function signIn(who = operator) {
    const opened = await open();
    google.next = { ...who, nonce: opened.nonce };
    const signedIn = await callback(opened);
    return { opened, signedIn };
  }

  async function page(cookie: string) {
    const response = await app.inject({
      method: 'GET',
      url: '/confirm',
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    const csrf = /name="csrf_token" value="([^"]+)"/u.exec(response.body)?.[1];
    return { response, csrf: csrf ?? '' };
  }

  function decide(cookie: string, csrf: string, decision = 'confirm') {
    return app.inject({
      method: 'POST',
      url: '/confirm',
      headers: { ...formHeaders, cookie: `__Host-fbg_confirm=${cookie}` },
      payload: form({ csrf_token: csrf, decision }),
    });
  }

  function claim() {
    return new ElevationService(operations, { now: () => now }).confirmAndClaim(
      {
        principal: {
          id: principalId('prn_operator'),
          key: 'operator',
          displayName: 'Operator',
          role: 'owner_operator',
          status: 'active',
        },
        operationId: operationId('op_synthetic_001'),
        frozenTargetIds: [brainRecordId('brn_synthetic_001')],
        challengeId,
        browserConfirmed: true,
        requestFingerprint: 'a'.repeat(64),
        policyVersion: 'policy-v1',
      },
      {
        provider: 'notion',
        providerRecordId: providerRecordId('notion-synthetic-001'),
        reasonCode: 'elevated_action_confirmed',
      },
    );
  }

  it('confirms in the browser as the same principal, then the retry claims execution', async () => {
    const { opened, signedIn } = await signIn();
    expect(opened.location.origin + opened.location.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    expect(opened.state.startsWith('c.')).toBe(true);
    expect(opened.location.searchParams.get('prompt')).toBe('select_account');
    expect(signedIn.statusCode).toBe(303);
    expect(signedIn.headers['location']).toBe(`${oauthIssuer}/confirm`);

    const { response, csrf } = await page(opened.cookie);
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toContain(
      "form-action 'self';",
    );
    expect(response.body).toContain('<strong>Delete</strong> 1 record');
    expect(response.body).toContain('as <strong>Operator</strong>');
    expect(response.body).toContain('Family Shared / Synthetic garden plan');
    expect(response.body).toContain(
      '<strong>brain-dev.example.invalid</strong>',
    );
    expect(response.body).not.toContain(operator.email);

    later(30_000);
    const confirmed = await decide(opened.cookie, csrf);
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.body).toContain('Confirmed');
    expect(String(confirmed.headers['set-cookie'])).toMatch(
      /^__Host-fbg_confirm=; Path=\/; Max-Age=0;/u,
    );

    later(30_000);
    await expect(claim()).resolves.toMatchObject({
      operation: { state: 'EXECUTING' },
    });
    await expect(claim()).rejects.toMatchObject({ code: 'elevation_required' });
    expect(audit.events.map((event) => event.eventType)).toEqual([
      'auth.confirm.started',
      'auth.confirm.confirmed',
    ]);
    expect(audit.events[1]).toMatchObject({
      principalId: 'prn_operator',
      confirmationId: opened.link.confirmationId,
    });

    const text = logs()
      .map((line) => JSON.stringify(line))
      .join('\n');
    for (const secret of [opened.cookie, opened.state, opened.nonce, csrf]) {
      expect(text).not.toContain(secret);
    }
  });

  it("refuses Participant signing in on Operator's link", async () => {
    const { opened, signedIn } = await signIn(participant);
    expect(signedIn.statusCode).toBe(403);
    expect(signedIn.body).toContain('Only the person who asked');
    expect((await page(opened.cookie)).response.statusCode).toBe(400);
    await expect(claim()).rejects.toMatchObject({ code: 'elevation_required' });
    expect(audit.events.at(-1)).toMatchObject({
      eventType: 'auth.confirm.refused',
      reasonCode: 'wrong_principal',
      principalId: 'prn_participant',
    });
  });

  it('refuses a forged decision, and a cancel leaves the operation unclaimable', async () => {
    const { opened } = await signIn();
    const { csrf } = await page(opened.cookie);
    expect((await decide(opened.cookie, 'forged-csrf-value')).statusCode).toBe(
      403,
    );
    const cancelled = await decide(opened.cookie, csrf, 'cancel');
    expect(cancelled.body).toContain('Nothing was changed');
    await expect(claim()).rejects.toMatchObject({ code: 'elevation_required' });
  });

  it('never accepts the linking cookie for a confirm sign-in', async () => {
    const opened = await open();
    google.next = { ...operator, nonce: opened.nonce };
    expect((await callback(opened, '__Host-fbg_oauth')).statusCode).toBe(400);
    expect(google.exchanges).toEqual([]);
  });

  it('expires the link after 10 minutes', async () => {
    const link = await service.createForElevation(
      { id: principalId('prn_operator') },
      challengeId,
      now,
    );
    later(10 * 60_000);
    const started = await app.inject({
      method: 'GET',
      url: new URL(link.confirmUrl).pathname,
    });
    expect(started.statusCode).toBe(400);
    expect(started.body).toContain('expired');
  });

  it('withdraws the confirmation when its audit record fails', async () => {
    const { opened } = await signIn();
    const { csrf } = await page(opened.cookie);
    audit.fail = true;
    expect((await decide(opened.cookie, csrf)).statusCode).toBe(503);
    await expect(claim()).rejects.toMatchObject({ code: 'elevation_required' });
    const [row] = await queryRows<{ confirmed_at: Date | null }>(
      pool,
      'SELECT confirmed_at FROM browser_confirmations',
    );
    expect(row?.confirmed_at).toBeNull();
  });
});
