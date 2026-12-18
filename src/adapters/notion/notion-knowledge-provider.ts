import { DomainError } from '../../domain/errors.js';
import {
  introHeadingRef,
  type OutlineEntry,
} from '../../domain/record-views.js';
import type { BrainRecord, BrainRecordSummary } from '../../domain/records.js';
import type {
  FetchableKnowledgeProvider,
  ProviderFetchRequest,
  ProviderSearchRequest,
  ProviderSearchResponse,
  ProviderViewFetchRequest,
  ProviderViewRequest,
  ProviderViewResult,
  ViewableKnowledgeProvider,
} from '../../ports/knowledge-provider.js';
import {
  canonicalNotionId,
  NotionClientFailure,
  notionUpstreamFailure,
  type NotionUpstreamFailure,
  type NotionBlockSnapshot,
  type NotionPageSnapshot,
  type NotionParentReference,
  type NotionRetrievalClient,
} from './notion-client.js';
import { mapNotionRecord, mapNotionSummary } from './notion-record-mapper.js';
import {
  NotionScopeGuard,
  type NotionGovernedRoot,
  type SuspendedRoots,
} from './notion-scope-guard.js';

export type { NotionGovernedRoot } from './notion-scope-guard.js';

export interface NotionKnowledgeProviderOptions {
  readonly roots: readonly NotionGovernedRoot[];
  /** Roots the scheduled nesting check took out of service (SR-4). */
  readonly suspended?: SuspendedRoots;
  /** For tests: the clock the search budget reads. */
  readonly now?: () => number;
}

/**
 * Time a search spends checking candidates before it answers with what it
 * verified: under search_brain's 8 s provider budget, with room to return.
 */
const searchBudgetMs = 6_000;

const maxSearchLimit = 100;
const maxSearchPages = 100;
const blockPageSize = 100;
const maxBlockRequests = 1_024;
const maxBlockCount = 10_000;
const maxBlockDepth = 64;

interface BlockTraversalState {
  requests: number;
  blocks: number;
  /** Bounds concurrent block-children reads across the whole traversal. */
  readonly limiter?: ConcurrencyLimiter;
}

/**
 * Nested block reads in flight at once for one fetch. Notion's documented
 * average rate is three requests a second per integration; three in flight
 * keeps a large page well inside the fetch deadline without bursting past it.
 */
const nestedReadConcurrency = 3;

/** A minimal FIFO semaphore: `run` waits for a free slot, then runs. */
class ConcurrencyLimiter {
  #active = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(readonly limit: number) {}

  async run<Value>(task: () => Promise<Value>): Promise<Value> {
    if (this.#active >= this.limit) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    this.#active += 1;
    try {
      return await task();
    } finally {
      this.#active -= 1;
      this.#waiting.shift()?.();
    }
  }
}

function invalidRequest(): DomainError {
  return new DomainError('invalid_request', false, {
    reason: 'invalid_provider_search_request',
  });
}

function notFound(): DomainError {
  return new DomainError('not_found', false, {
    reason: 'record_not_found',
  });
}

/**
 * `upstream` says why (a closed list: rate_limited, timeout, server_error,
 * refused, unauthorized, network, unexpected_response), so a caller and the
 * logs can tell a rate limit from an outage (Tester's retest, 2026-12-06).
 */
function unavailable(
  upstream: NotionUpstreamFailure = 'unexpected_response',
): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'notion_request_failed',
    upstream,
  });
}

/**
 * A database row's fields come first, then its body (Tester's retest,
 * 2026-12-06: a row with fields but no body came back as empty content). A
 * row or page without body text says so, so an empty body is never mistaken
 * for an empty or unread record.
 */
export const emptyBodyMarker = '_(This page has no body text.)_';

function rowContent(page: NotionPageSnapshot, body: string): string {
  const fields =
    page.properties === undefined || page.properties.length === 0
      ? undefined
      : [
          '**Properties**',
          ...page.properties.map(
            (property) =>
              `- ${property.name}: ${property.value.replace(/\s*\n\s*/gu, ' ')}`,
          ),
        ].join('\n');
  const text = body.length === 0 ? emptyBodyMarker : body;
  return fields === undefined ? text : `${fields}\n\n${text}`;
}

function sectionNotFound(): DomainError {
  return new DomainError('not_found', false, { reason: 'section_not_found' });
}

function invalidView(): DomainError {
  return new DomainError('invalid_request', false, {
    reason: 'invalid_view_request',
  });
}

const headingRefPattern = /^[A-Za-z0-9-]{1,64}$/u;

function copyViewRequest(view: unknown): ProviderViewRequest {
  if (typeof view !== 'object' || view === null) throw invalidView();
  const candidate = view as Readonly<Record<string, unknown>>;
  if (candidate['kind'] === 'outline') return { kind: 'outline' };
  if (candidate['kind'] === 'full') return { kind: 'full' };
  const headingRef = candidate['headingRef'];
  const expected = candidate['expectedProviderVersion'];
  if (
    candidate['kind'] !== 'section' ||
    typeof headingRef !== 'string' ||
    !headingRefPattern.test(headingRef) ||
    typeof expected !== 'string' ||
    expected.length === 0 ||
    expected.length > 256
  ) {
    throw invalidView();
  }
  return { kind: 'section', headingRef, expectedProviderVersion: expected };
}

function headingLevel(block: NotionBlockSnapshot): 1 | 2 | 3 | undefined {
  return block.role.kind === 'heading' ? block.role.level : undefined;
}

/**
 * A heading that ends sections. Section boundaries are defined over
 * top-level blocks only (security review SR-21): headings nested in toggles
 * or columns are content. A toggleable heading is a section whose body is
 * its own children, so it ends no other section.
 */
function boundaryLevel(block: NotionBlockSnapshot): 1 | 2 | 3 | undefined {
  return block.role.kind === 'heading' && !block.role.toggleable
    ? block.role.level
    : undefined;
}

function isToggleable(block: NotionBlockSnapshot): boolean {
  return block.role.kind === 'heading' && block.role.toggleable;
}

/** Where a section starting at `index` ends among top-level blocks. */
function sectionEnd(
  blocks: readonly NotionBlockSnapshot[],
  index: number,
  level: 0 | 1 | 2 | 3,
): number {
  const start = blocks[index];
  if (start !== undefined && isToggleable(start)) return index + 1;
  for (
    let next = level === 0 ? index : index + 1;
    next < blocks.length;
    next += 1
  ) {
    const nextLevel = boundaryLevel(blocks[next] as NotionBlockSnapshot);
    if (nextLevel !== undefined && (level === 0 || nextLevel <= level)) {
      return next;
    }
  }
  return blocks.length;
}

function headingText(block: NotionBlockSnapshot): string {
  return block.viewText.replace(/^#{1,3} /u, '');
}

/** Blocks whose children belong to this page and may be read for a view. */
function followsChildren(block: NotionBlockSnapshot): boolean {
  return (
    block.hasChildren &&
    (block.role.kind === 'content' || block.role.kind === 'heading')
  );
}

function knownLines(blocks: readonly NotionBlockSnapshot[]): number {
  const lines = blocks
    .map((block) => block.viewText)
    .filter((line) => line.length > 0);
  return lines.join('\n').length;
}

/** Top-level outline: preamble and level 1 to 3 headings with known sizes. */
function outlineEntries(
  blocks: readonly NotionBlockSnapshot[],
): OutlineEntry[] {
  const entries: OutlineEntry[] = [];
  const intro = blocks.slice(0, sectionEnd(blocks, 0, 0));
  if (intro.some((block) => block.viewText.length > 0 || block.hasChildren)) {
    entries.push({
      headingRef: introHeadingRef,
      text: '',
      level: 0,
      approxChars: knownLines(intro),
      hasNestedContent: intro.some(followsChildren),
    });
  }
  blocks.forEach((block, index) => {
    const level = headingLevel(block);
    if (level === undefined) return;
    const range = blocks.slice(index, sectionEnd(blocks, index, level));
    entries.push({
      headingRef: canonicalNotionId(block.id),
      text: headingText(block),
      level,
      approxChars: knownLines(range),
      hasNestedContent: range.some(followsChildren),
    });
  });
  return entries;
}

interface RenderContext {
  readonly root: NotionGovernedRoot;
  readonly access: ProviderFetchRequest['access'];
  /** Records a child page reference; undefined when not granted. */
  readonly childPage: (
    block: NotionBlockSnapshot,
  ) => BrainRecordSummary | undefined;
}

function cancellation(): DOMException {
  return new DOMException('Provider operation cancelled', 'AbortError');
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

export class NotionKnowledgeProvider
  implements FetchableKnowledgeProvider, ViewableKnowledgeProvider
{
  readonly provider = 'notion' as const;
  readonly #client: NotionRetrievalClient;
  readonly #scopeGuard: NotionScopeGuard;
  readonly #now: () => number;

  constructor(
    client: NotionRetrievalClient,
    options: NotionKnowledgeProviderOptions,
  ) {
    this.#client = client;
    this.#now = options.now ?? Date.now;
    this.#scopeGuard = new NotionScopeGuard(
      client,
      options.roots,
      options.suspended === undefined ? {} : { suspended: options.suspended },
    );
  }

  async search(
    request: ProviderSearchRequest,
    signal: AbortSignal,
  ): Promise<ProviderSearchResponse> {
    try {
      if (
        typeof request.query !== 'string' ||
        request.query.trim().length === 0 ||
        !Number.isInteger(request.limit) ||
        request.limit < 1 ||
        request.limit > maxSearchLimit
      ) {
        throw invalidRequest();
      }
      const access = this.#scopeGuard.snapshotAccess(request.access);

      const records: BrainRecordSummary[] = [];
      const recordIds = new Set<string>();
      const cursors = new Set<string>();
      const parents = new Map<string, Promise<NotionParentReference>>();
      let cursor: string | undefined;
      // Stop checking candidates while there is still time to answer with
      // what was verified, instead of timing out with nothing.
      const stopAt = this.#now() + searchBudgetMs;

      search: for (
        let pageNumber = 0;
        pageNumber < maxSearchPages;
        pageNumber += 1
      ) {
        if (this.#now() >= stopAt) break;
        const page = await this.#client.searchPages(
          {
            query: request.query,
            pageSize: Math.min(request.limit, maxSearchLimit),
            ...(cursor === undefined ? {} : { startCursor: cursor }),
          },
          signal,
        );

        for (const candidate of page.pages) {
          if (this.#now() >= stopAt) break search;
          const root = await this.#scopeGuard.resolveAuthorizedRoot(
            candidate,
            access,
            signal,
            parents,
          );
          if (root === undefined || recordIds.has(candidate.id)) continue;
          records.push(mapNotionSummary(candidate, root));
          recordIds.add(candidate.id);
          if (records.length === request.limit) break;
        }

        if (records.length === request.limit || !page.hasMore) break;
        if (page.nextCursor === undefined || cursors.has(page.nextCursor)) {
          throw new NotionClientFailure('unavailable');
        }
        cursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }

      return {
        records,
        completeness: {
          provider: 'notion',
          state: 'partial',
          errorCode: 'partial_results',
        },
      };
    } catch (error) {
      throw this.safeError(error, false);
    }
  }

  /** The full view: the same rendering as `fetchView({ kind: 'full' })`. */
  async fetch(
    request: ProviderFetchRequest,
    signal: AbortSignal,
  ): Promise<BrainRecord> {
    // Raw body only: writes append to and compare this content, so it never
    // carries the presentation of row fields or the empty-body marker.
    const result = await this.readView(
      { ...request, view: { kind: 'full' } },
      signal,
      true,
    );
    return result.record;
  }

  /**
   * Full: every block of this page. Outline: only its top-level blocks.
   * Section: top-level blocks up to the section's end, then the children of
   * that section's blocks only. No view follows child pages, child
   * databases or page links: those are other records, returned as
   * references (security review SR-1). A synced block mirrored from
   * elsewhere is followed only when its original is under the same root.
   */
  async fetchView(
    request: ProviderViewFetchRequest,
    signal: AbortSignal,
  ): Promise<ProviderViewResult> {
    return this.readView(request, signal, false);
  }

  private async readView(
    request: ProviderViewFetchRequest,
    signal: AbortSignal,
    raw: boolean,
  ): Promise<ProviderViewResult> {
    try {
      const access = this.#scopeGuard.snapshotAccess(request.access);
      const view = copyViewRequest(request.view);
      const page = await this.#client.retrievePage(
        request.providerRecordId,
        signal,
      );
      const root = await this.#scopeGuard.resolveAuthorizedRoot(
        page,
        access,
        signal,
      );
      if (root === undefined) throw notFound();
      const metadata = mapNotionRecord(page, root, '');
      const state: BlockTraversalState = {
        requests: 0,
        blocks: 0,
        limiter: new ConcurrencyLimiter(nestedReadConcurrency),
      };
      const childOf = (block: NotionBlockSnapshot) =>
        this.childSummary(block, page, root, access);
      const childRecords: BrainRecordSummary[] = [];
      const render = (blocks: readonly NotionBlockSnapshot[]) =>
        this.renderViewBlocks(blocks, signal, state, 0, {
          root,
          access,
          childPage: (block) => {
            const child = childOf(block);
            if (child !== undefined) childRecords.push(child);
            return child;
          },
        });

      if (view.kind === 'full') {
        const blocks = await this.readTopLevel(
          page.id,
          signal,
          state,
          () => 'continue',
        );
        const body = (await render(blocks)).join('\n').trim();
        const content = raw ? body : rowContent(page, body);
        return {
          kind: 'full',
          record: { ...metadata, content },
          childRecords,
          ...(content === body ? {} : { writeBody: body }),
        };
      }

      if (view.kind === 'outline') {
        const blocks = await this.readTopLevel(
          page.id,
          signal,
          state,
          () => 'continue',
        );
        return {
          kind: 'outline',
          record: metadata,
          entries: outlineEntries(blocks),
          childRecords: blocks
            .map(childOf)
            .filter((child) => child !== undefined),
        };
      }

      if (page.updatedTime !== view.expectedProviderVersion) {
        return { kind: 'stale', record: metadata };
      }
      const wanted =
        view.headingRef === introHeadingRef
          ? introHeadingRef
          : canonicalNotionId(view.headingRef);
      // Mutated while paging: the level of the heading once it is found.
      const found: { level?: 0 | 1 | 2 | 3; toggleable?: boolean } =
        wanted === introHeadingRef ? { level: 0 } : {};
      const blocks = await this.readTopLevel(
        page.id,
        signal,
        state,
        (block) => {
          const level = found.level;
          if (level === undefined) {
            const blockLevel = headingLevel(block);
            if (
              blockLevel !== undefined &&
              canonicalNotionId(block.id) === wanted
            ) {
              found.level = blockLevel;
              found.toggleable = isToggleable(block);
              return 'take';
            }
            return 'skip';
          }
          // A toggleable heading's section is the heading and its children.
          if (found.toggleable === true) return 'stop';
          const blockLevel = boundaryLevel(block);
          return blockLevel !== undefined &&
            (level === 0 || blockLevel <= level)
            ? 'stop'
            : 'take';
        },
      );
      const level = found.level;
      if (level === undefined || blocks.length === 0) throw sectionNotFound();
      const content = (await render(blocks)).join('\n').trim();
      const first = blocks[0] as NotionBlockSnapshot;
      return {
        kind: 'section',
        record: { ...metadata, content },
        entry: {
          headingRef: wanted,
          text: level === 0 ? '' : headingText(first),
          level,
          approxChars: content.length,
          hasNestedContent: blocks.some(followsChildren),
        },
        childRecords,
      };
    } catch (error) {
      throw this.safeError(error, true);
    }
  }

  private childSummary(
    block: NotionBlockSnapshot,
    parent: NotionPageSnapshot,
    parentRoot: NotionGovernedRoot,
    access: ProviderFetchRequest['access'],
  ): BrainRecordSummary | undefined {
    if (block.role.kind !== 'child_page') return undefined;
    const root = this.#scopeGuard.resolveChildPageRoot(
      block.id,
      parentRoot,
      access,
    );
    if (root === undefined) return undefined;
    const title = block.role.title.trim();
    return mapNotionSummary(
      {
        id: block.id,
        title: title.length === 0 ? 'Untitled Notion page' : title,
        createdTime: block.createdTime,
        updatedTime: block.updatedTime,
        inTrash: false,
        parent: { kind: 'page', id: parent.id },
      },
      root,
    );
  }

  /** Pages through one block's direct children, stopping when told to. */
  private async readTopLevel(
    blockId: string,
    signal: AbortSignal,
    state: BlockTraversalState,
    visit: (
      block: NotionBlockSnapshot,
    ) => 'take' | 'skip' | 'stop' | 'continue',
  ): Promise<NotionBlockSnapshot[]> {
    const taken: NotionBlockSnapshot[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    let hasMore: boolean;
    do {
      state.requests += 1;
      if (state.requests > maxBlockRequests) {
        throw new NotionClientFailure('unavailable');
      }
      const page = await this.#client.listBlockChildren(
        {
          blockId,
          pageSize: blockPageSize,
          ...(cursor === undefined ? {} : { startCursor: cursor }),
        },
        signal,
      );
      for (const block of page.blocks) {
        state.blocks += 1;
        if (state.blocks > maxBlockCount) {
          throw new NotionClientFailure('unavailable');
        }
        const decision = visit(block);
        if (decision === 'stop') return taken;
        if (decision !== 'skip') taken.push(block);
      }
      hasMore = page.hasMore;
      if (hasMore && state.blocks >= maxBlockCount) {
        throw new NotionClientFailure('unavailable');
      }
      if (hasMore) {
        if (page.nextCursor === undefined || cursors.has(page.nextCursor)) {
          throw new NotionClientFailure('unavailable');
        }
        cursors.add(page.nextCursor);
        cursor = page.nextCursor;
      }
    } while (hasMore);
    return taken;
  }

  private async renderViewBlocks(
    blocks: readonly NotionBlockSnapshot[],
    signal: AbortSignal,
    state: BlockTraversalState,
    depth: number,
    context: RenderContext,
  ): Promise<string[]> {
    if (depth > maxBlockDepth) throw new NotionClientFailure('unavailable');
    // Children of plain content and headings are read ahead, a few at a
    // time, instead of one Notion round trip after another; rendering below
    // stays in page order. Synced blocks keep their same-root check first.
    const prefetched = new Map<string, Promise<NotionBlockSnapshot[]>>();
    if (state.limiter !== undefined && depth + 1 <= maxBlockDepth) {
      const limiter = state.limiter;
      for (const block of blocks) {
        if (
          block.hasChildren &&
          (block.role.kind === 'heading' || block.role.kind === 'content')
        ) {
          const read = limiter.run(() =>
            this.readTopLevel(block.id, signal, state, () => 'continue'),
          );
          // Settled here so a failure is raised where the block is rendered.
          read.catch(() => undefined);
          prefetched.set(block.id, read);
        }
      }
    }
    const lines: string[] = [];
    for (const block of blocks) {
      switch (block.role.kind) {
        case 'child_page':
          if (context.childPage(block) !== undefined) {
            lines.push(`[Child page: ${block.role.title.trim()}]`);
          }
          continue;
        case 'child_database':
          // A database is not a Brain record yet; its title may belong to
          // another area, so only its presence is shown.
          lines.push('[Database]');
          continue;
        case 'link_to_page':
          continue;
        case 'synced_reference':
          if (
            !(await this.sameRootSource(
              block.role.sourceBlockId,
              context,
              signal,
            ))
          ) {
            continue;
          }
          break;
        case 'heading':
        case 'content':
          break;
      }
      if (block.viewText.length > 0) lines.push(block.viewText);
      if (block.hasChildren) {
        if (depth + 1 > maxBlockDepth) {
          throw new NotionClientFailure('unavailable');
        }
        const nested = await (prefetched.get(block.id) ??
          this.readTopLevel(block.id, signal, state, () => 'continue'));
        lines.push(
          ...(await this.renderViewBlocks(
            nested,
            signal,
            state,
            depth + 1,
            context,
          )),
        );
      }
    }
    return lines;
  }

  /**
   * Whether a synced block's original sits under the same root as the page
   * being read. Any doubt (an unreadable or unknown original) is a no.
   */
  private async sameRootSource(
    sourceBlockId: string,
    context: RenderContext,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (sourceBlockId.length === 0) return false;
    try {
      const root = await this.#scopeGuard.resolveAuthorizedRootOfObject(
        { kind: 'block', id: sourceBlockId },
        context.access,
        signal,
      );
      return root?.rootRef === context.root.rootRef;
    } catch (error) {
      if (isAbortError(error) || signal.aborted) throw cancellation();
      return false;
    }
  }

  private safeError(error: unknown, notFoundAllowed: boolean): unknown {
    if (error instanceof DomainError) return error;
    if (isAbortError(error)) return cancellation();
    if (
      error instanceof NotionClientFailure &&
      error.kind === 'not_found' &&
      notFoundAllowed
    ) {
      return notFound();
    }
    return unavailable(notionUpstreamFailure(error));
  }
}
