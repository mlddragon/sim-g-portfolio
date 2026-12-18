import type {
  BlockObjectResponse,
  ListBlockChildrenResponse,
  PageObjectResponse,
} from '@notionhq/client';
import { describe, expect, it } from 'vitest';

import {
  NOTION_API_VERSION,
  OfficialNotionRetrievalClient,
  type NotionSdkClient,
} from '../../../src/adapters/notion/notion-client.js';
import {
  NotionKnowledgeProvider,
  type NotionGovernedRoot,
} from '../../../src/adapters/notion/notion-knowledge-provider.js';
import { providerRecordId } from '../../../src/domain/identifiers.js';
import type {
  ProviderViewRequest,
  ProviderViewResult,
} from '../../../src/ports/knowledge-provider.js';

// Fictional fixture: a long, nested page under a synthetic Family Shared root.
const createdTime = '2042-01-02T03:04:05.000Z';
const pageEdited = '2042-01-03T04:05:00.000Z';
const familyRootId = '10000000-0000-4000-8000-000000000001';
const longPageId = '10000000-0000-4000-8000-000000000201';
const hiddenPageId = '10000000-0000-4000-8000-000000000202';
const privateChildId = '10000000-0000-4000-8000-000000000203';
const gardenChildId = '10000000-0000-4000-8000-000000000204';
const nestedChildId = '10000000-0000-4000-8000-000000000205';
const legalChildId = '10000000-0000-4000-8000-000000000206';
const familyRootRef = 'notion://development/family-shared';
const privateRootRef = 'notion://development/personal-private';
const legalRootRef = 'notion://development/legal-holds';

const user = {
  object: 'user',
  id: '20000000-0000-4000-8000-000000000001',
} as const;

let nextId = 1;
function id(): string {
  const value = nextId;
  nextId += 1;
  return `40000000-0000-4000-8000-${value.toString().padStart(12, '0')}`;
}

function text(content: string) {
  return {
    type: 'text',
    text: { content, link: null },
    annotations: {
      bold: false,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: 'default',
    },
    plain_text: content,
    href: null,
  };
}

function linkedText(content: string, url: string) {
  return {
    ...text(content),
    text: { content, link: { url } },
    href: url,
  };
}

function pageMention(pageId: string, title: string) {
  return {
    type: 'mention',
    mention: { type: 'page', page: { id: pageId } },
    annotations: text('').annotations,
    plain_text: title,
    href: `https://www.notion.so/${pageId.replaceAll('-', '')}`,
  };
}

function block(
  blockId: string,
  parentId: string,
  type: string,
  payload: Readonly<Record<string, unknown>>,
  hasChildren = false,
): BlockObjectResponse {
  return {
    object: 'block',
    id: blockId,
    parent: { type: 'page_id', page_id: parentId },
    created_time: createdTime,
    created_by: user,
    last_edited_time: pageEdited,
    last_edited_by: user,
    has_children: hasChildren,
    in_trash: false,
    archived: false,
    type,
    [type]: payload,
  } as unknown as BlockObjectResponse;
}

const paragraph = (parent: string, content: string, blockId = id()) =>
  block(blockId, parent, 'paragraph', {
    rich_text: [text(content)],
    color: 'default',
  });

const heading = (
  parent: string,
  level: 1 | 2 | 3,
  content: string,
  blockId = id(),
  toggleable = false,
) =>
  block(
    blockId,
    parent,
    `heading_${String(level)}`,
    { rich_text: [text(content)], color: 'default', is_toggleable: toggleable },
    toggleable,
  );

const toggle = (parent: string, content: string, blockId = id()) =>
  block(
    blockId,
    parent,
    'toggle',
    { rich_text: [text(content)], color: 'default' },
    true,
  );

function page(
  pageId: string,
  title: string,
  parent: PageObjectResponse['parent'],
): PageObjectResponse {
  return {
    object: 'page',
    id: pageId,
    created_time: createdTime,
    last_edited_time: pageEdited,
    in_trash: false,
    archived: false,
    is_archived: false,
    is_locked: false,
    url: `https://www.notion.so/${pageId}`,
    public_url: null,
    parent,
    properties: {
      title: {
        id: 'title',
        type: 'title',
        title: [text(title) as never],
      },
    },
    icon: null,
    cover: null,
    created_by: user,
    last_edited_by: user,
  };
}

const children = new Map<string, BlockObjectResponse[]>();
function addChildren(parent: string, blocks: BlockObjectResponse[]): void {
  children.set(parent, [...(children.get(parent) ?? []), ...blocks]);
}

/** Each toggle holds a paragraph and a nested toggle with one paragraph. */
function nestedToggle(parent: string, label: string): BlockObjectResponse {
  const outer = toggle(parent, `${label} details`);
  const inner = toggle(outer.id, `${label} deeper`);
  addChildren(outer.id, [paragraph(outer.id, `${label} nested note`), inner]);
  addChildren(inner.id, [paragraph(inner.id, `${label} deepest note`)]);
  return outer;
}

const headingIds = new Map<string, string>();
function trackedHeading(level: 1 | 2 | 3, content: string) {
  const value = heading(longPageId, level, content);
  headingIds.set(content, value.id);
  return value;
}

const topLevel: BlockObjectResponse[] = [
  paragraph(longPageId, 'Fictional introduction to the household plan.'),
];
for (const part of ['Part A', 'Part B']) {
  topLevel.push(trackedHeading(1, part));
  const first = part === 'Part A' ? 1 : 7;
  for (let section = first; section < first + 6; section += 1) {
    const name = `Section ${String(section)}`;
    topLevel.push(trackedHeading(2, name));
    for (let line = 1; line <= 30; line += 1) {
      topLevel.push(
        paragraph(longPageId, `${name} fictional line ${String(line)}.`),
      );
    }
    if (section === 3) topLevel.push(trackedHeading(3, 'Section 3 detail'));
    topLevel.push(nestedToggle(longPageId, `${name} toggle one`));
    topLevel.push(nestedToggle(longPageId, `${name} toggle two`));
  }
}

// References: every kind of block that points at other records.
const toggleHeading = heading(longPageId, 2, 'Toggle heading', id(), true);
headingIds.set('Toggle heading', toggleHeading.id);
addChildren(toggleHeading.id, [
  paragraph(toggleHeading.id, 'Inside the toggle heading.'),
]);
const syncedOriginal = block(
  id(),
  longPageId,
  'synced_block',
  { synced_from: null },
  true,
);
addChildren(syncedOriginal.id, [
  paragraph(syncedOriginal.id, 'Synced original fictional text.'),
]);
// A duplicate synced block whose original lives on a page in another area.
const foreignSourceId = id();
const syncedDuplicate = block(
  id(),
  longPageId,
  'synced_block',
  { synced_from: { type: 'block_id', block_id: foreignSourceId } },
  true,
);
// A duplicate whose original is on this same page, so in the same area.
const sameSourceId = id();
const sameAreaDuplicate = block(
  id(),
  longPageId,
  'synced_block',
  { synced_from: { type: 'block_id', block_id: sameSourceId } },
  true,
);
addChildren(sameAreaDuplicate.id, [
  paragraph(sameAreaDuplicate.id, 'Same area synced text.'),
]);
const syncSources = new Map<string, BlockObjectResponse>([
  [foreignSourceId, paragraph(hiddenPageId, 'source', foreignSourceId)],
  [sameSourceId, paragraph(longPageId, 'source', sameSourceId)],
]);
addChildren(syncedDuplicate.id, [
  paragraph(syncedDuplicate.id, 'FICTIONAL_TEXT_FROM_ANOTHER_PAGE'),
]);
const referenceToggle = toggle(longPageId, 'Nested references');
addChildren(referenceToggle.id, [
  block(
    nestedChildId,
    referenceToggle.id,
    'child_page',
    {
      title: 'Fictional nested child',
    },
    true,
  ),
]);
addChildren(nestedChildId, [
  paragraph(nestedChildId, 'FICTIONAL_NESTED_CHILD_BODY'),
]);
const childDatabaseId = id();
addChildren(childDatabaseId, [
  paragraph(childDatabaseId, 'FICTIONAL_DATABASE_ROW_BODY'),
]);
topLevel.push(
  trackedHeading(2, 'References'),
  block(
    gardenChildId,
    longPageId,
    'child_page',
    {
      title: 'Fictional garden notes',
    },
    true,
  ),
  block(
    privateChildId,
    longPageId,
    'child_page',
    {
      title: 'FICTIONAL_PRIVATE_TITLE',
    },
    true,
  ),
  block(
    legalChildId,
    longPageId,
    'child_page',
    {
      title: 'FICTIONAL_LEGAL_TITLE',
    },
    true,
  ),
  block(
    childDatabaseId,
    longPageId,
    'child_database',
    {
      title: 'Fictional seed list',
    },
    true,
  ),
  block(id(), longPageId, 'link_to_page', {
    type: 'page_id',
    page_id: hiddenPageId,
  }),
  block(id(), longPageId, 'paragraph', {
    rich_text: [
      text('See '),
      pageMention(hiddenPageId, 'FICTIONAL_MENTIONED_TITLE'),
      text(' for more.'),
    ],
    color: 'default',
  }),
  block(id(), longPageId, 'paragraph', {
    rich_text: [
      text('Receipts live in the '),
      linkedText(
        'fictional records folder',
        'https://drive.google.com/drive/folders/FICTIONAL_FOLDER',
      ),
      text(' and the '),
      linkedText(
        'fictional notes page',
        `https://www.notion.so/${hiddenPageId.replaceAll('-', '')}`,
      ),
      text('.'),
    ],
    color: 'default',
  }),
  block(id(), longPageId, 'bookmark', {
    url: 'https://example.com/fictional-guide',
    caption: [],
  }),
  syncedOriginal,
  syncedDuplicate,
  sameAreaDuplicate,
  referenceToggle,
  toggleHeading,
  paragraph(longPageId, 'After the toggle heading.'),
);
addChildren(legalChildId, [paragraph(legalChildId, 'FICTIONAL_LEGAL_BODY')]);
addChildren(gardenChildId, [
  paragraph(gardenChildId, 'FICTIONAL_GARDEN_CHILD_BODY'),
]);
addChildren(privateChildId, [
  paragraph(privateChildId, 'FICTIONAL_PRIVATE_BODY'),
]);
addChildren(longPageId, topLevel);

const pages = new Map<string, PageObjectResponse>([
  [
    longPageId,
    page(longPageId, 'Fictional household plan', {
      type: 'page_id',
      page_id: familyRootId,
    }),
  ],
  [
    hiddenPageId,
    page(hiddenPageId, 'Fictional hidden page', {
      type: 'workspace',
      workspace: true,
    }),
  ],
  [
    familyRootId,
    page(familyRootId, 'Family Shared', { type: 'workspace', workspace: true }),
  ],
]);

class CountingNotionSdk implements NotionSdkClient {
  readonly apiVersion = NOTION_API_VERSION;
  readonly pageCalls: string[] = [];
  readonly childCalls: string[] = [];
  readonly blockCalls: string[] = [];

  get totalCalls(): number {
    return (
      this.pageCalls.length + this.childCalls.length + this.blockCalls.length
    );
  }

  readonly search: NotionSdkClient['search'] = () =>
    Promise.reject(new Error('unexpected synthetic search'));

  readonly pages: NotionSdkClient['pages'] = {
    retrieve: (args) => {
      this.pageCalls.push(args.page_id);
      const result = pages.get(args.page_id);
      return result === undefined
        ? Promise.reject(new Error('SYNTHETIC_PRIVATE_NOTION_FAILURE'))
        : Promise.resolve(result);
    },
  };

  readonly dataSources: NotionSdkClient['dataSources'] = {
    retrieve: () => Promise.reject(new Error('unexpected data source')),
  };

  readonly databases: NotionSdkClient['databases'] = {
    retrieve: () => Promise.reject(new Error('unexpected database')),
  };

  readonly blocks: NotionSdkClient['blocks'] = {
    retrieve: (args) => {
      this.blockCalls.push(args.block_id);
      const result = syncSources.get(args.block_id);
      return result === undefined
        ? Promise.reject(new Error('SYNTHETIC_PRIVATE_NOTION_FAILURE'))
        : Promise.resolve(result);
    },
    children: {
      list: (args) => {
        this.childCalls.push(args.block_id);
        const all = children.get(args.block_id) ?? [];
        const start = Number(args.start_cursor ?? '0');
        const size = args.page_size ?? 100;
        const end = start + size;
        const response: ListBlockChildrenResponse = {
          type: 'block',
          block: {},
          object: 'list',
          results: all.slice(start, end),
          next_cursor: end < all.length ? String(end) : null,
          has_more: end < all.length,
        };
        return Promise.resolve(response);
      },
    },
  };
}

const roots: readonly NotionGovernedRoot[] = [
  {
    rootRef: familyRootRef,
    notionObject: { kind: 'page', id: familyRootId },
    displayPath: 'Family Shared',
    policy: {
      scope: 'family_shared',
      sensitivity: 'family_shared',
      protectedClass: 'none',
    },
  },
  {
    rootRef: privateRootRef,
    notionObject: { kind: 'page', id: privateChildId },
    displayPath: 'Personal',
    policy: {
      scope: 'family_shared',
      sensitivity: 'restricted',
      protectedClass: 'none',
    },
  },
  {
    rootRef: legalRootRef,
    notionObject: { kind: 'page', id: legalChildId },
    displayPath: 'Legal Holds',
    policy: {
      scope: 'legal',
      sensitivity: 'protected',
      protectedClass: 'legal_hold',
    },
  },
];
const access = {
  brainScopes: ['family_shared' as const],
  rootRefs: [familyRootRef],
};

function setup() {
  const sdk = new CountingNotionSdk();
  const provider = new NotionKnowledgeProvider(
    new OfficialNotionRetrievalClient(sdk),
    { roots },
  );
  const fetchView = (
    view: ProviderViewRequest,
    pageId = longPageId,
  ): Promise<ProviderViewResult> =>
    provider.fetchView(
      { providerRecordId: providerRecordId(pageId), access, view },
      new AbortController().signal,
    );
  return { sdk, provider, fetchView };
}

function section(headingRef: string): ProviderViewRequest {
  return { kind: 'section', headingRef, expectedProviderVersion: pageEdited };
}

function headingRefOf(name: string): string {
  const value = headingIds.get(name);
  if (value === undefined) throw new Error(`no fixture heading ${name}`);
  return value;
}

const hiddenMarkers = [
  'FICTIONAL_GARDEN_CHILD_BODY',
  'FICTIONAL_NESTED_CHILD_BODY',
  'FICTIONAL_PRIVATE',
  'FICTIONAL_LEGAL',
  'FICTIONAL_DATABASE_ROW_BODY',
  'Fictional seed list',
  'FICTIONAL_MENTIONED_TITLE',
  'FICTIONAL_TEXT_FROM_ANOTHER_PAGE',
];

describe('Notion full view (security review SR-1, SR-18)', () => {
  it('T-1, T-3: never inlines a child page or child database, and returns authorized child pages as references', async () => {
    const { sdk, fetchView } = setup();

    const result = await fetchView({ kind: 'full' });

    expect(result.kind).toBe('full');
    if (result.kind !== 'full') return;
    const content = result.record.content;
    expect(content).toContain('[Child page: Fictional garden notes]');
    expect(content).toContain('[Child page: Fictional nested child]');
    for (const hidden of hiddenMarkers) {
      expect(JSON.stringify(result)).not.toContain(hidden);
    }
    expect(
      result.childRecords.map((child) => child.provenance.providerRecordId),
    ).toEqual([gardenChildId, nestedChildId]);
    for (const neverRead of [
      gardenChildId,
      nestedChildId,
      privateChildId,
      legalChildId,
      childDatabaseId,
      syncedDuplicate.id,
    ]) {
      expect(sdk.childCalls).not.toContain(neverRead);
    }
  });

  it('T-2: keeps a duplicate synced block only when its original is in the same area', async () => {
    const { sdk, provider } = setup();

    const record = await provider.fetch(
      { providerRecordId: providerRecordId(longPageId), access },
      new AbortController().signal,
    );

    expect(record.content).toContain('Same area synced text.');
    expect(record.content).not.toContain('FICTIONAL_TEXT_FROM_ANOTHER_PAGE');
    expect(sdk.blockCalls).toEqual([foreignSourceId, sameSourceId]);
    expect(sdk.childCalls).not.toContain(syncedDuplicate.id);
    expect(sdk.childCalls).toContain(sameAreaDuplicate.id);
  });

  it('T-35: renders a page mention as a placeholder, never its title', async () => {
    const { provider } = setup();
    const record = await provider.fetch(
      { providerRecordId: providerRecordId(longPageId), access },
      new AbortController().signal,
    );
    expect(record.content).toContain('See [page mention] for more.');
    expect(record.content).not.toContain('FICTIONAL_MENTIONED_TITLE');
  });

  it('keeps outside web links as Markdown links, never a Notion page address', async () => {
    const { provider } = setup();
    const record = await provider.fetch(
      { providerRecordId: providerRecordId(longPageId), access },
      new AbortController().signal,
    );
    expect(record.content).toContain(
      'Receipts live in the [fictional records folder](https://drive.google.com/drive/folders/FICTIONAL_FOLDER) and the fictional notes page.',
    );
    expect(record.content).toContain('https://example.com/fictional-guide');
    expect(record.content).not.toContain('notion.so');
  });
});

describe('Notion outline view', () => {
  it('reads only top-level blocks and lists headings with sizes and child pages', async () => {
    const { sdk, fetchView } = setup();

    const result = await fetchView({ kind: 'outline' });

    expect(result.kind).toBe('outline');
    if (result.kind !== 'outline') return;
    expect(result.record.content).toBe('');
    expect(result.record.provenance.providerVersion).toBe(pageEdited);
    expect(result.record.canonicalLocation).toEqual({
      provider: 'notion',
      containerRef: familyRootRef,
      displayPath: 'Family Shared / Fictional household plan',
    });
    expect(
      result.entries.map(({ headingRef, text: label, level }) => ({
        headingRef,
        text: label,
        level,
      })),
    ).toEqual([
      { headingRef: 'intro', text: '', level: 0 },
      { headingRef: headingRefOf('Part A'), text: 'Part A', level: 1 },
      ...[1, 2, 3].map((n) => ({
        headingRef: headingRefOf(`Section ${String(n)}`),
        text: `Section ${String(n)}`,
        level: 2,
      })),
      {
        headingRef: headingRefOf('Section 3 detail'),
        text: 'Section 3 detail',
        level: 3,
      },
      ...[4, 5, 6].map((n) => ({
        headingRef: headingRefOf(`Section ${String(n)}`),
        text: `Section ${String(n)}`,
        level: 2,
      })),
      { headingRef: headingRefOf('Part B'), text: 'Part B', level: 1 },
      ...[7, 8, 9, 10, 11, 12].map((n) => ({
        headingRef: headingRefOf(`Section ${String(n)}`),
        text: `Section ${String(n)}`,
        level: 2,
      })),
      { headingRef: headingRefOf('References'), text: 'References', level: 2 },
      {
        headingRef: headingRefOf('Toggle heading'),
        text: 'Toggle heading',
        level: 2,
      },
    ]);
    const section1 = result.entries.find((entry) => entry.text === 'Section 1');
    expect(section1?.hasNestedContent).toBe(true);
    expect(section1?.approxChars).toBeGreaterThan(30 * 20);
    expect(
      result.entries.find((entry) => entry.text === 'Part A')?.approxChars,
    ).toBeGreaterThan(6 * 30 * 20);

    // Child pages come back as their own records; a child page that is a
    // separately governed root the caller was not granted is left out.
    expect(
      result.childRecords.map((child) => ({
        id: child.provenance.providerRecordId,
        title: child.title,
        containerRef: child.canonicalLocation.containerRef,
      })),
    ).toEqual([
      {
        id: gardenChildId,
        title: 'Fictional garden notes',
        containerRef: familyRootRef,
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('FICTIONAL_PRIVATE');

    // One page read plus the paged top-level listing; nothing nested.
    expect(sdk.pageCalls).toEqual([longPageId]);
    expect(new Set(sdk.childCalls)).toEqual(new Set([longPageId]));
    expect(sdk.childCalls).toHaveLength(Math.ceil(topLevel.length / 100));
  });

  it('refuses a page outside the granted roots like a full fetch', async () => {
    const { fetchView } = setup();
    await expect(
      fetchView({ kind: 'outline' }, hiddenPageId),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});

describe('Notion section view', () => {
  it('returns the blocks from the heading to the next heading of the same or higher level, with their children', async () => {
    const { sdk, fetchView } = setup();

    const result = await fetchView(section(headingRefOf('Section 3')));

    expect(result.kind).toBe('section');
    if (result.kind !== 'section') return;
    const lines = result.record.content.split('\n');
    expect(lines[0]).toBe('## Section 3');
    expect(lines).toContain('Section 3 fictional line 30.');
    expect(lines).toContain('### Section 3 detail');
    expect(lines).toContain('Section 3 toggle two deepest note');
    expect(result.record.content).not.toContain('Section 2 ');
    expect(result.record.content).not.toContain('Section 4');
    expect(result.entry).toMatchObject({ text: 'Section 3', level: 2 });

    // The listing stops once the section has ended.
    expect(sdk.pageCalls).toEqual([longPageId]);
    expect(sdk.childCalls.filter((call) => call === longPageId)).toHaveLength(
      2,
    );
    expect(sdk.childCalls).toHaveLength(2 + 4);
  });

  it('ends a level 1 section only at the next level 1 heading', async () => {
    const { fetchView } = setup();
    const result = await fetchView(section(headingRefOf('Part A')));
    if (result.kind !== 'section') throw new Error('expected a section');
    expect(result.record.content).toContain('Section 6 fictional line 30.');
    expect(result.record.content).not.toContain('Part B');
  });

  it('returns the introduction before the first heading', async () => {
    const { fetchView } = setup();
    const result = await fetchView(section('intro'));
    if (result.kind !== 'section') throw new Error('expected a section');
    expect(result.record.content).toBe(
      'Fictional introduction to the household plan.',
    );
    expect(result.entry).toMatchObject({ headingRef: 'intro', level: 0 });
  });

  it('includes the children of a toggleable heading', async () => {
    const { fetchView } = setup();
    const result = await fetchView(section(headingRefOf('Toggle heading')));
    if (result.kind !== 'section') throw new Error('expected a section');
    expect(result.record.content).toBe(
      '## Toggle heading\nInside the toggle heading.',
    );
  });

  it('returns references, never the content of other records', async () => {
    const { sdk, fetchView } = setup();

    const result = await fetchView(section(headingRefOf('References')));
    if (result.kind !== 'section') throw new Error('expected a section');
    const content = result.record.content;

    expect(content).toContain('[Child page: Fictional garden notes]');
    expect(content).toContain('[Child page: Fictional nested child]');
    expect(content).toContain('[Database]');
    expect(content).toContain('See [page mention] for more.');
    expect(content).toContain('Synced original fictional text.');
    expect(content).toContain('Same area synced text.');
    // SR-21: a toggleable heading does not end the enclosing section.
    expect(content).toContain('## Toggle heading\nInside the toggle heading.');
    expect(content).toContain('After the toggle heading.');
    for (const hidden of hiddenMarkers) {
      expect(JSON.stringify(result)).not.toContain(hidden);
    }
    expect(
      result.childRecords.map((child) => child.provenance.providerRecordId),
    ).toEqual([gardenChildId, nestedChildId]);
    for (const neverRead of [
      gardenChildId,
      nestedChildId,
      privateChildId,
      childDatabaseId,
      legalChildId,
      syncedDuplicate.id,
      hiddenPageId,
    ]) {
      expect(sdk.childCalls).not.toContain(neverRead);
    }
  });

  it('reports a changed page as stale before reading any blocks', async () => {
    const { sdk, fetchView } = setup();
    const result = await fetchView({
      kind: 'section',
      headingRef: headingRefOf('Section 1'),
      expectedProviderVersion: '2042-01-01T00:00:00.000Z',
    });
    expect(result.kind).toBe('stale');
    expect(result.record.content).toBe('');
    expect(result.record.provenance.providerVersion).toBe(pageEdited);
    expect(sdk.childCalls).toEqual([]);
  });

  it('refuses a heading reference that is not a top-level heading of this page', async () => {
    const { fetchView } = setup();
    const paragraphId = topLevel[0]?.id ?? '';
    for (const ref of [paragraphId, '40000000-0000-4000-8000-999999999999']) {
      await expect(fetchView(section(ref))).rejects.toMatchObject({
        code: 'not_found',
        details: { reason: 'section_not_found' },
      });
    }
  });

  it('uses far fewer provider calls for outline and section than for the full page', async () => {
    const full = setup();
    await full.provider.fetch(
      { providerRecordId: providerRecordId(longPageId), access },
      new AbortController().signal,
    );
    const views = setup();
    await views.fetchView({ kind: 'outline' });
    const outlineCalls = views.sdk.totalCalls;
    await views.fetchView(section(headingRefOf('Section 3')));
    const sectionCalls = views.sdk.totalCalls - outlineCalls;

    // Recorded in the pull request: full, outline, section.
    expect({
      full: full.sdk.totalCalls,
      outline: outlineCalls,
      section: sectionCalls,
    }).toEqual({ full: 62, outline: 6, section: 7 });
  });
});

describe('Notion full view reads nested blocks ahead (G3 B6 timeouts)', () => {
  it('reads sibling children concurrently, at most three at a time, and keeps page order', async () => {
    const baseline = await setup().fetchView({ kind: 'full' });

    const { sdk, fetchView } = setup();
    const list = sdk.blocks.children.list;
    let inFlight = 0;
    let maxInFlight = 0;
    (sdk.blocks.children as { list: typeof list }).list = async (args) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      try {
        return await list(args);
      } finally {
        inFlight -= 1;
      }
    };

    const result = await fetchView({ kind: 'full' });

    expect(result).toEqual(baseline);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(3);
  });
});

describe('Notion database rows keep their fields (Tester retest, 2026-12-06)', () => {
  const rowsSourceId = '10000000-0000-4000-8000-000000000301';
  const rowsDatabaseId = '10000000-0000-4000-8000-000000000302';
  const rowId = '10000000-0000-4000-8000-000000000303';
  const rowsRootRef = 'notion://development/fictional-shifts';

  function rowSetup(bodyBlocks: BlockObjectResponse[]) {
    const row = {
      ...page(rowId, 'Fictional morning shift', {
        type: 'data_source_id',
        data_source_id: rowsSourceId,
        database_id: rowsDatabaseId,
      }),
      properties: {
        Name: {
          id: 'title',
          type: 'title',
          title: [text('Fictional morning shift') as never],
        },
        Date: {
          id: 'd',
          type: 'date',
          date: {
            start: '2042-02-03T06:00:00.000Z',
            end: '2042-02-03T10:00:00.000Z',
            time_zone: null,
          },
        },
        Station: {
          id: 's',
          type: 'select',
          select: { id: 'x', name: 'Fictional station', color: 'default' },
        },
        Pay: { id: 'p', type: 'number', number: 42.5 },
        Confirmed: { id: 'c', type: 'checkbox', checkbox: true },
        Notes: { id: 'n', type: 'rich_text', rich_text: [] },
        Linked: {
          id: 'l',
          type: 'relation',
          relation: [{ id: '10000000-0000-4000-8000-000000000399' }],
          has_more: false,
        },
      },
    } as unknown as PageObjectResponse;
    const sdk: NotionSdkClient = {
      apiVersion: NOTION_API_VERSION,
      search: () => Promise.reject(new Error('unexpected synthetic search')),
      pages: {
        retrieve: (args) =>
          args.page_id === rowId
            ? Promise.resolve(row)
            : Promise.reject(new Error('SYNTHETIC_PRIVATE_NOTION_FAILURE')),
      },
      dataSources: {
        retrieve: () => Promise.reject(new Error('unexpected data source')),
      },
      databases: {
        retrieve: () => Promise.reject(new Error('unexpected database')),
      },
      blocks: {
        retrieve: () => Promise.reject(new Error('unexpected block')),
        children: {
          list: () =>
            Promise.resolve({
              type: 'block',
              block: {},
              object: 'list',
              results: bodyBlocks,
              next_cursor: null,
              has_more: false,
            } as ListBlockChildrenResponse),
        },
      },
    };
    const provider = new NotionKnowledgeProvider(
      new OfficialNotionRetrievalClient(sdk),
      {
        roots: [
          {
            rootRef: rowsRootRef,
            notionObject: { kind: 'data_source', id: rowsSourceId },
            displayPath: 'Fictional shifts',
            policy: {
              scope: 'family_shared',
              sensitivity: 'family_shared',
              protectedClass: 'none',
            },
          },
        ],
      },
    );
    const rowAccess = {
      brainScopes: ['family_shared' as const],
      rootRefs: [rowsRootRef],
    };
    return { provider, rowAccess };
  }

  it('shows a row with no body as its fields plus an empty-body marker', async () => {
    const { provider, rowAccess } = rowSetup([]);
    const result = await provider.fetchView(
      {
        providerRecordId: providerRecordId(rowId),
        access: rowAccess,
        view: { kind: 'full' },
      },
      new AbortController().signal,
    );
    expect(result.kind).toBe('full');
    if (result.kind !== 'full') return;
    expect(result.record.content).toBe(
      [
        '**Properties**',
        '- Date: 2042-02-03T06:00:00.000Z to 2042-02-03T10:00:00.000Z',
        '- Station: Fictional station',
        '- Pay: 42.5',
        '- Confirmed: Yes',
        '- Linked: 1 linked page',
        '',
        '_(This page has no body text.)_',
      ].join('\n'),
    );
    expect(result.record.content).not.toContain('000000000399');
  });

  it('puts the fields before the body, and keeps the raw body for writes', async () => {
    const { provider, rowAccess } = rowSetup([
      paragraph(rowId, 'Fictional handover note'),
    ]);
    const viewed = await provider.fetchView(
      {
        providerRecordId: providerRecordId(rowId),
        access: rowAccess,
        view: { kind: 'full' },
      },
      new AbortController().signal,
    );
    if (viewed.kind !== 'full') throw new Error('expected full view');
    expect(viewed.record.content).toMatch(
      /^\*\*Properties\*\*\n- Date: .+\n[\s\S]*\n\nFictional handover note$/u,
    );
    const raw = await provider.fetch(
      { providerRecordId: providerRecordId(rowId), access: rowAccess },
      new AbortController().signal,
    );
    expect(raw.content).toBe('Fictional handover note');
    // A full read's token must name the body writes compare against.
    expect(viewed.writeBody).toBe(raw.content);
  });

  it('reports the raw empty body for writes when it shows the empty-body marker', async () => {
    const { provider, rowAccess } = rowSetup([]);
    const viewed = await provider.fetchView(
      {
        providerRecordId: providerRecordId(rowId),
        access: rowAccess,
        view: { kind: 'full' },
      },
      new AbortController().signal,
    );
    if (viewed.kind !== 'full') throw new Error('expected full view');
    expect(viewed.writeBody).toBe('');
  });
});
