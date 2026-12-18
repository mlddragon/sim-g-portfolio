import { describe, expect, it } from 'vitest';

import {
  NotionClientFailure,
  OfficialNotionRetrievalClient,
  createOfficialNotionSdkClient,
  notionUpstreamFailure,
} from '../../../src/adapters/notion/notion-client.js';
import {
  NotionRequestPacer,
  pacedFetch,
  type NotionFetch,
} from '../../../src/adapters/notion/notion-request-pacer.js';

// Tester's retest (2026-12-06): Notion rejected bursts with 429 and every
// rejection surfaced as notion_request_failed, with nothing logged about why.

function clockPacer(burst: number, perSecond: number) {
  let now = 0;
  const sleeps: number[] = [];
  const pacer = new NotionRequestPacer({
    burst,
    perSecond,
    now: () => now,
    sleep: (ms) => {
      sleeps.push(ms);
      now += ms;
      return Promise.resolve();
    },
  });
  return { pacer, sleeps, advance: (ms: number) => (now += ms) };
}

function response(status: number, retryAfter?: string) {
  return {
    ok: status < 400,
    status,
    headers: new Headers(
      retryAfter === undefined ? {} : { 'retry-after': retryAfter },
    ),
    text: () =>
      Promise.resolve(
        status === 200
          ? JSON.stringify({
              object: 'list',
              results: [],
              next_cursor: null,
              has_more: false,
              type: 'page_or_data_source',
              page_or_data_source: {},
            })
          : JSON.stringify({
              object: 'error',
              status,
              code: status === 429 ? 'rate_limited' : 'internal_server_error',
              message: 'synthetic',
            }),
      ),
  };
}

describe('Notion request pacer', () => {
  it('lets a burst through, then spaces requests to the sustained rate', async () => {
    const { pacer, sleeps } = clockPacer(2, 4);
    await pacer.take();
    await pacer.take();
    expect(sleeps).toEqual([]);
    await pacer.take();
    expect(sleeps).toEqual([250]);
  });

  it('holds every request for a 429 Retry-After', async () => {
    const { pacer, sleeps } = clockPacer(5, 5);
    pacer.pause(1_000);
    await pacer.take();
    expect(sleeps).toEqual([1_000]);
  });

  it('retries a 429 after Retry-After and returns the success', async () => {
    const { pacer } = clockPacer(5, 5);
    const waits: number[] = [];
    const statuses = [429, 200];
    let calls = 0;
    const fetch: NotionFetch = () => {
      calls += 1;
      return Promise.resolve(response(statuses.shift() ?? 200, '1'));
    };
    const paced = pacedFetch(fetch, pacer, {
      maxRetries: 2,
      maxWaitMs: 3_000,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    const result = await paced('https://api.notion.com/v1/pages/x', {
      method: 'GET',
    });
    expect(result.status).toBe(200);
    expect(calls).toBe(2);
    expect(waits).toEqual([1_000]);
  });

  it('retries a 503 for a read, but never for a write', async () => {
    const { pacer } = clockPacer(10, 10);
    const options = {
      maxRetries: 2,
      maxWaitMs: 3_000,
      sleep: () => Promise.resolve(),
    };
    let reads = 0;
    const read = pacedFetch(
      () => {
        reads += 1;
        return Promise.resolve(response(reads < 2 ? 503 : 200));
      },
      pacer,
      options,
    );
    expect(
      (await read('https://api.notion.com/v1/search', { method: 'POST' }))
        .status,
    ).toBe(200);
    expect(reads).toBe(2);

    let writes = 0;
    const write = pacedFetch(
      () => {
        writes += 1;
        return Promise.resolve(response(503));
      },
      pacer,
      options,
    );
    expect(
      (await write('https://api.notion.com/v1/pages', { method: 'POST' }))
        .status,
    ).toBe(503);
    expect(writes).toBe(1);
  });

  it('gives up after the retry budget or a Retry-After too long to wait', async () => {
    const { pacer } = clockPacer(10, 10);
    let calls = 0;
    const always429 = pacedFetch(
      () => {
        calls += 1;
        return Promise.resolve(response(429, '0'));
      },
      pacer,
      { maxRetries: 2, maxWaitMs: 3_000, sleep: () => Promise.resolve() },
    );
    expect((await always429('https://api.notion.com/v1/search')).status).toBe(
      429,
    );
    expect(calls).toBe(3);

    let longCalls = 0;
    const tooLong = pacedFetch(
      () => {
        longCalls += 1;
        return Promise.resolve(response(429, '30'));
      },
      pacer,
      { maxRetries: 2, maxWaitMs: 3_000, sleep: () => Promise.resolve() },
    );
    expect((await tooLong('https://api.notion.com/v1/search')).status).toBe(
      429,
    );
    expect(longCalls).toBe(1);
  });

  it('runs inside the official SDK client and names a persistent 429 rate_limited', async () => {
    const { pacer } = clockPacer(10, 10);
    let calls = 0;
    const sdk = createOfficialNotionSdkClient({
      auth: 'synthetic-notion-token',
      pacer,
      fetch: () => {
        calls += 1;
        return Promise.resolve(response(429, '0'));
      },
    });
    const client = new OfficialNotionRetrievalClient(sdk);
    const failure = await client
      .searchPages(
        { query: 'synthetic', pageSize: 1 },
        new AbortController().signal,
      )
      .catch((error: unknown) => error);
    expect(calls).toBe(3);
    expect(failure).toBeInstanceOf(NotionClientFailure);
    expect(failure).toMatchObject({
      kind: 'unavailable',
      upstream: 'rate_limited',
    });
  });

  it('recovers inside the SDK client when a 429 clears on retry', async () => {
    const { pacer } = clockPacer(10, 10);
    const statuses = [429, 200];
    const sdk = createOfficialNotionSdkClient({
      auth: 'synthetic-notion-token',
      pacer,
      fetch: () => Promise.resolve(response(statuses.shift() ?? 200, '0')),
    });
    const client = new OfficialNotionRetrievalClient(sdk);
    const page = await client.searchPages(
      { query: 'synthetic', pageSize: 1 },
      new AbortController().signal,
    );
    expect(page.pages).toEqual([]);
  });

  it('classifies upstream failures from a closed list', () => {
    expect(notionUpstreamFailure(new Error('socket hang up'))).toBe('network');
    expect(
      notionUpstreamFailure(new NotionClientFailure('unavailable', 'timeout')),
    ).toBe('timeout');
  });
});

describe('Notion pacing within the caller budget (production, 2026-12-08)', () => {
  it('answers locally as rate limited, without a token or a Notion call, when a request cannot start in time', async () => {
    let now = 0;
    const pacer = new NotionRequestPacer({
      burst: 1,
      perSecond: 1,
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
    });
    let calls = 0;
    const paced = pacedFetch(
      () => {
        calls += 1;
        return Promise.resolve(response(200));
      },
      pacer,
      { maxRetries: 2, maxWaitMs: 3_000, budgetMs: 500, now: () => now },
    );
    expect((await paced('https://api.notion.com/v1/pages/a')).status).toBe(200);
    // The next token is 1 s away, past the 500 ms budget.
    const held = await paced('https://api.notion.com/v1/pages/b');
    expect(held.status).toBe(429);
    expect(calls).toBe(1);
    // No token was spent on the abandoned request.
    now += 1_000;
    expect((await paced('https://api.notion.com/v1/pages/c')).status).toBe(200);
    expect(calls).toBe(2);
  });

  it('holds everyone for a long Retry-After it will not wait for itself, and treats 529 like 429', async () => {
    let now = 0;
    const pacer = new NotionRequestPacer({
      burst: 10,
      perSecond: 10,
      now: () => now,
      sleep: (ms) => {
        now += ms;
        return Promise.resolve();
      },
    });
    const paced = pacedFetch(
      () => Promise.resolve(response(529, '30')),
      pacer,
      { maxRetries: 2, maxWaitMs: 3_000, budgetMs: 4_500, now: () => now },
    );
    expect((await paced('https://api.notion.com/v1/search')).status).toBe(529);
    expect(pacer.pausedFor()).toBe(30_000);
  });
});
