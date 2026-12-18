import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { runOAuthCommand } from '../../src/oauth-main.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// Fictional values only (14b design, section 5.7).
const connectionString = requireTestDatabaseUrl();
const t0 = new Date('2045-05-06T07:00:00.000Z');
const socketUrl =
  'postgresql://gateway_migrator@/family_brain_gateway?host=/run/postgresql';

describe('fbg oauth list and revoke (14b design, section 5.7)', () => {
  const pool = createTestPool(connectionString);

  beforeAll(async () => {
    await runMigrations(pool);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    await pool.query(
      `INSERT INTO oauth_grants
         (id, principal_id, google_issuer, google_subject, client_id, scope,
          resource, created_at, google_authenticated_at, absolute_expires_at)
       VALUES
         ('ogr_synthetic_operator', 'prn_operator', 'https://accounts.google.com',
          'synthetic-subject-operator', 'fbg-chatgpt-synthetic-0001', 'family_brain',
          'https://brain-dev.example.invalid/mcp', $1, $1, $2),
         ('ogr_synthetic_participant', 'prn_participant', 'https://accounts.google.com',
          'synthetic-subject-participant', 'fbg-chatgpt-synthetic-0001', 'family_brain',
          'https://brain-dev.example.invalid/mcp', $1, $1, $2)`,
      [t0, new Date(t0.getTime() + 30 * 86_400_000)],
    );
  });

  afterAll(async () => {
    await pool.end();
  });

  async function run(argv: readonly string[], url = socketUrl) {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runOAuthCommand({
      env: { GATEWAY_OAUTH_DATABASE_URL: url },
      argv,
      stdout: { write: (line: string) => stdout.push(line) },
      stderr: { write: (line: string) => stderr.push(line) },
      createPool: () => createTestPool(connectionString),
      clock: { now: () => new Date(t0.getTime() + 3_600_000) },
    });
    return {
      code,
      out: stdout
        .join('')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
      err: stderr.join(''),
    };
  }

  const live = async () =>
    (
      await queryRows<{ id: string; revoke_reason: string | null }>(
        pool,
        'SELECT id, revoke_reason FROM oauth_grants ORDER BY id',
      )
    ).map((row) => [row.id, row.revoke_reason]);

  it('lists grant IDs, principals and dates only', async () => {
    const { code, out } = await run(['list']);
    expect(code).toBe(0);
    expect(out).toEqual([
      {
        grantId: 'ogr_synthetic_participant',
        principal: 'participant',
        clientId: 'fbg-chatgpt-synthetic-0001',
        createdAt: '2045-05-06T07:00:00.000Z',
        absoluteExpiresAt: '2045-06-05T07:00:00.000Z',
      },
      {
        grantId: 'ogr_synthetic_operator',
        principal: 'operator',
        clientId: 'fbg-chatgpt-synthetic-0001',
        createdAt: '2045-05-06T07:00:00.000Z',
        absoluteExpiresAt: '2045-06-05T07:00:00.000Z',
      },
    ]);
  });

  it("revokes one principal's grant and audits it", async () => {
    const { code, out } = await run(['revoke', '--principal', 'participant']);
    expect(code).toBe(0);
    expect(out).toEqual([{ severity: 'INFO', msg: 'oauth_revoked', count: 1 }]);
    expect(await live()).toEqual([
      ['ogr_synthetic_participant', 'operator'],
      ['ogr_synthetic_operator', null],
    ]);
    const [event] = await queryRows<{ event: Record<string, unknown> }>(
      pool,
      'SELECT event FROM audit_outbox',
    );
    expect(event?.event).toMatchObject({
      eventType: 'auth.oauth.grant_revoked',
      principalId: 'prn_participant',
      reasonCode: 'operator_revoked',
    });
  });

  it('revokes one grant by ID', async () => {
    expect(
      (await run(['revoke', '--grant', 'ogr_synthetic_operator'])).code,
    ).toBe(0);
    expect(await live()).toEqual([
      ['ogr_synthetic_participant', null],
      ['ogr_synthetic_operator', 'operator'],
    ]);
  });

  it('revokes every grant after a restore', async () => {
    const { out } = await run(['revoke', '--all', '--restore']);
    expect(out).toEqual([{ severity: 'INFO', msg: 'oauth_revoked', count: 2 }]);
    expect(await live()).toEqual([
      ['ogr_synthetic_participant', 'restore'],
      ['ogr_synthetic_operator', 'restore'],
    ]);
  });

  it.each([
    [[]],
    [['revoke']],
    [['revoke', '--all', '--grant', 'ogr_x']],
    [['revoke', '--principal']],
    [['revoke', '--principal', 'nobody']],
    [['drop']],
  ])('refuses %j without changing anything', async (argv) => {
    const { code, err } = await run(argv);
    expect(code).toBe(1);
    expect(JSON.parse(err)).toMatchObject({ severity: 'ERROR' });
    expect(await live()).toEqual([
      ['ogr_synthetic_participant', null],
      ['ogr_synthetic_operator', null],
    ]);
  });

  it('refuses a remote database', async () => {
    const { code, err } = await run(
      ['list'],
      'postgresql://gateway_migrator@db.example.invalid/family_brain_gateway',
    );
    expect(code).toBe(1);
    expect(err).not.toContain('db.example.invalid');
  });
});
