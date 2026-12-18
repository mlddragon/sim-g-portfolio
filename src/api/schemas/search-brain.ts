import { z } from 'zod';

import type {
  SearchBrainRequest,
  SearchBrainResponse,
} from '../../domain/operations.js';
import { fullTextSearchProviders } from '../../domain/records.js';
import { summaryBody } from './records.js';

/** The transport ceiling; the search service enforces its own as well. */
export const maximumSearchLimit = 50;
const maximumQueryLength = 2_048;

export const searchBrainBody = z.strictObject({
  query: z
    .string()
    .min(1)
    .max(maximumQueryLength)
    .refine((query) => query.trim().length > 0),
  limit: z.number().int().min(1).max(maximumSearchLimit),
});

/** Strict: unknown fields such as a client-declared principal are rejected. */
export function parseSearchBrainBody(
  body: unknown,
): SearchBrainRequest | undefined {
  const parsed = searchBrainBody.safeParse(body);
  return parsed.success ? parsed.data : undefined;
}

/**
 * How a result relates to the query (Tester's retest, 2026-12-06: a
 * nonsense query returned seven unrelated pages with nothing to say they
 * were not matches). Computed from the returned title and excerpt only.
 */
export type SearchMatch =
  | 'exact_title'
  | 'title_contains_query'
  | 'excerpt_contains_query'
  | 'file_text_contains_query'
  | 'folder_name_contains_query'
  | 'related';

function normalized(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

export function searchMatch(
  query: string,
  title: string,
  excerpt: string,
  provider?: string,
  displayPath?: string,
): SearchMatch {
  const wanted = normalized(query);
  const terms = wanted.split(' ').filter((term) => term.length > 0);
  if (terms.length === 0) return 'related';
  const titleText = normalized(title);
  if (titleText === wanted) return 'exact_title';
  const has = (text: string) =>
    terms.every((term) => ` ${text} `.includes(term));
  if (has(titleText)) return 'title_contains_query';
  if (has(normalized(excerpt))) return 'excerpt_contains_query';
  // A Drive file found because its folder's name matches (owner, 2026-12-14).
  if (provider === 'drive' && displayPath !== undefined) {
    const folders = normalized(displayPath.split(' / ').slice(0, -1).join(' '));
    if (has(folders)) return 'folder_name_contains_query';
  }
  if (
    provider !== undefined &&
    (fullTextSearchProviders as ReadonlySet<string>).has(provider)
  ) {
    return 'file_text_contains_query';
  }
  return 'related';
}

type MatchVerdict =
  'exact_match' | 'matches' | 'only_related' | 'no_results' | 'inconclusive';

const notionPartialNote =
  'Notion search matches page titles only and is not exhaustive.';

const verdictNotes: Readonly<Record<MatchVerdict, string>> = {
  exact_match: 'At least one result has exactly the query as its title.',
  matches:
    'Results contain every query word in the title or excerpt, or (label ' +
    "file_text_contains_query) Google Drive found them in the file's text, " +
    '(folder_name_contains_query) the Drive file sits in a folder whose ' +
    'name contains them; ' +
    'fetch the record to read it.',
  only_related:
    'No result contains the query words. These are loose suggestions from ' +
    'the providers, not matches.',
  no_results: 'No results.',
  inconclusive:
    'No results, but a provider did not answer this time, so this proves ' +
    'nothing. This is temporary: wait a few seconds and retry the same search.',
};

const providerNames: Readonly<Record<string, string>> = {
  notion: 'Notion',
  drive: 'Drive',
  github: 'GitHub',
};

type ProviderEntry = SearchBrainResponse['completeness']['providers'][number];

/** What each provider's state means for a missing result (Tester QA, 2026-12-08). */
function providerNote(provider: ProviderEntry): string | undefined {
  if (provider.connected === false) {
    return 'Not connected, so it was not searched.';
  }
  if (provider.state === 'partial') {
    return provider.provider === 'notion'
      ? notionPartialNote
      : 'Answered only partly.';
  }
  if (provider.state === 'timed_out') {
    return 'Timed out this time; retrying may find more.';
  }
  if (provider.state === 'unavailable') {
    return 'Did not answer this time; retrying may help.';
  }
  return undefined;
}

function transient(provider: ProviderEntry): boolean {
  return (
    provider.connected !== false &&
    (provider.state === 'timed_out' || provider.state === 'unavailable')
  );
}

function names(providers: readonly ProviderEntry[]): string {
  return providers
    .map((provider) => providerNames[provider.provider] ?? provider.provider)
    .join(' and ');
}

/**
 * Names what limited this search, instead of saying no provider answered
 * when one did: a transient failure is worth a retry, Notion's title-only
 * search and an unconnected provider are not.
 */
function completenessNote(
  providers: readonly ProviderEntry[],
): string | undefined {
  const failed = providers.filter(transient);
  const complete = providers.filter(
    (provider) => provider.state === 'complete',
  );
  if (failed.length > 0) {
    return (
      `${names(failed)} did not answer this time, so a missing result does ` +
      'not prove the record does not exist. Retry in a few seconds.' +
      (complete.length > 0 ? ` ${names(complete)} searched fully.` : '')
    );
  }
  if (complete.length === providers.length) return undefined;
  return (
    'A missing result is not proof the record does not exist: see each ' +
    "provider's note. Retrying will not change that." +
    (complete.length > 0 ? ` ${names(complete)} searched fully.` : '')
  );
}

/** Explicit field-by-field projection so nothing unlisted reaches the wire. */
export function searchBrainResponseBody(
  response: SearchBrainResponse,
  query?: string,
): Record<string, unknown> {
  const matches =
    query === undefined
      ? undefined
      : response.results.map((result) =>
          searchMatch(
            query,
            result.title,
            result.excerpt,
            result.canonicalLocation.provider,
            result.canonicalLocation.displayPath,
          ),
        );
  const failedProviders = response.completeness.providers.filter(transient);
  const unanswered = failedProviders.length > 0;
  const verdict: MatchVerdict | undefined =
    matches === undefined
      ? undefined
      : matches.length === 0
        ? unanswered
          ? 'inconclusive'
          : 'no_results'
        : matches.includes('exact_title')
          ? 'exact_match'
          : matches.some((match) => match !== 'related')
            ? 'matches'
            : 'only_related';
  return {
    requestId: response.requestId,
    results: response.results.map((result, index) => ({
      ...summaryBody(result),
      ...(matches === undefined ? {} : { match: matches[index] }),
    })),
    ...(verdict === undefined
      ? {}
      : {
          matching: {
            verdict,
            note:
              verdict === 'inconclusive'
                ? `No results, but ${names(failedProviders)} did not answer ` +
                  'this time, so this proves nothing. This is temporary: ' +
                  'wait a few seconds and retry the same search.'
                : verdictNotes[verdict],
            ...(verdict === 'inconclusive' ? { retryable: true } : {}),
          },
        }),
    completeness: {
      complete: response.completeness.complete,
      providers: response.completeness.providers.map((provider) => {
        const note = providerNote(provider);
        return {
          provider: provider.provider,
          state: provider.state,
          ...(provider.errorCode === undefined
            ? {}
            : { errorCode: provider.errorCode }),
          ...(note === undefined ? {} : { note }),
        };
      }),
      ...(() => {
        const note = completenessNote(response.completeness.providers);
        return note === undefined ? {} : { note };
      })(),
    },
  };
}
