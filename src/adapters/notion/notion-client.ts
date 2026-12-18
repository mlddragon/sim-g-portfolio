import {
  APIErrorCode,
  Client,
  ClientErrorCode,
  isHTTPResponseError,
  LogLevel,
  isFullBlock,
  isFullDataSource,
  isFullDatabase,
  isFullPage,
  isNotionClientError,
  type BlockObjectResponse,
  type PageObjectResponse,
  type RichTextItemResponse,
} from '@notionhq/client';

import type { ProviderUpstreamFailure } from '../../ports/knowledge-provider.js';
import {
  NotionRequestPacer,
  pacedFetch,
  type NotionFetch,
} from './notion-request-pacer.js';

export const NOTION_API_VERSION = '2026-03-11' as const;
export const NOTION_CLIENT_TIMEOUT_MS = 5_000;

// One pacer for the integration token, shared by every client in the process.
const sharedPacer = new NotionRequestPacer({ burst: 6, perSecond: 3 });
const pacing = {
  maxRetries: 2,
  maxWaitMs: 3_000,
  // Under the SDK's own per-request timeout (NOTION_CLIENT_TIMEOUT_MS).
  budgetMs: 4_500,
} as const;

type OfficialNotionFetch = NonNullable<
  NonNullable<ConstructorParameters<typeof Client>[0]>['fetch']
>;

export interface CreateOfficialNotionSdkClientOptions {
  readonly auth: string;
  /** Test/composition seam; production normally uses the SDK's global fetch. */
  readonly fetch?: OfficialNotionFetch;
  /** Test seam; production shares one pacer per process. */
  readonly pacer?: NotionRequestPacer;
}

export interface NotionSdkClient {
  readonly apiVersion: string;
  readonly search: Client['search'];
  readonly pages: Pick<Client['pages'], 'retrieve'>;
  readonly dataSources: Pick<Client['dataSources'], 'retrieve'>;
  readonly databases: Pick<Client['databases'], 'retrieve'>;
  readonly blocks: Pick<Client['blocks'], 'retrieve'> & {
    readonly children: Pick<Client['blocks']['children'], 'list'>;
  };
}

/** Narrow write surface used only by the Family Inbox projection adapter. */
export interface NotionFamilyInboxSdkClient {
  readonly apiVersion: string;
  readonly pages: Pick<Client['pages'], 'create' | 'retrieve' | 'update'>;
  readonly dataSources: Pick<Client['dataSources'], 'query'>;
}

/** Narrow SDK surface used only by governed record mutations. */
export interface NotionMutationSdkClient {
  readonly apiVersion: string;
  readonly pages: Pick<
    Client['pages'],
    'create' | 'retrieve' | 'update' | 'retrieveMarkdown' | 'updateMarkdown'
  >;
  readonly dataSources: Pick<Client['dataSources'], 'query'>;
  /**
   * Display names for a finding readout (owner request 2026-11-18). Optional:
   * without it, or without the integration's user capability, names are
   * left out.
   */
  readonly users?: Pick<Client['users'], 'retrieve'>;
  /**
   * Block inserts, used only to put back a leading heading Notion dropped
   * from a page SIM-G just created (Tester dev QA, 2026-12-13). Optional:
   * without it, such a create stays unconfirmed.
   */
  readonly blocks?: {
    readonly children: Pick<Client['blocks']['children'], 'append'>;
  };
}

function validAuth(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 8_192 ||
    value.trim() !== value
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 32 || codePoint === 127)) {
      return false;
    }
  }
  return true;
}

function createOfficialClient(
  options: CreateOfficialNotionSdkClientOptions,
): Client {
  const candidate: unknown = options;
  if (
    !isRecord(candidate) ||
    !validAuth(candidate['auth']) ||
    (candidate['fetch'] !== undefined &&
      typeof candidate['fetch'] !== 'function') ||
    (candidate['pacer'] !== undefined &&
      !(candidate['pacer'] instanceof NotionRequestPacer))
  ) {
    throw new TypeError('invalid_notion_client_configuration');
  }

  return new Client({
    auth: candidate['auth'],
    notionVersion: NOTION_API_VERSION,
    timeoutMs: NOTION_CLIENT_TIMEOUT_MS,
    retry: false,
    logLevel: LogLevel.ERROR,
    logger: () => undefined,
    fetch: pacedFetch(
      (candidate['fetch'] ?? globalThis.fetch) as unknown as NotionFetch,
      candidate['pacer'] ?? sharedPacer,
      pacing,
    ) as unknown as OfficialNotionFetch,
  });
}

/** Constructs the official SDK without exposing provider-specific options upstream. */
export function createOfficialNotionSdkClient(
  options: CreateOfficialNotionSdkClientOptions,
): NotionSdkClient {
  const client = createOfficialClient(options);

  return Object.freeze({
    apiVersion: NOTION_API_VERSION,
    search: client.search,
    pages: Object.freeze({ retrieve: client.pages.retrieve }),
    dataSources: Object.freeze({ retrieve: client.dataSources.retrieve }),
    databases: Object.freeze({ retrieve: client.databases.retrieve }),
    blocks: Object.freeze({
      retrieve: client.blocks.retrieve,
      children: Object.freeze({ list: client.blocks.children.list }),
    }),
  });
}

/** Constructs only the official methods needed to project safe approval state. */
export function createOfficialNotionFamilyInboxSdkClient(
  options: CreateOfficialNotionSdkClientOptions,
): NotionFamilyInboxSdkClient {
  const client = createOfficialClient(options);

  return Object.freeze({
    apiVersion: NOTION_API_VERSION,
    pages: Object.freeze({
      create: client.pages.create,
      retrieve: client.pages.retrieve,
      update: client.pages.update,
    }),
    dataSources: Object.freeze({ query: client.dataSources.query }),
  });
}

/** Constructs only the official methods required for governed record writes. */
export function createOfficialNotionMutationSdkClient(
  options: CreateOfficialNotionSdkClientOptions,
): NotionMutationSdkClient {
  const client = createOfficialClient(options);

  return Object.freeze({
    apiVersion: NOTION_API_VERSION,
    pages: Object.freeze({
      create: client.pages.create,
      retrieve: client.pages.retrieve,
      update: client.pages.update,
      retrieveMarkdown: client.pages.retrieveMarkdown,
      updateMarkdown: client.pages.updateMarkdown,
    }),
    dataSources: Object.freeze({ query: client.dataSources.query }),
    users: Object.freeze({ retrieve: client.users.retrieve }),
    blocks: Object.freeze({
      children: Object.freeze({ append: client.blocks.children.append }),
    }),
  });
}

export type NotionObjectReference = {
  readonly kind: 'page' | 'data_source' | 'database' | 'block';
  readonly id: string;
};

export type NotionParentReference =
  NotionObjectReference | { readonly kind: 'terminal' };

export interface NotionPageSnapshot {
  readonly id: string;
  readonly title: string;
  readonly createdTime: string;
  readonly updatedTime: string;
  readonly inTrash: boolean;
  readonly parent: NotionParentReference;
  /**
   * A database row's fields other than its title, as plain text, in the
   * database's order (Tester's retest, 2026-12-06: rows came back empty).
   * Absent for ordinary pages.
   */
  readonly properties?: readonly NotionPropertyValue[];
}

export interface NotionPropertyValue {
  readonly name: string;
  readonly value: string;
}

export interface NotionSearchPage {
  readonly pages: readonly NotionPageSnapshot[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
  readonly sourceComplete: boolean;
}

/**
 * What a block is, for outline and section views (amendment 4.5): headings
 * delimit sections; the rest point at other records and are never followed.
 */
export type NotionBlockRole =
  | {
      readonly kind: 'heading';
      readonly level: 1 | 2 | 3;
      /** A toggleable heading: its section is its own children. */
      readonly toggleable: boolean;
    }
  | { readonly kind: 'child_page'; readonly title: string }
  | { readonly kind: 'child_database'; readonly title: string }
  | { readonly kind: 'link_to_page' }
  /** A synced block that mirrors a block elsewhere, maybe on another page. */
  | { readonly kind: 'synced_reference'; readonly sourceBlockId: string }
  | { readonly kind: 'content' };

export interface NotionBlockSnapshot {
  readonly id: string;
  readonly text: string;
  readonly hasChildren: boolean;
  /** `text` with page and database mentions replaced by neutral markers. */
  readonly viewText: string;
  readonly role: NotionBlockRole;
  readonly createdTime: string;
  readonly updatedTime: string;
}

export interface NotionBlockPage {
  readonly blocks: readonly NotionBlockSnapshot[];
  readonly nextCursor?: string;
  readonly hasMore: boolean;
}

export interface NotionRetrievalClient {
  searchPages(
    request: {
      readonly query: string;
      readonly pageSize: number;
      readonly startCursor?: string;
    },
    signal: AbortSignal,
  ): Promise<NotionSearchPage>;
  retrievePage(
    pageId: string,
    signal: AbortSignal,
  ): Promise<NotionPageSnapshot>;
  retrieveParent(
    object: NotionObjectReference,
    signal: AbortSignal,
  ): Promise<NotionParentReference>;
  listBlockChildren(
    request: {
      readonly blockId: string;
      readonly pageSize: number;
      readonly startCursor?: string;
    },
    signal: AbortSignal,
  ): Promise<NotionBlockPage>;
}

/**
 * Notion reports object IDs dashed and lower case; configuration may use
 * other forms. Every comparison uses this canonical form, so a root written
 * differently can never silently fail to match.
 */
export function canonicalNotionId(id: string): string {
  const hex = id.replaceAll('-', '').toLowerCase();
  return /^[0-9a-f]{32}$/u.test(hex)
    ? `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
    : id;
}

/**
 * Why Notion failed, from a closed list, so logs and the caller can tell a
 * rate limit from a timeout, an outage or a request Notion refused.
 */
export type NotionUpstreamFailure = ProviderUpstreamFailure;

export class NotionClientFailure extends Error {
  readonly kind: 'not_found' | 'unavailable';
  readonly upstream: NotionUpstreamFailure;

  constructor(
    kind: 'not_found' | 'unavailable',
    upstream: NotionUpstreamFailure = 'unexpected_response',
  ) {
    super('notion_client_failure');
    this.name = 'NotionClientFailure';
    this.kind = kind;
    this.upstream = upstream;
  }
}

/** The closed upstream reason for any error the SDK threw. */
export function notionUpstreamFailure(error: unknown): NotionUpstreamFailure {
  if (error instanceof NotionClientFailure) return error.upstream;
  if (!isNotionClientError(error)) return 'network';
  if (!isHTTPResponseError(error)) {
    return error.code === ClientErrorCode.RequestTimeout
      ? 'timeout'
      : 'refused';
  }
  if (error.status === 429) return 'rate_limited';
  if (error.status === 401 || error.status === 403) return 'unauthorized';
  if (error.status >= 500) return 'server_error';
  return 'refused';
}

function cancellation(): DOMException {
  return new DOMException('Provider operation cancelled', 'AbortError');
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

async function withCancellation<T>(
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw cancellation();

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = (): void => {
      finish(() => {
        reject(cancellation());
      });
    };

    signal.addEventListener('abort', onAbort, { once: true });
    Promise.resolve()
      .then(run)
      .then(
        (value) => {
          finish(() => {
            resolve(value);
          });
        },
        (error: unknown) => {
          finish(() => {
            reject(
              error instanceof Error
                ? error
                : new NotionClientFailure('unavailable'),
            );
          });
        },
      );
  });
}

function mapParent(
  parent: PageObjectResponse['parent'],
): NotionParentReference {
  switch (parent.type) {
    case 'page_id':
      return { kind: 'page', id: parent.page_id };
    case 'data_source_id':
      return { kind: 'data_source', id: parent.data_source_id };
    case 'database_id':
      return { kind: 'database', id: parent.database_id };
    case 'block_id':
      return { kind: 'block', id: parent.block_id };
    case 'agent_id':
    case 'workspace':
      return { kind: 'terminal' };
  }
}

function richTextContent(items: readonly RichTextItemResponse[]): string {
  return items.map((item) => item.plain_text).join('');
}

function pageTitle(page: PageObjectResponse): string {
  for (const property of Object.values(page.properties)) {
    if (property.type === 'title') {
      const title = richTextContent(property.title).trim();
      if (title.length > 0) return title;
    }
  }
  return 'Untitled Notion page';
}

const maxPropertyCount = 64;
const maxPropertyValueChars = 1_000;

type PageProperty = PageObjectResponse['properties'][string];

function dateText(
  date: { readonly start: string; readonly end: string | null } | null,
): string {
  if (date === null) return '';
  return date.end === null ? date.start : `${date.start} to ${date.end}`;
}

/**
 * One field as plain text. Relations and people show counts or names only,
 * never provider IDs; empty fields are left out by the caller.
 */
function propertyText(property: PageProperty): string {
  switch (property.type) {
    case 'rich_text':
      return richTextContent(property.rich_text);
    case 'number':
      return property.number === null ? '' : String(property.number);
    case 'select':
      return property.select?.name ?? '';
    case 'status':
      return property.status?.name ?? '';
    case 'multi_select':
      return property.multi_select.map((option) => option.name).join(', ');
    case 'date':
      return dateText(property.date);
    case 'checkbox':
      return property.checkbox ? 'Yes' : 'No';
    case 'url':
      return property.url ?? '';
    case 'email':
      return property.email ?? '';
    case 'phone_number':
      return property.phone_number ?? '';
    case 'created_time':
      return property.created_time;
    case 'last_edited_time':
      return property.last_edited_time;
    case 'unique_id':
      return property.unique_id.number === null
        ? ''
        : `${property.unique_id.prefix ?? ''}${property.unique_id.prefix === null ? '' : '-'}${String(property.unique_id.number)}`;
    case 'people':
      return property.people
        .map((person) => ('name' in person ? (person.name ?? '') : ''))
        .filter((name) => name.length > 0)
        .join(', ');
    case 'relation':
      return property.relation.length === 0
        ? ''
        : `${String(property.relation.length)} linked page${property.relation.length === 1 ? '' : 's'}`;
    case 'files':
      return property.files.map((file) => file.name).join(', ');
    case 'formula': {
      const formula = property.formula;
      switch (formula.type) {
        case 'string':
          return formula.string ?? '';
        case 'number':
          return formula.number === null ? '' : String(formula.number);
        case 'boolean':
          return formula.boolean === null ? '' : formula.boolean ? 'Yes' : 'No';
        case 'date':
          return dateText(formula.date);
        default:
          return '';
      }
    }
    case 'rollup': {
      const rollup = property.rollup;
      switch (rollup.type) {
        case 'number':
          return rollup.number === null ? '' : String(rollup.number);
        case 'date':
          return dateText(rollup.date);
        case 'array':
          return `${String(rollup.array.length)} item${rollup.array.length === 1 ? '' : 's'}`;
        default:
          return '';
      }
    }
    default:
      return '';
  }
}

function rowProperties(
  page: PageObjectResponse,
): readonly NotionPropertyValue[] | undefined {
  if (
    page.parent.type !== 'data_source_id' &&
    page.parent.type !== 'database_id'
  ) {
    return undefined;
  }
  const values: NotionPropertyValue[] = [];
  for (const [name, property] of Object.entries(page.properties)) {
    if (property.type === 'title') continue;
    const value = propertyText(property).trim();
    if (value.length === 0) continue;
    values.push({
      name: name.slice(0, 200),
      value: value.slice(0, maxPropertyValueChars),
    });
    if (values.length === maxPropertyCount) break;
  }
  return values;
}

function projectPage(page: PageObjectResponse): NotionPageSnapshot {
  const properties = rowProperties(page);
  return {
    id: page.id,
    title: pageTitle(page),
    createdTime: page.created_time,
    updatedTime: page.last_edited_time,
    inTrash: page.in_trash,
    parent: mapParent(page.parent),
    ...(properties === undefined ? {} : { properties }),
  };
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function mentionMarker(
  item: Readonly<Record<string, unknown>>,
): string | undefined {
  if (item['type'] !== 'mention' || !isRecord(item['mention'])) {
    return undefined;
  }
  switch (item['mention']['type']) {
    case 'page':
      return '[page mention]';
    case 'database':
      return '[database mention]';
    default:
      return undefined;
  }
}

/**
 * An outside web link worth keeping in a body (Operator's household finance
 * check, 2026-12-13: a Drive folder link came back as its text alone). Only
 * absolute http(s) URLs off Notion's own domains, so a link never names a
 * Notion page the caller may not be able to read.
 */
function externalLink(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2_000) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  const host = url.hostname.toLowerCase();
  if (
    ['notion.so', 'notion.site', 'notion.com'].some(
      (domain) => host === domain || host.endsWith(`.${domain}`),
    )
  ) {
    return undefined;
  }
  return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
}

/** Markdown for linked text; a bare URL when the text is the URL itself. */
function linked(text: string, href: string): string {
  if (text.trim().length === 0 || text === href) return href;
  return `[${text.replaceAll('[', '\\[').replaceAll(']', '\\]')}](${href})`;
}

/**
 * With `neutralMentions`, a page or database mention renders as a marker,
 * not the mentioned record's title, which the caller may not be able to read.
 * Text linked to an outside web address keeps its URL as a Markdown link.
 */
function plainText(value: unknown, neutralMentions = false): string {
  if (!Array.isArray(value)) return '';
  return value
    .map((item: unknown) => {
      if (!isRecord(item)) return '';
      const marker = neutralMentions ? mentionMarker(item) : undefined;
      if (marker !== undefined) return marker;
      const text =
        typeof item['plain_text'] === 'string' ? item['plain_text'] : '';
      const href =
        item['type'] === 'text' ? externalLink(item['href']) : undefined;
      return href === undefined ? text : linked(text, href);
    })
    .join('');
}

/** A bookmark, embed or link preview: its caption linked to its address. */
function linkBlockText(
  payload: Readonly<Record<string, unknown>>,
  neutralMentions: boolean,
): string {
  const caption = plainText(payload['caption'], neutralMentions).trim();
  const href = externalLink(payload['url']);
  return href === undefined ? caption : linked(caption, href);
}

function payloadFor(
  block: BlockObjectResponse,
): Readonly<Record<string, unknown>> {
  const raw = block as unknown as Readonly<Record<string, unknown>>;
  const payload = raw[block.type];
  return isRecord(payload) ? payload : {};
}

function blockText(
  block: BlockObjectResponse,
  neutralMentions = false,
): string {
  const payload = payloadFor(block);
  const text = plainText(payload['rich_text'], neutralMentions).trim();

  switch (block.type) {
    case 'heading_1':
      return text.length === 0 ? '' : `# ${text}`;
    case 'heading_2':
      return text.length === 0 ? '' : `## ${text}`;
    case 'heading_3':
      return text.length === 0 ? '' : `### ${text}`;
    case 'heading_4':
      return text.length === 0 ? '' : `#### ${text}`;
    case 'bulleted_list_item':
      return text.length === 0 ? '' : `- ${text}`;
    case 'numbered_list_item':
      return text.length === 0 ? '' : `1. ${text}`;
    case 'to_do':
      return text.length === 0
        ? ''
        : `- [${payload['checked'] === true ? 'x' : ' '}] ${text}`;
    case 'quote':
      return text.length === 0 ? '' : `> ${text}`;
    case 'code': {
      if (text.length === 0) return '';
      const language =
        typeof payload['language'] === 'string' &&
        /^[a-z0-9_+-]{1,32}$/iu.test(payload['language'])
          ? payload['language']
          : '';
      return `\`\`\`${language}\n${text}\n\`\`\``;
    }
    case 'equation':
      return typeof payload['expression'] === 'string'
        ? payload['expression']
        : '';
    case 'divider':
      return '---';
    case 'child_page':
    case 'child_database':
      return typeof payload['title'] === 'string' ? payload['title'] : '';
    case 'table_row': {
      const cells = payload['cells'];
      return Array.isArray(cells)
        ? cells
            .map((cell: unknown) => plainText(cell, neutralMentions))
            .join(' | ')
        : '';
    }
    case 'bookmark':
    case 'embed':
    case 'link_preview':
      return linkBlockText(payload, neutralMentions);
    case 'image':
    case 'video':
    case 'pdf':
    case 'file':
    case 'audio':
      return plainText(payload['caption'], neutralMentions).trim();
    case 'meeting_notes':
    case 'transcription':
      return plainText(payload['title'], neutralMentions).trim();
    case 'callout':
    case 'paragraph':
    case 'template':
    case 'toggle':
      return text;
    case 'breadcrumb':
    case 'column':
    case 'column_list':
    case 'link_to_page':
    case 'synced_block':
    case 'tab':
    case 'table':
    case 'table_of_contents':
    case 'unsupported':
      return '';
  }
}

function blockRole(block: BlockObjectResponse): NotionBlockRole {
  const payload = payloadFor(block);
  const title = typeof payload['title'] === 'string' ? payload['title'] : '';
  const toggleable = payload['is_toggleable'] === true;
  switch (block.type) {
    case 'heading_1':
      return { kind: 'heading', level: 1, toggleable };
    case 'heading_2':
      return { kind: 'heading', level: 2, toggleable };
    case 'heading_3':
      return { kind: 'heading', level: 3, toggleable };
    case 'child_page':
      return { kind: 'child_page', title };
    case 'child_database':
      return { kind: 'child_database', title };
    case 'link_to_page':
      return { kind: 'link_to_page' };
    case 'synced_block': {
      const source = payload['synced_from'];
      if (source === null || source === undefined) return { kind: 'content' };
      // Anything but a block reference is treated as unresolvable.
      const sourceBlockId =
        isRecord(source) && typeof source['block_id'] === 'string'
          ? source['block_id']
          : '';
      return { kind: 'synced_reference', sourceBlockId };
    }
    default:
      return { kind: 'content' };
  }
}

function projectBlock(block: BlockObjectResponse): NotionBlockSnapshot {
  return {
    id: block.id,
    text: blockText(block),
    hasChildren: block.has_children,
    viewText: blockText(block, true),
    role: blockRole(block),
    createdTime: block.created_time,
    updatedTime: block.last_edited_time,
  };
}

export class OfficialNotionRetrievalClient implements NotionRetrievalClient {
  readonly #client: NotionSdkClient;

  constructor(client: NotionSdkClient) {
    if (client.apiVersion !== NOTION_API_VERSION) {
      throw new TypeError('invalid_notion_client_configuration');
    }
    this.#client = client;
  }

  async searchPages(
    request: {
      readonly query: string;
      readonly pageSize: number;
      readonly startCursor?: string;
    },
    signal: AbortSignal,
  ): Promise<NotionSearchPage> {
    const response = await this.call(signal, () =>
      this.#client.search({
        query: request.query,
        page_size: request.pageSize,
        filter: { property: 'object', value: 'page', in_trash: false },
        sort: { property: 'relevance' },
        ...(request.startCursor === undefined
          ? {}
          : { start_cursor: request.startCursor }),
      }),
    );
    const fullPages = response.results.filter(isFullPage);

    return {
      pages: fullPages.filter((page) => !page.in_trash).map(projectPage),
      hasMore: response.has_more,
      ...(response.next_cursor === null
        ? {}
        : { nextCursor: response.next_cursor }),
      sourceComplete:
        fullPages.length === response.results.length &&
        response.request_status?.type !== 'incomplete',
    };
  }

  async retrievePage(
    pageId: string,
    signal: AbortSignal,
  ): Promise<NotionPageSnapshot> {
    const response = await this.call(signal, () =>
      this.#client.pages.retrieve({ page_id: pageId }),
    );
    if (!isFullPage(response)) throw new NotionClientFailure('unavailable');
    return projectPage(response);
  }

  async retrieveParent(
    object: NotionObjectReference,
    signal: AbortSignal,
  ): Promise<NotionParentReference> {
    if (object.kind === 'page') {
      return (await this.retrievePage(object.id, signal)).parent;
    }

    if (object.kind === 'data_source') {
      const response = await this.call(signal, () =>
        this.#client.dataSources.retrieve({ data_source_id: object.id }),
      );
      if (!isFullDataSource(response)) {
        throw new NotionClientFailure('unavailable');
      }
      return mapParent(response.parent);
    }

    if (object.kind === 'database') {
      const response = await this.call(signal, () =>
        this.#client.databases.retrieve({ database_id: object.id }),
      );
      if (!isFullDatabase(response)) {
        throw new NotionClientFailure('unavailable');
      }
      return mapParent(response.parent);
    }

    const response = await this.call(signal, () =>
      this.#client.blocks.retrieve({ block_id: object.id }),
    );
    if (!isFullBlock(response)) throw new NotionClientFailure('unavailable');
    return mapParent(response.parent);
  }

  async listBlockChildren(
    request: {
      readonly blockId: string;
      readonly pageSize: number;
      readonly startCursor?: string;
    },
    signal: AbortSignal,
  ): Promise<NotionBlockPage> {
    const response = await this.call(signal, () =>
      this.#client.blocks.children.list({
        block_id: request.blockId,
        page_size: request.pageSize,
        ...(request.startCursor === undefined
          ? {}
          : { start_cursor: request.startCursor }),
      }),
    );
    const blocks = response.results.filter(isFullBlock);
    if (blocks.length !== response.results.length) {
      throw new NotionClientFailure('unavailable');
    }

    return {
      blocks: blocks.filter((block) => !block.in_trash).map(projectBlock),
      hasMore: response.has_more,
      ...(response.next_cursor === null
        ? {}
        : { nextCursor: response.next_cursor }),
    };
  }

  private async call<T>(
    signal: AbortSignal,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await withCancellation(signal, run);
    } catch (error) {
      if (isAbortError(error)) throw cancellation();
      if (error instanceof NotionClientFailure) throw error;
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        throw new NotionClientFailure('not_found', 'refused');
      }
      throw new NotionClientFailure(
        'unavailable',
        notionUpstreamFailure(error),
      );
    }
  }
}
