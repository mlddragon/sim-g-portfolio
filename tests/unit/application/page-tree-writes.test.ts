import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { ApprovalRequestCoordinator } from '../../../src/application/approval-service.js';
import { ElevationService } from '../../../src/application/elevation-service.js';
import { MutationService } from '../../../src/application/mutation-service.js';
import { AuthorizationEngine } from '../../../src/domain/authorization/authorization-engine.js';
import { DestructiveClassifier } from '../../../src/domain/authorization/destructive-classifier.js';
import { DomainError } from '../../../src/domain/errors.js';
import {
  brainRecordId,
  elevationChallengeId,
  operationId,
  principalId,
  providerRecordId,
  requestId,
} from '../../../src/domain/identifiers.js';
import {
  contentHash,
  FetchReferenceCodec,
  type VersionClaims,
} from '../../../src/application/fetch-references.js';
import { IntegrityKeys } from '../../../src/domain/integrity-keys.js';
import { mutationRequestId } from '../../../src/domain/mutation-correlation.js';
import type { AppendRecordRequest } from '../../../src/domain/operations.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import type { AuthenticatedPrincipal } from '../../../src/domain/principal.js';
import type { BrainRecord } from '../../../src/domain/records.js';
import { CanonicalRouter } from '../../../src/domain/routing/canonical-router.js';
import type {
  MutableKnowledgeProvider,
  ProviderMutationResult,
  RoutedAppend,
  PlannedTargetWrite,
  TargetIntegrity,
} from '../../../src/ports/knowledge-provider.js';
import { brainReadPrincipal } from '../../support/brain-read-fixtures.js';
import { FakeMutableKnowledgeProvider } from '../../support/fake-knowledge-providers.js';
import { InMemoryFingerprintStore } from '../../support/in-memory-fingerprint-store.js';
import { SyntheticApprovalStore } from '../../support/synthetic-approval-store.js';

// Brain adoption amendment 4.3 and 4.8, security review SR-5, SR-17, SR-19:
// the mutation service's side of writing page-tree pages. Fictional only.

const now = new Date('2042-10-11T12:13:14.000Z');
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const surfaces = [
  {
    provider: 'notion' as const,
    containerKey: 'notion.family_shared',
    scope: 'family_shared' as const,
  },
  {
    provider: 'drive' as const,
    containerKey: 'drive.family_shared',
    scope: 'family_shared' as const,
  },
];
const keys = IntegrityKeys.fromSecret(
  'synthetic-page-tree-secret-'.padEnd(48, 'k'),
);
const targetId = brainRecordId('brn_gateway_tree_target');
const originalBody = 'Synthetic camping checklist.';
const appended = '\n- Synthetic lantern';
const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

function target(body = originalBody): BrainRecord {
  return {
    brainRecordId: brainRecordId('brn_provider_notion_tree'),
    title: 'Synthetic camping checklist',
    excerpt: body.slice(0, 160),
    content: body,
    contentType: 'text/markdown',
    canonicalLocation: {
      provider: 'notion',
      containerRef: 'notion.family_shared',
      displayPath: 'Family Shared / Camping',
    },
    provenance: {
      provider: 'notion',
      providerRecordId: providerRecordId('notion-tree-page'),
      providerVersion: 'notion-version-1',
      creatorPrincipalId: principalId('prn_operator'),
      createdAt: new Date(now.getTime() - 60 * 60_000),
      updatedAt: new Date(now.getTime() - 30 * 60_000),
    },
    policy: {
      scope: 'family_shared',
      sensitivity: 'family_shared',
      protectedClass: 'none',
    },
  };
}

const references = FetchReferenceCodec.fromSecret(
  'synthetic-fetch-reference-secret-'.padEnd(48, 'f'),
);

function token(
  overrides: Partial<VersionClaims> & {
    readonly principalId?: ReturnType<typeof principalId>;
    readonly brainRecordId?: ReturnType<typeof brainRecordId>;
    readonly at?: Date;
  } = {},
): string {
  const {
    principalId: principal = principalId('prn_operator'),
    brainRecordId: record = targetId,
    at = now,
    ...claims
  } = overrides;
  return references.mintVersion(
    { principalId: principal, brainRecordId: record },
    {
      provider: 'notion',
      providerVersion: 'notion-version-1',
      contentHash: contentHash(originalBody),
      view: 'full',
      complete: true,
      ...claims,
    },
    at,
  );
}

function appendRequest(
  suffix: string,
  overrides: Partial<AppendRecordRequest> = {},
  authenticated: AuthenticatedPrincipal = brainReadPrincipal(),
): AppendRecordRequest {
  return {
    operationId: operationId(`op_tree_${suffix}`),
    requestId: requestId(`req_tree_${suffix}`),
    principalId: authenticated.principal.id,
    clientId: 'synthetic-client',
    brainRecordId: targetId,
    content: appended,
    ...overrides,
  };
}

function context(
  suffix: string,
  authenticated: AuthenticatedPrincipal = brainReadPrincipal(),
) {
  return {
    requestId: mutationRequestId(
      authenticated.principal.id,
      'append_to_record',
      `req_tree_${suffix}`,
    ),
    receivedAt: now,
    clientId: 'synthetic-client',
  };
}

interface Options {
  /** The record carries legacy property markers (a gateway database). */
  readonly legacy?: boolean;
  readonly appendOverride?: (
    base: MutableKnowledgeProvider,
    request: RoutedAppend,
    signal: AbortSignal,
  ) => Promise<ProviderMutationResult>;
  readonly withoutKeys?: boolean;
  /** The record's body; the default is a one-line checklist. */
  readonly body?: string;
  /** The provider plans a write-ahead intent (SR-6), like the Notion adapter. */
  readonly plan?: boolean;
}

function setup(options: Options = {}) {
  const store = new SyntheticApprovalStore();
  store.seedAlias({
    brainRecordId: targetId,
    provider: 'notion',
    providerRecordId: providerRecordId('notion-tree-page'),
    canonicalLocation: target().canonicalLocation,
    createdAt: now,
    updatedAt: now,
  });
  const fingerprints = new InMemoryFingerprintStore();
  const seen: Array<TargetIntegrity | undefined> = [];
  const calls = { append: 0, update: 0, reconcile: 0 };
  // SR-6: what the planned key proves when reconciled.
  const intent = {
    landed: true,
    keys: [] as (string | undefined)[],
  };
  const findings: unknown[] = [];
  const providers: MutableKnowledgeProvider[] = (
    ['notion', 'drive'] as const
  ).map((provider) => {
    const base = new FakeMutableKnowledgeProvider(
      provider,
      provider === 'notion' ? [target(options.body)] : [],
      {
        configuredAccess: {
          brainScopes: ['family_shared'],
          rootRefs: [`${provider}.family_shared`],
        },
        now: () => now,
      },
    );
    // Page-tree semantics, as the Notion adapter implements them.
    const tree = async (
      integrity: TargetIntegrity | undefined,
      signal: AbortSignal,
      run: () => Promise<ProviderMutationResult>,
    ): Promise<ProviderMutationResult> => {
      seen.push(integrity);
      const current = await base.fetch(
        {
          providerRecordId: providerRecordId('notion-tree-page'),
          access: {
            brainScopes: ['family_shared'],
            rootRefs: ['notion.family_shared'],
          },
        },
        signal,
      );
      if (options.legacy !== true) {
        if (integrity === undefined) {
          throw new DomainError('invalid_request', false, {
            reason: 'version_required',
          });
        }
        if (
          integrity.contentHash !== undefined &&
          integrity.contentHash !== sha256(current.content)
        ) {
          throw new DomainError('idempotency_conflict', false, {
            reason: 'stale_version',
          });
        }
      }
      const result = await run();
      if (result.outcome !== 'completed') return result;
      // Like the adapter: the receipt carries the verified body's hash.
      let integrityHash = result.record.integrityHash;
      try {
        const written = await base.fetch(
          {
            providerRecordId: providerRecordId('notion-tree-page'),
            access: {
              brainScopes: ['family_shared'],
              rootRefs: ['notion.family_shared'],
            },
          },
          signal,
        );
        integrityHash = sha256(written.content);
      } catch {
        // Trashed: the hash of the body as it was.
        integrityHash ??= sha256(current.content);
      }
      return {
        ...result,
        record: {
          ...result.record,
          integrityHash,
          ...(options.legacy === true
            ? {}
            : { integrityBasis: 'fingerprint' as const }),
        },
      };
    };
    return {
      provider: base.provider,
      search: base.search.bind(base),
      fetch: base.fetch.bind(base),
      create: base.create.bind(base),
      update: (request, signal) => {
        calls.update += 1;
        return tree(request.integrity, signal, () =>
          base.update(request, signal),
        );
      },
      append: (request, signal) => {
        calls.append += 1;
        return tree(request.integrity, signal, () =>
          options.appendOverride === undefined
            ? base.append(request, signal)
            : options.appendOverride(base, request, signal),
        );
      },
      trash: (request, signal) =>
        tree(request.integrity, signal, () => base.trash(request, signal)),
      ...(options.plan === true
        ? {
            planTargetWrite: (plan: PlannedTargetWrite) =>
              Promise.resolve({
                reconciliationKey: `intent:${String(plan.request.operationId)}`,
              }),
          }
        : {}),
      reconcile: async (request, signal) => {
        calls.reconcile += 1;
        intent.keys.push(request.reconciliationKey);
        if (
          options.plan === true &&
          request.reconciliationKey === `intent:${String(request.operationId)}`
        ) {
          if (!intent.landed) return { outcome: 'inconclusive' as const };
          const current = await base.fetch(
            {
              providerRecordId: providerRecordId('notion-tree-page'),
              access: {
                brainScopes: ['family_shared'],
                rootRefs: ['notion.family_shared'],
              },
            },
            signal,
          );
          return {
            outcome: 'completed' as const,
            record: {
              provider: 'notion' as const,
              providerRecordId: current.provenance.providerRecordId,
              ...(current.provenance.providerVersion === undefined
                ? {}
                : { providerVersion: current.provenance.providerVersion }),
              canonicalLocation: current.canonicalLocation,
              integrityHash: sha256(current.content),
              integrityBasis: 'fingerprint' as const,
            },
          };
        }
        const result = await base.reconcile(request, signal);
        if (result.outcome !== 'completed' || options.legacy === true) {
          return result;
        }
        // Like the adapter: proof by the body hash, on a fingerprint basis.
        const current = await base.fetch(
          {
            providerRecordId: providerRecordId('notion-tree-page'),
            access: {
              brainScopes: ['family_shared'],
              rootRefs: ['notion.family_shared'],
            },
          },
          signal,
        );
        return {
          outcome: 'completed',
          record: {
            ...result.record,
            integrityHash: sha256(current.content),
            integrityBasis: 'fingerprint',
          },
        };
      },
    };
  });
  const clock = { current: now, now: () => clock.current };
  let generated = 0;
  const service = new MutationService(
    new AuthorizationEngine(policy, clock),
    new DestructiveClassifier(),
    new CanonicalRouter(policy),
    store,
    providers,
    surfaces,
    clock,
    new ApprovalRequestCoordinator(
      store,
      {
        findByApprovalRequestId: () => Promise.resolve(null),
        create: () =>
          Promise.resolve({
            providerRecordId: providerRecordId(
              '40000000-0000-4000-8000-000000000061',
            ),
          }),
        update: () => Promise.resolve(),
      },
      clock,
    ),
    new ElevationService(store, clock, {
      challengeId: () => {
        generated += 1;
        return elevationChallengeId(`elv_tree_${String(generated)}`);
      },
      confirmationToken: () =>
        `synthetic-tree-token-${String(generated)}-${'a'.repeat(32)}`,
    }),
    {
      recordOperationFinding: (finding) => {
        findings.push(finding);
        return Promise.resolve(true);
      },
    },
    options.withoutKeys === true
      ? undefined
      : { fingerprints, keys, references },
  );
  return { store, fingerprints, service, seen, calls, findings, intent, clock };
}

const signal = () => new AbortController().signal;
const operator = brainReadPrincipal();

describe('page-tree writes through the mutation service', () => {
  it('adopts a page on first write and returns a full receipt', async () => {
    const harness = setup();
    const response = await harness.service.appendToRecord(
      operator,
      context('happy'),
      appendRequest('happy', { expectedVersion: token() }),
      signal(),
    );
    expect(response).toMatchObject({
      operationId: operationId('op_tree_happy'),
      state: 'completed',
      brainRecordId: targetId,
      audience: 'family_shared',
      record: {
        provider: 'notion',
        providerRecordId: 'notion-tree-page',
        canonicalLocation: {
          containerRef: 'notion.family_shared',
          displayPath: 'Family Shared / Camping',
        },
      },
    });
    expect(response.record?.providerVersion).toEqual(expect.any(String));
    expect(response.record?.integrityHash).toMatch(/^[0-9a-f]{64}$/u);
    expect(harness.seen).toEqual([{ fullRead: true }]);
    const fingerprint = await harness.fingerprints.findFingerprint(
      'notion',
      'notion-tree-page',
    );
    expect(fingerprint).toMatchObject({
      adoptedHow: 'adopted_on_write',
      adoptedByOperationId: operationId('op_tree_happy'),
      providerVersion: response.record?.providerVersion,
    });
    // SR-19: the stored hash is keyed, never the plain content hash.
    expect(fingerprint?.contentHash).toBe(
      keys.fingerprint(
        'notion',
        'notion-tree-page',
        response.record?.integrityHash ?? '',
      ),
    );
    expect(fingerprint?.contentHash).not.toBe(response.record?.integrityHash);
    expect(
      harness.store.audits.map(({ operation, audit }) => [
        operation.state,
        audit.reasonCode,
      ]),
    ).toEqual([
      ['EXECUTING', 'routine_authorized'],
      ['COMPLETED', 'provider_adopted_and_written'],
    ]);
  });

  it('refuses a page-tree write without a version token, without a finding', async () => {
    const harness = setup();
    await expect(
      harness.service.appendToRecord(
        operator,
        context('bare'),
        appendRequest('bare'),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'failed', reason: 'version_required' });
    expect(harness.findings).toEqual([]);
    expect(harness.fingerprints.rows.size).toBe(0);
  });

  it.each([
    ['forged', `${token()}x`],
    [
      'for another principal',
      token({ principalId: principalId('prn_steward') }),
    ],
    [
      'for another record',
      token({ brainRecordId: brainRecordId('brn_other_record') }),
    ],
  ])(
    'T-14: refuses a %s version token before any write',
    async (_label, bad) => {
      const harness = setup();
      await expect(
        harness.service.appendToRecord(
          operator,
          context('forged'),
          appendRequest('forged', { expectedVersion: bad }),
          signal(),
        ),
      ).resolves.toMatchObject({
        state: 'failed',
        reason: 'invalid_version_token',
      });
      expect(harness.calls.append).toBe(0);
    },
  );

  it('treats an expired token as stale: the client fetches again', async () => {
    const harness = setup();
    await expect(
      harness.service.appendToRecord(
        operator,
        context('expired'),
        appendRequest('expired', {
          expectedVersion: token({
            at: new Date(now.getTime() - 3 * 60 * 60_000),
          }),
        }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'failed', reason: 'stale_version' });
    expect(harness.calls.append).toBe(0);
  });

  it('refuses a token minted at an older provider version as stale', async () => {
    const harness = setup();
    await expect(
      harness.service.appendToRecord(
        operator,
        context('stale'),
        appendRequest('stale', {
          expectedVersion: token({ providerVersion: 'notion-version-0' }),
        }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'failed', reason: 'stale_version' });
    expect(harness.calls.append).toBe(0);
  });

  it('T-13: passes on a same-minute body change as stale_version', async () => {
    const harness = setup();
    await expect(
      harness.service.appendToRecord(
        operator,
        context('minute'),
        appendRequest('minute', {
          expectedVersion: token({ contentHash: contentHash('Earlier body.') }),
        }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'failed', reason: 'stale_version' });
    expect(harness.fingerprints.rows.size).toBe(0);
  });

  it('replays the same request once and records one fingerprint', async () => {
    const harness = setup();
    const first = await harness.service.appendToRecord(
      operator,
      context('replay'),
      appendRequest('replay', { expectedVersion: token() }),
      signal(),
    );
    const again = await harness.service.appendToRecord(
      operator,
      context('replay'),
      appendRequest('replay', { expectedVersion: token() }),
      signal(),
    );
    expect(again).toEqual(first);
    expect(harness.calls.append).toBe(1);
    expect(harness.fingerprints.rows.size).toBe(1);
  });

  it('T-15: reconciles a lost response on replay, appending exactly once', async () => {
    let lose = true;
    const harness = setup({
      appendOverride: async (base, request, sig) => {
        const result = await base.append(request, sig);
        if (lose) {
          lose = false;
          return { outcome: 'unknown' };
        }
        return result;
      },
    });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('lost'),
        appendRequest('lost', { expectedVersion: token() }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'outcome_unknown' });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('lost'),
        appendRequest('lost', { expectedVersion: token() }),
        signal(),
      ),
    ).resolves.toMatchObject({
      state: 'completed',
      brainRecordId: targetId,
      audience: 'family_shared',
    });
    expect(harness.calls).toMatchObject({ append: 1, reconcile: 1 });
    expect(
      (await harness.fingerprints.findFingerprint('notion', 'notion-tree-page'))
        ?.adoptedHow,
    ).toBe('adopted_on_write');
  });

  it('records a provider denial as failed, with no fingerprint', async () => {
    const harness = setup({
      appendOverride: () =>
        Promise.reject(
          new DomainError('provider_unavailable', true, {
            reason:
              'notion_mutation_request_failed_update_content_restricted_resource',
          }),
        ),
    });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('denied'),
        appendRequest('denied', { expectedVersion: token() }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'failed' });
    expect(harness.fingerprints.rows.size).toBe(0);
  });

  it('treats a reference for another record as outcome unknown, with no fingerprint', async () => {
    const harness = setup({
      appendOverride: async (base, request, sig) => {
        const result = await base.append(request, sig);
        return result.outcome === 'completed'
          ? {
              outcome: 'completed',
              record: {
                ...result.record,
                providerRecordId: providerRecordId('notion-other-page'),
              },
            }
          : result;
      },
    });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('mismatch'),
        appendRequest('mismatch', { expectedVersion: token() }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'outcome_unknown' });
    expect(harness.fingerprints.rows.size).toBe(0);
  });

  it('keeps how a record was adopted across later writes', async () => {
    const harness = setup();
    const first = await harness.service.appendToRecord(
      operator,
      context('first'),
      appendRequest('first', { expectedVersion: token() }),
      signal(),
    );
    const second = await harness.service.appendToRecord(
      operator,
      context('second'),
      appendRequest('second', {
        expectedVersion: token({
          providerVersion: first.record?.providerVersion ?? '',
          contentHash: contentHash(`${originalBody}${appended}`),
        }),
      }),
      signal(),
    );
    expect(second.state).toBe('completed');
    expect(
      await harness.fingerprints.findFingerprint('notion', 'notion-tree-page'),
    ).toMatchObject({
      adoptedHow: 'adopted_on_write',
      adoptedByOperationId: operationId('op_tree_first'),
      lastOperationId: operationId('op_tree_second'),
    });
  });

  it('fingerprints a legacy gateway-database record as legacy_property without a token', async () => {
    const harness = setup({ legacy: true });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('legacy'),
        appendRequest('legacy'),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'completed' });
    expect(harness.seen).toEqual([undefined]);
    expect(
      (await harness.fingerprints.findFingerprint('notion', 'notion-tree-page'))
        ?.adoptedHow,
    ).toBe('legacy_property');
  });

  it('says page-tree writes are not enabled when the gateway has no integrity key (Tester dev QA, 2026-12-13)', async () => {
    const harness = setup({ withoutKeys: true });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('nokey'),
        appendRequest('nokey', { expectedVersion: token() }),
        signal(),
      ),
    ).resolves.toMatchObject({
      state: 'failed',
      reason: 'page_tree_writes_not_enabled',
    });
    expect(harness.calls.append).toBe(0);
  });

  it('holds the read in the approval snapshot so an approved write can use it', async () => {
    const harness = setup();
    const participant = brainReadPrincipal('family_participant');
    const participantToken = token({ principalId: participant.principal.id });
    const response = await harness.service.deleteRecord(
      participant,
      {
        requestId: mutationRequestId(
          participant.principal.id,
          'delete_record',
          'req_tree_approval',
        ),
        receivedAt: now,
        clientId: 'synthetic-client',
      },
      {
        operationId: operationId('op_tree_approval'),
        requestId: requestId('req_tree_approval'),
        principalId: participant.principal.id,
        clientId: 'synthetic-client',
        brainRecordId: targetId,
        explicitIntent: true,
        expectedVersion: participantToken,
      },
      signal(),
    );
    expect(response.state).toBe('approval_required');
    const stored = await harness.store.getOperation(
      operationId('op_tree_approval'),
    );
    expect(stored?.resultMetadata).toMatchObject({
      verifiedRead: true,
      readFullRead: true,
    });
  });
});

describe('broad replacements need elevation (security review SR-2, T-6)', () => {
  it('holds a replace that removes most of a long page for the parent to confirm', async () => {
    const longBody = Array.from(
      { length: 30 },
      (_, index) => `Synthetic camping item ${String(index)}.`,
    ).join('\n');
    const harness = setup({ legacy: true, body: longBody });
    const response = await harness.service.updateRecord(
      operator,
      {
        requestId: mutationRequestId(
          operator.principal.id,
          'update_record',
          'req_tree_broad',
        ),
        receivedAt: now,
        clientId: 'synthetic-client',
      },
      {
        operationId: operationId('op_tree_broad'),
        requestId: requestId('req_tree_broad'),
        principalId: operator.principal.id,
        clientId: 'synthetic-client',
        brainRecordId: targetId,
        mutation: {
          mode: 'replace',
          replacement: { content: 'Only one line left.' },
        },
      },
      signal(),
    );
    expect(response.state).toBe('elevation_required');
    expect(harness.calls.update).toBe(0);
    const stored = await harness.store.getOperation(
      operationId('op_tree_broad'),
    );
    expect(stored?.resultMetadata).toMatchObject({
      elevationDecisionReason: expect.any(String) as unknown,
    });
  });
});

describe('write-ahead intent through the mutation service (SR-6)', () => {
  it('stores the planned key with the operation before the provider writes', async () => {
    const harness = setup({ plan: true });
    await harness.service.appendToRecord(
      operator,
      context('intent'),
      appendRequest('intent', { expectedVersion: token() }),
      signal(),
    );
    const executing = harness.store.audits.find(
      ({ operation }) => operation.state === 'EXECUTING',
    );
    expect(executing?.operation.resultMetadata).toMatchObject({
      reconciliationKey: 'intent:op_tree_intent',
    });
  });

  it('T-15: a lost answer reconciles from the stored intent on replay, appending once', async () => {
    const harness = setup({
      plan: true,
      appendOverride: async (base, request, sig) => {
        await base.append(request, sig);
        return { outcome: 'unknown' };
      },
    });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('t15'),
        appendRequest('t15', { expectedVersion: token() }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'outcome_unknown' });
    await expect(
      harness.service.appendToRecord(
        operator,
        context('t15'),
        appendRequest('t15', { expectedVersion: token() }),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'completed' });
    expect(harness.intent.keys).toEqual(['intent:op_tree_t15']);
    expect(harness.calls.append).toBe(1);
  });

  it('T-16: when the body proves neither outcome, it stays outcome_unknown and is never retried', async () => {
    const harness = setup({
      plan: true,
      appendOverride: () => Promise.resolve({ outcome: 'unknown' }),
    });
    harness.intent.landed = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(
        harness.service.appendToRecord(
          operator,
          context('t16'),
          appendRequest('t16', { expectedVersion: token() }),
          signal(),
        ),
      ).resolves.toMatchObject({ state: 'outcome_unknown' });
    }
    expect(harness.calls.append).toBe(1);
  });

  it('recovers a write stranded mid-flight from the stored intent', async () => {
    const never = new Promise<never>(() => undefined);
    const harness = setup({
      plan: true,
      appendOverride: async (base, request, sig) => {
        await base.append(request, sig);
        return never;
      },
    });
    void harness.service.appendToRecord(
      operator,
      context('stranded'),
      appendRequest('stranded', { expectedVersion: token() }),
      signal(),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(
      (await harness.store.getOperation(operationId('op_tree_stranded')))
        ?.state,
    ).toBe('EXECUTING');
    harness.store.seedPrincipal(operator.principal);
    harness.clock.current = new Date(now.getTime() + 20 * 60_000);
    const recovered = await harness.service.recoverStrandedExecution(
      operator,
      {
        requestId: requestId('req_tree_recovery'),
        receivedAt: harness.clock.current,
        clientId: 'synthetic-client',
      },
      {
        operationId: operationId('op_tree_stranded'),
        staleAfterMs: 15 * 60_000,
      },
      signal(),
    );
    expect(recovered).toMatchObject({ disposition: 'completed' });
    expect(harness.intent.keys).toEqual(['intent:op_tree_stranded']);
  });
});
