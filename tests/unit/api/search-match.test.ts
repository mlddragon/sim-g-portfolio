import { describe, expect, it } from 'vitest';

import {
  searchBrainResponseBody,
  searchMatch,
} from '../../../src/api/schemas/search-brain.js';
import {
  brainRecordId,
  providerRecordId,
} from '../../../src/domain/identifiers.js';
import type { SearchBrainResponse } from '../../../src/domain/operations.js';

// Tester's retest (2026-12-06): a nonsense query returned seven unrelated
// pages with nothing to tell them apart from matches.

function result(title: string, excerpt = '') {
  return {
    brainRecordId: brainRecordId(`brn_notion_${String(title.length)}`),
    title,
    excerpt,
    canonicalLocation: {
      provider: 'notion' as const,
      containerRef: 'notion://development/family-shared',
    },
    provenance: {
      provider: 'notion' as const,
      providerRecordId: providerRecordId('notion-record-synthetic'),
      createdAt: new Date('2042-01-01T00:00:00.000Z'),
      updatedAt: new Date('2042-01-02T00:00:00.000Z'),
    },
    policy: {
      scope: 'family_shared' as const,
      sensitivity: 'family_shared' as const,
      protectedClass: 'none' as const,
    },
  };
}

function response(
  titles: readonly string[],
  notionState: 'complete' | 'partial' | 'unavailable' = 'complete',
): SearchBrainResponse {
  return {
    requestId: 'req_synthetic',
    results: titles.map((title) => result(title)),
    completeness: {
      complete: notionState === 'complete',
      providers: [
        notionState === 'complete'
          ? { provider: 'notion', state: 'complete' }
          : notionState === 'partial'
            ? {
                provider: 'notion',
                state: 'partial',
                errorCode: 'partial_results',
              }
            : {
                provider: 'notion',
                state: 'unavailable',
                errorCode: 'provider_unavailable',
              },
      ],
    },
  } as unknown as SearchBrainResponse;
}

describe('search match labels', () => {
  it('labels exact titles, title and excerpt matches, and loose suggestions', () => {
    expect(searchMatch('Start Here', 'start here', '')).toBe('exact_title');
    expect(searchMatch('start here', 'Family Member — Start Here', '')).toBe(
      'title_contains_query',
    );
    expect(
      searchMatch('handover', 'Fictional shift', 'The handover note'),
    ).toBe('excerpt_contains_query');
    expect(searchMatch('qzv-no-such-record-8de705', 'Fictional plan', '')).toBe(
      'related',
    );
  });

  it('labels a Drive file found by its folder name (owner, 2026-12-14)', () => {
    expect(
      searchMatch(
        'test files',
        'Synthetic Scan.pdf',
        '',
        'drive',
        'Family Shared / Synthetic test files / Synthetic Scan.pdf',
      ),
    ).toBe('folder_name_contains_query');
    // The file's own name in the path is not a folder match.
    expect(
      searchMatch(
        'scan',
        'Synthetic report.pdf',
        '',
        'drive',
        'Family Shared / Synthetic report.pdf',
      ),
    ).toBe('file_text_contains_query');
  });

  it('labels a Drive hit the title and excerpt do not explain as a file-text match', () => {
    // Drive's full-text search returns only files holding the words; with
    // no snippet, a body-only hit (such as a PDF's text) is still a match.
    expect(
      searchMatch('fictional premium', 'Synthetic scan 0042.pdf', '', 'drive'),
    ).toBe('file_text_contains_query');
    expect(
      searchMatch('fictional premium', 'Synthetic scan 0042.pdf', '', 'notion'),
    ).toBe('related');
    expect(
      searchMatch('synthetic scan', 'Synthetic scan 0042.pdf', '', 'drive'),
    ).toBe('title_contains_query');

    const drive = response(['Synthetic scan 0042.pdf']);
    const [only] = drive.results as unknown as {
      canonicalLocation: { provider: string };
    }[];
    if (only !== undefined) only.canonicalLocation.provider = 'drive';
    const body = searchBrainResponseBody(drive, 'fictional premium');
    expect(body['matching']).toMatchObject({ verdict: 'matches' });
    expect(
      (body['results'] as { match: string }[]).map((entry) => entry.match),
    ).toEqual(['file_text_contains_query']);
  });

  it('says plainly when every result is only a suggestion', () => {
    const body = searchBrainResponseBody(
      response(['Fictional plan', 'Fictional notes']),
      'qzv-no-such-record-8de705',
    );
    expect(body['matching']).toEqual({
      verdict: 'only_related',
      note:
        'No result contains the query words. These are loose suggestions ' +
        'from the providers, not matches.',
    });
    expect(
      (body['results'] as { match: string }[]).map((entry) => entry.match),
    ).toEqual(['related', 'related']);
  });

  it('reports an exact match and an empty result', () => {
    expect(
      searchBrainResponseBody(response(['Start Here', 'Other']), 'start here')[
        'matching'
      ],
    ).toMatchObject({ verdict: 'exact_match' });
    expect(
      searchBrainResponseBody(response([]), 'start here')['matching'],
    ).toMatchObject({ verdict: 'no_results' });
  });

  it('explains a partial Notion search and warns when a provider did not answer', () => {
    const partial = searchBrainResponseBody(response([], 'partial'), 'x y');
    expect(partial['completeness']).toEqual({
      complete: false,
      providers: [
        {
          provider: 'notion',
          state: 'partial',
          errorCode: 'partial_results',
          note: 'Notion search matches page titles only and is not exhaustive.',
        },
      ],
      note: "A missing result is not proof the record does not exist: see each provider's note. Retrying will not change that.",
    });
    // Title-only Notion is not a transient failure: no_results, not
    // inconclusive.
    expect(partial['matching']).toMatchObject({ verdict: 'no_results' });

    const down = searchBrainResponseBody(response([], 'unavailable'), 'x y');
    expect(down['matching']).toMatchObject({
      verdict: 'inconclusive',
      retryable: true,
    });
    expect(down['completeness']).toMatchObject({
      note:
        'Notion did not answer this time, so a missing result does not ' +
        'prove the record does not exist. Retry in a few seconds.',
    });
  });

  it('names each provider instead of saying none answered when Drive was complete (Tester QA, 2026-12-08)', () => {
    const body = searchBrainResponseBody(
      {
        requestId: 'req_synthetic',
        results: [],
        completeness: {
          complete: false,
          providers: [
            {
              provider: 'notion',
              state: 'partial',
              errorCode: 'partial_results',
            },
            { provider: 'drive', state: 'complete' },
            {
              provider: 'github',
              state: 'unavailable',
              errorCode: 'provider_unavailable',
              connected: false,
            },
          ],
        },
      } as unknown as SearchBrainResponse,
      'qzvplm xkrtwbg nfjqsxd',
    );
    expect(body['matching']).toMatchObject({ verdict: 'no_results' });
    const completeness = body['completeness'] as {
      note: string;
      providers: { provider: string; note?: string }[];
    };
    expect(completeness.note).toContain('Drive searched fully.');
    expect(completeness.note).not.toContain('did not answer');
    expect(
      completeness.providers.find((entry) => entry.provider === 'github')?.note,
    ).toBe('Not connected, so it was not searched.');
  });
});
