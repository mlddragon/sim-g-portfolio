import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresBrowserConfirmationStore } from '../../src/adapters/state/postgres/postgres-browser-confirmation-store.js';
import { PostgresOperationalStateStore } from '../../src/adapters/state/postgres/postgres-operational-state-store.js';
import {
  brainRecordId,
  elevationChallengeId,
  operationId,
  principalId,
  providerRecordId,
  requestId,
} from '../../src/domain/identifiers.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional values only (14b design, section 4).
const connectionString = requireTestDatabaseUrl();
const t0 = new Date('2045-05-06T07:00:00.000Z');
const operator = principalId('prn_operator');
const participant = principalId('prn_participant');
const challengeId = elevationChallengeId('elv_synthetic_browser_001');
const confirmationId = 'bcf_' + 'a'.repeat(22);
const hex = (char: string) => char.repeat(64);
const at = (ms: number) => new Date(t0.getTime() + ms);

describe('PostgresBrowserConfirmationStore and browser-proof elevation', () => {
  const pool = createTestPool(connectionString);
  const confirmations = new PostgresBrowserConfirmationStore(pool);
  const operations = new PostgresOperationalStateStore(pool);

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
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
      principalId: operator,
      clientId: 'chatgpt',
      operation: 'delete_record',
      requestFingerprint: hex('a'),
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
      principalId: operator,
      confirmationTokenHash: hex('1'),
      requestFingerprint: hex('a'),
      policyVersion: 'policy-v1',
      frozenTargetIds: [brainRecordId('brn_synthetic_001')],
      createdAt: t0,
      expiresAt: at(5 * 60_000),
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  const create = (
    overrides: Partial<{ principal: typeof operator; now: Date }> = {},
  ) =>
    confirmations.createElevationConfirmation({
      id: confirmationId,
      principalId: overrides.principal ?? operator,
      challengeId,
      lifetimeSeconds: 600,
      now: overrides.now ?? at(1_000),
    });

  const begin = (now = at(2_000), binding = hex('b'), state = hex('c')) =>
    confirmations.beginSignIn({
      id: confirmationId,
      browserBindingHash: binding,
      googleStateHash: state,
      googleNonceHash: hex('d'),
      googleCodeVerifier: 'v'.repeat(43),
      now,
    });

  async function signedIn() {
    expect(await create()).toEqual({ expiresAt: at(10 * 60_000) });
    expect(await begin()).toBe(true);
    expect(
      await confirmations.recordSignIn({
        id: confirmationId,
        browserBindingHash: hex('b'),
        csrfTokenHash: hex('e'),
        now: at(3_000),
      }),
    ).toBe(true);
  }

  const decide = (decision: 'confirm' | 'cancel', csrf = hex('e')) =>
    confirmations.decide({
      id: confirmationId,
      browserBindingHash: hex('b'),
      csrfTokenHash: csrf,
      decision,
      now: at(4_000),
    });

  function claim(
    proof: { browserConfirmed: true } | { confirmationTokenHash: string },
  ) {
    const consumedAt = at(5_000);
    return operations.confirmElevationWithOperation({
      consume: {
        challengeId,
        operationId: operationId('op_synthetic_001'),
        principalId: operator,
        requestFingerprint: hex('a'),
        policyVersion: 'policy-v1',
        frozenTargetIds: [brainRecordId('brn_synthetic_001')],
        consumedAt,
        ...proof,
      },
      operationTransition: {
        operationId: operationId('op_synthetic_001'),
        expectedStates: ['ELEVATION_PENDING'],
        nextState: 'EXECUTING',
        provider: 'notion',
        providerRecordId: providerRecordId('notion-synthetic-001'),
        policyVersion: 'policy-v1',
        transitionedAt: consumedAt,
      },
      audit: {
        eventType: 'brain.mutation.transitioned',
        reasonCode: 'elevated_action_confirmed',
      },
    });
  }

  it("extends the principal's challenge to 10 minutes and records the confirmation", async () => {
    expect(await create()).toEqual({ expiresAt: at(10 * 60_000) });
    const [challenge] = await queryRows<{ expires_at: Date }>(
      pool,
      'SELECT expires_at FROM elevation_challenges WHERE id = $1',
      [challengeId],
    );
    expect(challenge?.expires_at).toEqual(at(10 * 60_000));
    const [row] = await queryRows<{ kind: string; policy_version: string }>(
      pool,
      'SELECT kind, policy_version FROM browser_confirmations',
    );
    expect(row).toEqual({ kind: 'elevation', policy_version: 'policy-v1' });
  });

  it("refuses a confirmation for another principal's or an expired challenge", async () => {
    expect(await create({ principal: participant })).toBeNull();
    expect(await create({ now: at(6 * 60_000) })).toBeNull();
    expect(
      await queryRows(pool, 'SELECT 1 FROM browser_confirmations'),
    ).toEqual([]);
  });

  it('signs in, shows the frozen operation, and confirms once', async () => {
    await signedIn();
    expect(
      await confirmations.findPendingSignIn(hex('c'), hex('b'), at(3_500)),
    ).toBeNull(); // the verifier is gone once signed in
    await expect(
      confirmations.findSignedIn(hex('b'), at(3_500)),
    ).resolves.toEqual({
      id: confirmationId,
      kind: 'elevation',
      principalId: operator,
      principalDisplayName: 'Operator',
      operation: 'delete_record',
      targetCount: 1,
      targetPaths: ['Family Shared / Synthetic garden plan'],
      frozenTargetIds: ['brn_synthetic_001'],
      expiresAt: at(10 * 60_000),
    });
    expect(await decide('confirm', hex('f'))).toBeNull(); // wrong CSRF
    expect(await decide('confirm')).toEqual({
      principalId: operator,
      decision: 'confirm',
    });
    expect(await decide('confirm')).toBeNull();
  });

  it('finds a pending sign-in only by its state and browser, before expiry', async () => {
    await create();
    await begin();
    expect(
      await confirmations.findPendingSignIn(hex('c'), hex('b'), at(2_500)),
    ).toEqual({
      id: confirmationId,
      principalId: operator,
      googleNonceHash: hex('d'),
      googleCodeVerifier: 'v'.repeat(43),
    });
    expect(
      await confirmations.findPendingSignIn(hex('c'), hex('9'), at(2_500)),
    ).toBeNull();
    expect(
      await confirmations.findPendingSignIn(
        hex('c'),
        hex('b'),
        at(10 * 60_000),
      ),
    ).toBeNull();
    await confirmations.failSignIn(confirmationId, at(2_600));
    expect(
      await confirmations.findPendingSignIn(hex('c'), hex('b'), at(2_700)),
    ).toBeNull();
  });

  it('lets the browser-confirmed challenge claim execution once, and consumes the confirmation', async () => {
    await signedIn();
    await decide('confirm');
    await expect(claim({ browserConfirmed: true })).resolves.toMatchObject({
      operation: { state: 'EXECUTING' },
    });
    const [row] = await queryRows<{ consumed_at: Date | null }>(
      pool,
      'SELECT consumed_at FROM browser_confirmations',
    );
    expect(row?.consumed_at).toEqual(at(5_000));
  });

  it('refuses browser proof before confirmation, after cancellation, and without a confirmation', async () => {
    await expect(claim({ browserConfirmed: true })).rejects.toMatchObject({
      code: 'elevation_required',
    });
    await signedIn();
    await expect(claim({ browserConfirmed: true })).rejects.toMatchObject({
      code: 'elevation_required',
    });
    await decide('cancel');
    await expect(claim({ browserConfirmed: true })).rejects.toMatchObject({
      code: 'elevation_required',
    });
    const [operation] = await queryRows<{ state: string }>(
      pool,
      "SELECT state FROM operations WHERE id = 'op_synthetic_001'",
    );
    expect(operation?.state).toBe('ELEVATION_PENDING');
  });

  it('still accepts the token for a challenge with no browser confirmation', async () => {
    await expect(
      claim({ confirmationTokenHash: hex('1') }),
    ).resolves.toMatchObject({ operation: { state: 'EXECUTING' } });
  });

  it('withdraws an unconsumed confirmation', async () => {
    await signedIn();
    await decide('confirm');
    await confirmations.withdraw(confirmationId, at(4_500));
    await expect(claim({ browserConfirmed: true })).rejects.toMatchObject({
      code: 'elevation_required',
    });
  });

  it('refuses to begin sign-in once decided or expired', async () => {
    await signedIn();
    await decide('confirm');
    expect(await begin(at(4_500), hex('b'), hex('7'))).toBe(false);
  });
});
