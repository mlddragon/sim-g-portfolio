import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  ApprovalRequestCoordinator,
  ApprovalService,
} from '../../../src/application/approval-service.js';
import { MutationService } from '../../../src/application/mutation-service.js';
import { AuthorizationEngine } from '../../../src/domain/authorization/authorization-engine.js';
import { DestructiveClassifier } from '../../../src/domain/authorization/destructive-classifier.js';
import type { ApprovalRequestId } from '../../../src/domain/identifiers.js';
import {
  brainRecordId,
  operationId,
  principalId,
  providerRecordId,
  requestId,
} from '../../../src/domain/identifiers.js';
import { mutationRequestId } from '../../../src/domain/mutation-correlation.js';
import type { PersistKnowledgeRequest } from '../../../src/domain/operations.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import type { AuthenticatedPrincipal } from '../../../src/domain/principal.js';
import { CanonicalRouter } from '../../../src/domain/routing/canonical-router.js';
import type { ApprovalProjectionPort } from '../../../src/ports/approval-projection.js';
import type { MutableKnowledgeProvider } from '../../../src/ports/knowledge-provider.js';
import { FakeMutableKnowledgeProvider } from '../../support/fake-knowledge-providers.js';
import { SyntheticApprovalStore } from '../../support/synthetic-approval-store.js';

const now = new Date('2042-11-21T08:00:00.000Z');
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);

// Fictional household; every value below is synthetic.
const requestTitle = 'Synthetic ride to the robotics meet';
const requestDetails =
  'Synthetic: a ride Thursday at 4pm and the permission slip signed.';
const rawClientKey = 'client-key-synthetic-robotics-ride';

type Key = 'operator' | 'steward' | 'participant' | 'rowan';

function person(key: Key): AuthenticatedPrincipal {
  const id = principalId(`prn_${key}`);
  const roles = {
    operator: 'owner_operator',
    steward: 'parent_steward',
    participant: 'family_participant',
    rowan: 'family_participant',
  } as const;
  const names = {
    operator: 'Operator Example',
    steward: 'Steward Example',
    participant: 'Participant Example',
    rowan: 'Rowan Example',
  } as const;
  return {
    principal: {
      id,
      key,
      displayName: names[key],
      role: roles[key],
      status: 'active',
    },
    identity: {
      issuer: 'https://accounts.google.com',
      externalSubject: `synthetic-${key}`,
      email: `${key}@example.invalid`,
      authenticatedAt: now,
      principalId: id,
    },
  };
}

class ProjectionSpy implements ApprovalProjectionPort {
  readonly creates: Parameters<ApprovalProjectionPort['create']>[0][] = [];
  readonly updates: Parameters<ApprovalProjectionPort['update']>[0][] = [];

  findByApprovalRequestId(): ReturnType<
    ApprovalProjectionPort['findByApprovalRequestId']
  > {
    return Promise.resolve(null);
  }

  create(
    request: Parameters<ApprovalProjectionPort['create']>[0],
  ): ReturnType<ApprovalProjectionPort['create']> {
    this.creates.push(request);
    return Promise.resolve({
      providerRecordId: providerRecordId(
        `40000000-0000-4000-8000-00000000000${String(this.creates.length)}`,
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

function harness() {
  const store = new SyntheticApprovalStore();
  for (const key of ['operator', 'steward', 'participant', 'rowan'] as const) {
    store.seedPrincipal(person(key).principal);
  }
  const projection = new ProjectionSpy();
  const clock = { now: () => now };
  const authorization = new AuthorizationEngine(policy, clock);
  let providerCreates = 0;
  const providers: MutableKnowledgeProvider[] = (
    ['notion', 'drive'] as const
  ).map((provider) => {
    const base = new FakeMutableKnowledgeProvider(provider, [], {
      configuredAccess: {
        brainScopes: ['family_shared'],
        rootRefs: Object.values(policy.routing.containers[provider]),
      },
      now: () => now,
    });
    const create = base.create.bind(base);
    base.create = (request, createSignal) => {
      providerCreates += 1;
      return create(request, createSignal);
    };
    return base;
  });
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

  function persist(
    who: AuthenticatedPrincipal,
    overrides: Partial<PersistKnowledgeRequest> = {},
    clientKey = rawClientKey,
  ) {
    const derived = mutationRequestId(
      who.principal.id,
      'persist_knowledge',
      clientKey,
    );
    return mutations.persistKnowledge(
      who,
      { requestId: derived, receivedAt: now, clientId: 'synthetic-client' },
      {
        // Derived like the API's, so the raw key appears nowhere else.
        operationId: operationId(
          `op_${who.principal.key}_${Buffer.from(clientKey).toString('hex')}`,
        ),
        requestId: requestId(clientKey),
        principalId: who.principal.id,
        clientId: 'synthetic-client',
        title: requestTitle,
        content: requestDetails,
        semanticMetadata: { recordType: 'parent_request' },
        ...overrides,
      },
      signal,
    );
  }

  function list(who: AuthenticatedPrincipal) {
    return approvals.listApprovals(
      who,
      {
        requestId: requestId(`req_list_${who.principal.key}`),
        receivedAt: now,
        clientId: 'synthetic-client',
      },
      signal,
    );
  }

  function resolve(
    who: AuthenticatedPrincipal,
    id: ApprovalRequestId,
    resolution: 'approve' | 'decline' | 'cancel' | 'done',
  ) {
    return approvals.resolveApproval(
      who,
      {
        requestId: requestId(`req_resolve_${who.principal.key}`),
        receivedAt: now,
        clientId: 'synthetic-client',
      },
      { approvalRequestId: id, resolution },
      signal,
    );
  }

  return {
    store,
    projection,
    mutations,
    persist,
    list,
    resolve,
    providerCreates: () => providerCreates,
  };
}

async function queued() {
  const h = harness();
  const response = await h.persist(person('participant'));
  if (response.approvalRequestId === undefined) {
    throw new Error('parent request was not queued');
  }
  return { ...h, response, id: response.approvalRequestId };
}

describe('parent requests through the approvals queue', () => {
  it('queues a parent request in PostgreSQL instead of a provider record', async () => {
    const { response, store, id, providerCreates } = await queued();

    expect(response).toMatchObject({
      state: 'approval_required',
      reason: 'parent_request_queued',
      approvalRequestId: id,
    });
    expect(response.record).toBeUndefined();
    expect(providerCreates()).toBe(0);
    const approval = await store.getApproval(id);
    expect(approval).toMatchObject({
      kind: 'parent_request',
      status: 'pending',
      requestedByPrincipalId: principalId('prn_participant'),
    });
    expect(approval?.parentRequest).toEqual({
      title: requestTitle,
      details: requestDetails,
    });
    const operation = await store.getOperation(response.operationId);
    expect(operation).toMatchObject({
      operation: 'persist_knowledge',
      state: 'APPROVAL_PENDING',
    });
    // The text lives on the queue item only, never the operation.
    expect(operation?.mutationPayload).toBeUndefined();
  });

  it('lets any person, parent or child, ask a parent', async () => {
    const h = harness();
    const fromSteward = await h.persist(person('steward'), {}, 'steward-key');
    expect(fromSteward.state).toBe('approval_required');
    const fromRowan = await h.persist(person('rowan'), {}, 'rowan-key');
    expect(fromRowan.state).toBe('approval_required');
  });

  it('projects only a safe line into the family-visible Inbox', async () => {
    const { projection, store } = await queued();

    expect(projection.creates).toHaveLength(1);
    const [created] = projection.creates;
    expect(created?.summary).toEqual({
      requestedByDisplayName: 'Participant',
      action: 'Participant has a request waiting for a parent',
      safeTargetDescription:
        'Details are visible to parents through the Brain gateway only.',
    });
    expect(created?.requestId).toBe(
      mutationRequestId(
        principalId('prn_participant'),
        'persist_knowledge',
        rawClientKey,
      ),
    );
    const visible = JSON.stringify({
      inbox: projection.creates,
      audits: store.audits.map(({ audit }) => audit),
      events: store.auditEvents,
    });
    expect(visible).not.toContain(requestTitle);
    expect(visible).not.toContain(requestDetails);
    expect(visible).not.toContain(rawClientKey);
  });

  it('audits the create through the outbox transition', async () => {
    const { store, response } = await queued();

    const created = store.audits.find(
      ({ operation }) => operation.operationId === response.operationId,
    );
    expect(created?.operation.state).toBe('APPROVAL_PENDING');
    expect(created?.audit).toEqual({
      eventType: 'brain.approval.created',
      reasonCode: 'parent_request_queued',
    });
  });

  it('replays the same request without a second queue item', async () => {
    const { persist, store, projection, id } = await queued();

    const replay = await persist(person('participant'));

    expect(replay.approvalRequestId).toBe(id);
    expect(store.approvals.size).toBe(1);
    expect(projection.creates).toHaveLength(1);
  });

  it('refuses an over-long request and an elevation', async () => {
    const h = harness();
    await expect(
      h.persist(person('participant'), { content: 'x'.repeat(1_001) }),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'parent_request_too_long' },
    });
    await expect(
      h.persist(
        person('participant'),
        {
          elevation: {
            challengeId: 'elc_synthetic' as never,
            confirmationToken: 'synthetic-token',
          },
        },
        'other-key',
      ),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'parent_request_elevation_unsupported' },
    });
  });

  it('shows details to Operator and Steward, status to the creator, nothing to a sibling', async () => {
    const { list, id } = await queued();

    for (const parent of [person('operator'), person('steward')]) {
      const { approvals } = await list(parent);
      expect(approvals).toEqual([
        expect.objectContaining({
          approvalRequestId: id,
          kind: 'parent_request',
          status: 'pending',
          parentRequest: {
            title: requestTitle,
            details: requestDetails,
            author: 'Participant',
          },
        }),
      ]);
    }

    const own = await list(person('participant'));
    expect(own.approvals).toHaveLength(1);
    expect(own.approvals[0]).toMatchObject({
      approvalRequestId: id,
      kind: 'parent_request',
      status: 'pending',
    });
    expect(own.approvals[0]?.parentRequest).toBeUndefined();

    expect((await list(person('rowan'))).approvals).toEqual([]);
  });

  it('lets a parent mark it done and audits it, executing nothing', async () => {
    const { resolve, list, store, projection, id, response } = await queued();

    const done = await resolve(person('steward'), id, 'done');

    expect(done).toEqual({
      approvalRequestId: id,
      operationId: response.operationId,
      approvalStatus: 'done',
      operationState: 'COMPLETED',
    });
    expect(store.auditEvents).toContainEqual(
      expect.objectContaining({
        eventType: 'brain.approval.resolved',
        principalId: principalId('prn_steward'),
        approvalRequestId: id,
        reasonCode: 'parent_request_done',
        outcome: 'COMPLETED',
      }),
    );
    expect(projection.updates).toEqual([
      expect.objectContaining({
        approvalRequestId: id,
        status: 'done',
        safeResolutionReason: 'Done: a parent took care of it.',
      }),
    ]);

    // The creator sees the outcome; parents' pending list is empty again.
    expect((await list(person('participant'))).approvals).toEqual([
      expect.objectContaining({ approvalRequestId: id, status: 'done' }),
    ]);
    expect((await list(person('operator'))).approvals).toEqual([]);

    // The same resolver's retry replays; another parent cannot re-resolve.
    await expect(resolve(person('steward'), id, 'done')).resolves.toMatchObject(
      {
        approvalStatus: 'done',
      },
    );
    await expect(resolve(person('operator'), id, 'done')).rejects.toMatchObject(
      {
        code: 'invalid_request',
        details: { reason: 'approval_not_pending' },
      },
    );
    // The text is kept until the retention purge, then only identifiers stay.
    expect((await store.getApproval(id))?.parentRequest).toBeDefined();
    await expect(
      store.purgeResolvedParentRequestText(new Date(now.getTime() + 1)),
    ).resolves.toBe(1);
    const purged = await store.getApproval(id);
    expect(purged).toMatchObject({
      id,
      status: 'done',
      resolvedByPrincipalId: principalId('prn_steward'),
    });
    expect(JSON.stringify(purged)).not.toContain(requestDetails);
    expect(store.auditEvents).toContainEqual(
      expect.objectContaining({ approvalRequestId: id }),
    );
  });

  it('never purges a pending request or one resolved inside the window', async () => {
    const { store, resolve, id } = await queued();
    await expect(
      store.purgeResolvedParentRequestText(new Date(now.getTime() + 1)),
    ).resolves.toBe(0);
    await resolve(person('steward'), id, 'done');
    await expect(store.purgeResolvedParentRequestText(now)).resolves.toBe(0);
  });

  it('limits each person to ten new requests a day, but never a replay', async () => {
    const h = harness();
    for (let index = 0; index < 10; index += 1) {
      await h.persist(person('participant'), {}, `daily-key-${String(index)}`);
    }
    await expect(
      h.persist(person('participant'), {}, 'daily-key-10'),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'parent_request_rate_limited' },
    });
    // The same request again still answers, and Rowan is not affected.
    await expect(
      h.persist(person('participant'), {}, 'daily-key-3'),
    ).resolves.toMatchObject({ state: 'approval_required' });
    await expect(
      h.persist(person('rowan'), {}, 'daily-key-10'),
    ).resolves.toMatchObject({ state: 'approval_required' });
  });

  it('replays a done request to its creator as completed', async () => {
    const { resolve, persist, id } = await queued();
    await resolve(person('operator'), id, 'done');

    await expect(persist(person('participant'))).resolves.toMatchObject({
      state: 'completed',
      reason: 'parent_request_done',
      approvalRequestId: id,
    });
  });

  it('lets a parent decline it', async () => {
    const { resolve, id } = await queued();

    await expect(
      resolve(person('operator'), id, 'decline'),
    ).resolves.toMatchObject({
      approvalStatus: 'declined',
      operationState: 'FAILED',
    });
  });

  it('lets only the creator cancel', async () => {
    const { resolve, id } = await queued();

    await expect(
      resolve(person('steward'), id, 'cancel'),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'parent_request_cancel_creator_only' },
    });
    await expect(
      resolve(person('participant'), id, 'cancel'),
    ).resolves.toMatchObject({
      approvalStatus: 'cancelled',
      operationState: 'CANCELLED',
    });
  });

  it('never lets the creator or a sibling mark it done', async () => {
    const { resolve, id } = await queued();

    await expect(
      resolve(person('participant'), id, 'done'),
    ).rejects.toMatchObject({
      code: 'unauthorized',
      details: { reason: 'parent_request_parent_only' },
    });
    // A sibling learns nothing, not even that the request exists.
    for (const resolution of ['done', 'cancel', 'decline'] as const) {
      await expect(
        resolve(person('rowan'), id, resolution),
      ).rejects.toMatchObject({
        code: 'not_found',
        details: { resource: 'approval_request' },
      });
    }
    await expect(
      resolve(person('rowan'), 'apr_missing' as ApprovalRequestId, 'cancel'),
    ).rejects.toMatchObject({
      code: 'not_found',
      details: { resource: 'approval_request' },
    });
  });

  it('refuses approve for a parent request', async () => {
    const { resolve, id } = await queued();

    await expect(
      resolve(person('steward'), id, 'approve'),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'parent_request_resolution_invalid' },
    });
  });
});

describe('Family Inbox projection pages (security review SR-13, T-31)', () => {
  it('refuses update, append and delete on a projection page for every person', async () => {
    const { store, mutations } = harness();
    const pageId = providerRecordId('40000000-0000-4000-8000-0000000000aa');
    const target = brainRecordId('brn_synthetic_inbox_projection');
    store.seedAlias({
      brainRecordId: target,
      provider: 'notion',
      providerRecordId: pageId,
      canonicalLocation: {
        provider: 'notion',
        containerRef: 'notion.family_shared',
      },
      createdAt: now,
      updatedAt: now,
    });
    store.inboxProjections.add(pageId);
    const signal = new AbortController().signal;

    for (const key of [
      'operator',
      'steward',
      'participant',
      'rowan',
    ] as const) {
      const who = person(key);
      const identity = (operation: string) => {
        const clientKey = `inbox-${operation}-${key}`;
        return {
          context: {
            requestId: mutationRequestId(
              who.principal.id,
              operation,
              clientKey,
            ),
            receivedAt: now,
            clientId: 'synthetic-client',
          },
          request: {
            operationId: operationId(`op_inbox_${operation}_${key}`),
            requestId: requestId(clientKey),
            principalId: who.principal.id,
            clientId: 'synthetic-client',
            brainRecordId: target,
          },
        };
      };
      const update = identity('update_record');
      const append = identity('append_to_record');
      const remove = identity('delete_record');
      for (const attempt of [
        mutations.updateRecord(
          who,
          update.context,
          {
            ...update.request,
            mutation: { mode: 'patch', patch: { title: 'Approved' } },
          },
          signal,
        ),
        mutations.appendToRecord(
          who,
          append.context,
          { ...append.request, content: 'Approved by a parent.' },
          signal,
        ),
        mutations.deleteRecord(
          who,
          remove.context,
          { ...remove.request, explicitIntent: true },
          signal,
        ),
      ]) {
        // A settled refusal is a failed receipt; nothing reaches Notion.
        const receipt = await attempt;
        expect(receipt.state).toBe('failed');
        expect(await store.getOperation(receipt.operationId)).toMatchObject({
          state: 'FAILED',
          errorCode: 'protected_record',
        });
        expect(store.audits.at(-1)?.audit).toMatchObject({
          reasonCode: 'family_inbox_projection_read_only',
        });
      }
    }
  });
});
