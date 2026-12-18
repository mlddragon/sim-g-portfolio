import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresBrowserConfirmationStore } from '../../src/adapters/state/postgres/postgres-browser-confirmation-store.js';
import { PostgresOAuthStateStore } from '../../src/adapters/state/postgres/postgres-oauth-state-store.js';
import { PostgresOperationalStateStore } from '../../src/adapters/state/postgres/postgres-operational-state-store.js';
import { BrowserConfirmationService } from '../../src/application/browser-confirmation-service.js';
import { OAuthAuthorizationService } from '../../src/application/oauth-authorization-service.js';
import {
  approvalRequestId,
  brainRecordId,
  operationId,
  principalId,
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
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional identities only; Google is a local key and a fake token endpoint.
const connectionString = requireTestDatabaseUrl();
const t0 = new Date('2045-05-06T07:00:00.000Z');
const people = {
  operator: {
    subject: 'synthetic-subject-operator',
    email: 'operator@example.invalid',
  },
  steward: {
    subject: 'synthetic-subject-steward',
    email: 'steward@example.invalid',
  },
  participant: {
    subject: 'synthetic-subject-participant',
    email: 'participant@example.invalid',
  },
};
const approvalId = approvalRequestId('apr_synthetic_confirm_001');

describe('Browser confirmation of an approval over PostgreSQL (14b design, section 4)', () => {
  const pool = createTestPool(connectionString);
  const operations = new PostgresOperationalStateStore(pool);
  let now = t0;
  let google: FakeGoogle;
  let service: BrowserConfirmationService;
  let app: Awaited<ReturnType<typeof apiHarness>>['app'];

  beforeAll(async () => {
    await runMigrations(pool);
    google = await fakeGoogle(() => now);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    now = t0;
    google.next = null;
    await pool.query(
      `INSERT INTO identity_bindings (id, principal_id, issuer, external_subject, email)
       VALUES
         ('idb_operator', 'prn_operator', 'https://accounts.google.com', $1, $2),
         ('idb_steward', 'prn_steward', 'https://accounts.google.com', $3, $4),
         ('idb_participant', 'prn_participant', 'https://accounts.google.com', $5, $6)`,
      [
        people.operator.subject,
        people.operator.email,
        people.steward.subject,
        people.steward.email,
        people.participant.subject,
        people.participant.email,
      ],
    );
    await operations.openOperation({
      operationId: operationId('op_synthetic_approval_001'),
      requestId: requestId('req_synthetic_approval_001'),
      principalId: principalId('prn_participant'),
      clientId: 'chatgpt',
      operation: 'delete_record',
      requestFingerprint: 'a'.repeat(64),
      semanticMetadata: {},
      targetBrainRecordId: brainRecordId('brn_synthetic_001'),
      createdAt: t0,
    });
    await pool.query(
      `INSERT INTO approval_requests
         (id, operation_id, requested_by_principal_id, status, safe_summary, created_at, updated_at)
       VALUES ($1, 'op_synthetic_approval_001', 'prn_participant', 'pending',
         '{"requestedByDisplayName":"Participant","action":"Delete one Family Shared record","safeTargetDescription":"Synthetic chore chart"}', $2, $2)`,
      [approvalId, t0],
    );
    const audit = new RecordingAudit();
    service = new BrowserConfirmationService(
      {
        issuer: oauthIssuer,
        clientId: chatgptClientId,
        google: { clientId: googleClientId, hostedDomain },
      },
      {
        store: new PostgresBrowserConfirmationStore(pool),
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
    ({ app } = await apiHarness({
      oauth,
      confirm: service,
      clock: { now: () => now },
    }));
  });

  afterAll(async () => {
    await pool.end();
  });

  const link = (key: 'operator' | 'steward' | 'participant') =>
    service.createForApproval(
      { id: principalId(`prn_${key}`) },
      approvalId,
      now,
    );

  async function signIn(confirmUrl: string, who: (typeof people)['operator']) {
    const started = await app.inject({
      method: 'GET',
      url: new URL(confirmUrl).pathname,
    });
    const cookie =
      /^__Host-fbg_confirm=([^;]*);/u.exec(
        String(started.headers['set-cookie']),
      )?.[1] ?? '';
    const google_ = new URL(String(started.headers['location']));
    google.next = { ...who, nonce: google_.searchParams.get('nonce') ?? '' };
    const signedIn = await app.inject({
      method: 'GET',
      url: `/oauth/google/callback?${new URLSearchParams({
        state: google_.searchParams.get('state') ?? '',
        code: 'synthetic-google-code',
      }).toString()}`,
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    return { cookie, signedIn };
  }

  const consume = (key: 'operator' | 'steward') =>
    service.consumeApproval({ id: principalId(`prn_${key}`) }, approvalId, now);

  it('lets the calling parent confirm the approval in a browser, consumed once', async () => {
    const created = await link('operator');
    expect(created?.expiresAt).toEqual(new Date(t0.getTime() + 10 * 60_000));
    expect(await consume('operator')).toBe(false);

    const { cookie, signedIn } = await signIn(
      created?.confirmUrl ?? '',
      people.operator,
    );
    expect(signedIn.statusCode).toBe(303);
    const page = await app.inject({
      method: 'GET',
      url: '/confirm',
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    expect(page.body).toContain('<strong>approve</strong>');
    expect(page.body).toContain("Participant's request");
    expect(page.body).toContain(
      'Delete one Family Shared record: Synthetic chore chart',
    );
    const csrf =
      /name="csrf_token" value="([^"]+)"/u.exec(page.body)?.[1] ?? '';
    const confirmed = await app.inject({
      method: 'POST',
      url: '/confirm',
      headers: { ...formHeaders, cookie: `__Host-fbg_confirm=${cookie}` },
      payload: form({ csrf_token: csrf, decision: 'confirm' }),
    });
    expect(confirmed.statusCode).toBe(200);

    expect(await consume('steward')).toBe(false); // bound to the confirming parent
    expect(await consume('operator')).toBe(true);
    expect(await consume('operator')).toBe(false);
  });

  it('finishes the approval when the parent presses Confirm (owner decision 2026-12-10)', async () => {
    const completions: { target: unknown; by: string; used: boolean }[] = [];
    service.completeWith({
      complete: async (target, by) => {
        // What the real completer does first: consume, then resolve.
        const used = await consume('operator');
        await pool.query(
          `UPDATE approval_requests
           SET status = 'approved', resolved_at = $2,
               resolved_by_principal_id = 'prn_operator'
           WHERE id = $1`,
          [approvalId, t0],
        );
        completions.push({ target, by, used });
        return used;
      },
    });
    const operator = { id: principalId('prn_operator') };
    const target = { kind: 'approval' as const, approvalRequestId: approvalId };
    const created = await link('operator');
    const { cookie } = await signIn(created?.confirmUrl ?? '', people.operator);
    const page = await app.inject({
      method: 'GET',
      url: '/confirm',
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    const csrf =
      /name="csrf_token" value="([^"]+)"/u.exec(page.body)?.[1] ?? '';
    expect(await service.confirmedInBrowser(operator, target)).toBe(false);
    const confirmed = await app.inject({
      method: 'POST',
      url: '/confirm',
      headers: { ...formHeaders, cookie: `__Host-fbg_confirm=${cookie}` },
      payload: form({ csrf_token: csrf, decision: 'confirm' }),
    });
    expect(confirmed.statusCode).toBe(200);
    expect(confirmed.body).toContain('<h1>Done</h1>');
    expect(completions).toEqual([{ target, by: 'prn_operator', used: true }]);
    // The model's later retry finds it settled by this parent's Confirm.
    expect(await service.confirmedInBrowser(operator, target)).toBe(true);
    expect(
      await service.confirmedInBrowser(
        { id: principalId('prn_steward') },
        target,
      ),
    ).toBe(false);
  });

  it('never counts a used confirmation while the approval is still pending', async () => {
    const operator = { id: principalId('prn_operator') };
    const target = { kind: 'approval' as const, approvalRequestId: approvalId };
    const created = await link('operator');
    const { cookie } = await signIn(created?.confirmUrl ?? '', people.operator);
    const page = await app.inject({
      method: 'GET',
      url: '/confirm',
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    const csrf =
      /name="csrf_token" value="([^"]+)"/u.exec(page.body)?.[1] ?? '';
    const confirmed = await app.inject({
      method: 'POST',
      url: '/confirm',
      headers: { ...formHeaders, cookie: `__Host-fbg_confirm=${cookie}` },
      payload: form({ csrf_token: csrf, decision: 'confirm' }),
    });
    // No completer: the page still asks for ChatGPT to continue.
    expect(confirmed.body).toContain('could not finish it from here');
    expect(await consume('operator')).toBe(true);
    expect(await service.confirmedInBrowser(operator, target)).toBe(false);
  });

  it('gives no link to the requester or to a family participant', async () => {
    expect(await link('participant')).toBeNull();
  });

  it('gives no link once the approval is no longer pending', async () => {
    await pool.query(
      `UPDATE approval_requests
       SET status = 'declined', resolved_at = $2, resolved_by_principal_id = 'prn_steward'
       WHERE id = $1`,
      [approvalId, t0],
    );
    expect(await link('operator')).toBeNull();
  });

  it("refuses Steward signing in on Operator's approval link", async () => {
    const created = await link('operator');
    const { signedIn } = await signIn(
      created?.confirmUrl ?? '',
      people.steward,
    );
    expect(signedIn.statusCode).toBe(403);
    expect(await consume('operator')).toBe(false);
  });

  it('does not consume a confirmation after the approval was resolved elsewhere', async () => {
    const created = await link('operator');
    const { cookie } = await signIn(created?.confirmUrl ?? '', people.operator);
    const page = await app.inject({
      method: 'GET',
      url: '/confirm',
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    const csrf =
      /name="csrf_token" value="([^"]+)"/u.exec(page.body)?.[1] ?? '';
    await app.inject({
      method: 'POST',
      url: '/confirm',
      headers: { ...formHeaders, cookie: `__Host-fbg_confirm=${cookie}` },
      payload: form({ csrf_token: csrf, decision: 'confirm' }),
    });
    await pool.query(
      `UPDATE approval_requests
       SET status = 'declined', resolved_at = $2, resolved_by_principal_id = 'prn_steward'
       WHERE id = $1`,
      [approvalId, t0],
    );
    expect(await consume('operator')).toBe(false);
  });
});
