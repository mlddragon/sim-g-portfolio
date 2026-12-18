import { createHash } from 'node:crypto';

import type { PageObjectResponse } from '@notionhq/client';
import { APIErrorCode, APIResponseError } from '@notionhq/client';
import { describe, expect, it } from 'vitest';

import {
  NOTION_API_VERSION,
  type NotionMutationSdkClient,
  type NotionRetrievalClient,
} from '../../../src/adapters/notion/notion-client.js';
import {
  NotionMutableKnowledgeProvider,
  type NotionMutationTarget,
} from '../../../src/adapters/notion/notion-mutations.js';
import type { NotionGovernedRoot } from '../../../src/adapters/notion/notion-scope-guard.js';
import { DomainError } from '../../../src/domain/errors.js';
import {
  operationId,
  providerRecordId,
} from '../../../src/domain/identifiers.js';
import type { TargetIntegrity } from '../../../src/ports/knowledge-provider.js';

// Brain adoption amendment, section 4.3: writes to existing page-tree pages
// that carry no gateway properties. Fictional pages only.

const legacyDataSourceId = '30000000-0000-4000-8000-000000000001';
const ledgerDataSourceId = '30000000-0000-4000-8000-000000000002';
const rootPageId = '30000000-0000-4000-8000-000000000010';
const otherRootPageId = '30000000-0000-4000-8000-000000000011';
const pageId = '30000000-0000-4000-8000-000000000101';
const childOfOtherRootId = '30000000-0000-4000-8000-000000000102';
const ledgerRowId = '30000000-0000-4000-8000-000000000103';
const outsidePageId = '30000000-0000-4000-8000-000000000104';
const legacyRootRef = 'notion://development/gateway-records';
const treeRootRef = 'notion://development/family-shared';
const otherRootRef = 'notion://development/parent-stewardship';
const ledgerRootRef = 'notion://development/gig-ledger';
const originalBody = 'Synthetic picnic plan.\n\nBring the blue blanket.';
const startVersion = '2042-02-01T10:00:00.000Z';

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

interface FakePage {
  id: string;
  parent:
    | { type: 'page_id'; page_id: string }
    | { type: 'data_source_id'; data_source_id: string; database_id: string }
    | { type: 'workspace'; workspace: true };
  title: string;
  titleKey: string;
  markdown: string;
  version: string;
  inTrash: boolean;
}

const user = {
  object: 'user',
  id: '20000000-0000-4000-8000-000000000001',
} as const;

function richText(content: string) {
  return {
    type: 'text' as const,
    text: { content, link: null },
    annotations: {
      bold: false,
      italic: false,
      strikethrough: false,
      underline: false,
      code: false,
      color: 'default' as const,
    },
    plain_text: content,
    href: null,
  };
}

/** A small, stateful stand-in for the Notion pages API. */
class FakeNotion implements NotionMutationSdkClient, NotionRetrievalClient {
  readonly apiVersion = NOTION_API_VERSION;
  readonly pagesById = new Map<string, FakePage>();
  readonly writes: string[] = [];
  readonly updateCalls: Array<Record<string, unknown>> = [];
  readonly markdownUpdateCalls: Array<Record<string, unknown>> = [];
  #clock = 0;
  /** Runs once, just before the next write: an outside edit races us. */
  beforeNextWrite: (() => void) | undefined;
  /** The next markdown write lands but its response is lost. */
  loseNextMarkdownResponse = false;
  /** The next markdown write is lost before it lands (a dropped request). */
  dropNextMarkdownWrite = false;
  /** The next write is refused by Notion. */
  refuseNextWrite: APIResponseError | undefined;

  constructor() {
    this.add({
      id: pageId,
      parent: { type: 'page_id', page_id: rootPageId },
      title: 'Synthetic picnic plan',
      titleKey: 'title',
      markdown: originalBody,
      version: startVersion,
      inTrash: false,
    });
    this.add({
      id: childOfOtherRootId,
      parent: { type: 'page_id', page_id: otherRootPageId },
      title: 'Synthetic budget notes',
      titleKey: 'title',
      markdown: 'Synthetic budget.',
      version: startVersion,
      inTrash: false,
    });
    this.add({
      id: ledgerRowId,
      parent: {
        type: 'data_source_id',
        data_source_id: ledgerDataSourceId,
        database_id: '30000000-0000-4000-8000-000000000020',
      },
      title: 'Synthetic gig',
      titleKey: 'Name',
      markdown: 'Synthetic gig body.',
      version: startVersion,
      inTrash: false,
    });
    this.add({
      id: outsidePageId,
      parent: { type: 'workspace', workspace: true },
      title: 'Synthetic unregistered page',
      titleKey: 'title',
      markdown: 'Outside every root.',
      version: startVersion,
      inTrash: false,
    });
  }

  add(page: FakePage): void {
    this.pagesById.set(page.id, page);
  }

  page(id: string): FakePage {
    const found = this.pagesById.get(id);
    if (found === undefined) throw new Error('synthetic_missing_page');
    return found;
  }

  private tick(page: FakePage): void {
    this.#clock += 1;
    page.version = `2042-02-01T10:${String(this.#clock).padStart(2, '0')}:00.000Z`;
  }

  private beforeWrite(): void {
    const hook = this.beforeNextWrite;
    this.beforeNextWrite = undefined;
    hook?.();
    const refusal = this.refuseNextWrite;
    this.refuseNextWrite = undefined;
    if (refusal !== undefined) throw refusal;
  }

  /** Someone edits the page in Notion, outside SIM-G. */
  outsideEdit(id: string, markdown: string): void {
    const page = this.page(id);
    page.markdown = markdown;
    this.tick(page);
  }

  response(page: FakePage): PageObjectResponse {
    return {
      object: 'page',
      id: page.id,
      created_time: '2042-01-01T00:00:00.000Z',
      last_edited_time: page.version,
      in_trash: page.inTrash,
      archived: page.inTrash,
      is_archived: page.inTrash,
      is_locked: false,
      url: `https://www.notion.so/${page.id.replaceAll('-', '')}`,
      public_url: null,
      parent: page.parent,
      properties: {
        [page.titleKey]: {
          id: 'title',
          type: 'title',
          title: [richText(page.title)],
        },
      },
      icon: null,
      cover: null,
      created_by: user,
      last_edited_by: user,
    };
  }

  readonly createCalls: Array<Record<string, unknown>> = [];
  /** The next create lands but its response is lost. */
  loseNextCreateResponse = false;
  /** Creates drop a leading "# " heading, as Notion did in Tester's QA3 run. */
  stripLeadingHeadingOnCreate = false;
  /**
   * Markdown replacements drop a leading "# " heading too: PR 227's
   * replace_content restore left the heading missing on dev QA (2026-12-13).
   */
  stripLeadingHeadingOnReplace = false;
  readonly blockAppendCalls: Array<Record<string, unknown>> = [];

  readonly pages: NotionMutationSdkClient['pages'] = {
    create: (args) => {
      this.createCalls.push(args);
      this.beforeWrite();
      const parent = (args as { parent: { type: string; page_id?: string } })
        .parent;
      if (parent.type !== 'page_id' || parent.page_id === undefined) {
        throw new Error('synthetic_unexpected_parent');
      }
      const title = (
        args as {
          properties: { title: { title: { text: { content: string } }[] } };
        }
      ).properties.title.title
        .map((item) => item.text.content)
        .join('');
      const page: FakePage = {
        id: '30000000-0000-4000-8000-000000000201',
        parent: { type: 'page_id', page_id: parent.page_id },
        title,
        titleKey: 'title',
        markdown: this.stripLeadingHeadingOnCreate
          ? (args as { markdown: string }).markdown.replace(/^# [^\n]+\n+/u, '')
          : (args as { markdown: string }).markdown,
        version: startVersion,
        inTrash: false,
      };
      this.add(page);
      this.tick(page);
      if (this.loseNextCreateResponse) {
        this.loseNextCreateResponse = false;
        return Promise.reject(new Error('synthetic_socket_reset'));
      }
      return Promise.resolve(this.response(page));
    },
    retrieve: (args) => {
      const page = this.pagesById.get(args.page_id);
      if (page === undefined) {
        return Promise.reject(
          new APIResponseError({
            code: APIErrorCode.ObjectNotFound,
            status: 404,
            message: 'synthetic not found',
            headers: {},
            rawBodyText: '{}',
            additional_data: undefined,
            request_id: undefined,
          }),
        );
      }
      return Promise.resolve(this.response(page));
    },
    update: (args) => {
      this.updateCalls.push(args);
      this.beforeWrite();
      const page = this.page(args.page_id);
      const properties = (args as { properties?: Record<string, unknown> })
        .properties;
      if (properties !== undefined) {
        for (const [key, value] of Object.entries(properties)) {
          if (key !== page.titleKey) throw new Error('synthetic_bad_property');
          const title = (value as { title: { text: { content: string } }[] })
            .title;
          page.title = title.map((item) => item.text.content).join('');
        }
      }
      if ((args as { in_trash?: boolean }).in_trash === true) {
        page.inTrash = true;
      }
      this.writes.push(`update:${page.id}`);
      this.tick(page);
      return Promise.resolve(this.response(page));
    },
    retrieveMarkdown: (args) => {
      const page = this.page(args.page_id);
      return Promise.resolve({
        object: 'page_markdown',
        id: page.id,
        markdown: page.markdown,
        truncated: false,
        unknown_block_ids: [],
      });
    },
    updateMarkdown: (args) => {
      this.markdownUpdateCalls.push(args);
      this.beforeWrite();
      if (this.dropNextMarkdownWrite) {
        this.dropNextMarkdownWrite = false;
        return Promise.reject(new Error('synthetic_socket_reset'));
      }
      const page = this.page(args.page_id);
      if (args.type === 'replace_content') {
        page.markdown = this.stripLeadingHeadingOnReplace
          ? args.replace_content.new_str.replace(/^# [^\n]+\n+/u, '')
          : args.replace_content.new_str;
      } else if (args.type === 'insert_content') {
        page.markdown = `${page.markdown}${args.insert_content.content}`;
      } else {
        throw new Error('synthetic_unsupported_markdown_write');
      }
      this.writes.push(`markdown:${page.id}`);
      this.tick(page);
      if (this.loseNextMarkdownResponse) {
        this.loseNextMarkdownResponse = false;
        return Promise.reject(new Error('synthetic_socket_reset'));
      }
      return Promise.resolve({
        object: 'page_markdown',
        id: page.id,
        markdown: page.markdown,
        truncated: false,
        unknown_block_ids: [],
      });
    },
  };

  readonly blocks: NonNullable<NotionMutationSdkClient['blocks']> = {
    children: {
      append: (args) => {
        this.blockAppendCalls.push(args);
        this.beforeWrite();
        const page = this.page(args.block_id);
        const [block] = args.children as Array<{
          type: string;
          heading_1?: { rich_text: { text: { content: string } }[] };
        }>;
        const position = (args as { position?: { type: string } }).position;
        if (
          args.children.length !== 1 ||
          block?.type !== 'heading_1' ||
          block.heading_1 === undefined ||
          position?.type !== 'start'
        ) {
          throw new Error('synthetic_unsupported_block_append');
        }
        const text = block.heading_1.rich_text
          .map((item) => item.text.content)
          .join('');
        // Notion reads top-level blocks back one line break apart.
        page.markdown = `# ${text}\n${page.markdown}`;
        this.writes.push(`blocks:${page.id}`);
        this.tick(page);
        return Promise.resolve({} as never);
      },
    },
  };

  readonly dataSources: NotionMutationSdkClient['dataSources'] = {
    query: () => Promise.reject(new Error('synthetic_query_unused')),
  };

  searchPages(): ReturnType<NotionRetrievalClient['searchPages']> {
    return Promise.resolve({ pages: [], hasMore: false, sourceComplete: true });
  }

  retrievePage(): ReturnType<NotionRetrievalClient['retrievePage']> {
    return Promise.reject(new Error('synthetic_retrieve_page_unused'));
  }

  /** Follows the live parent links, so a moved page resolves where it is now. */
  retrieveParent(
    object: Parameters<NotionRetrievalClient['retrieveParent']>[0],
  ): ReturnType<NotionRetrievalClient['retrieveParent']> {
    const page =
      object.kind === 'page' ? this.pagesById.get(object.id) : undefined;
    if (page === undefined) return Promise.resolve({ kind: 'terminal' });
    const parent = page.parent;
    return Promise.resolve(
      parent.type === 'page_id'
        ? { kind: 'page', id: parent.page_id }
        : parent.type === 'data_source_id'
          ? { kind: 'data_source', id: parent.data_source_id }
          : { kind: 'terminal' },
    );
  }

  listBlockChildren(): ReturnType<NotionRetrievalClient['listBlockChildren']> {
    return Promise.resolve({ blocks: [], hasMore: false });
  }
}

const familyPolicy = {
  scope: 'family_shared',
  sensitivity: 'family_shared',
  protectedClass: 'none',
} as const;

const roots: NotionGovernedRoot[] = [
  {
    rootRef: legacyRootRef,
    notionObject: { kind: 'data_source', id: legacyDataSourceId },
    displayPath: 'Gateway records',
    policy: familyPolicy,
  },
  {
    rootRef: treeRootRef,
    notionObject: { kind: 'page', id: rootPageId },
    displayPath: 'Family Shared',
    policy: familyPolicy,
  },
  {
    rootRef: otherRootRef,
    notionObject: { kind: 'page', id: otherRootPageId },
    displayPath: 'Parent & Stewardship',
    policy: {
      scope: 'parent_and_stewardship',
      sensitivity: 'parent_and_stewardship',
      protectedClass: 'none',
    },
  },
  {
    rootRef: ledgerRootRef,
    notionObject: { kind: 'data_source', id: ledgerDataSourceId },
    displayPath: 'Gig ledger',
    policy: familyPolicy,
  },
];

const legacyTarget: NotionMutationTarget = {
  rootRef: legacyRootRef,
  propertyIds: {
    title: 'title',
    operationMarker: 'gateway_operation',
    contentType: 'gateway_content_type',
    contentHash: 'gateway_content_hash',
  },
};

const familyAccess = {
  brainScopes: ['family_shared'] as const,
  rootRefs: [treeRootRef],
};

function provider(notion: FakeNotion) {
  return new NotionMutableKnowledgeProvider(notion, notion, {
    roots,
    mutationTargets: [legacyTarget],
  });
}

const adopt: TargetIntegrity = {
  contentHash: sha256(originalBody),
  fullRead: true,
};
const read = (body: string, fullRead = true): TargetIntegrity => ({
  contentHash: sha256(body),
  fullRead,
});
const signal = () => new AbortController().signal;

function append(
  integrity: TargetIntegrity | undefined,
  overrides: Record<string, unknown> = {},
) {
  return {
    operationId: operationId('op_tree_append_001'),
    access: familyAccess,
    providerRecordId: providerRecordId(pageId),
    expectedProviderVersion: startVersion,
    content: '\n\nAlso bring lemonade.',
    ...(integrity === undefined ? {} : { integrity }),
    ...overrides,
  };
}

function replace(integrity: TargetIntegrity | undefined, content: string) {
  return {
    operationId: operationId('op_tree_update_001'),
    access: familyAccess,
    providerRecordId: providerRecordId(pageId),
    expectedProviderVersion: startVersion,
    mutation: { mode: 'replace' as const, replacement: { content } },
    ...(integrity === undefined ? {} : { integrity }),
  };
}

function trash(integrity: TargetIntegrity | undefined) {
  return {
    operationId: operationId('op_tree_trash_001'),
    access: familyAccess,
    providerRecordId: providerRecordId(pageId),
    expectedProviderVersion: startVersion,
    ...(integrity === undefined ? {} : { integrity }),
  };
}

async function rejection(promise: Promise<unknown>): Promise<DomainError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DomainError) return error;
    throw error;
  }
  throw new Error('expected a rejection');
}

describe('adopt-on-write for page-tree pages (amendment 4.3)', () => {
  it('adopts an unfingerprinted page by appending, verifying, and reporting the new version and hash', async () => {
    const notion = new FakeNotion();
    const result = await provider(notion).append(append(adopt), signal());

    const expectedBody = `${originalBody}\n\nAlso bring lemonade.`;
    expect(notion.page(pageId).markdown).toBe(expectedBody);
    // No property is written: page-tree pages cannot carry gateway markers.
    expect(notion.updateCalls).toEqual([]);
    expect(notion.markdownUpdateCalls).toEqual([
      {
        page_id: pageId,
        type: 'insert_content',
        insert_content: {
          content: '\n\nAlso bring lemonade.',
          position: { type: 'end' },
        },
        allow_async: false,
      },
    ]);
    expect(result).toEqual({
      outcome: 'completed',
      record: {
        provider: 'notion',
        providerRecordId: pageId,
        providerVersion: notion.page(pageId).version,
        canonicalLocation: {
          provider: 'notion',
          containerRef: treeRootRef,
          displayPath: 'Family Shared / Synthetic picnic plan',
        },
        integrityHash: sha256(expectedBody),
        integrityBasis: 'fingerprint',
      },
    });
  });

  it('confirms an append Notion reads back with escaped characters and list marks (Tester prod QA, 2026-12-15)', async () => {
    const notion = new FakeNotion();
    const original = notion.pages.updateMarkdown.bind(notion.pages);
    notion.pages.updateMarkdown = async (args) => {
      const response = await original(args);
      // Notion escapes plain-text "_" and renders "*" bullets as "-".
      const page = notion.page(pageId);
      page.markdown = `${originalBody}\n## Run run\\_2026\\_12\\_15\n- synthetic\\_role, applied`;
      return { ...response, markdown: page.markdown };
    };
    const result = await provider(notion).append(
      append(adopt, {
        content: '\n\n## Run run_2026_12_15\n\n* synthetic_role, applied',
      }),
      signal(),
    );
    expect(result).toMatchObject({
      outcome: 'completed',
      record: { integrityHash: sha256(notion.page(pageId).markdown) },
    });
  });

  it('still reports unknown when the appended words differ', async () => {
    const notion = new FakeNotion();
    const original = notion.pages.updateMarkdown.bind(notion.pages);
    notion.pages.updateMarkdown = async (args) => {
      const response = await original(args);
      const page = notion.page(pageId);
      page.markdown = `${originalBody}\nSomething else entirely.`;
      return { ...response, markdown: page.markdown };
    };
    const result = await provider(notion).append(append(adopt), signal());
    expect(result).toMatchObject({ outcome: 'unknown' });
  });

  it('refuses a page with no fingerprint and no client version, without writing', async () => {
    const notion = new FakeNotion();
    const error = await rejection(
      provider(notion).append(append(undefined), signal()),
    );
    expect(error).toMatchObject({
      code: 'invalid_request',
      details: { reason: 'version_required' },
    });
    expect(notion.writes).toEqual([]);
  });

  it('refuses with stale_version when the page changed after the version the client read', async () => {
    const notion = new FakeNotion();
    notion.outsideEdit(pageId, `${originalBody}\n\nSteward added napkins.`);
    const error = await rejection(
      provider(notion).append(append(adopt), signal()),
    );
    expect(error).toMatchObject({
      code: 'idempotency_conflict',
      retryable: false,
      details: { reason: 'stale_version' },
    });
    expect(notion.writes).toEqual([]);
  });

  it('refuses with stale_version when the page changes between the checks and the write', async () => {
    const notion = new FakeNotion();
    let reads = 0;
    const retrieve = notion.pages.retrieve;
    // The second read (the refresh just before writing) sees an outside edit.
    (notion.pages as { retrieve: typeof retrieve }).retrieve = (args) => {
      reads += 1;
      if (reads === 2) notion.outsideEdit(pageId, 'Overwritten elsewhere.');
      return retrieve(args);
    };
    const error = await rejection(
      provider(notion).append(append(adopt), signal()),
    );
    expect(error.details['reason']).toBe('stale_version');
    expect(notion.writes).toEqual([]);
  });

  it('refuses with stale_version when the client also sent a body hash that no longer matches', async () => {
    const notion = new FakeNotion();
    const error = await rejection(
      provider(notion).append(append(read('Another body.')), signal()),
    );
    expect(error.details['reason']).toBe('stale_version');
    expect(notion.writes).toEqual([]);
  });

  it('replaces a leaf page after a full read, never allowing Notion to delete content', async () => {
    const notion = new FakeNotion();
    const result = await provider(notion).update(
      replace(read(originalBody), 'Synthetic picnic moved indoors.'),
      signal(),
    );
    expect(result).toMatchObject({
      outcome: 'completed',
      record: { integrityHash: sha256('Synthetic picnic moved indoors.') },
    });
    // Child pages and databases are never deleted by a replacement.
    expect(notion.markdownUpdateCalls).toEqual([
      {
        page_id: pageId,
        type: 'replace_content',
        replace_content: {
          new_str: 'Synthetic picnic moved indoors.',
          allow_deleting_content: false,
        },
        allow_async: false,
      },
    ]);
  });

  it('T-13: refuses an outside edit made in the same minute (same version, different body)', async () => {
    const notion = new FakeNotion();
    notion.page(pageId).markdown = `${originalBody}\n\nSame-minute edit.`;
    const error = await rejection(
      provider(notion).append(append(adopt), signal()),
    );
    expect(error).toMatchObject({
      code: 'idempotency_conflict',
      details: { reason: 'stale_version' },
    });
    expect(notion.writes).toEqual([]);
  });

  it('T-5: refuses a full replace authorized only by an outline, section or truncated read', async () => {
    const notion = new FakeNotion();
    const error = await rejection(
      provider(notion).update(
        replace(read(originalBody, false), 'Replaced from a section.'),
        signal(),
      ),
    );
    expect(error).toMatchObject({
      code: 'provider_capability_unsupported',
      details: { reason: 'full_read_required' },
    });
    expect(notion.writes).toEqual([]);
    // An append needs no full read.
    await expect(
      provider(notion).append(append(read(originalBody, false)), signal()),
    ).resolves.toMatchObject({ outcome: 'completed' });
  });

  it('renames a page through its title property only', async () => {
    const notion = new FakeNotion();
    const result = await provider(notion).update(
      {
        operationId: operationId('op_tree_rename_001'),
        access: familyAccess,
        providerRecordId: providerRecordId(pageId),
        expectedProviderVersion: startVersion,
        mutation: { mode: 'patch', patch: { title: 'Synthetic beach plan' } },
        integrity: adopt,
      },
      signal(),
    );
    expect(notion.updateCalls).toEqual([
      {
        page_id: pageId,
        properties: {
          title: {
            title: [
              { type: 'text', text: { content: 'Synthetic beach plan' } },
            ],
          },
        },
      },
    ]);
    expect(notion.markdownUpdateCalls).toEqual([]);
    expect(result).toMatchObject({
      outcome: 'completed',
      record: {
        canonicalLocation: {
          displayPath: 'Family Shared / Synthetic beach plan',
        },
        integrityHash: sha256(originalBody),
      },
    });
  });

  it.each([
    [
      'a child page',
      '<page url="https://www.notion.so/30000000000040008000000000000999">Child</page>',
    ],
    [
      'a child database',
      '<database url="https://www.notion.so/30000000000040008000000000000998">Ledger</database>',
    ],
    [
      'a synced block',
      '<synced_block url="https://www.notion.so/x">Shared</synced_block>',
    ],
    [
      'an unsupported block',
      '<unknown url="https://www.notion.so/y" alt="embed"/>',
    ],
  ])(
    'T-4: refuses to replace or trash a page holding %s, sending no write',
    async (_label, structure) => {
      const notion = new FakeNotion();
      notion.page(pageId).markdown = `Synthetic hub.\n${structure}`;
      const body = notion.page(pageId).markdown;
      const blocked = await rejection(
        provider(notion).update(replace(read(body), 'Flattened.'), signal()),
      );
      expect(blocked).toMatchObject({
        code: 'provider_capability_unsupported',
        details: { reason: 'use_append_or_section_edit' },
      });
      const trashed = await rejection(
        provider(notion).trash(trash(read(body)), signal()),
      );
      expect(trashed.details['reason']).toBe('record_has_child_pages');
      expect(notion.writes).toEqual([]);
      // Appending to a hub page is still fine.
      await expect(
        provider(notion).append(append(read(body)), signal()),
      ).resolves.toMatchObject({ outcome: 'completed' });
      expect(
        notion.markdownUpdateCalls.some((call) =>
          JSON.stringify(call).includes('"allow_deleting_content":true'),
        ),
      ).toBe(false);
    },
  );

  it('moves a leaf page to the trash and verifies it', async () => {
    const notion = new FakeNotion();
    const result = await provider(notion).trash(trash(adopt), signal());
    expect(notion.page(pageId).inTrash).toBe(true);
    expect(notion.updateCalls).toEqual([{ page_id: pageId, in_trash: true }]);
    expect(result).toMatchObject({
      outcome: 'completed',
      record: {
        integrityHash: sha256(originalBody),
        integrityBasis: 'fingerprint',
      },
    });
  });

  it('treats a page outside the caller’s roots, or outside every root, as not found', async () => {
    const notion = new FakeNotion();
    for (const id of [childOfOtherRootId, outsidePageId]) {
      const error = await rejection(
        provider(notion).append(
          append(adopt, { providerRecordId: providerRecordId(id) }),
          signal(),
        ),
      );
      expect(error.code).toBe('not_found');
    }
    expect(notion.writes).toEqual([]);
  });

  it('never writes a root page itself or a typed database row', async () => {
    const notion = new FakeNotion();
    notion.add({
      id: rootPageId,
      parent: { type: 'workspace', workspace: true },
      title: 'Family Shared',
      titleKey: 'title',
      markdown: 'Root.',
      version: startVersion,
      inTrash: false,
    });
    const rootWrite = await rejection(
      provider(notion).append(
        append(adopt, { providerRecordId: providerRecordId(rootPageId) }),
        signal(),
      ),
    );
    expect(rootWrite).toMatchObject({
      code: 'provider_capability_unsupported',
      details: { reason: 'record_not_writable' },
    });
    const ledgerWrite = await rejection(
      provider(notion).append(
        append(adopt, {
          providerRecordId: providerRecordId(ledgerRowId),
          access: { brainScopes: ['family_shared'], rootRefs: [ledgerRootRef] },
        }),
        signal(),
      ),
    );
    expect(ledgerWrite.details['reason']).toBe('record_not_writable');
    expect(notion.writes).toEqual([]);
  });

  it('returns unknown with a reconciliation key when the response to a landed write is lost, and reconciles it by body hash', async () => {
    const notion = new FakeNotion();
    notion.loseNextMarkdownResponse = true;
    const gateway = provider(notion);
    const result = await gateway.update(
      replace(adopt, 'Synthetic picnic, final.'),
      signal(),
    );
    expect(result.outcome).toBe('unknown');
    if (result.outcome !== 'unknown') throw new Error('unreachable');
    expect(result.reconciliationKey).toEqual(expect.any(String));
    const reconciled = await gateway.reconcile(
      {
        operationId: operationId('op_tree_update_001'),
        operation: 'update',
        access: familyAccess,
        providerRecordId: providerRecordId(pageId),
        ...(result.reconciliationKey === undefined
          ? {}
          : { reconciliationKey: result.reconciliationKey }),
      },
      signal(),
    );
    expect(reconciled).toMatchObject({
      outcome: 'completed',
      record: {
        providerRecordId: pageId,
        integrityHash: sha256('Synthetic picnic, final.'),
        integrityBasis: 'fingerprint',
      },
    });
    // Someone else changes it afterwards: the proof is gone, never "not found".
    notion.outsideEdit(pageId, 'Changed again elsewhere.');
    await expect(
      gateway.reconcile(
        {
          operationId: operationId('op_tree_update_001'),
          operation: 'update',
          access: familyAccess,
          providerRecordId: providerRecordId(pageId),
          ...(result.reconciliationKey === undefined
            ? {}
            : { reconciliationKey: result.reconciliationKey }),
        },
        signal(),
      ),
    ).resolves.toEqual({ outcome: 'inconclusive' });
  });

  it('SR-6: reconciles a write that never landed as not found, by the pre-write body hash', async () => {
    const notion = new FakeNotion();
    notion.dropNextMarkdownWrite = true;
    const gateway = provider(notion);
    const result = await gateway.append(append(adopt), signal());
    expect(result.outcome).toBe('unknown');
    if (result.outcome !== 'unknown') throw new Error('unreachable');
    expect(notion.page(pageId).markdown).toBe(originalBody);
    await expect(
      gateway.reconcile(
        {
          operationId: operationId('op_tree_append_001'),
          operation: 'append',
          access: familyAccess,
          providerRecordId: providerRecordId(pageId),
          ...(result.reconciliationKey === undefined
            ? {}
            : { reconciliationKey: result.reconciliationKey }),
        },
        signal(),
      ),
    ).resolves.toEqual({ outcome: 'not_found' });
  });

  it('passes a Notion refusal through as a safe provider failure', async () => {
    const notion = new FakeNotion();
    notion.refuseNextWrite = new APIResponseError({
      code: APIErrorCode.RestrictedResource,
      status: 403,
      message: 'synthetic restricted',
      headers: {},
      rawBodyText: '{}',
      additional_data: undefined,
      request_id: undefined,
    });
    const error = await rejection(
      provider(notion).append(append(adopt), signal()),
    );
    expect(error).toMatchObject({
      code: 'provider_unavailable',
      details: {
        reason:
          'notion_mutation_request_failed_update_content_restricted_resource',
      },
    });
  });
});

describe('legacy gateway databases keep their property markers', () => {
  it('refuses a legacy page without marker properties whatever the client read', async () => {
    const notion = new FakeNotion();
    const legacyPageId = '30000000-0000-4000-8000-000000000105';
    notion.add({
      id: legacyPageId,
      parent: {
        type: 'data_source_id',
        data_source_id: legacyDataSourceId,
        database_id: '30000000-0000-4000-8000-000000000021',
      },
      title: 'Synthetic legacy record',
      titleKey: 'title',
      markdown: 'Legacy body.',
      version: startVersion,
      inTrash: false,
    });
    // The fake carries no marker properties, so the legacy path refuses it
    // as unmanaged whatever integrity the gateway sends.
    const error = await rejection(
      provider(notion).append(
        {
          ...append(read('Legacy body.')),
          providerRecordId: providerRecordId(legacyPageId),
          access: { brainScopes: ['family_shared'], rootRefs: [legacyRootRef] },
        },
        signal(),
      ),
    );
    expect(error.details['reason']).toBe('invalid_notion_record_metadata');
    expect(notion.writes).toEqual([]);
  });
});

describe('inspection and observation of page-tree pages', () => {
  it('calls an unfingerprinted page-tree page adoptable, with its version and body hash', async () => {
    const notion = new FakeNotion();
    await expect(
      provider(notion).inspectRecord(providerRecordId(pageId), signal()),
    ).resolves.toEqual({
      integrity: 'adoptable',
      providerVersion: startVersion,
      contentHash: sha256(originalBody),
    });
    await expect(
      provider(notion).inspectRecord(providerRecordId(ledgerRowId), signal()),
    ).resolves.toEqual({ integrity: 'not_writable' });
  });

  it('observes a fingerprinted page, reading its body only when its version moved', async () => {
    const notion = new FakeNotion();
    const gateway = provider(notion);
    await expect(
      gateway.observeRecord(
        {
          providerRecordId: providerRecordId(pageId),
          knownProviderVersion: startVersion,
        },
        signal(),
      ),
    ).resolves.toEqual({
      state: 'present',
      rootRef: treeRootRef,
      providerVersion: startVersion,
      legacyMarkers: false,
    });
    notion.outsideEdit(pageId, 'Edited elsewhere.');
    await expect(
      gateway.observeRecord(
        {
          providerRecordId: providerRecordId(pageId),
          knownProviderVersion: startVersion,
        },
        signal(),
      ),
    ).resolves.toEqual({
      state: 'present',
      rootRef: treeRootRef,
      providerVersion: notion.page(pageId).version,
      contentHash: sha256('Edited elsewhere.'),
      legacyMarkers: false,
    });
    notion.page(pageId).inTrash = true;
    await expect(
      gateway.observeRecord(
        {
          providerRecordId: providerRecordId(pageId),
          knownProviderVersion: startVersion,
        },
        signal(),
      ),
    ).resolves.toEqual({ state: 'missing' });
  });
});

describe('creating records under a page root (amendment 4.3)', () => {
  function create(overrides: Record<string, unknown> = {}) {
    return {
      operationId: operationId('op_tree_create_001'),
      access: familyAccess,
      title: 'Synthetic packing list',
      content: 'Synthetic tent, synthetic stove.',
      contentType: 'text/markdown',
      canonicalLocation: {
        provider: 'notion' as const,
        containerRef: treeRootRef,
      },
      policy: familyPolicy,
      ...overrides,
    };
  }

  it('creates a plain child page with no custom properties and verifies it', async () => {
    const notion = new FakeNotion();
    const gateway = provider(notion);
    expect(gateway.acceptsCreate(treeRootRef)).toBe(true);
    const result = await gateway.create(create(), signal());
    expect(notion.createCalls).toEqual([
      {
        parent: { type: 'page_id', page_id: rootPageId },
        properties: {
          title: {
            title: [
              { type: 'text', text: { content: 'Synthetic packing list' } },
            ],
          },
        },
        markdown: 'Synthetic tent, synthetic stove.',
        allow_async: false,
      },
    ]);
    expect(result).toMatchObject({
      outcome: 'completed',
      record: {
        provider: 'notion',
        providerRecordId: '30000000-0000-4000-8000-000000000201',
        canonicalLocation: {
          containerRef: treeRootRef,
          displayPath: 'Family Shared / Synthetic packing list',
        },
        integrityHash: sha256('Synthetic tent, synthetic stove.'),
        integrityBasis: 'fingerprint',
      },
    });
  });

  it('puts back a leading heading Notion dropped on create, as a heading block, and verifies the whole body (Tester dev QA, 2026-12-13)', async () => {
    const notion = new FakeNotion();
    notion.stripLeadingHeadingOnCreate = true;
    notion.stripLeadingHeadingOnReplace = true;
    const body = '# Fixture\nSynthetic tent, synthetic stove.';
    const result = await provider(notion).create(
      create({ content: body }),
      signal(),
    );
    expect(result).toMatchObject({
      outcome: 'completed',
      record: { integrityHash: sha256(body) },
    });
    expect(notion.blockAppendCalls).toHaveLength(1);
    expect(notion.markdownUpdateCalls).toHaveLength(0);
    expect(
      notion.pagesById.get('30000000-0000-4000-8000-000000000201')?.markdown,
    ).toBe(body);
  });

  it("puts the heading back on a multi-paragraph body and confirms it despite Notion's block separators (Tester dev QA, 2026-12-14)", async () => {
    const notion = new FakeNotion();
    notion.stripLeadingHeadingOnCreate = true;
    const body = '# Fixture\n\nSynthetic tent.\n\nSynthetic stove.';
    // Notion reads blocks back one line break apart.
    const original = notion.pages.create.bind(notion.pages);
    notion.pages.create = async (args) => {
      const response = await original({
        ...args,
        markdown: (args as { markdown: string }).markdown.replace(
          /\n{2,}/gu,
          '\n',
        ),
      });
      return response;
    };
    const result = await provider(notion).create(
      create({ content: body }),
      signal(),
    );
    const held = '# Fixture\nSynthetic tent.\nSynthetic stove.';
    expect(
      notion.pagesById.get('30000000-0000-4000-8000-000000000201')?.markdown,
    ).toBe(held);
    // The fingerprint names what Notion holds, which reconciliation reads.
    expect(result).toMatchObject({
      outcome: 'completed',
      record: { integrityHash: sha256(held) },
    });
  });

  it('confirms a multi-paragraph create that differs only in block separators', async () => {
    const notion = new FakeNotion();
    const original = notion.pages.create.bind(notion.pages);
    notion.pages.create = async (args) =>
      await original({
        ...args,
        markdown: (args as { markdown: string }).markdown.replace(
          /\n{2,}/gu,
          '\n',
        ),
      });
    const result = await provider(notion).create(
      create({ content: 'Synthetic tent.\n\nSynthetic stove.\n' }),
      signal(),
    );
    expect(result).toMatchObject({
      outcome: 'completed',
      record: { integrityHash: sha256('Synthetic tent.\nSynthetic stove.\n') },
    });
    expect(notion.blockAppendCalls).toHaveLength(0);
  });

  it('never confirms a create whose words differ', async () => {
    const notion = new FakeNotion();
    const original = notion.pages.create.bind(notion.pages);
    notion.pages.create = async (args) =>
      await original({
        ...args,
        markdown: 'Synthetic tent.\nSynthetic lamp.',
      });
    const result = await provider(notion).create(
      create({ content: 'Synthetic tent.\n\nSynthetic stove.' }),
      signal(),
    );
    expect(result).toMatchObject({ outcome: 'unknown' });
  });

  it('refuses a page root the caller cannot write or whose policy differs', async () => {
    const notion = new FakeNotion();
    await expect(
      provider(notion).create(
        create({
          canonicalLocation: { provider: 'notion', containerRef: otherRootRef },
        }),
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      provider(notion).create(
        create({ policy: { ...familyPolicy, protectedClass: 'protected' } }),
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(notion.createCalls).toEqual([]);
  });

  it('reports a lost create response as unknown, and never claims it landed or not', async () => {
    const notion = new FakeNotion();
    notion.loseNextCreateResponse = true;
    const gateway = provider(notion);
    const result = await gateway.create(create(), signal());
    expect(result.outcome).toBe('unknown');
    if (result.outcome !== 'unknown') throw new Error('unreachable');
    await expect(
      gateway.reconcile(
        {
          operationId: operationId('op_tree_create_001'),
          operation: 'create',
          access: familyAccess,
          ...(result.reconciliationKey === undefined
            ? {}
            : { reconciliationKey: result.reconciliationKey }),
        },
        signal(),
      ),
    ).resolves.toEqual({ outcome: 'inconclusive' });
  });
});

describe('placement of new records (amendment 4.4, security review SR-12)', () => {
  const sectionId = '30000000-0000-4000-8000-000000000301';
  const deepPageId = '30000000-0000-4000-8000-000000000302';
  const unregisteredRowId = '30000000-0000-4000-8000-000000000303';
  const rowSubpageId = '30000000-0000-4000-8000-000000000304';
  const trashedPageId = '30000000-0000-4000-8000-000000000305';

  function placementNotion(): FakeNotion {
    const notion = new FakeNotion();
    const page = (
      id: string,
      parent: FakePage['parent'],
      title: string,
      inTrash = false,
    ) => {
      notion.add({
        id,
        parent,
        title,
        titleKey: 'title',
        markdown: 'Synthetic body.',
        version: startVersion,
        inTrash,
      });
    };
    page(rootPageId, { type: 'workspace', workspace: true }, 'Family Shared');
    page(
      otherRootPageId,
      { type: 'workspace', workspace: true },
      'Parent & Stewardship',
    );
    page(
      sectionId,
      { type: 'page_id', page_id: rootPageId },
      'Synthetic meals',
    );
    page(
      deepPageId,
      { type: 'page_id', page_id: sectionId },
      'Synthetic menus',
    );
    page(
      unregisteredRowId,
      {
        type: 'data_source_id',
        data_source_id: '30000000-0000-4000-8000-000000000099',
        database_id: '30000000-0000-4000-8000-000000000098',
      },
      'Synthetic row',
    );
    page(
      rowSubpageId,
      { type: 'page_id', page_id: ledgerRowId },
      'Synthetic note',
    );
    page(
      trashedPageId,
      { type: 'page_id', page_id: rootPageId },
      'Synthetic old',
      true,
    );
    return notion;
  }

  const resolve = (notion: FakeNotion, id: string) =>
    provider(notion).resolvePlacement(providerRecordId(id), signal());

  it('resolves a page in a page tree to its nearest root by a fresh ancestry walk', async () => {
    const notion = placementNotion();
    await expect(resolve(notion, deepPageId)).resolves.toEqual({
      kind: 'page',
      providerRecordId: deepPageId,
      rootRef: treeRootRef,
    });
    await expect(resolve(notion, rootPageId)).resolves.toEqual({
      kind: 'page',
      providerRecordId: rootPageId,
      rootRef: treeRootRef,
    });
  });

  it('T-27: follows a page moved to another root, never a remembered location', async () => {
    const notion = placementNotion();
    notion.page(sectionId).parent = {
      type: 'page_id',
      page_id: otherRootPageId,
    };
    await expect(resolve(notion, deepPageId)).resolves.toEqual({
      kind: 'page',
      providerRecordId: deepPageId,
      rootRef: otherRootRef,
    });
  });

  it('tells a row of a registered database from a row of an unregistered one', async () => {
    const notion = placementNotion();
    await expect(resolve(notion, ledgerRowId)).resolves.toEqual({
      kind: 'database_row',
      providerRecordId: ledgerRowId,
      rootRef: ledgerRootRef,
    });
    await expect(resolve(notion, unregisteredRowId)).resolves.toEqual({
      kind: 'unregistered_database_row',
    });
    await expect(resolve(notion, rowSubpageId)).resolves.toEqual({
      kind: 'unsupported_parent',
    });
  });

  it('reports trashed and missing pages as not found, and pages outside every root apart', async () => {
    const notion = placementNotion();
    await expect(resolve(notion, trashedPageId)).resolves.toEqual({
      kind: 'not_found',
    });
    await expect(
      resolve(notion, '30000000-0000-4000-8000-000000000999'),
    ).resolves.toEqual({ kind: 'not_found' });
    await expect(resolve(notion, outsidePageId)).resolves.toEqual({
      kind: 'outside_roots',
    });
  });

  function placedCreate(parentRecordId: string) {
    return {
      operationId: operationId('op_tree_place_001'),
      access: familyAccess,
      title: 'Synthetic weekly menu',
      content: 'Synthetic soup on Monday.',
      contentType: 'text/markdown',
      canonicalLocation: {
        provider: 'notion' as const,
        containerRef: treeRootRef,
      },
      policy: familyPolicy,
      parentRecordId: providerRecordId(parentRecordId),
    };
  }

  it('creates the new page under the placed page and verifies its parent', async () => {
    const notion = placementNotion();
    const result = await provider(notion).create(
      placedCreate(deepPageId),
      signal(),
    );
    expect(notion.createCalls).toHaveLength(1);
    expect(notion.createCalls[0]).toMatchObject({
      parent: { type: 'page_id', page_id: deepPageId },
    });
    expect(result).toMatchObject({
      outcome: 'completed',
      record: {
        canonicalLocation: {
          containerRef: treeRootRef,
          displayPath: 'Family Shared / Synthetic weekly menu',
        },
      },
    });
  });

  it('SR-6: plans the write-ahead key a lost placed create reports, without writing', async () => {
    const notion = placementNotion();
    const gateway = provider(notion);
    const intent = await gateway.planCreate(placedCreate(deepPageId), signal());
    expect(notion.createCalls).toEqual([]);
    expect(intent?.reconciliationKey).toEqual(expect.any(String));
    notion.loseNextCreateResponse = true;
    const result = await gateway.create(placedCreate(deepPageId), signal());
    expect(result).toEqual({
      outcome: 'unknown',
      reconciliationKey: intent?.reconciliationKey,
    });
  });

  it('plans no intent for a create into a marker-carrying gateway database', async () => {
    const notion = placementNotion();
    const { parentRecordId: _parent, ...unplaced } = placedCreate(deepPageId);
    await expect(
      provider(notion).planCreate(
        {
          ...unplaced,
          access: { brainScopes: ['family_shared'], rootRefs: [legacyRootRef] },
          canonicalLocation: {
            provider: 'notion',
            containerRef: legacyRootRef,
          },
        },
        signal(),
      ),
    ).resolves.toBeUndefined();
  });

  it('re-walks the parent at write time and refuses one that moved out of the routed root', async () => {
    const notion = placementNotion();
    notion.page(sectionId).parent = {
      type: 'page_id',
      page_id: otherRootPageId,
    };
    await expect(
      provider(notion).create(placedCreate(deepPageId), signal()),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'placement_parent_moved' },
    });
    await expect(
      provider(notion).create(placedCreate(ledgerRowId), signal()),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(
      provider(notion).create(placedCreate(trashedPageId), signal()),
    ).rejects.toMatchObject({ code: 'invalid_request' });
    expect(notion.createCalls).toEqual([]);
  });
});

describe('write intent before a page-tree write (security review SR-6)', () => {
  it('plans exactly the reconciliation key a lost write would report, without writing', async () => {
    const notion = new FakeNotion();
    const gateway = provider(notion);
    const intent = await gateway.planTargetWrite(
      { operation: 'append', request: append(adopt) },
      signal(),
    );
    expect(intent?.reconciliationKey).toEqual(expect.any(String));
    expect(notion.writes).toEqual([]);
    notion.loseNextMarkdownResponse = true;
    const result = await gateway.append(append(adopt), signal());
    expect(result).toEqual({
      outcome: 'unknown',
      reconciliationKey: intent?.reconciliationKey,
    });
  });

  it('T-15 and T-16: the planned key proves a landed write, a missed one, or neither', async () => {
    const landed = new FakeNotion();
    const gateway = provider(landed);
    const intent = await gateway.planTargetWrite(
      { operation: 'update', request: replace(adopt, 'Synthetic final plan.') },
      signal(),
    );
    if (intent === undefined) throw new Error('expected an intent');
    const reconcile = (notion: FakeNotion) =>
      provider(notion).reconcile(
        {
          operationId: operationId('op_tree_update_001'),
          operation: 'update',
          access: familyAccess,
          providerRecordId: providerRecordId(pageId),
          reconciliationKey: intent.reconciliationKey,
        },
        signal(),
      );
    // Never landed: the body is still the one read before the write.
    await expect(reconcile(landed)).resolves.toEqual({ outcome: 'not_found' });
    // Landed (the response was lost after Notion applied it).
    landed.outsideEdit(pageId, 'Synthetic final plan.');
    await expect(reconcile(landed)).resolves.toMatchObject({
      outcome: 'completed',
      record: { integrityHash: sha256('Synthetic final plan.') },
    });
    // Neither: someone else changed it; a person decides, nothing repeats.
    landed.outsideEdit(pageId, 'Someone else rewrote it.');
    await expect(reconcile(landed)).resolves.toEqual({
      outcome: 'inconclusive',
    });
  });

  it('plans nothing for a gateway-database page, whose marker already anchors it', async () => {
    const notion = new FakeNotion();
    const legacyPageId = '30000000-0000-4000-8000-000000000106';
    notion.add({
      id: legacyPageId,
      parent: {
        type: 'data_source_id',
        data_source_id: legacyDataSourceId,
        database_id: '30000000-0000-4000-8000-000000000021',
      },
      title: 'Synthetic legacy record',
      titleKey: 'title',
      markdown: 'Legacy body.',
      version: startVersion,
      inTrash: false,
    });
    await expect(
      provider(notion).planTargetWrite(
        {
          operation: 'append',
          request: {
            ...append(undefined),
            providerRecordId: providerRecordId(legacyPageId),
            access: {
              brainScopes: ['family_shared'],
              rootRefs: [legacyRootRef],
            },
          },
        },
        signal(),
      ),
    ).resolves.toBeUndefined();
  });

  it('refuses a stale plan exactly as the write would', async () => {
    const notion = new FakeNotion();
    notion.outsideEdit(pageId, 'Changed before planning.');
    await expect(
      provider(notion).planTargetWrite(
        { operation: 'append', request: append(adopt) },
        signal(),
      ),
    ).rejects.toMatchObject({ details: { reason: 'stale_version' } });
  });
});
