import { describe, expect, it } from 'vitest';

import { FetchRecordService } from '../../../src/application/fetch-record-service.js';
import { SearchBrainService } from '../../../src/application/search-brain-service.js';
import type { RegisteredKnowledgeSurface } from '../../../src/domain/authorization/authorization-engine.js';
import { principalId } from '../../../src/domain/identifiers.js';
import type { AuthenticatedPrincipal } from '../../../src/domain/principal.js';
import type {
  BrainRecordSummary,
  BrainScope,
  KnowledgeProviderName,
} from '../../../src/domain/records.js';
import type {
  ProviderAccessScope,
  ProviderSearchResponse,
} from '../../../src/ports/knowledge-provider.js';
import type { ActiveSafetyReview } from '../../../src/ports/safety-review-store.js';
import {
  brainReadAuthorization,
  brainReadContext,
  brainReadNow,
  brainReadPrincipal,
  brainReadProvider,
  brainReadRecord,
  brainReadSummary,
  SyntheticBrainReadStore,
} from '../../support/brain-read-fixtures.js';
import { SyntheticSafetyReviewReads } from '../../support/synthetic-safety-review-reads.js';

/**
 * Reads through a parent's active safety review (amendment 2026-11-21, 3.3
 * and 4.6; security review SR-8, tests T-18, T-19 and T-21). A fictional
 * household: Operator (parent) reviews Participant's (minor) "school" root for
 * January 2042, through his one bound client grant.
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
  surface(
    'notion.personal:participant/school',
    'personal',
    'personal:participant',
    'participant',
  ),
  surface('notion.personal:steward', 'personal', 'personal:steward', 'steward'),
];

function record(
  suffix: string,
  containerRef: string,
  scope: BrainScope,
  createdAt: string,
  updatedAt: string,
): BrainRecordSummary {
  const summary = brainReadSummary('notion', suffix);
  return {
    ...summary,
    canonicalLocation: { ...summary.canonicalLocation, containerRef },
    provenance: {
      ...summary.provenance,
      createdAt: new Date(createdAt),
      updatedAt: new Date(updatedAt),
    },
    policy: {
      scope,
      sensitivity: scope === 'personal' ? 'restricted' : 'family_shared',
      protectedClass: 'none',
    },
  };
}

const school = 'notion.personal:participant/school';
const inRange = record(
  'school-note',
  school,
  'personal',
  '2042-01-05T10:00:00.000Z',
  '2042-01-06T10:00:00.000Z',
);
const editedInRange = record(
  'school-edited',
  school,
  'personal',
  '2041-12-01T10:00:00.000Z',
  '2042-01-31T23:59:59.000Z',
);
const outOfRange = record(
  'school-old',
  school,
  'personal',
  '2041-11-01T10:00:00.000Z',
  '2042-02-01T00:00:00.000Z',
);
const otherRoot = record(
  'diary',
  'notion.personal:participant',
  'personal',
  '2042-01-05T10:00:00.000Z',
  '2042-01-05T10:00:00.000Z',
);
const stewardNote = record(
  'steward-note',
  'notion.personal:steward',
  'personal',
  '2042-01-05T10:00:00.000Z',
  '2042-01-05T10:00:00.000Z',
);
const familyNote = record(
  'family-note',
  'notion.family_shared',
  'family_shared',
  '2041-01-05T10:00:00.000Z',
  '2041-01-05T10:00:00.000Z',
);

const boundGrant = 'grant_synthetic_operator_chatgpt';
const review: ActiveSafetyReview = {
  id: 'srv_AAAAAAAAAAAAAAAAAAAAAA',
  parentPrincipalId: principalId('prn_operator'),
  childPrincipalId: principalId('prn_participant'),
  childKey: 'participant',
  grantId: boundGrant,
  rootRefs: [school],
  rangeStart: new Date('2042-01-01T00:00:00.000Z'),
  rangeEnd: new Date('2042-02-01T00:00:00.000Z'),
  startedAt: new Date(brainReadNow.getTime() - 60_000),
  expiresAt: new Date(brainReadNow.getTime() + 19 * 60_000),
};

function operator(grantId: string | undefined): AuthenticatedPrincipal {
  const base = brainReadPrincipal('owner_operator');
  return {
    ...base,
    identity: {
      ...base.identity,
      ...(grantId === undefined ? {} : { grantId }),
    },
  };
}

const empty = (
  provider: KnowledgeProviderName,
): Promise<ProviderSearchResponse> =>
  Promise.resolve({
    records: [],
    completeness: { provider, state: 'complete' },
  });

function searchService(
  reviews: SyntheticSafetyReviewReads,
  records: readonly BrainRecordSummary[],
) {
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
    { safetyReviews: reviews },
  );
  return { service, seen, store };
}

const search = (service: SearchBrainService, who: AuthenticatedPrincipal) =>
  service.searchBrain(
    who,
    brainReadContext('safety_review_search'),
    { query: 'Synthetic', limit: 10 },
    new AbortController().signal,
  );

const everything = [
  inRange,
  editedInRange,
  outOfRange,
  otherRoot,
  stewardNote,
  familyNote,
];

describe('search during a safety review', () => {
  it('adds only the chosen roots, and returns only records created or edited in the range (T-18)', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service, seen } = searchService(reviews, everything);

    const response = await search(service, operator(boundGrant));

    expect(seen[0]?.rootRefs).toEqual([
      'notion.family_shared',
      'notion.personal:operator',
      school,
    ]);
    expect(
      response.results
        .map((result) => [result.title, result.safetyReviewId])
        .sort(),
    ).toEqual([
      ['Synthetic family-note', undefined],
      ['Synthetic school-edited', review.id],
      ['Synthetic school-note', review.id],
    ]);
  });

  it('records every record reached through the review, with the session', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service } = searchService(reviews, everything);

    const response = await search(service, operator(boundGrant));

    const reached = response.results
      .filter((result) => result.safetyReviewId !== undefined)
      .map((result) => result.brainRecordId)
      .sort();
    expect(reviews.recorded).toHaveLength(1);
    expect(reviews.recorded[0]).toMatchObject({
      review: { id: review.id },
      requestId: 'req_synthetic_safety_review_search',
      now: brainReadNow,
    });
    expect(
      reviews.recorded[0]?.reads
        .map((read) => [read.brainRecordId, read.operation])
        .sort(),
    ).toEqual(reached.map((id) => [id, 'search_brain']));
  });

  it("gives the parent's other clients nothing more (T-19)", async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service, seen } = searchService(reviews, everything);

    const response = await search(service, operator('grant_synthetic_other'));

    expect(seen[0]?.rootRefs).toEqual([
      'notion.family_shared',
      'notion.personal:operator',
    ]);
    expect(response.results.map((result) => result.title)).toEqual([
      'Synthetic family-note',
    ]);
    expect(reviews.recorded).toEqual([]);
  });

  it('gives a sign-in without a client grant nothing more', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service } = searchService(reviews, everything);
    const response = await search(service, operator(undefined));
    expect(response.results.map((result) => result.title)).toEqual([
      'Synthetic family-note',
    ]);
    expect(reviews.lookups).toEqual([]);
  });

  it('returns nothing from the section once the review has ended (T-21)', async () => {
    const reviews = new SyntheticSafetyReviewReads(null);
    const { service } = searchService(reviews, everything);
    const response = await search(service, operator(boundGrant));
    expect(response.results.map((result) => result.title)).toEqual([
      'Synthetic family-note',
    ]);
  });

  it('returns nothing when the reads cannot be recorded', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    reviews.failRecording = true;
    const { service, store } = searchService(reviews, everything);
    await expect(search(service, operator(boundGrant))).rejects.toMatchObject({
      code: 'provider_unavailable',
    });
    expect(store.auditEvents).toEqual([
      expect.objectContaining({ eventType: 'brain.read.failed' }),
    ]);
  });
});

async function fetchService(
  reviews: SyntheticSafetyReviewReads,
  targets: readonly BrainRecordSummary[],
  content = 'Synthetic full body.',
) {
  const store = new SyntheticBrainReadStore();
  for (const target of targets) {
    await store.ensureBrainRecordAlias({
      brainRecordId: target.brainRecordId,
      provider: 'notion',
      providerRecordId: target.provenance.providerRecordId,
      canonicalLocation: target.canonicalLocation,
      createdAt: target.provenance.createdAt,
      updatedAt: target.provenance.updatedAt,
    });
  }
  const fetched: string[] = [];
  const unexpected = () => Promise.reject(new Error('unexpected search'));
  const service = new FetchRecordService(
    brainReadAuthorization,
    store,
    [
      brainReadProvider('notion', unexpected, (request) => {
        fetched.push(request.providerRecordId);
        const target = targets.find(
          (candidate) =>
            candidate.provenance.providerRecordId === request.providerRecordId,
        );
        return target === undefined
          ? Promise.reject(new Error('unknown record'))
          : Promise.resolve(brainReadRecord(target, content));
      }),
      brainReadProvider('drive', unexpected),
      brainReadProvider('github', unexpected),
    ],
    surfaces,
    { safetyReviews: reviews },
  );
  return { service, store, fetched };
}

const fetchAs = (
  service: FetchRecordService,
  who: AuthenticatedPrincipal,
  target: BrainRecordSummary,
  view?: Parameters<FetchRecordService['fetchRecord']>[2]['view'],
) =>
  service.fetchRecord(
    who,
    brainReadContext('safety_review_fetch'),
    {
      brainRecordId: target.brainRecordId,
      ...(view === undefined ? {} : { view }),
    },
    new AbortController().signal,
  );

describe('fetch during a safety review', () => {
  it('reads an in-scope record, marks it and records the read', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service } = await fetchService(reviews, [inRange]);

    const response = await fetchAs(service, operator(boundGrant), inRange);

    expect(response.record).toMatchObject({
      title: 'Synthetic school-note',
      area: 'personal:participant',
      safetyReviewId: review.id,
    });
    expect(reviews.recorded).toEqual([
      expect.objectContaining({
        review: expect.objectContaining({ id: review.id }) as unknown,
        reads: [
          { brainRecordId: inRange.brainRecordId, operation: 'fetch_record' },
        ],
      }),
    ]);
  });

  it.each([
    ['outside the date range', outOfRange],
    ['in a root the review did not choose', otherRoot],
    ["in another person's section", stewardNote],
  ])('hides a record %s as not found (T-18)', async (_label, target) => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service } = await fetchService(reviews, [target]);
    await expect(
      fetchAs(service, operator(boundGrant), target),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(reviews.recorded).toEqual([]);
  });

  it("hides the child's records from the parent's other clients (T-19)", async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service, fetched } = await fetchService(reviews, [inRange]);
    await expect(
      fetchAs(service, operator('grant_synthetic_other'), inRange),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(fetched).toEqual([]);
  });

  it('stops resolving an alias minted during the review once it ends (T-21)', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service, fetched } = await fetchService(reviews, [inRange]);
    await fetchAs(service, operator(boundGrant), inRange);

    reviews.review = null;
    await expect(
      fetchAs(service, operator(boundGrant), inRange),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(fetched).toHaveLength(1);
  });

  it('refuses a section reference minted during an earlier review (T-21)', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const { service } = await fetchService(
      reviews,
      [inRange],
      '# Week one\nSynthetic text.\n',
    );
    const outline = await fetchAs(service, operator(boundGrant), inRange, {
      kind: 'outline',
    });
    const sectionId = outline.outline?.headings[0]?.sectionId;
    expect(sectionId).toBeDefined();

    // The same scope under a later review: the old reference is not its.
    reviews.review = { ...review, id: 'srv_BBBBBBBBBBBBBBBBBBBBBB' };
    await expect(
      fetchAs(service, operator(boundGrant), inRange, {
        kind: 'section',
        sectionId: sectionId ?? '',
      }),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('lists outline child pages only when they fall in the range (T-18)', async () => {
    const reviews = new SyntheticSafetyReviewReads(review);
    const store = new SyntheticBrainReadStore();
    await store.ensureBrainRecordAlias({
      brainRecordId: inRange.brainRecordId,
      provider: 'notion',
      providerRecordId: inRange.provenance.providerRecordId,
      canonicalLocation: inRange.canonicalLocation,
      createdAt: brainReadNow,
      updatedAt: brainReadNow,
    });
    const childIn = record(
      'child-in',
      school,
      'personal',
      '2042-01-20T00:00:00.000Z',
      '2042-01-20T00:00:00.000Z',
    );
    const childOut = record(
      'child-out',
      school,
      'personal',
      '2041-06-01T00:00:00.000Z',
      '2041-06-02T00:00:00.000Z',
    );
    const notion = {
      ...brainReadProvider('notion', () => empty('notion')),
      fetchView: () =>
        Promise.resolve({
          kind: 'outline' as const,
          record: brainReadRecord(inRange, ''),
          entries: [],
          childRecords: [childIn, childOut],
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
      { safetyReviews: reviews },
    );

    const outline = await fetchAs(service, operator(boundGrant), inRange, {
      kind: 'outline',
    });

    expect(outline.childRecords).toEqual([
      { brainRecordId: childIn.brainRecordId, title: childIn.title },
    ]);
  });
});
