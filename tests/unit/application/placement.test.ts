import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MutationService } from '../../../src/application/mutation-service.js';
import type { RegisteredKnowledgeSurface } from '../../../src/domain/authorization/authorization-engine.js';
import { AuthorizationEngine } from '../../../src/domain/authorization/authorization-engine.js';
import { DestructiveClassifier } from '../../../src/domain/authorization/destructive-classifier.js';
import {
  brainRecordId,
  operationId,
  principalId,
  providerRecordId,
  requestId,
  type BrainRecordId,
} from '../../../src/domain/identifiers.js';
import { mutationRequestId } from '../../../src/domain/mutation-correlation.js';
import type {
  PersistKnowledgeRequest,
  SemanticMetadata,
} from '../../../src/domain/operations.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import type {
  AuthenticatedPrincipal,
  PrincipalRole,
} from '../../../src/domain/principal.js';
import type { Sensitivity } from '../../../src/domain/records.js';
import {
  CanonicalRouter,
  type PlacementTable,
} from '../../../src/domain/routing/canonical-router.js';
import type {
  MutableKnowledgeProvider,
  PlacementResolution,
  PlacingKnowledgeProvider,
  ProviderMutationResult,
  RoutedCreate,
} from '../../../src/ports/knowledge-provider.js';
import { FakeMutableKnowledgeProvider } from '../../support/fake-knowledge-providers.js';
import { SyntheticMutationStore } from '../../support/synthetic-mutation-store.js';

// Amendment 2026-11-21, sections 3.6 and 4.4, with security review SR-12
// (tests T-27 and T-28). Fictional pages and people only.

const now = new Date('2042-09-10T11:12:13.000Z');
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);

const page = {
  familyLanding: '50000000-0000-4000-8000-000000000001',
  familyMeals: '50000000-0000-4000-8000-000000000002',
  parentNotes: '50000000-0000-4000-8000-000000000003',
  legalHold: '50000000-0000-4000-8000-000000000004',
  protectedNotes: '50000000-0000-4000-8000-000000000005',
  operatorLanding: '50000000-0000-4000-8000-000000000006',
  operatorGig: '50000000-0000-4000-8000-000000000007',
  stewardHealth: '50000000-0000-4000-8000-000000000008',
  businessNotes: '50000000-0000-4000-8000-000000000009',
  governanceNotes: '50000000-0000-4000-8000-000000000010',
  unregisteredRow: '50000000-0000-4000-8000-000000000011',
  ledgerRow: '50000000-0000-4000-8000-000000000012',
  typedRow: '50000000-0000-4000-8000-000000000013',
  gone: '50000000-0000-4000-8000-000000000014',
  outside: '50000000-0000-4000-8000-000000000015',
  rowSubpage: '50000000-0000-4000-8000-000000000016',
} as const;

const surfaces: readonly RegisteredKnowledgeSurface[] = [
  {
    provider: 'notion',
    containerKey: 'notion.family_shared',
    scope: 'family_shared',
    area: 'family_shared',
  },
  {
    provider: 'notion',
    containerKey: 'notion.family_shared/tree',
    scope: 'family_shared',
    area: 'family_shared',
  },
  {
    provider: 'notion',
    containerKey: 'notion.parent_and_stewardship',
    scope: 'parent_and_stewardship',
    area: 'parent_and_stewardship',
  },
  {
    provider: 'notion',
    containerKey: 'notion.protected',
    scope: 'legal',
    protectedClass: 'protected',
    area: 'protected',
  },
  {
    provider: 'notion',
    containerKey: 'notion.protected/legal-holds',
    scope: 'legal',
    protectedClass: 'legal_hold',
    area: 'protected',
  },
  {
    provider: 'notion',
    containerKey: 'notion.business',
    scope: 'business',
    area: 'business',
  },
  {
    provider: 'notion',
    containerKey: 'notion.governance',
    scope: 'governance',
    protectedClass: 'governance',
    area: 'governance',
  },
  {
    provider: 'notion',
    containerKey: 'notion.personal:operator',
    scope: 'personal',
    area: 'personal:operator',
    ownerPrincipalKey: 'operator',
  },
  {
    provider: 'notion',
    containerKey: 'notion.personal:steward',
    scope: 'personal',
    area: 'personal:steward',
    ownerPrincipalKey: 'steward',
  },
  {
    provider: 'notion',
    containerKey: 'notion.parent_and_stewardship/typed',
    scope: 'parent_and_stewardship',
    area: 'parent_and_stewardship',
  },
  {
    provider: 'drive',
    containerKey: 'drive.family_shared',
    scope: 'family_shared',
    area: 'family_shared',
  },
];

const pageIn = (id: string, rootRef: string): PlacementResolution => ({
  kind: 'page',
  providerRecordId: providerRecordId(id),
  rootRef,
});

/** Where each fictional page sits now, by the provider's fresh walk. */
function liveTree(): Map<string, PlacementResolution> {
  return new Map<string, PlacementResolution>([
    [
      page.familyLanding,
      pageIn(page.familyLanding, 'notion.family_shared/tree'),
    ],
    [page.familyMeals, pageIn(page.familyMeals, 'notion.family_shared/tree')],
    [
      page.parentNotes,
      pageIn(page.parentNotes, 'notion.parent_and_stewardship'),
    ],
    [page.legalHold, pageIn(page.legalHold, 'notion.protected/legal-holds')],
    [page.protectedNotes, pageIn(page.protectedNotes, 'notion.protected')],
    [
      page.operatorLanding,
      pageIn(page.operatorLanding, 'notion.personal:operator'),
    ],
    [page.operatorGig, pageIn(page.operatorGig, 'notion.personal:operator')],
    [page.stewardHealth, pageIn(page.stewardHealth, 'notion.personal:steward')],
    [page.businessNotes, pageIn(page.businessNotes, 'notion.business')],
    [page.governanceNotes, pageIn(page.governanceNotes, 'notion.governance')],
    [page.unregisteredRow, { kind: 'unregistered_database_row' }],
    [
      page.ledgerRow,
      {
        kind: 'database_row',
        providerRecordId: providerRecordId(page.ledgerRow),
        rootRef: 'notion.family_shared',
      },
    ],
    [
      page.typedRow,
      {
        kind: 'database_row',
        providerRecordId: providerRecordId(page.typedRow),
        rootRef: 'notion.parent_and_stewardship/typed',
      },
    ],
    [page.gone, { kind: 'not_found' }],
    [page.outside, { kind: 'outside_roots' }],
    [page.rowSubpage, { kind: 'unsupported_parent' }],
  ]);
}

const table: PlacementTable = {
  areas: [
    {
      area: 'family_shared',
      landings: { knowledge: { kind: 'page', pageId: page.familyLanding } },
      subjects: [
        {
          match: ['meal planning'],
          target: { kind: 'page', pageId: page.familyMeals },
        },
      ],
    },
    {
      area: 'personal:operator',
      landings: { knowledge: { kind: 'page', pageId: page.operatorLanding } },
      subjects: [
        {
          match: ['gig work'],
          target: { kind: 'page', pageId: page.operatorGig },
        },
      ],
    },
  ],
};

function person(key: string, role: PrincipalRole): AuthenticatedPrincipal {
  const id = principalId(`prn_${key}`);
  return {
    principal: { id, key, displayName: key, role, status: 'active' },
    identity: {
      issuer: 'https://accounts.google.com',
      externalSubject: `synthetic-subject-${key}`,
      email: `${key}@example.invalid`,
      authenticatedAt: now,
      principalId: id,
    },
  };
}

const operator = person('operator', 'owner_operator');
const steward = person('steward', 'parent_steward');
const participant = person('participant', 'family_participant');

function metadata(
  sensitivity: Sensitivity,
  overrides: Partial<SemanticMetadata> = {},
): SemanticMetadata {
  return {
    subject: 'synthetic weekly plan',
    recordType: 'knowledge',
    durability: 'durable',
    sensitivity,
    ...overrides,
  };
}

function request(
  who: AuthenticatedPrincipal,
  semanticMetadata: SemanticMetadata,
  hint?: BrainRecordId,
  suffix = 'place',
): PersistKnowledgeRequest {
  return {
    operationId: operationId(`op_${who.principal.key}_${suffix}`),
    requestId: requestId(`req_${who.principal.key}_${suffix}`),
    principalId: who.principal.id,
    clientId: 'synthetic-client',
    title: 'Synthetic weekly plan',
    content: 'Synthetic soup on Monday.',
    semanticMetadata,
    ...(hint === undefined ? {} : { placement: { brainRecordId: hint } }),
  };
}

function context(who: AuthenticatedPrincipal, suffix = 'place') {
  return {
    requestId: mutationRequestId(
      who.principal.id,
      'persist_knowledge',
      `req_${who.principal.key}_${suffix}`,
    ),
    receivedAt: now,
    clientId: 'synthetic-client',
  };
}

const signal = () => new AbortController().signal;

/** The alias a client would have from search; its stored area is never trusted. */
function aliasFor(id: string) {
  return brainRecordId(`brn_notion_${id.replaceAll('-', '').slice(0, 32)}`);
}

function setup() {
  const store = new SyntheticMutationStore();
  const tree = liveTree();
  const creates: RoutedCreate[] = [];
  const resolved: string[] = [];
  const reconciles: Array<{ rootRefs: readonly string[] }> = [];
  const outcome = { unknown: false };
  // What the operation held when the provider write started (SR-6).
  const atWrite: Array<Record<string, unknown> | undefined> = [];
  const writable = new Set([
    'notion.family_shared',
    'notion.family_shared/tree',
  ]);
  for (const id of Object.values(page)) {
    store.seedAlias({
      brainRecordId: aliasFor(id),
      provider: 'notion',
      providerRecordId: providerRecordId(id),
      // Minted while every page sat in Family Shared (moved since, for some).
      canonicalLocation: {
        provider: 'notion',
        containerRef: 'notion.family_shared/tree',
      },
      createdAt: now,
      updatedAt: now,
    });
  }
  const notionBase = new FakeMutableKnowledgeProvider('notion', [], {
    configuredAccess: {
      brainScopes: ['family_shared'],
      rootRefs: ['notion.family_shared'],
    },
    now: () => now,
  });
  const notion: MutableKnowledgeProvider &
    PlacingKnowledgeProvider & { acceptsCreate(ref: string): boolean } = {
    provider: 'notion',
    search: notionBase.search.bind(notionBase),
    fetch: notionBase.fetch.bind(notionBase),
    update: notionBase.update.bind(notionBase),
    append: notionBase.append.bind(notionBase),
    trash: notionBase.trash.bind(notionBase),
    reconcile: (reconciliation) => {
      reconciles.push({ rootRefs: reconciliation.access.rootRefs });
      return Promise.resolve({ outcome: 'inconclusive' });
    },
    acceptsCreate: (ref) => writable.has(ref),
    planCreate: (planned) =>
      Promise.resolve(
        planned.parentRecordId === undefined
          ? undefined
          : { reconciliationKey: `synthetic-intent-${planned.parentRecordId}` },
      ),
    resolvePlacement: (id) => {
      resolved.push(id);
      return Promise.resolve(tree.get(id) ?? { kind: 'not_found' });
    },
    create: async (created): Promise<ProviderMutationResult> => {
      atWrite.push(
        (await store.getOperation(created.operationId))?.resultMetadata,
      );
      creates.push(created);
      if (outcome.unknown) return { outcome: 'unknown' };
      return {
        outcome: 'completed',
        record: {
          provider: 'notion',
          providerRecordId: providerRecordId(
            `60000000-0000-4000-8000-${String(creates.length).padStart(12, '0')}`,
          ),
          providerVersion: '2042-09-10T11:12:00.000Z',
          canonicalLocation: {
            provider: 'notion',
            containerRef: created.canonicalLocation.containerRef,
            displayPath: 'Synthetic area / Synthetic weekly plan',
          },
          integrityHash: 'a'.repeat(64),
        },
      };
    },
  };
  const drive = new FakeMutableKnowledgeProvider('drive', [], {
    configuredAccess: {
      brainScopes: ['family_shared'],
      rootRefs: ['drive.family_shared'],
    },
    now: () => now,
  });
  const service = new MutationService(
    new AuthorizationEngine(policy, { now: () => now }),
    new DestructiveClassifier(),
    new CanonicalRouter(policy, table),
    store,
    [notion, drive],
    surfaces,
    { now: () => now },
  );
  return {
    service,
    store,
    tree,
    creates,
    resolved,
    reconciles,
    outcome,
    atWrite,
  };
}

async function persist(
  harness: ReturnType<typeof setup>,
  who: AuthenticatedPrincipal,
  semanticMetadata: SemanticMetadata,
  hint?: BrainRecordId,
  suffix = 'place',
) {
  return harness.service.persistKnowledge(
    who,
    context(who, suffix),
    request(who, semanticMetadata, hint, suffix),
    signal(),
  );
}

describe('placement of new records (amendment 4.4)', () => {
  it('lands a record type in its area’s landing page, resolved freshly, and says where', async () => {
    const harness = setup();
    const response = await persist(harness, steward, metadata('family_shared'));
    expect(harness.resolved).toEqual([page.familyLanding]);
    expect(harness.creates).toHaveLength(1);
    expect(harness.creates[0]).toMatchObject({
      canonicalLocation: { containerRef: 'notion.family_shared/tree' },
      parentRecordId: page.familyLanding,
      access: {
        brainScopes: ['family_shared'],
        rootRefs: ['notion.family_shared/tree'],
      },
      policy: { scope: 'family_shared', sensitivity: 'family_shared' },
    });
    expect(response).toMatchObject({
      state: 'completed',
      audience: 'family_shared',
      placement: 'landing',
      record: {
        canonicalLocation: { containerRef: 'notion.family_shared/tree' },
      },
    });
  });

  it('follows a subject route into the caller’s own personal section', async () => {
    const harness = setup();
    const response = await persist(
      harness,
      operator,
      metadata('restricted', { subject: 'Gig work' }),
    );
    expect(harness.creates[0]).toMatchObject({
      canonicalLocation: { containerRef: 'notion.personal:operator' },
      parentRecordId: page.operatorGig,
      access: {
        brainScopes: ['personal'],
        rootRefs: ['notion.personal:operator'],
      },
      policy: { scope: 'personal', sensitivity: 'restricted' },
    });
    expect(response).toMatchObject({
      state: 'completed',
      audience: 'personal',
      placement: 'subject',
    });
  });

  it('places a record under a hinted page in an area the caller writes, matching its sensitivity', async () => {
    const harness = setup();
    const response = await persist(
      harness,
      steward,
      metadata('parent_and_stewardship'),
      aliasFor(page.parentNotes),
    );
    expect(harness.resolved).toEqual([page.parentNotes]);
    expect(harness.creates[0]).toMatchObject({
      canonicalLocation: { containerRef: 'notion.parent_and_stewardship' },
      parentRecordId: page.parentNotes,
    });
    expect(response).toMatchObject({
      state: 'completed',
      audience: 'parent_and_stewardship',
      placement: 'hint',
    });
  });

  it('lets a hint into Business stand for a restricted record', async () => {
    const harness = setup();
    await expect(
      persist(
        harness,
        steward,
        metadata('restricted'),
        aliasFor(page.businessNotes),
      ),
    ).resolves.toMatchObject({ state: 'completed', audience: 'business' });
  });

  it('puts a record hinted by a row of a writable registered database into that database', async () => {
    const harness = setup();
    await expect(
      persist(
        harness,
        steward,
        metadata('family_shared'),
        aliasFor(page.ledgerRow),
      ),
    ).resolves.toMatchObject({ state: 'completed', placement: 'hint' });
    expect(harness.creates[0]?.canonicalLocation.containerRef).toBe(
      'notion.family_shared',
    );
    expect(harness.creates[0]?.parentRecordId).toBeUndefined();
  });

  it('replays a completed placed create without resolving the hint again', async () => {
    const harness = setup();
    const hint = aliasFor(page.parentNotes);
    const first = await persist(
      harness,
      steward,
      metadata('parent_and_stewardship'),
      hint,
    );
    harness.tree.set(page.parentNotes, { kind: 'not_found' });
    const replay = await persist(
      harness,
      steward,
      metadata('parent_and_stewardship'),
      hint,
    );
    expect(replay).toEqual(first);
    expect(harness.resolved).toHaveLength(1);
    expect(harness.creates).toHaveLength(1);
  });

  it('reconciles an uncertain placed create at its stored location, never resolving it again', async () => {
    const harness = setup();
    harness.outcome.unknown = true;
    const hint = aliasFor(page.familyMeals);
    await expect(
      persist(harness, steward, metadata('family_shared'), hint),
    ).resolves.toMatchObject({ state: 'outcome_unknown' });
    // The page moves away; the replay must still check where it was written.
    harness.tree.set(
      page.familyMeals,
      pageIn(page.familyMeals, 'notion.personal:steward'),
    );
    await expect(
      persist(harness, steward, metadata('family_shared'), hint),
    ).resolves.toMatchObject({ state: 'outcome_unknown' });
    expect(harness.resolved).toEqual([page.familyMeals]);
    expect(harness.creates).toHaveLength(1);
    expect(harness.reconciles).toEqual([
      { rootRefs: ['notion.family_shared/tree'] },
    ]);
    expect(
      await harness.store.getOperation(operationId('op_steward_place')),
    ).toMatchObject({
      resultMetadata: {
        canonicalContainerRef: 'notion.family_shared/tree',
        placementSource: 'hint',
        placementArea: 'family_shared',
        placementParentRef: page.familyMeals,
      },
    });
  });

  it('SR-6: stores the write-ahead intent of a page-tree create before writing, and keeps it when the answer is lost', async () => {
    const harness = setup();
    harness.outcome.unknown = true;
    await expect(
      persist(
        harness,
        steward,
        metadata('family_shared'),
        aliasFor(page.familyMeals),
      ),
    ).resolves.toMatchObject({ state: 'outcome_unknown' });
    const intent = `synthetic-intent-${page.familyMeals}`;
    expect(harness.atWrite).toEqual([
      expect.objectContaining({ reconciliationKey: intent }),
    ]);
    expect(
      await harness.store.getOperation(operationId('op_steward_place')),
    ).toMatchObject({ resultMetadata: { reconciliationKey: intent } });
  });

  it('plans no intent for a create into a marker-carrying database', async () => {
    const harness = setup();
    await persist(
      harness,
      steward,
      metadata('family_shared'),
      aliasFor(page.ledgerRow),
    );
    expect(harness.atWrite[0]?.['reconciliationKey']).toBeUndefined();
  });

  it('binds the hint into the request fingerprint', async () => {
    const harness = setup();
    await persist(
      harness,
      steward,
      metadata('parent_and_stewardship'),
      aliasFor(page.parentNotes),
    );
    await expect(
      persist(harness, steward, metadata('parent_and_stewardship')),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });
});

describe('placement hint refusals (security review SR-12)', () => {
  async function refused(
    who: AuthenticatedPrincipal,
    sensitivity: Sensitivity,
    target: string,
    harness = setup(),
  ) {
    const response = await persist(
      harness,
      who,
      metadata(sensitivity),
      aliasFor(target),
    );
    expect(harness.creates).toEqual([]);
    return response;
  }

  it('T-28: refuses a hint into a legal-hold root', async () => {
    await expect(
      refused(operator, 'protected', page.legalHold),
    ).resolves.toEqual({
      operationId: operationId('op_operator_place'),
      state: 'failed',
      reason: 'placement_legal_hold_root',
    });
  });

  it('refuses a hint into any other protected root', async () => {
    await expect(
      refused(operator, 'protected', page.protectedNotes),
    ).resolves.toMatchObject({
      state: 'failed',
      reason: 'placement_protected_area',
    });
  });

  it('T-28: refuses a hint into another person’s personal area exactly as a hint that does not exist, the owner-operator included', async () => {
    const intoSteward = setup();
    const missing = setup();
    const personal = await refused(
      operator,
      'restricted',
      page.stewardHealth,
      intoSteward,
    );
    const absent = await refused(operator, 'restricted', page.outside, missing);
    expect(personal).toEqual(absent);
    expect(personal).toEqual({
      operationId: operationId('op_operator_place'),
      state: 'failed',
      reason: 'placement_hint_not_found',
    });
    // Nothing stored or audited for the caller tells the two apart.
    // Only the request fingerprint differs, because the hints differ.
    const stored = async (harness: ReturnType<typeof setup>) => {
      const operation = await harness.store.getOperation(
        operationId('op_operator_place'),
      );
      if (operation === null) throw new Error('synthetic_missing_operation');
      const { requestFingerprint: _fingerprint, ...rest } = operation;
      return rest;
    };
    expect(await stored(intoSteward)).toEqual(await stored(missing));
    expect(intoSteward.store.audits.map(({ audit }) => audit)).toEqual(
      missing.store.audits.map(({ audit }) => audit),
    );
    expect(intoSteward.store.auditEvents).toEqual(missing.store.auditEvents);
    expect(intoSteward.resolved).toHaveLength(1);
    expect(missing.resolved).toHaveLength(1);
  });

  it('T-28: refuses a hint at a row of an unregistered database', async () => {
    await expect(
      refused(steward, 'family_shared', page.unregisteredRow),
    ).resolves.toMatchObject({
      state: 'failed',
      reason: 'placement_unregistered_database_row',
    });
  });

  it('refuses a row of a registered database that does not take new records, and pages under rows', async () => {
    await expect(
      refused(steward, 'parent_and_stewardship', page.typedRow),
    ).resolves.toMatchObject({ reason: 'placement_database_not_writable' });
    await expect(
      refused(steward, 'family_shared', page.rowSubpage),
    ).resolves.toMatchObject({ reason: 'placement_unsupported_parent' });
  });

  it('T-28: refuses an area wider than the stated sensitivity', async () => {
    await expect(
      refused(steward, 'parent_and_stewardship', page.familyMeals),
    ).resolves.toMatchObject({
      state: 'failed',
      reason: 'placement_area_wider_than_sensitivity',
    });
    await expect(
      refused(operator, 'restricted', page.familyMeals),
    ).resolves.toMatchObject({
      reason: 'placement_area_wider_than_sensitivity',
    });
  });

  it('refuses an area narrower than the stated sensitivity, so the client restates it', async () => {
    await expect(
      refused(operator, 'family_shared', page.operatorLanding),
    ).resolves.toMatchObject({
      state: 'failed',
      reason: 'placement_sensitivity_mismatch',
    });
  });

  it('requires ordinary write authorization on the resolved area', async () => {
    await expect(
      refused(participant, 'parent_and_stewardship', page.parentNotes),
    ).resolves.toMatchObject({ reason: 'placement_area_not_writable' });
    // A control-plane area would need elevation: never a placement target.
    await expect(
      refused(operator, 'restricted', page.governanceNotes),
    ).resolves.toMatchObject({ reason: 'placement_area_not_writable' });
  });

  it('T-27: resolves a hint by fresh ancestry and refuses a page moved into an area the caller cannot write', async () => {
    const harness = setup();
    // The alias still says Family Shared; the page now sits in Parent & Stewardship.
    harness.tree.set(
      page.familyMeals,
      pageIn(page.familyMeals, 'notion.parent_and_stewardship'),
    );
    await expect(
      refused(participant, 'parent_and_stewardship', page.familyMeals, harness),
    ).resolves.toMatchObject({ reason: 'placement_area_not_writable' });
    harness.tree.set(
      page.familyMeals,
      pageIn(page.familyMeals, 'notion.personal:steward'),
    );
    await expect(
      persist(
        harness,
        operator,
        metadata('restricted'),
        aliasFor(page.familyMeals),
        'moved',
      ),
    ).resolves.toMatchObject({ reason: 'placement_hint_not_found' });
    expect(harness.creates).toEqual([]);
  });

  it('T-27: places by where a moved page is now when that area is writable', async () => {
    const harness = setup();
    harness.tree.set(
      page.familyMeals,
      pageIn(page.familyMeals, 'notion.parent_and_stewardship'),
    );
    await expect(
      persist(
        harness,
        steward,
        metadata('parent_and_stewardship'),
        aliasFor(page.familyMeals),
      ),
    ).resolves.toMatchObject({
      state: 'completed',
      audience: 'parent_and_stewardship',
    });
    expect(harness.creates[0]?.canonicalLocation.containerRef).toBe(
      'notion.parent_and_stewardship',
    );
  });

  it('answers an unknown, trashed or unregistered hint as not found', async () => {
    for (const target of [page.gone, page.outside]) {
      await expect(
        refused(steward, 'family_shared', target),
      ).resolves.toMatchObject({
        reason: 'placement_hint_not_found',
      });
    }
    const harness = setup();
    await expect(
      persist(
        harness,
        steward,
        metadata('family_shared'),
        brainRecordId('brn_notion_unknown'),
      ),
    ).resolves.toMatchObject({ reason: 'placement_hint_not_found' });
    expect(harness.resolved).toEqual([]);
  });

  it('refuses a hint that names a Drive file', async () => {
    const harness = setup();
    harness.store.seedAlias({
      brainRecordId: brainRecordId('brn_drive_synthetic'),
      provider: 'drive',
      providerRecordId: providerRecordId('synthetic-drive-file'),
      canonicalLocation: {
        provider: 'drive',
        containerRef: 'drive.family_shared',
      },
      createdAt: now,
      updatedAt: now,
    });
    await expect(
      persist(
        harness,
        steward,
        metadata('family_shared'),
        brainRecordId('brn_drive_synthetic'),
      ),
    ).resolves.toMatchObject({ reason: 'placement_provider_unsupported' });
    expect(harness.creates).toEqual([]);
  });

  it('fails closed when a configured landing page has left its area', async () => {
    const harness = setup();
    harness.tree.set(
      page.familyLanding,
      pageIn(page.familyLanding, 'notion.personal:steward'),
    );
    await expect(
      persist(harness, steward, metadata('family_shared')),
    ).resolves.toMatchObject({
      state: 'failed',
      reason: 'placement_landing_invalid',
    });
    expect(harness.creates).toEqual([]);
  });
});
