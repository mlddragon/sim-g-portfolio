import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresRecordFingerprintStore } from '../../src/adapters/state/postgres/postgres-record-fingerprint-store.js';
import { operationId } from '../../src/domain/identifiers.js';
import type { RecordFingerprintWrite } from '../../src/ports/record-fingerprint-store.js';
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
const hex = (char: string) => char.repeat(64);
const firstOperation = operationId('op_fingerprint_first');
const secondOperation = operationId('op_fingerprint_second');

function write(
  overrides: Partial<RecordFingerprintWrite> = {},
): RecordFingerprintWrite {
  return {
    provider: 'notion',
    providerRecordId: 'notion-synthetic-page-001',
    contentHash: hex('a'),
    providerVersion: '2045-05-06T06:55:00.000Z',
    adoptedHow: 'adopted_on_write',
    operationId: firstOperation,
    at: t0,
    ...overrides,
  };
}

describe('PostgresRecordFingerprintStore', () => {
  const pool = createTestPool(connectionString);
  const store = new PostgresRecordFingerprintStore(pool);

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('records a first fingerprint and finds it again', async () => {
    const recorded = await store.recordFingerprint(write());
    expect(recorded).toEqual({
      provider: 'notion',
      providerRecordId: 'notion-synthetic-page-001',
      contentHash: hex('a'),
      providerVersion: '2045-05-06T06:55:00.000Z',
      adoptedHow: 'adopted_on_write',
      adoptedByOperationId: firstOperation,
      lastOperationId: firstOperation,
      recordedAt: t0,
      updatedAt: t0,
    });
    await expect(
      store.findFingerprint('notion', 'notion-synthetic-page-001'),
    ).resolves.toEqual(recorded);
    await expect(
      store.findFingerprint('drive', 'notion-synthetic-page-001'),
    ).resolves.toBeNull();
  });

  it('keeps the adoption and first operation when a later write updates it', async () => {
    await store.recordFingerprint(write());
    const updated = await store.recordFingerprint(
      write({
        contentHash: hex('b'),
        providerVersion: '2045-05-06T07:10:00.000Z',
        adoptedHow: 'created',
        operationId: secondOperation,
        at: at(10),
      }),
    );
    expect(updated).toMatchObject({
      contentHash: hex('b'),
      providerVersion: '2045-05-06T07:10:00.000Z',
      adoptedHow: 'adopted_on_write',
      adoptedByOperationId: firstOperation,
      lastOperationId: secondOperation,
      recordedAt: t0,
      updatedAt: at(10),
    });
  });

  it('re-baselines only an existing fingerprint and names the finding', async () => {
    await expect(
      store.rebaselineFingerprint({
        provider: 'notion',
        providerRecordId: 'notion-synthetic-page-001',
        contentHash: hex('c'),
        providerVersion: '2045-05-06T08:00:00.000Z',
        findingId: 'rcf_' + 'a'.repeat(22),
        at: at(60),
      }),
    ).resolves.toBeNull();
    await store.recordFingerprint(write());
    const rebased = await store.rebaselineFingerprint({
      provider: 'notion',
      providerRecordId: 'notion-synthetic-page-001',
      contentHash: hex('c'),
      providerVersion: '2045-05-06T08:00:00.000Z',
      findingId: 'rcf_' + 'a'.repeat(22),
      at: at(60),
    });
    expect(rebased).toMatchObject({
      contentHash: hex('c'),
      providerVersion: '2045-05-06T08:00:00.000Z',
      lastOperationId: firstOperation,
      lastFindingId: 'rcf_' + 'a'.repeat(22),
      updatedAt: at(60),
    });
    // A later write clears the finding: the record is SIM-G's again.
    const written = await store.recordFingerprint(
      write({ operationId: secondOperation, at: at(70) }),
    );
    expect(written.lastFindingId).toBeUndefined();
  });

  it('lists one provider in record order, a page at a time', async () => {
    for (const suffix of ['003', '001', '002']) {
      await store.recordFingerprint(
        write({ providerRecordId: `notion-synthetic-page-${suffix}` }),
      );
    }
    await store.recordFingerprint(
      write({
        provider: 'drive',
        providerRecordId: 'drive-synthetic-file-001',
      }),
    );
    const first = await store.listFingerprints({
      provider: 'notion',
      limit: 2,
    });
    expect(first.map((row) => row.providerRecordId)).toEqual([
      'notion-synthetic-page-001',
      'notion-synthetic-page-002',
    ]);
    const second = await store.listFingerprints({
      provider: 'notion',
      after: 'notion-synthetic-page-002',
      limit: 2,
    });
    expect(second.map((row) => row.providerRecordId)).toEqual([
      'notion-synthetic-page-003',
    ]);
  });

  it('stores hashes and identifiers only, and rejects malformed values', async () => {
    await store.recordFingerprint(write());
    const columns = await queryRows<{ column_name: string }>(
      pool,
      `SELECT column_name FROM information_schema.columns
       WHERE table_name = 'record_fingerprints' ORDER BY ordinal_position`,
    );
    expect(columns.map((row) => row.column_name)).toEqual([
      'provider',
      'provider_record_id',
      'content_hash',
      'provider_version',
      'adopted_how',
      'adopted_by_operation_id',
      'last_operation_id',
      'last_finding_id',
      'recorded_at',
      'updated_at',
    ]);
    await expect(
      store.recordFingerprint(write({ contentHash: 'not-a-hash' })),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
    await expect(
      store.recordFingerprint(
        write({
          adoptedHow: 'mirrored' as RecordFingerprintWrite['adoptedHow'],
        }),
      ),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
  });
});
