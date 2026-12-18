import { readFileSync } from 'node:fs';

import type { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  ApprovalRequestCoordinator,
  ApprovalService,
} from '../../src/application/approval-service.js';
import { MutationService } from '../../src/application/mutation-service.js';
import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresBrowserConfirmationStore } from '../../src/adapters/state/postgres/postgres-browser-confirmation-store.js';
import { PostgresOperationalStateStore } from '../../src/adapters/state/postgres/postgres-operational-state-store.js';
import { AuthorizationEngine } from '../../src/domain/authorization/authorization-engine.js';
import { DestructiveClassifier } from '../../src/domain/authorization/destructive-classifier.js';
import type { ApprovalRequestId } from '../../src/domain/identifiers.js';
import {
  operationId,
  principalId,
  providerRecordId,
  requestId,
} from '../../src/domain/identifiers.js';
import { mutationRequestId } from '../../src/domain/mutation-correlation.js';
import { loadExecutablePolicy } from '../../src/domain/policy/policy-loader.js';
import type { AuthenticatedPrincipal } from '../../src/domain/principal.js';
import { CanonicalRouter } from '../../src/domain/routing/canonical-router.js';
import type { ApprovalProjectionPort } from '../../src/ports/approval-projection.js';
import { FakeMutableKnowledgeProvider } from '../support/fake-knowledge-providers.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

const connectionString = requireTestDatabaseUrl();
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const now = new Date('2042-11-21T08:00:00.000Z');
const clock = { now: () => now };

// Fictional household; every value below is synthetic.
const requestTitle = 'Synthetic ride to the robotics meet';
const requestDetails =
  'Synthetic: a ride Thursday at 4pm and the permission slip signed.';
const rawClientKey = 'client-key-synthetic-robotics-ride';
const sibling = {
  id: 'prn_rowan_synthetic',
  key: 'rowan_synthetic',
  name: 'Rowan',
};

function person(
  id: string,
  key: string,
  displayName: string,
  role: AuthenticatedPrincipal['principal']['role'],
): AuthenticatedPrincipal {
  const principal = principalId(id);
  return {
    principal: { id: principal, key, displayName, role, status: 'active' },
    identity: {
      issuer: 'https://accounts.google.com',
      externalSubject: `synthetic-${key}`,
      email: `${key}@example.invalid`,
      authenticatedAt: now,
      principalId: principal,
    },
  };
}

const operator = person(
  'prn_operator',
  'operator',
  'Operator',
  'owner_operator',
);
const steward = person('prn_steward', 'steward', 'Steward', 'parent_steward');
const participant = person(
  'prn_participant',
  'participant',
  'Participant',
  'family_participant',
);
const rowan = person(
  sibling.id,
  sibling.key,
  sibling.name,
  'family_participant',
);

class ProjectionSpy implements ApprovalProjectionPort {
  readonly creates: Parameters<ApprovalProjectionPort['create']>[0][] = [];
  readonly updates: Parameters<ApprovalProjectionPort['update']>[0][] = [];

  findByApprovalRequestId(): Promise<null> {
    return Promise.resolve(null);
  }

  create(
    request: Parameters<ApprovalProjectionPort['create']>[0],
  ): ReturnType<ApprovalProjectionPort['create']> {
    this.creates.push(request);
    return Promise.resolve({
      providerRecordId: providerRecordId(
        '40000000-0000-4000-8000-000000000013',
      ),
    });
  }

  update(
    request: Parameters<ApprovalProjectionPort['update']>[0],
  ): Promise<void> {
    this.updates.push(request);
    return Promise.resolve();
  }
}

describe('parent requests with PostgreSQL', () => {
  const pool: Pool = createTestPool(connectionString);
  const projection = new ProjectionSpy();
  const store = new PostgresOperationalStateStore(pool);
  const authorization = new AuthorizationEngine(policy, clock);
  const providers = (['notion', 'drive'] as const).map(
    (provider) =>
      new FakeMutableKnowledgeProvider(provider, [], {
        configuredAccess: {
          brainScopes: ['family_shared'],
          rootRefs: [`${provider}.family_shared`],
        },
        now: () => now,
      }),
  );
  const mutations = new MutationService(
    authorization,
    new DestructiveClassifier(),
    new CanonicalRouter(policy),
    store,
    providers,
    [
      {
        provider: 'notion',
        containerKey: 'notion.family_shared',
        scope: 'family_shared',
      },
    ],
    clock,
    new ApprovalRequestCoordinator(store, projection, clock),
  );
  const approvals = new ApprovalService(
    authorization,
    store,
    projection,
    mutations,
    clock,
  );
  const signal = new AbortController().signal;

  function persist(who: AuthenticatedPrincipal) {
    return mutations.persistKnowledge(
      who,
      {
        requestId: mutationRequestId(
          who.principal.id,
          'persist_knowledge',
          rawClientKey,
        ),
        receivedAt: now,
        clientId: 'synthetic-client',
      },
      {
        operationId: operationId(`op_parent_request_${who.principal.key}`),
        requestId: requestId(rawClientKey),
        principalId: who.principal.id,
        clientId: 'synthetic-client',
        title: requestTitle,
        content: requestDetails,
        semanticMetadata: { recordType: 'parent_request' },
      },
      signal,
    );
  }

  function context(suffix: string) {
    return {
      requestId: requestId(`req_parent_request_${suffix}`),
      receivedAt: now,
      clientId: 'synthetic-client',
    };
  }

  async function queued(): Promise<ApprovalRequestId> {
    const response = await persist(participant);
    if (response.approvalRequestId === undefined) {
      throw new Error('parent request was not queued');
    }
    return response.approvalRequestId;
  }

  beforeAll(async () => {
    await runMigrations(pool);
    await pool.query(
      `INSERT INTO principals (id, principal_key, display_name, role, status)
       VALUES ($1, $2, $3, 'family_participant', 'active')
       ON CONFLICT (id) DO NOTHING`,
      [sibling.id, sibling.key, sibling.name],
    );
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    projection.creates.length = 0;
    projection.updates.length = 0;
  });

  afterAll(async () => {
    await pool.query('DELETE FROM principals WHERE id = $1', [sibling.id]);
    await pool.end();
  });

  it('stores a queue item, not a Brain record, and audits it without the request', async () => {
    const id = await queued();
    // A retry finds the same item.
    expect((await persist(participant)).approvalRequestId).toBe(id);

    const rows = await queryRows<{
      kind: string;
      status: string;
      state: string;
      provider: string | null;
      mutation_payload: unknown;
      parent_request: unknown;
    }>(
      pool,
      `SELECT a.kind, a.status, o.state, o.provider, o.mutation_payload,
              a.parent_request
       FROM approval_requests a JOIN operations o ON o.id = a.operation_id`,
    );
    expect(rows).toEqual([
      {
        kind: 'parent_request',
        status: 'pending',
        state: 'APPROVAL_PENDING',
        provider: null,
        mutation_payload: null,
        parent_request: { title: requestTitle, details: requestDetails },
      },
    ]);
    const events = await queryRows<{ event: Record<string, unknown> }>(
      pool,
      'SELECT event FROM audit_outbox ORDER BY id',
    );
    expect(events.map(({ event }) => event)).toContainEqual(
      expect.objectContaining({
        eventType: 'brain.approval.created',
        reasonCode: 'parent_request_queued',
        approvalRequestId: id,
        outcome: 'APPROVAL_PENDING',
      }),
    );
    const visible = JSON.stringify({ events, inbox: projection.creates });
    expect(visible).not.toContain(requestTitle);
    expect(visible).not.toContain(requestDetails);
    expect(visible).not.toContain(rawClientKey);
    expect(projection.creates[0]?.summary.action).toBe(
      'Participant has a request waiting for a parent',
    );
  });

  it('shows the request to parents, the status to its creator and nothing to a sibling', async () => {
    const id = await queued();

    for (const parent of [operator, steward]) {
      const { approvals: listed } = await approvals.listApprovals(
        parent,
        context(`list_${parent.principal.key}`),
        signal,
      );
      expect(listed).toEqual([
        expect.objectContaining({
          approvalRequestId: id,
          kind: 'parent_request',
          parentRequest: {
            title: requestTitle,
            details: requestDetails,
            author: 'Participant',
          },
        }),
      ]);
    }
    const own = await approvals.listApprovals(
      participant,
      context('own'),
      signal,
    );
    expect(own.approvals).toEqual([
      expect.objectContaining({ approvalRequestId: id, status: 'pending' }),
    ]);
    expect(own.approvals[0]?.parentRequest).toBeUndefined();
    expect(
      (await approvals.listApprovals(rowan, context('sibling'), signal))
        .approvals,
    ).toEqual([]);
    await expect(
      approvals.resolveApproval(
        rowan,
        context('sibling_cancel'),
        { approvalRequestId: id, resolution: 'cancel' },
        signal,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('marks it done atomically and keeps the outcome for its creator', async () => {
    const id = await queued();

    await expect(
      approvals.resolveApproval(
        steward,
        context('done'),
        { approvalRequestId: id, resolution: 'done' },
        signal,
      ),
    ).resolves.toMatchObject({
      approvalStatus: 'done',
      operationState: 'COMPLETED',
    });

    const [row] = await queryRows<{
      status: string;
      resolved_by_principal_id: string;
      state: string;
      provider: string | null;
    }>(
      pool,
      `SELECT a.status, a.resolved_by_principal_id, o.state, o.provider
       FROM approval_requests a JOIN operations o ON o.id = a.operation_id`,
    );
    // Done executes nothing: no provider was ever involved.
    expect(row).toEqual({
      status: 'done',
      resolved_by_principal_id: 'prn_steward',
      state: 'COMPLETED',
      provider: null,
    });
    const events = await queryRows<{ event: Record<string, unknown> }>(
      pool,
      `SELECT event FROM audit_outbox WHERE event->>'eventType' = 'brain.approval.resolved'`,
    );
    expect(events.map(({ event }) => event)).toEqual([
      expect.objectContaining({
        principalId: 'prn_steward',
        approvalRequestId: id,
        reasonCode: 'parent_request_done',
        outcome: 'COMPLETED',
      }),
    ]);
    expect(
      (await approvals.listApprovals(participant, context('after'), signal))
        .approvals,
    ).toEqual([
      expect.objectContaining({ approvalRequestId: id, status: 'done' }),
    ]);
    expect(
      (
        await approvals.listApprovals(
          operator,
          context('after_operator'),
          signal,
        )
      ).approvals,
    ).toEqual([]);
  });

  it('purges the text after the retention period and keeps identifiers and audit (T-30)', async () => {
    const id = await queued();
    await approvals.resolveApproval(
      operator,
      context('purge_done'),
      { approvalRequestId: id, resolution: 'done' },
      signal,
    );
    const auditBefore = await queryRows<{ count: string }>(
      pool,
      'SELECT count(*)::text AS count FROM audit_outbox',
    );

    // Inside the window nothing is purged; past it, the text goes.
    await expect(store.purgeResolvedParentRequestText(now)).resolves.toBe(0);
    await expect(
      store.purgeResolvedParentRequestText(new Date(now.getTime() + 1)),
    ).resolves.toBe(1);

    const [row] = await queryRows<Record<string, unknown>>(
      pool,
      `SELECT id, kind, status, requested_by_principal_id,
              resolved_by_principal_id, parent_request
       FROM approval_requests`,
    );
    expect(row).toEqual({
      id,
      kind: 'parent_request',
      status: 'done',
      requested_by_principal_id: 'prn_participant',
      resolved_by_principal_id: 'prn_operator',
      parent_request: null,
    });
    await expect(
      queryRows(pool, 'SELECT count(*)::text AS count FROM audit_outbox'),
    ).resolves.toEqual(auditBefore);
    const everything = JSON.stringify(
      await queryRows(pool, 'SELECT * FROM approval_requests'),
    );
    expect(everything).not.toContain(requestDetails);
  });

  it("counts each person's requests for the daily limit", async () => {
    await queued();
    await expect(
      store.countParentRequestsCreatedSince(
        principalId('prn_participant'),
        now,
      ),
    ).resolves.toBe(1);
    await expect(
      store.countParentRequestsCreatedSince(
        principalId('prn_participant'),
        new Date(now.getTime() + 1),
      ),
    ).resolves.toBe(0);
    await expect(
      store.countParentRequestsCreatedSince(principalId('prn_steward'), now),
    ).resolves.toBe(0);
  });

  it('recognizes a Family Inbox projection page in any ID spelling (T-31)', async () => {
    await queued();
    await expect(
      store.isFamilyInboxProjection(
        providerRecordId('40000000-0000-4000-8000-000000000013'),
      ),
    ).resolves.toBe(true);
    await expect(
      store.isFamilyInboxProjection(
        providerRecordId('40000000000040008000000000000013'),
      ),
    ).resolves.toBe(true);
    await expect(
      store.isFamilyInboxProjection(
        providerRecordId('40000000-0000-4000-8000-000000000099'),
      ),
    ).resolves.toBe(false);
  });

  it('lets the creator cancel their own', async () => {
    const id = await queued();

    await expect(
      approvals.resolveApproval(
        participant,
        context('cancel'),
        { approvalRequestId: id, resolution: 'cancel' },
        signal,
      ),
    ).resolves.toMatchObject({
      approvalStatus: 'cancelled',
      operationState: 'CANCELLED',
    });
  });

  it('never issues a browser confirmation for a parent request', async () => {
    const id = await queued();
    const confirmations = new PostgresBrowserConfirmationStore(pool);

    await expect(
      confirmations.createApprovalConfirmation({
        id: 'bcf_syntheticParentRequest',
        principalId: principalId('prn_steward'),
        approvalRequestId: id,
        now,
        lifetimeSeconds: 600,
      }),
    ).resolves.toBeNull();
  });

  it('refuses done for a held mutation in the schema itself', async () => {
    await queued();
    await pool.query(
      `UPDATE approval_requests SET kind = 'held_mutation', parent_request = NULL`,
    );

    await expect(
      pool.query(
        `UPDATE approval_requests
         SET status = 'done', resolved_at = now(),
             resolved_by_principal_id = 'prn_steward'`,
      ),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
