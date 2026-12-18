import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresBrowserConfirmationStore } from '../../src/adapters/state/postgres/postgres-browser-confirmation-store.js';
import { PostgresReconciliationStore } from '../../src/adapters/state/postgres/postgres-reconciliation-store.js';
import { principalId } from '../../src/domain/identifiers.js';
import {
  createTestPool,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional values only (reconciliation design, 2026-11-10).
const connectionString = requireTestDatabaseUrl();
const t0 = new Date('2045-05-06T07:00:00.000Z');
const at = (ms: number) => new Date(t0.getTime() + ms);
const operator = principalId('prn_operator');
const participant = principalId('prn_participant');
const findingId = 'rcf_' + 'f'.repeat(22);
const confirmationId = 'bcf_' + 'r'.repeat(22);
const hex = (char: string) => char.repeat(64);

describe('Browser confirmation of a reconciliation decision', () => {
  const pool = createTestPool(connectionString);
  const confirmations = new PostgresBrowserConfirmationStore(pool);
  const findings = new PostgresReconciliationStore(pool);

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    await findings.recordObservation({
      candidateId: findingId,
      provider: 'drive',
      providerRecordId: 'drive-synthetic-seeded-file',
      rootRef: 'drive.protected',
      kind: 'unmanaged',
      detectedBy: 'scan',
      providerVersion: 'revision-7@2045-05-06T06:00:00.000Z',
      observedAt: t0,
    });
  });

  afterAll(async () => {
    await pool.end();
  });

  const create = (principal = operator, now = at(1_000)) =>
    confirmations.createReconciliationConfirmation({
      id: confirmationId,
      principalId: principal,
      findingId,
      lifetimeSeconds: 600,
      now,
    });

  async function confirmed() {
    expect(await create()).toEqual({ expiresAt: at(1_000 + 600_000) });
    expect(
      await confirmations.beginSignIn({
        id: confirmationId,
        browserBindingHash: hex('b'),
        googleStateHash: hex('c'),
        googleNonceHash: hex('d'),
        googleCodeVerifier: 'v'.repeat(43),
        now: at(2_000),
      }),
    ).toBe(true);
    expect(
      await confirmations.recordSignIn({
        id: confirmationId,
        browserBindingHash: hex('b'),
        csrfTokenHash: hex('e'),
        now: at(3_000),
      }),
    ).toBe(true);
    await expect(
      confirmations.findSignedIn(hex('b'), at(3_500)),
    ).resolves.toEqual({
      id: confirmationId,
      kind: 'reconciliation',
      principalId: operator,
      principalDisplayName: 'Operator',
      findingId,
      findingKind: 'unmanaged',
      provider: 'drive',
      rootRef: 'drive.protected',
      expiresAt: at(1_000 + 600_000),
    });
    expect(
      await confirmations.decide({
        id: confirmationId,
        browserBindingHash: hex('b'),
        csrfTokenHash: hex('e'),
        decision: 'confirm',
        now: at(4_000),
      }),
    ).toEqual({ principalId: operator, decision: 'confirm' });
  }

  it('lets only the owner confirm, and only an open finding', async () => {
    expect(await create(participant)).toBeNull();
    await findings.decideFinding({
      id: findingId,
      status: 'dismissed',
      principalId: operator,
      at: at(500),
    });
    expect(await create()).toBeNull();
  });

  it('shows the finding, never its content, and confirms once', async () => {
    await confirmed();
    expect(
      await confirmations.consumeReconciliationConfirmation({
        principalId: operator,
        findingId,
        now: at(5_000),
      }),
    ).toBe(true);
    expect(
      await confirmations.consumeReconciliationConfirmation({
        principalId: operator,
        findingId,
        now: at(6_000),
      }),
    ).toBe(false);
  });

  it('refuses to consume before confirmation or for another principal', async () => {
    expect(await create()).not.toBeNull();
    expect(
      await confirmations.consumeReconciliationConfirmation({
        principalId: operator,
        findingId,
        now: at(5_000),
      }),
    ).toBe(false);
    await resetOperationalState(pool);
    await findings.recordObservation({
      candidateId: findingId,
      provider: 'drive',
      providerRecordId: 'drive-synthetic-seeded-file',
      rootRef: 'drive.protected',
      kind: 'unmanaged',
      detectedBy: 'scan',
      providerVersion: 'revision-7@2045-05-06T06:00:00.000Z',
      observedAt: t0,
    });
    await confirmed();
    expect(
      await confirmations.consumeReconciliationConfirmation({
        principalId: participant,
        findingId,
        now: at(5_000),
      }),
    ).toBe(false);
  });
});
