import { describe, expect, it } from 'vitest';

import {
  FetchRecordService,
  type FetchRecordServiceOptions,
} from '../../../src/application/fetch-record-service.js';
import {
  FetchReferenceCodec,
  contentHash,
  type ContinuationClaims,
  type ReferenceBinding,
} from '../../../src/application/fetch-references.js';
import {
  brainRecordId,
  providerRecordId,
} from '../../../src/domain/identifiers.js';
import type { FetchRecordView } from '../../../src/domain/operations.js';
import type {
  BrainRecord,
  BrainRecordSummary,
  KnowledgeProviderName,
} from '../../../src/domain/records.js';
import type {
  FetchableKnowledgeProvider,
  ProviderViewFetchRequest,
  ProviderViewResult,
  ViewableKnowledgeProvider,
} from '../../../src/ports/knowledge-provider.js';
import {
  SyntheticBrainReadStore,
  brainReadAuthorization,
  brainReadContext,
  brainReadNow,
  brainReadPrincipal,
  brainReadProvider,
  brainReadRecord,
  brainReadRoots,
  brainReadSummary,
  brainReadSurfaces,
} from '../../support/brain-read-fixtures.js';

const markdown = [
  'Fictional preface.',
  '# Garden',
  'Fictional tomatoes.',
  '## Watering',
  'Twice a week.',
  '# Kitchen',
  'Fictional recipes.',
].join('\n');

type Role = 'owner_operator' | 'family_participant';

const codec = FetchReferenceCodec.fromSecret(
  'synthetic-reference-key-0123456789-abcdefghijklmnop',
);

interface Harness {
  readonly store: SyntheticBrainReadStore;
  readonly summary: BrainRecordSummary;
  readonly fetchCalls: number[];
  readonly nativeCalls: ProviderViewFetchRequest[];
  readonly service: FetchRecordService;
  binding(role?: Role): ReferenceBinding;
  /** A section reference this server minted, as an outline would. */
  section(
    headingRef: string,
    level: 0 | 1 | 2 | 3,
    providerVersion: string,
    role?: Role,
  ): string;
  continuation(claims: ContinuationClaims, role?: Role): string;
  fetch(
    view?: FetchRecordView,
    role?: Role,
  ): ReturnType<FetchRecordService['fetchRecord']>;
  setRecord(record: BrainRecord): void;
}

async function harness(
  provider: KnowledgeProviderName,
  content: string,
  options: Partial<FetchRecordServiceOptions> = {},
  native?: (
    request: ProviderViewFetchRequest,
    current: BrainRecord,
  ) => Promise<ProviderViewResult>,
): Promise<Harness> {
  const store = new SyntheticBrainReadStore();
  const summary = brainReadSummary(provider, 'views');
  let current = brainReadRecord(summary, content);
  const fetchCalls: number[] = [];
  const nativeCalls: ProviderViewFetchRequest[] = [];
  await store.ensureBrainRecordAlias({
    brainRecordId: summary.brainRecordId,
    provider,
    providerRecordId: summary.provenance.providerRecordId,
    canonicalLocation: summary.canonicalLocation,
    createdAt: brainReadNow,
    updatedAt: brainReadNow,
  });
  const providers = (['notion', 'drive', 'github'] as const).map(
    (name): FetchableKnowledgeProvider => {
      const base = brainReadProvider(
        name,
        () => Promise.reject(new Error('unexpected synthetic search')),
        () => {
          if (name !== provider) {
            return Promise.reject(new Error('wrong synthetic provider'));
          }
          fetchCalls.push(1);
          return Promise.resolve(current);
        },
      );
      if (name !== provider || native === undefined) return base;
      const viewable: FetchableKnowledgeProvider & ViewableKnowledgeProvider = {
        ...base,
        fetchView: (request) => {
          nativeCalls.push(request);
          return native(request, current);
        },
      };
      return viewable;
    },
  );
  const service = new FetchRecordService(
    brainReadAuthorization,
    store,
    providers,
    brainReadSurfaces,
    { references: codec, ...options },
  );
  const binding = (role: Role = 'owner_operator'): ReferenceBinding => ({
    principalId: brainReadPrincipal(role).principal.id,
    brainRecordId: summary.brainRecordId,
  });
  return {
    store,
    summary,
    fetchCalls,
    nativeCalls,
    service,
    binding,
    section: (headingRef, level, providerVersion, role) =>
      codec.mintSection(
        binding(role),
        { headingRef, level, providerVersion },
        brainReadNow,
      ),
    continuation: (claims, role) =>
      codec.mintContinuation(binding(role), claims, brainReadNow),
    fetch: (view, role = 'owner_operator') =>
      service.fetchRecord(
        brainReadPrincipal(role),
        brainReadContext('views'),
        {
          brainRecordId: summary.brainRecordId,
          ...(view === undefined ? {} : { view }),
        },
        new AbortController().signal,
      ),
    setRecord: (record) => {
      current = record;
    },
  };
}

describe('fetch_record full view', () => {
  it('keeps the full record by default and adds an opaque version token', async () => {
    const h = await harness('drive', markdown);

    const result = await h.fetch();

    expect(result.view).toBe('full');
    expect(result.truncated).toBe(false);
    expect(result.continuation).toBeUndefined();
    expect(result.record.content).toBe(markdown);
    // SR-5: the token binds the body read and whether it was read whole.
    expect(
      codec.openVersion(result.version ?? '', h.binding(), brainReadNow),
    ).toEqual({
      outcome: 'valid',
      claims: {
        provider: 'drive',
        providerVersion: 'drive-version-views',
        contentHash: contentHash(markdown),
        view: 'full',
        complete: true,
        expiresAt: expect.any(Date) as unknown,
      },
    });
  });

  it('caps the full body and continues from where it stopped', async () => {
    const h = await harness('drive', markdown, { fullViewMaxChars: 40 });

    const first = await h.fetch();
    expect(first.truncated).toBe(true);
    expect(first.record.content).toBe('Fictional preface.\n# Garden');
    expect(first.continuation).toMatch(/^cnt_/u);
    expect(
      codec.openVersion(first.version ?? '', h.binding(), brainReadNow),
    ).toMatchObject({
      outcome: 'valid',
      claims: {
        view: 'full',
        complete: false,
        contentHash: contentHash(markdown),
      },
    });

    const second = await h.fetch({
      kind: 'continue',
      cursor: first.continuation ?? '',
    });
    expect(second.view).toBe('full');
    expect(second.record.content).toBe('Fictional tomatoes.\n## Watering');
    expect(second.truncated).toBe(true);
  });

  it('refuses a continuation once the record has changed', async () => {
    const h = await harness('drive', markdown, { fullViewMaxChars: 40 });
    const first = await h.fetch();
    h.setRecord(
      brainReadRecord(
        {
          ...h.summary,
          provenance: { ...h.summary.provenance, providerVersion: 'newer' },
        },
        markdown,
      ),
    );

    await expect(
      h.fetch({ kind: 'continue', cursor: first.continuation ?? '' }),
    ).rejects.toMatchObject({
      code: 'stale_version',
      details: { reason: 'record_changed' },
    });
    expect(h.store.auditEvents.at(-1)).toMatchObject({
      eventType: 'brain.read.failed',
      reasonCode: 'read_stale_version',
    });
  });
});

describe('fetch_record outline and section views over markdown', () => {
  it('outlines a Drive markdown file and returns one section by its reference', async () => {
    const h = await harness('drive', markdown);

    const outline = await h.fetch({ kind: 'outline' });

    expect(outline.view).toBe('outline');
    expect(outline.record.content).toBe('');
    expect(outline.truncated).toBe(false);
    expect(outline.childRecords).toEqual([]);
    const headings = outline.outline?.headings ?? [];
    expect(
      headings.map(({ text, level, approxChars, hasNestedContent }) => ({
        text,
        level,
        approxChars,
        hasNestedContent,
      })),
    ).toEqual([
      { text: '', level: 0, approxChars: 18, hasNestedContent: false },
      { text: 'Garden', level: 1, approxChars: 54, hasNestedContent: false },
      { text: 'Watering', level: 2, approxChars: 25, hasNestedContent: false },
      { text: 'Kitchen', level: 1, approxChars: 28, hasNestedContent: false },
    ]);
    for (const heading of headings) {
      expect(heading.sectionId).toMatch(/^sec_/u);
    }

    const watering = await h.fetch({
      kind: 'section',
      sectionId: headings[2]?.sectionId ?? '',
    });
    expect(watering.view).toBe('section');
    expect(watering.record.content).toBe('## Watering\nTwice a week.');
    expect(watering.section).toMatchObject({ text: 'Watering', level: 2 });
    expect(
      codec.openVersion(watering.version ?? '', h.binding(), brainReadNow),
    ).toMatchObject({
      outcome: 'valid',
      claims: {
        providerVersion: 'drive-version-views',
        view: 'section',
        complete: false,
        contentHash: contentHash('## Watering\nTwice a week.'),
      },
    });
  });

  it('gives GitHub markdown the same views', async () => {
    const h = await harness('github', markdown);
    const outline = await h.fetch({ kind: 'outline' });
    expect(outline.outline?.headings.map((heading) => heading.text)).toEqual([
      '',
      'Garden',
      'Watering',
      'Kitchen',
    ]);
  });

  it('returns stale_version with an outline hint when the file changed after the outline', async () => {
    const h = await harness('drive', markdown);
    const sectionId = h.section('h2', 2, 'an-older-version');

    await expect(h.fetch({ kind: 'section', sectionId })).rejects.toMatchObject(
      {
        code: 'stale_version',
        retryable: false,
        details: { reason: 'record_changed', refetch: 'outline' },
      },
    );
  });

  it('refuses a malformed section reference or continuation as an invalid request', async () => {
    const h = await harness('drive', markdown);
    await expect(
      h.fetch({ kind: 'section', sectionId: 'sec_not-a-reference' }),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'invalid_section_reference' },
    });
    await expect(
      h.fetch({ kind: 'continue', cursor: 'cnt_bad' }),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'invalid_continuation' },
    });
    expect(h.fetchCalls).toEqual([]);
  });

  it('reports an unknown heading at the current version as not found', async () => {
    const h = await harness('drive', markdown);
    await expect(
      h.fetch({
        kind: 'section',
        sectionId: h.section('h9', 1, 'drive-version-views'),
      }),
    ).rejects.toMatchObject({
      code: 'not_found',
      details: { reason: 'section_not_found' },
    });
  });

  it('caps a section and continues it', async () => {
    const long = [
      '# Long',
      ...Array.from({ length: 10 }, (_, i) => `fictional line ${String(i)}`),
    ].join('\n');
    const h = await harness('drive', long, { sectionViewMaxChars: 40 });
    const sectionId = h.section('h1', 1, 'drive-version-views');

    const first = await h.fetch({ kind: 'section', sectionId });
    expect(first.truncated).toBe(true);
    expect(first.record.content).toBe(
      '# Long\nfictional line 0\nfictional line 1',
    );
    const second = await h.fetch({
      kind: 'continue',
      cursor: first.continuation ?? '',
    });
    expect(second.view).toBe('section');
    expect(second.record.content.startsWith('fictional line 2')).toBe(true);
  });

  it('caps the outline entries and continues the list', async () => {
    const h = await harness('drive', markdown, { outlineMaxEntries: 3 });
    const first = await h.fetch({ kind: 'outline' });
    expect(first.outline?.headings).toHaveLength(3);
    expect(first.truncated).toBe(true);
    const second = await h.fetch({
      kind: 'continue',
      cursor: first.continuation ?? '',
    });
    expect(second.view).toBe('outline');
    expect(second.outline?.headings.map((heading) => heading.text)).toEqual([
      'Kitchen',
    ]);
    expect(second.truncated).toBe(false);
  });

  it('shortens long heading text in the outline', async () => {
    const h = await harness('drive', `# ${'x'.repeat(500)}\nbody`);
    const outline = await h.fetch({ kind: 'outline' });
    expect(outline.outline?.headings[0]?.text).toHaveLength(200);
  });
});

describe('fetch_record views from a native provider', () => {
  const notionRoot = brainReadRoots.notion;

  function childSummary(suffix: string, containerRef: string = notionRoot) {
    const base = brainReadSummary('notion', suffix);
    return {
      ...base,
      canonicalLocation: { ...base.canonicalLocation, containerRef },
    };
  }

  it('uses the native outline, never the full read, and makes child pages fetchable records', async () => {
    const child = childSummary('child-page');
    const foreign = childSummary('foreign-child', 'notion://development/other');
    const h = await harness(
      'notion',
      'FULL_BODY_NEVER_READ',
      {},
      (request, current) => {
        expect(request.view).toEqual({ kind: 'outline' });
        expect(request.access.rootRefs).toEqual([notionRoot]);
        return Promise.resolve({
          kind: 'outline',
          record: { ...current, content: '' },
          entries: [
            {
              headingRef: '30000000-0000-4000-8000-000000000001',
              text: 'Mileage rules',
              level: 2,
              approxChars: 2_000,
              hasNestedContent: true,
            },
          ],
          childRecords: [child, foreign],
        });
      },
    );

    const outline = await h.fetch({ kind: 'outline' });

    expect(h.fetchCalls).toEqual([]);
    const sectionId = outline.outline?.headings[0]?.sectionId ?? '';
    expect(sectionId).not.toContain('30000000');
    expect(codec.openSection(sectionId, h.binding(), brainReadNow)).toEqual({
      outcome: 'valid',
      claims: {
        headingRef: '30000000-0000-4000-8000-000000000001',
        level: 2,
        providerVersion: 'notion-version-views',
      },
    });
    expect(outline.outline?.headings).toEqual([
      {
        sectionId,
        text: 'Mileage rules',
        level: 2,
        approxChars: 2_000,
        hasNestedContent: true,
      },
    ]);
    // A child outside the caller's granted root is dropped even if a
    // provider returned it.
    expect(outline.childRecords).toEqual([
      { brainRecordId: child.brainRecordId, title: child.title },
    ]);
    expect(JSON.stringify(outline)).not.toContain('foreign-child');
    expect(
      await h.store.findBrainRecordAlias(child.brainRecordId),
    ).toMatchObject({
      provider: 'notion',
      providerRecordId: child.provenance.providerRecordId,
      canonicalLocation: { containerRef: notionRoot },
      createdAt: brainReadNow,
    });
    expect(
      await h.store.findBrainRecordAlias(foreign.brainRecordId),
    ).toBeNull();
  });

  it('passes the section heading and its version to the provider', async () => {
    const seen: ProviderViewFetchRequest[] = [];
    const h = await harness('notion', '', {}, (request, current) => {
      seen.push(request);
      return Promise.resolve({
        kind: 'section',
        record: { ...current, content: '## Mileage rules\nFictional rule.' },
        entry: {
          headingRef: '30000000-0000-4000-8000-000000000001',
          text: 'Mileage rules',
          level: 2,
          approxChars: 31,
          hasNestedContent: false,
        },
        childRecords: [],
      });
    });
    const sectionId = h.section(
      '30000000-0000-4000-8000-000000000001',
      2,
      'notion-version-views',
    );

    const result = await h.fetch({ kind: 'section', sectionId });

    expect(seen[0]?.view).toEqual({
      kind: 'section',
      headingRef: '30000000-0000-4000-8000-000000000001',
      expectedProviderVersion: 'notion-version-views',
    });
    expect(seen[0]?.providerRecordId).toBe(
      providerRecordId('notion-record-views'),
    );
    expect(result.record.content).toBe('## Mileage rules\nFictional rule.');
    expect(result.section).toEqual({
      sectionId: expect.stringMatching(/^sec_/u) as unknown,
      text: 'Mileage rules',
      level: 2,
      approxChars: 31,
      hasNestedContent: false,
    });
  });

  it('turns a native stale result into stale_version, but only after authorization', async () => {
    const stale = (_request: ProviderViewFetchRequest, current: BrainRecord) =>
      Promise.resolve<ProviderViewResult>({
        kind: 'stale',
        record: { ...current, content: '' },
      });
    const h = await harness('notion', '', {}, stale);
    await expect(
      h.fetch({
        kind: 'section',
        sectionId: h.section('intro', 0, 'notion-version-views'),
      }),
    ).rejects.toMatchObject({ code: 'stale_version' });

    const governed = await harness('notion', '', {}, (request, current) =>
      stale(request, {
        ...current,
        policy: { ...current.policy, protectedClass: 'governance' },
      }),
    );
    await expect(
      governed.fetch(
        {
          kind: 'section',
          sectionId: governed.section(
            'intro',
            0,
            'notion-version-views',
            'family_participant',
          ),
        },
        'family_participant',
      ),
    ).rejects.toMatchObject({
      code: 'not_found',
      details: { reason: 'record_not_found' },
    });
  });

  it('continues a native section from the offset it stopped at', async () => {
    const body = [
      '## Long',
      ...Array.from({ length: 8 }, (_, i) => `rule ${String(i)}`),
    ].join('\n');
    const h = await harness(
      'notion',
      '',
      { sectionViewMaxChars: 20 },
      (_r, current) =>
        Promise.resolve({
          kind: 'section',
          record: { ...current, content: body },
          entry: {
            headingRef: 'intro',
            text: '',
            level: 0,
            approxChars: body.length,
          },
          childRecords: [],
        }),
    );
    const cursor = h.continuation({
      view: 'section',
      headingRef: 'intro',
      level: 0,
      providerVersion: 'notion-version-views',
      offset: 8,
    });

    const result = await h.fetch({ kind: 'continue', cursor });

    expect(result.record.content.startsWith('rule 0\nrule 1')).toBe(true);
    expect(result.truncated).toBe(true);
  });

  it('returns child pages from the native full view as references', async () => {
    const child = childSummary('full-child');
    const h = await harness('notion', '', {}, (request, current) => {
      expect(request.view).toEqual({ kind: 'full' });
      return Promise.resolve({
        kind: 'full',
        record: { ...current, content: '[Child page: Synthetic full-child]' },
        childRecords: [child],
      });
    });

    const result = await h.fetch();

    expect(h.fetchCalls).toEqual([]);
    expect(result.childRecords).toEqual([
      { brainRecordId: child.brainRecordId, title: child.title },
    ]);
    expect(
      await h.store.findBrainRecordAlias(child.brainRecordId),
    ).not.toBeNull();
  });
  it('binds a full read to the raw body writes compare against, not the presented row fields (Tester dev QA, 2026-12-14)', async () => {
    const presented = '**Properties**\n- Station: Fictional\n\nSynthetic body';
    const h = await harness('notion', '', {}, (_request, current) =>
      Promise.resolve({
        kind: 'full',
        record: { ...current, content: presented },
        childRecords: [],
        writeBody: 'Synthetic body',
      }),
    );

    const result = await h.fetch();

    expect(result.record.content).toBe(presented);
    expect(
      codec.openVersion(result.version ?? '', h.binding(), brainReadNow),
    ).toMatchObject({
      outcome: 'valid',
      claims: { contentHash: contentHash('Synthetic body'), view: 'full' },
    });
  });
});

describe('fetch_record references are bound (security review SR-3)', () => {
  it('T-7: a sectionId minted for another record is not found and reads nothing', async () => {
    const h = await harness('notion', '', {}, () =>
      Promise.reject(new Error('must not read')),
    );
    const foreign = codec.mintSection(
      {
        principalId: h.binding().principalId,
        brainRecordId: brainRecordId('brn_notion_other_area_page'),
      },
      {
        headingRef: '30000000-0000-4000-8000-000000000009',
        level: 2,
        providerVersion: 'notion-version-views',
      },
      brainReadNow,
    );

    await expect(
      h.fetch({ kind: 'section', sectionId: foreign }),
    ).rejects.toMatchObject({
      code: 'not_found',
      details: { reason: 'section_not_found' },
    });
    expect(h.nativeCalls).toEqual([]);
    expect(h.fetchCalls).toEqual([]);
  });

  it('T-8: a sectionId or continuation minted for another principal is refused', async () => {
    const h = await harness('drive', markdown);
    const theirs = [
      {
        kind: 'section' as const,
        sectionId: h.section(
          'h1',
          1,
          'drive-version-views',
          'family_participant',
        ),
      },
      {
        kind: 'continue' as const,
        cursor: h.continuation(
          { view: 'full', providerVersion: 'drive-version-views', offset: 5 },
          'family_participant',
        ),
      },
    ];
    for (const view of theirs) {
      await expect(h.fetch(view)).rejects.toMatchObject({ code: 'not_found' });
    }
    expect(h.fetchCalls).toEqual([]);
  });

  it('T-8: an expired reference is stale', async () => {
    const shortLived = FetchReferenceCodec.fromSecret(
      'synthetic-reference-key-0123456789-abcdefghijklmnop',
      { lifetimeMs: 1_000 },
    );
    const h = await harness('drive', markdown, { references: shortLived });
    const sectionId = shortLived.mintSection(
      h.binding(),
      { headingRef: 'h1', level: 1, providerVersion: 'drive-version-views' },
      new Date(brainReadNow.getTime() - 5_000),
    );

    await expect(h.fetch({ kind: 'section', sectionId })).rejects.toMatchObject(
      {
        code: 'stale_version',
      },
    );
  });

  it('refuses a reference whose heading changed level', async () => {
    const h = await harness('drive', markdown);
    await expect(
      h.fetch({
        kind: 'section',
        sectionId: h.section('h2', 1, 'drive-version-views'),
      }),
    ).rejects.toMatchObject({ code: 'stale_version' });
  });
});
