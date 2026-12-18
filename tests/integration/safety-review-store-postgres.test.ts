import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresSafetyReviewStore } from '../../src/adapters/state/postgres/postgres-safety-review-store.js';
import {
  brainRecordId,
  principalId,
  requestId,
} from '../../src/domain/identifiers.js';
import type { StartSafetyReview } from '../../src/ports/safety-review-store.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

/**
 * Safety review state in PostgreSQL (amendment 2026-11-21, 3.3 and 4.6;
 * security review SR-8 to SR-10, SR-22; tests T-22 and T-36). Fictional
 * household seeded by migration 000002: Operator and Steward (parents), Participant.
 */
const connectionString = requireTestDatabaseUrl();
const now = new Date('2042-03-04T10:00:00.000Z');
const minutes = (count: number) => new Date(now.getTime() + count * 60_000);
const operator = principalId('prn_operator');
const steward = principalId('prn_steward');
const participant = principalId('prn_participant');
const hex = (character: string) => character.repeat(64);

let pool: Pool;
let store: PostgresSafetyReviewStore;
let sequence = 0;

const reviewId = () =>
  `srv_${String(++sequence).padStart(22, 'A')}`.slice(0, 26);
const signInId = () =>
  `srs_${String(++sequence).padStart(22, 'B')}`.slice(0, 26);

async function grant(id: string, principal: string, revoked = false) {
  await pool.query(
    `INSERT INTO oauth_grants (id, principal_id, google_issuer, google_subject,
       client_id, scope, resource, created_at, google_authenticated_at,
       absolute_expires_at, revoked_at, revoke_reason)
     VALUES ($1, $2, 'https://accounts.google.com', $3, $8,
       'family_brain', 'https://brain.example.invalid/mcp', $4, $4, $5, $6, $7)`,
    [
      id,
      principal,
      `synthetic-subject-${principal}`,
      minutes(-60),
      minutes(60 * 24 * 30),
      revoked ? minutes(-1) : null,
      revoked ? 'operator' : null,
      // One live grant per principal and client: each fixture is its own.
      `synthetic-client-${id}`,
    ],
  );
}

async function bind(principal: string) {
  await pool.query(
    `INSERT INTO identity_bindings (id, principal_id, issuer, external_subject, email)
     VALUES ($1, $2, 'https://accounts.google.com', $3, $4)`,
    [
      `bnd_${principal}`,
      principal,
      `synthetic-subject-${principal}`,
      `${principal}@example.invalid`,
    ],
  );
}

/** A signed-in fresh sign-in for the parent, as the browser flow leaves it. */
async function signedIn(principal: string, at = now): Promise<string> {
  const id = signInId();
  const binding = hex(String(sequence % 10));
  expect(
    await store.beginSignIn({
      id,
      browserBindingHash: binding,
      googleStateHash:
        hex('a').slice(0, 60) + String(sequence).padStart(4, '0'),
      googleNonceHash: hex('b'),
      googleCodeVerifier: 'v'.repeat(64),
      now: at,
      lifetimeSeconds: 900,
    }),
  ).toBe(true);
  expect(
    await store.recordSignIn({
      id,
      browserBindingHash: binding,
      principalId: principalId(principal),
      authTime: at,
      csrfTokenHash: hex('c'),
      now: at,
    }),
  ).toBe(true);
  return id;
}

async function start(overrides: Partial<StartSafetyReview> = {}) {
  return store.startReview({
    id: reviewId(),
    signInId: overrides.signInId ?? (await signedIn('prn_operator')),
    parentPrincipalId: operator,
    childPrincipalId: participant,
    grantId: 'ogr_synthetic_operator',
    rootRefs: ['notion.personal:participant/school'],
    rangeStart: '2042-01-01',
    rangeEnd: '2042-01-31',
    reason: 'Synthetic serious concern about a fictional situation.',
    requestId: requestId(`req_synthetic_review_${String(sequence)}`),
    clientId: 'synthetic-browser',
    now,
    cooldownMs: 30 * 60_000,
    dailyCap: 3,
    ...overrides,
  });
}

beforeAll(async () => {
  pool = createTestPool(connectionString);
  await runMigrations(pool);
  store = new PostgresSafetyReviewStore(pool);
});

beforeEach(async () => {
  await resetOperationalState(pool);
  await pool.query(
    "UPDATE principals SET minor = (id = 'prn_participant'), status = 'active'",
  );
  for (const principal of ['prn_operator', 'prn_steward', 'prn_participant']) {
    await bind(principal);
  }
  await grant('ogr_synthetic_operator', 'prn_operator');
  await grant('ogr_synthetic_operator_other', 'prn_operator');
  await grant('ogr_synthetic_steward', 'prn_steward');
});

afterAll(async () => {
  await resetOperationalState(pool);
  await pool.query("UPDATE principals SET minor = false, status = 'active'");
  await pool.end();
});

describe('starting a safety review', () => {
  it('writes the session, the other parent notice and the started audit row together', async () => {
    const outcome = await start();
    expect(outcome).toMatchObject({
      kind: 'started',
      review: {
        parentPrincipalId: operator,
        childPrincipalId: participant,
        childKey: 'participant',
        grantId: 'ogr_synthetic_operator',
        rootRefs: ['notion.personal:participant/school'],
        rangeStart: new Date('2042-01-01T00:00:00.000Z'),
        rangeEnd: new Date('2042-02-01T00:00:00.000Z'),
        startedAt: now,
        expiresAt: minutes(20),
      },
    });
    const id = outcome.kind === 'started' ? outcome.review.id : '';

    expect(
      await queryRows(
        pool,
        'SELECT recipient_principal_id FROM safety_review_notices WHERE safety_review_id = $1',
        [id],
      ),
    ).toEqual([{ recipient_principal_id: 'prn_steward' }]);
    const audits = await queryRows<{ event: Record<string, unknown> }>(
      pool,
      "SELECT event FROM audit_outbox WHERE event->>'eventType' LIKE 'safety_review.%'",
    );
    expect(audits.map(({ event }) => event)).toEqual([
      expect.objectContaining({
        eventType: 'safety_review.started',
        safetyReviewId: id,
        parentPrincipalId: 'prn_operator',
        childPrincipalId: 'prn_participant',
        grantId: 'ogr_synthetic_operator',
        rangeStart: '2042-01-01',
        rangeEnd: '2042-01-31',
      }),
    ]);
    // The reason stays in the session row only (SR-10, T-24).
    expect(JSON.stringify(audits)).not.toContain('Synthetic serious concern');
  });

  it('starts nothing when the audit row cannot be written (T-22)', async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION synthetic_refuse_review_audit() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        IF NEW.event->>'eventType' = 'safety_review.started' THEN
          RAISE EXCEPTION 'synthetic audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER synthetic_refuse_review_audit BEFORE INSERT ON audit_outbox
        FOR EACH ROW EXECUTE FUNCTION synthetic_refuse_review_audit();
    `);
    try {
      await expect(start()).rejects.toMatchObject({
        code: 'provider_unavailable',
      });
    } finally {
      await pool.query(`
        DROP TRIGGER synthetic_refuse_review_audit ON audit_outbox;
        DROP FUNCTION synthetic_refuse_review_audit();
      `);
    }
    expect(await queryRows(pool, 'SELECT id FROM safety_reviews')).toEqual([]);
    expect(
      await queryRows(pool, 'SELECT * FROM safety_review_notices'),
    ).toEqual([]);
  });

  it('starts nothing when the notice cannot be written (T-22)', async () => {
    await pool.query(`
      CREATE OR REPLACE FUNCTION synthetic_refuse_notice() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic notice failure'; END $$;
      CREATE TRIGGER synthetic_refuse_notice BEFORE INSERT ON safety_review_notices
        FOR EACH ROW EXECUTE FUNCTION synthetic_refuse_notice();
    `);
    try {
      await expect(start()).rejects.toMatchObject({
        code: 'provider_unavailable',
      });
    } finally {
      await pool.query(`
        DROP TRIGGER synthetic_refuse_notice ON safety_review_notices;
        DROP FUNCTION synthetic_refuse_notice();
      `);
    }
    expect(await queryRows(pool, 'SELECT id FROM safety_reviews')).toEqual([]);
    expect(
      await queryRows(
        pool,
        "SELECT id FROM audit_outbox WHERE event->>'eventType' LIKE 'safety_review.%'",
      ),
    ).toEqual([]);
  });

  it('refuses a review of a principal who is not a minor, the other parent included (T-36)', async () => {
    await pool.query(
      "UPDATE principals SET minor = false WHERE id = 'prn_participant'",
    );
    await expect(start()).resolves.toEqual({
      kind: 'refused',
      reason: 'not_minor',
    });
    await expect(start({ childPrincipalId: steward })).resolves.toEqual({
      kind: 'refused',
      reason: 'not_minor',
    });
  });

  it('refuses a child starting a review', async () => {
    await expect(
      start({
        parentPrincipalId: participant,
        childPrincipalId: participant,
        signInId: await signedIn('prn_participant'),
      }),
    ).resolves.toMatchObject({ kind: 'refused' });
  });

  it("refuses a grant that is another person's, or revoked", async () => {
    await expect(start({ grantId: 'ogr_synthetic_steward' })).resolves.toEqual({
      kind: 'refused',
      reason: 'grant_not_live',
    });
    await grant('ogr_synthetic_revoked', 'prn_operator', true);
    await expect(start({ grantId: 'ogr_synthetic_revoked' })).resolves.toEqual({
      kind: 'refused',
      reason: 'grant_not_live',
    });
  });

  it("refuses a used or another person's sign-in", async () => {
    const used = await signedIn('prn_operator');
    expect((await start({ signInId: used })).kind).toBe('started');
    await store.stopReview({
      parentPrincipalId: operator,
      requestId: requestId('req_synthetic_stop'),
      clientId: 'synthetic-browser',
      now: minutes(1),
    });
    await expect(start({ signInId: used, now: minutes(60) })).resolves.toEqual({
      kind: 'refused',
      reason: 'signin_expired',
    });
    await expect(
      start({ signInId: await signedIn('prn_steward') }),
    ).resolves.toEqual({ kind: 'refused', reason: 'signin_expired' });
  });

  it('refuses a second active review by one parent (T-36)', async () => {
    expect((await start()).kind).toBe('started');
    await expect(
      start({ grantId: 'ogr_synthetic_operator_other' }),
    ).resolves.toEqual({ kind: 'refused', reason: 'already_active' });
  });

  it('refuses a new review inside the cooldown, then allows it (T-36)', async () => {
    expect((await start()).kind).toBe('started');
    await store.stopReview({
      parentPrincipalId: operator,
      requestId: requestId('req_synthetic_stop'),
      clientId: 'synthetic-browser',
      now: minutes(5),
    });
    await expect(
      start({
        now: minutes(20),
        signInId: await signedIn('prn_operator', minutes(20)),
      }),
    ).resolves.toEqual({ kind: 'refused', reason: 'cooldown' });
    expect(
      (
        await start({
          now: minutes(36),
          signInId: await signedIn('prn_operator', minutes(36)),
        })
      ).kind,
    ).toBe('started');
  });

  it('caps reviews of one child by one parent per day (SR-22)', async () => {
    for (const at of [0, 60, 120]) {
      const outcome = await start({
        now: minutes(at),
        signInId: await signedIn('prn_operator', minutes(at)),
      });
      expect(outcome.kind).toBe('started');
    }
    await expect(
      start({
        now: minutes(180),
        signInId: await signedIn('prn_operator', minutes(180)),
      }),
    ).resolves.toEqual({ kind: 'refused', reason: 'daily_cap' });
  });

  it('refuses when no other active parent can be told (SR-9)', async () => {
    await pool.query(
      "UPDATE principals SET status = 'disabled' WHERE id = 'prn_steward'",
    );
    await expect(start()).resolves.toEqual({
      kind: 'refused',
      reason: 'no_other_parent',
    });
  });
});

describe('the fresh sign-in', () => {
  it('stays findable after starting a review, marked consumed, for the stop page', async () => {
    const id = await signedIn('prn_operator');
    const binding = (
      await queryRows<{ browser_binding_hash: string }>(
        pool,
        'SELECT browser_binding_hash FROM safety_review_signins WHERE id = $1',
        [id],
      )
    )[0]?.browser_binding_hash;
    await expect(store.findSignedIn(binding ?? '', now)).resolves.toMatchObject(
      { id, principalId: operator, consumed: false },
    );
    expect((await start({ signInId: id })).kind).toBe('started');
    await expect(
      store.findSignedIn(binding ?? '', minutes(1)),
    ).resolves.toMatchObject({ id, consumed: true });
    await expect(
      store.findSignedIn(binding ?? '', minutes(16)),
    ).resolves.toBeNull();
  });
});

describe('an active review', () => {
  it('is found only on its own grant, and records reads with audit rows', async () => {
    const outcome = await start();
    if (outcome.kind !== 'started') throw new Error('not started');
    const { review } = outcome;

    await expect(
      store.findActiveReview(operator, 'ogr_synthetic_operator', minutes(1)),
    ).resolves.toMatchObject({ id: review.id });
    await expect(
      store.findActiveReview(
        operator,
        'ogr_synthetic_operator_other',
        minutes(1),
      ),
    ).resolves.toBeNull();
    await expect(
      store.findActiveReview(steward, 'ogr_synthetic_steward', minutes(1)),
    ).resolves.toBeNull();

    const record = brainRecordId('brn_notion_synthetic_school');
    for (const at of [1, 2]) {
      await store.recordReviewReads({
        review,
        requestId: requestId(`req_synthetic_read_${String(at)}`),
        clientId: 'chatgpt',
        reads: [{ brainRecordId: record, operation: 'fetch_record' }],
        now: minutes(at),
      });
    }
    expect(
      await queryRows(
        pool,
        'SELECT brain_record_id, read_via, read_count FROM safety_review_reads',
      ),
    ).toEqual([
      {
        brain_record_id: 'brn_notion_synthetic_school',
        read_via: 'fetch_record',
        read_count: 2,
      },
    ]);
    expect(
      await queryRows(
        pool,
        "SELECT event->>'brainRecordId' AS id FROM audit_outbox WHERE event->>'eventType' = 'safety_review.record_read'",
      ),
    ).toEqual([
      { id: 'brn_notion_synthetic_school' },
      { id: 'brn_notion_synthetic_school' },
    ]);
  });

  it('expires at 20 minutes and refuses reads after it ends', async () => {
    const outcome = await start();
    if (outcome.kind !== 'started') throw new Error('not started');
    await expect(
      store.findActiveReview(operator, 'ogr_synthetic_operator', minutes(20)),
    ).resolves.toBeNull();
    await expect(
      store.recordReviewReads({
        review: outcome.review,
        requestId: requestId('req_synthetic_late_read'),
        reads: [
          {
            brainRecordId: brainRecordId('brn_notion_synthetic_late'),
            operation: 'search_brain',
          },
        ],
        now: minutes(21),
      }),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
  });

  it.each([
    ['expired', (): Promise<void> => Promise.resolve(), 21],
    [
      'grant_revoked',
      async (): Promise<void> => {
        await pool.query(
          "UPDATE oauth_grants SET revoked_at = $1, revoke_reason = 'operator' WHERE id = 'ogr_synthetic_operator'",
          [minutes(2)],
        );
      },
      3,
    ],
    [
      'signed_out',
      async (): Promise<void> => {
        await pool.query(
          "UPDATE identity_bindings SET enabled = false WHERE principal_id = 'prn_operator'",
        );
      },
      3,
    ],
  ] as const)('ends as %s, with its audit row', async (reason, change, at) => {
    expect((await start()).kind).toBe('started');
    await change();
    await expect(
      store.findActiveReview(operator, 'ogr_synthetic_operator', minutes(at)),
    ).resolves.toBeNull();
    await expect(
      store.endLapsedReviews(requestId('req_synthetic_sweep'), minutes(at)),
    ).resolves.toBe(1);
    expect(
      await queryRows(pool, 'SELECT ended_reason FROM safety_reviews'),
    ).toEqual([{ ended_reason: reason }]);
    expect(
      await queryRows(
        pool,
        "SELECT event->>'endedReason' AS reason FROM audit_outbox WHERE event->>'eventType' = 'safety_review.ended'",
      ),
    ).toEqual([{ reason }]);
  });

  it('stops on request, once, with its audit row', async () => {
    expect((await start()).kind).toBe('started');
    const stop = () =>
      store.stopReview({
        parentPrincipalId: operator,
        requestId: requestId('req_synthetic_stop'),
        clientId: 'synthetic-browser',
        now: minutes(4),
      });
    await expect(stop()).resolves.toMatchObject({
      parentPrincipalId: operator,
    });
    await expect(stop()).resolves.toBeNull();
    expect(
      await queryRows(
        pool,
        'SELECT ended_reason, ended_at FROM safety_reviews',
      ),
    ).toEqual([{ ended_reason: 'stopped', ended_at: minutes(4) }]);
  });
});

describe('the readout for both parents (SR-10 item 3)', () => {
  // Owner decision 2026-11-22: both parents see the stated reason, read from
  // the session row; it still never reaches audit events, logs or email.
  it('shows the session, its reason and the record IDs read to both parents, and nothing to the child', async () => {
    const outcome = await start();
    if (outcome.kind !== 'started') throw new Error('not started');
    await store.recordReviewReads({
      review: outcome.review,
      requestId: requestId('req_synthetic_read'),
      reads: [
        {
          brainRecordId: brainRecordId('brn_notion_synthetic_school'),
          operation: 'search_brain',
        },
      ],
      now: minutes(1),
    });

    for (const parent of [operator, steward]) {
      const readouts = await store.listReviewReadouts(parent, minutes(-60));
      expect(readouts).toEqual([
        expect.objectContaining({
          id: outcome.review.id,
          parentDisplayName: 'Operator',
          childDisplayName: 'Participant',
          reason: 'Synthetic serious concern about a fictional situation.',
          rangeStart: '2042-01-01',
          rangeEnd: '2042-01-31',
          recordsRead: [
            expect.objectContaining({
              brainRecordId: 'brn_notion_synthetic_school',
              readVia: 'search_brain',
              readCount: 1,
            }),
          ],
        }),
      ]);
    }
    // Still only in the session row: no audit event carries it.
    expect(
      await queryRows(
        pool,
        "SELECT id FROM audit_outbox WHERE event::text LIKE '%Synthetic serious%'",
      ),
    ).toEqual([]);
    await expect(
      store.listReviewReadouts(participant, minutes(-60)),
    ).resolves.toEqual([]);
  });

  it('lists active minors and the parent own live grants as options', async () => {
    await grant('ogr_synthetic_operator_revoked', 'prn_operator', true);
    const options = await store.listReviewOptions(operator, now);
    expect(options.minors).toEqual([
      {
        principalId: participant,
        key: 'participant',
        displayName: 'Participant',
      },
    ]);
    expect(options.grants.map((entry) => entry.grantId).sort()).toEqual([
      'ogr_synthetic_operator',
      'ogr_synthetic_operator_other',
    ]);
  });
});
