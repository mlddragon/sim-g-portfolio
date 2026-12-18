import { describe, expect, it } from 'vitest';

import { FetchRecordService } from '../../../src/application/fetch-record-service.js';
import { SearchBrainService } from '../../../src/application/search-brain-service.js';
import type { RegisteredKnowledgeSurface } from '../../../src/domain/authorization/authorization-engine.js';
import type {
  BrainRecordSummary,
  BrainScope,
  KnowledgeProviderName,
} from '../../../src/domain/records.js';
import type {
  ProviderAccessScope,
  ProviderSearchResponse,
} from '../../../src/ports/knowledge-provider.js';
import {
  brainReadAuthorization,
  brainReadContext,
  brainReadPrincipal,
  brainReadProvider,
  brainReadRecord,
  brainReadSummary,
  SyntheticBrainReadStore,
} from '../../support/brain-read-fixtures.js';

/**
 * Search and fetch decide access by the record's area (amendment 2026-11-21,
 * sections 3.1, 3.2 and 4.2). Each Notion root here is its own surface, as
 * `createRuntimeProviders` registers them.
 */
const surface = (
  containerKey: string,
  scope: BrainScope,
  area: string,
  ownerPrincipalKey?: string,
): RegisteredKnowledgeSurface => ({
  provider: 'notion',
  containerKey,
  scope,
  protectedClass: 'none',
  area,
  ...(ownerPrincipalKey === undefined ? {} : { ownerPrincipalKey }),
});
const surfaces = [
  surface('notion.family_shared', 'family_shared', 'family_shared'),
  surface('notion.family_shared/notes', 'family_shared', 'family_shared'),
  surface('notion.business', 'business', 'business'),
  surface(
    'notion.personal:operator',
    'personal',
    'personal:operator',
    'operator',
  ),
  surface(
    'notion.personal:participant',
    'personal',
    'personal:participant',
    'participant',
  ),
];

function record(suffix: string, containerRef: string, scope: BrainScope) {
  const summary = brainReadSummary('notion', suffix);
  return {
    ...summary,
    canonicalLocation: { ...summary.canonicalLocation, containerRef },
    policy: {
      scope,
      sensitivity:
        scope === 'family_shared'
          ? ('family_shared' as const)
          : ('restricted' as const),
      protectedClass: 'none' as const,
    },
  } satisfies BrainRecordSummary;
}
const familyNote = record(
  'family-note',
  'notion.family_shared/notes',
  'family_shared',
);
const ledger = record('ledger', 'notion.business', 'business');
const operatorNote = record(
  'operator-note',
  'notion.personal:operator',
  'personal',
);
const participantNote = record(
  'participant-note',
  'notion.personal:participant',
  'personal',
);

const empty = (
  provider: KnowledgeProviderName,
): Promise<ProviderSearchResponse> =>
  Promise.resolve({
    records: [],
    completeness: { provider, state: 'complete' },
  });

/** A provider that ignores its access bounds, so only the service can filter. */
function overreachingSearch(records: readonly BrainRecordSummary[]) {
  const seen: ProviderAccessScope[] = [];
  const store = new SyntheticBrainReadStore();
  const service = new SearchBrainService(
    brainReadAuthorization,
    store,
    [
      brainReadProvider('notion', (request) => {
        seen.push(request.access);
        return Promise.resolve({
          records,
          completeness: { provider: 'notion', state: 'complete' },
        });
      }),
      brainReadProvider('drive', () => empty('drive')),
      brainReadProvider('github', () => empty('github')),
    ],
    surfaces,
  );
  return { service, seen };
}

const search = (
  service: SearchBrainService,
  role: 'owner_operator' | 'family_participant',
) =>
  service.searchBrain(
    brainReadPrincipal(role),
    brainReadContext(`area_search_${role}`),
    { query: 'Synthetic', limit: 10 },
    new AbortController().signal,
  );

describe('search by area', () => {
  it("asks providers only for the caller's areas and their own personal section", async () => {
    const operator = overreachingSearch([]);
    await search(operator.service, 'owner_operator');
    expect(operator.seen).toEqual([
      {
        brainScopes: ['family_shared', 'business', 'personal'],
        rootRefs: [
          'notion.family_shared',
          'notion.family_shared/notes',
          'notion.business',
          'notion.personal:operator',
        ],
      },
    ]);

    const participant = overreachingSearch([]);
    await search(participant.service, 'family_participant');
    expect(participant.seen).toEqual([
      {
        brainScopes: ['family_shared', 'personal'],
        rootRefs: [
          'notion.family_shared',
          'notion.family_shared/notes',
          'notion.personal:participant',
        ],
      },
    ]);
  });

  it("returns each result with its area and drops another person's section", async () => {
    const { service } = overreachingSearch([
      familyNote,
      ledger,
      operatorNote,
      participantNote,
    ]);
    const response = await search(service, 'owner_operator');

    expect(
      response.results.map((result) => [result.title, result.area]).sort(),
    ).toEqual(
      [
        ['Synthetic family-note', 'family_shared'],
        ['Synthetic ledger', 'business'],
        ['Synthetic operator-note', 'personal:operator'],
      ].sort(),
    );
    expect(response.completeness.complete).toBe(false);
  });

  it("gives Participant Family Shared and her own section, never business or Operator's section", async () => {
    const { service } = overreachingSearch([
      familyNote,
      ledger,
      operatorNote,
      participantNote,
    ]);
    const response = await search(service, 'family_participant');

    expect(
      response.results.map((result) => [result.title, result.area]).sort(),
    ).toEqual(
      [
        ['Synthetic participant-note', 'personal:participant'],
        ['Synthetic family-note', 'family_shared'],
      ].sort(),
    );
  });

  it('drops a record a provider reports under the People container (SR-4, T-9)', async () => {
    const { service } = overreachingSearch([
      record('stray', 'notion.people', 'personal'),
    ]);
    const response = await search(service, 'owner_operator');
    expect(response.results).toEqual([]);
  });

  it("drops a record whose scope disagrees with its root's area", async () => {
    const { service } = overreachingSearch([
      record('mislabelled', 'notion.personal:operator', 'family_shared'),
    ]);
    const response = await search(service, 'owner_operator');

    expect(response.results).toEqual([]);
    expect(response.completeness.complete).toBe(false);
  });
});

describe('fetch by area', () => {
  async function fetchAs(
    role: 'owner_operator' | 'family_participant',
    target: BrainRecordSummary,
  ) {
    const store = new SyntheticBrainReadStore();
    await store.ensureBrainRecordAlias({
      brainRecordId: target.brainRecordId,
      provider: 'notion',
      providerRecordId: target.provenance.providerRecordId,
      canonicalLocation: target.canonicalLocation,
      createdAt: target.provenance.createdAt,
      updatedAt: target.provenance.updatedAt,
    });
    const seen: ProviderAccessScope[] = [];
    const unexpected = () => Promise.reject(new Error('unexpected search'));
    const service = new FetchRecordService(
      brainReadAuthorization,
      store,
      [
        brainReadProvider('notion', unexpected, (request) => {
          seen.push(request.access);
          return Promise.resolve(brainReadRecord(target));
        }),
        brainReadProvider('drive', unexpected),
        brainReadProvider('github', unexpected),
      ],
      surfaces,
    );
    const outcome = service.fetchRecord(
      brainReadPrincipal(role),
      brainReadContext(`area_fetch_${role}`),
      { brainRecordId: target.brainRecordId },
      new AbortController().signal,
    );
    return { outcome, seen, store };
  }

  it('fetches a record in a keyed root with its area', async () => {
    const { outcome, seen } = await fetchAs('family_participant', familyNote);
    await expect(outcome).resolves.toMatchObject({
      record: { title: 'Synthetic family-note', area: 'family_shared' },
    });
    expect(seen).toEqual([
      {
        brainScopes: ['family_shared'],
        rootRefs: ['notion.family_shared/notes'],
      },
    ]);
  });

  it('lets Participant fetch her own section', async () => {
    const { outcome, seen } = await fetchAs(
      'family_participant',
      participantNote,
    );
    await expect(outcome).resolves.toMatchObject({
      record: { area: 'personal:participant' },
    });
    expect(seen).toEqual([
      { brainScopes: ['personal'], rootRefs: ['notion.personal:participant'] },
    ]);
  });

  it("hides Participant's section from Operator as not found, without calling the provider", async () => {
    const { outcome, seen, store } = await fetchAs(
      'owner_operator',
      participantNote,
    );
    await expect(outcome).rejects.toMatchObject({ code: 'not_found' });
    expect(seen).toEqual([]);
    expect(store.auditEvents).toEqual([
      expect.objectContaining({
        outcome: 'DENIED',
        reasonCode: 'record_access_denied',
      }),
    ]);
  });

  it('hides a record under the People container from everyone (SR-4, T-9)', async () => {
    const stray = record('stray', 'notion.people', 'personal');
    for (const role of ['owner_operator', 'family_participant'] as const) {
      const { outcome, seen } = await fetchAs(role, stray);
      await expect(outcome).rejects.toMatchObject({ code: 'not_found' });
      expect(seen).toEqual([]);
    }
  });

  it('hides business records from Participant', async () => {
    const { outcome, seen } = await fetchAs('family_participant', ledger);
    await expect(outcome).rejects.toMatchObject({ code: 'not_found' });
    expect(seen).toEqual([]);
  });
});

describe('outline child records in a personal area (outline and section fetch)', () => {
  it("lists child pages of the owner's own personal page, checked against the area owner", async () => {
    const store = new SyntheticBrainReadStore();
    await store.ensureBrainRecordAlias({
      brainRecordId: operatorNote.brainRecordId,
      provider: 'notion',
      providerRecordId: operatorNote.provenance.providerRecordId,
      canonicalLocation: operatorNote.canonicalLocation,
      createdAt: new Date('2042-07-08T09:10:11.000Z'),
      updatedAt: new Date('2042-07-08T09:10:11.000Z'),
    });
    const child = record(
      'operator-child',
      'notion.personal:operator',
      'personal',
    );
    const notion = {
      ...brainReadProvider('notion', () => empty('notion')),
      fetchView: () =>
        Promise.resolve({
          kind: 'outline' as const,
          record: brainReadRecord(operatorNote, ''),
          entries: [],
          childRecords: [child],
        }),
    };
    const service = new FetchRecordService(
      brainReadAuthorization,
      store,
      [
        notion,
        brainReadProvider('drive', () => empty('drive')),
        brainReadProvider('github', () => empty('github')),
      ],
      surfaces,
    );

    const outline = await service.fetchRecord(
      brainReadPrincipal('owner_operator'),
      brainReadContext('personal_outline'),
      { brainRecordId: operatorNote.brainRecordId, view: { kind: 'outline' } },
      new AbortController().signal,
    );

    expect(outline.childRecords).toEqual([
      { brainRecordId: child.brainRecordId, title: child.title },
    ]);
  });
});
