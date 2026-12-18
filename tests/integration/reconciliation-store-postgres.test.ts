import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresReconciliationStore } from '../../src/adapters/state/postgres/postgres-reconciliation-store.js';
import { principalId } from '../../src/domain/identifiers.js';
import type { RecordObservation } from '../../src/ports/reconciliation-store.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional values only.
const connectionString = requireTestDatabaseUrl();
const t0 = new Date('2045-05-06T07:00:00.000Z');
const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
const operator = principalId('prn_operator');
const id = (char: string) => 'rcf_' + char.repeat(22);
const hex = (char: string) => char.repeat(64);

function observation(
  overrides: Partial<RecordObservation> = {},
): RecordObservation {
  return {
    candidateId: id('a'),
    provider: 'notion',
    providerRecordId: 'notion-synthetic-page-001',
    rootRef: 'notion://dev/family_shared',
    kind: 'unmanaged',
    detectedBy: 'scan',
    providerVersion: '2045-05-06T06:55:00.000Z',
    observedAt: t0,
    ...overrides,
  };
}

describe('PostgresReconciliationStore', () => {
  const pool = createTestPool(connectionString);
  const store = new PostgresReconciliationStore(pool);

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('opens one finding per record and refreshes it on later observations', async () => {
    const opened = await store.recordObservation(observation());
    expect(opened).toMatchObject({
      outcome: 'opened',
      finding: {
        id: id('a'),
        status: 'open',
        kind: 'unmanaged',
        firstDetectedAt: t0,
        lastDetectedAt: t0,
      },
    });
    const again = await store.recordObservation(
      observation({
        candidateId: id('b'),
        kind: 'drifted',
        providerVersion: '2045-05-06T07:05:00.000Z',
        contentHash: hex('c'),
        observedAt: at(10),
      }),
    );
    expect(again).toMatchObject({
      outcome: 'updated',
      finding: {
        id: id('a'),
        kind: 'drifted',
        observedProviderVersion: '2045-05-06T07:05:00.000Z',
        observedContentHash: hex('c'),
        firstDetectedAt: t0,
        lastDetectedAt: at(10),
      },
    });
    expect(await store.listOpenFindings(10)).toHaveLength(1);
  });

  it('keeps a dismissed version quiet, and reopens when the record changes again', async () => {
    await store.recordObservation(observation());
    expect(
      await store.decideFinding({
        id: id('a'),
        status: 'dismissed',
        principalId: operator,
        at: at(1),
      }),
    ).toMatchObject({ status: 'dismissed', decidedByPrincipalId: operator });
    expect(
      await store.recordObservation(
        observation({ candidateId: id('b'), observedAt: at(5) }),
      ),
    ).toEqual({ outcome: 'suppressed' });
    const changed = await store.recordObservation(
      observation({
        candidateId: id('c'),
        providerVersion: '2045-05-06T07:20:00.000Z',
        observedAt: at(30),
      }),
    );
    expect(changed).toMatchObject({
      outcome: 'opened',
      finding: { id: id('c'), status: 'open' },
    });
  });

  it('decides only an open finding, once', async () => {
    await store.recordObservation(observation());
    const decision = {
      id: id('a'),
      status: 'adopted' as const,
      principalId: operator,
      at: at(2),
    };
    expect(await store.decideFinding(decision)).toMatchObject({
      status: 'adopted',
      decidedAt: at(2),
    });
    expect(await store.decideFinding(decision)).toBeNull();
    expect(await store.decideFinding({ ...decision, id: id('z') })).toBeNull();
  });

  it('supersedes an open finding when its record is consistent again, or by ID', async () => {
    await store.recordObservation(observation());
    expect(
      await store.supersedeOpenForRecord({
        provider: 'notion',
        providerRecordId: 'notion-synthetic-page-001',
        at: at(3),
      }),
    ).toBe(true);
    expect(await store.getFinding(id('a'))).toMatchObject({
      status: 'superseded',
      decidedAt: at(3),
    });
    expect(await store.listOpenFindings(10)).toEqual([]);
    await store.recordObservation(
      observation({ candidateId: id('b'), observedAt: at(4) }),
    );
    expect(await store.supersedeFinding({ id: id('b'), at: at(5) })).toBe(true);
    expect(await store.supersedeFinding({ id: id('b'), at: at(6) })).toBe(
      false,
    );
  });

  it('lists open findings oldest first, within the limit', async () => {
    await store.recordObservation(
      observation({
        providerRecordId: 'notion-synthetic-page-002',
        observedAt: at(5),
      }),
    );
    await store.recordObservation(
      observation({
        candidateId: id('b'),
        provider: 'drive',
        providerRecordId: 'drive-synthetic-file-001',
        rootRef: 'drive://dev/protected',
        observedAt: at(1),
      }),
    );
    const open = await store.listOpenFindings(1);
    expect(open.map((finding) => finding.id)).toEqual([id('b')]);
  });

  it('keeps each root scan state', async () => {
    expect(await store.getScanState('notion://dev/family_shared')).toBeNull();
    const state = {
      rootRef: 'notion://dev/family_shared',
      provider: 'notion' as const,
      watermark: at(-10),
      lastFullScanAt: t0,
      lastScanAt: t0,
      lastOutcome: 'completed' as const,
    };
    await store.recordScan(state);
    expect(await store.getScanState(state.rootRef)).toEqual(state);
    await store.recordScan({
      ...state,
      lastScanAt: at(60),
      lastOutcome: 'partial',
    });
    expect(await store.getScanState(state.rootRef)).toMatchObject({
      lastScanAt: at(60),
      lastOutcome: 'partial',
      lastFullScanAt: t0,
    });
  });

  it('keeps the last reminder time across restarts', async () => {
    expect(await store.getLastReminder()).toBeNull();
    await store.recordReminder(at(30));
    expect(await store.getLastReminder()).toEqual(at(30));
    await store.recordReminder(at(90));
    expect(
      await new PostgresReconciliationStore(pool).getLastReminder(),
    ).toEqual(at(90));
  });

  it('stores no content: identifiers, versions and hashes only', async () => {
    await store.recordObservation(observation({ contentHash: hex('d') }));
    const columns = await queryRows<{ column_name: string }>(
      pool,
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'reconciliation_findings' ORDER BY column_name`,
    );
    expect(columns.map((column) => column.column_name)).not.toEqual(
      expect.arrayContaining(['title', 'content', 'excerpt', 'body']),
    );
  });
});
