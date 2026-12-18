import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { OutboxOAuthAuditRecorder } from '../../src/adapters/audit/outbox-oauth-audit-recorder.js';
import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresOperationalStateStore } from '../../src/adapters/state/postgres/postgres-operational-state-store.js';
import { principalId, requestId } from '../../src/domain/identifiers.js';
import {
  createTestPool,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional values only (14b design, section 6).
const connectionString = requireTestDatabaseUrl();

describe('connector audit events on the PostgreSQL outbox', () => {
  const pool = createTestPool(connectionString);
  const store = new PostgresOperationalStateStore(pool);

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('records an auth event and reads it back for delivery', async () => {
    const timestamp = new Date('2045-05-06T07:00:00.000Z');
    await new OutboxOAuthAuditRecorder(store).record({
      eventType: 'auth.oauth.token_issued',
      requestId: requestId('req_synthetic_auth_outbox'),
      clientId: 'fbg-chatgpt-synthetic-0001',
      principalId: principalId('prn_operator'),
      grantId: 'ogr_synthetic_0002',
      replacedGrantIds: ['ogr_synthetic_0001'],
      timestamp,
    });
    const pending = await store.listPendingAuditEvents(10);
    expect(pending.map(({ event }) => event)).toEqual([
      {
        eventType: 'auth.oauth.token_issued',
        requestId: 'req_synthetic_auth_outbox',
        clientId: 'fbg-chatgpt-synthetic-0001',
        principalId: 'prn_operator',
        grantId: 'ogr_synthetic_0002',
        replacedGrantIds: ['ogr_synthetic_0001'],
        timestamp,
      },
    ]);
  });
});
