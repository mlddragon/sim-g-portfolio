import { describe, expect, it } from 'vitest';

import type {
  NotionObjectReference,
  NotionPageSnapshot,
  NotionParentReference,
  NotionRetrievalClient,
} from '../../../src/adapters/notion/notion-client.js';
import { NotionKnowledgeProvider } from '../../../src/adapters/notion/notion-knowledge-provider.js';
import type { NotionGovernedRoot } from '../../../src/adapters/notion/notion-scope-guard.js';

// Production, 2026-12-08: parallel searches spent their 8 s budget re-reading
// the same parents for sibling rows, and timed out with nothing.

const rootId = '20000000-0000-4000-8000-000000000001';
const dataSourceId = '20000000-0000-4000-8000-000000000002';
const root: NotionGovernedRoot = {
  rootRef: 'notion://synthetic/family',
  notionObject: { kind: 'page', id: rootId },
  displayPath: 'Family Shared',
  policy: {
    scope: 'family_shared',
    sensitivity: 'family_shared',
    protectedClass: 'none',
  },
};
const access = {
  brainScopes: ['family_shared'] as const,
  rootRefs: [root.rootRef],
};

function row(index: number): NotionPageSnapshot {
  return {
    id: `20000000-0000-4000-8000-0000000001${String(index).padStart(2, '0')}`,
    title: `Synthetic row ${String(index)}`,
    createdTime: '2042-01-01T00:00:00.000Z',
    updatedTime: '2042-01-02T00:00:00.000Z',
    inTrash: false,
    parent: { kind: 'data_source', id: dataSourceId },
  };
}

class SiblingRowsClient implements NotionRetrievalClient {
  parentCalls = 0;
  constructor(
    private readonly rows: readonly NotionPageSnapshot[],
    private readonly onParent: () => void = () => undefined,
  ) {}
  searchPages(): ReturnType<NotionRetrievalClient['searchPages']> {
    return Promise.resolve({
      pages: this.rows,
      hasMore: false,
      sourceComplete: true,
    });
  }
  retrievePage(): ReturnType<NotionRetrievalClient['retrievePage']> {
    return Promise.reject(new Error('not used'));
  }
  retrieveParent(
    object: NotionObjectReference,
  ): Promise<NotionParentReference> {
    this.parentCalls += 1;
    this.onParent();
    return Promise.resolve(
      object.id === dataSourceId
        ? { kind: 'page', id: rootId }
        : { kind: 'terminal' },
    );
  }
  listBlockChildren(): ReturnType<NotionRetrievalClient['listBlockChildren']> {
    return Promise.resolve({ blocks: [], hasMore: false });
  }
}

describe('Notion search spends little and answers in time', () => {
  it('reads a shared parent once per search for sibling rows', async () => {
    const client = new SiblingRowsClient([row(1), row(2), row(3)]);
    const notion = new NotionKnowledgeProvider(client, { roots: [root] });
    const response = await notion.search(
      { query: 'synthetic', limit: 10, access },
      new AbortController().signal,
    );
    expect(response.records).toHaveLength(3);
    expect(client.parentCalls).toBe(1);

    // Nothing carries over to the next search.
    await notion.search(
      { query: 'synthetic', limit: 10, access },
      new AbortController().signal,
    );
    expect(client.parentCalls).toBe(2);
  });

  it('answers with what it verified once its budget is spent', async () => {
    let now = 0;
    const client = new SiblingRowsClient([row(1), row(2), row(3)], () => {
      now += 7_000;
    });
    const notion = new NotionKnowledgeProvider(client, {
      roots: [root],
      now: () => now,
    });
    const response = await notion.search(
      { query: 'synthetic', limit: 10, access },
      new AbortController().signal,
    );
    expect(response.records.map((record) => record.title)).toEqual([
      'Synthetic row 1',
    ]);
    expect(response.completeness).toMatchObject({ state: 'partial' });
  });
});
