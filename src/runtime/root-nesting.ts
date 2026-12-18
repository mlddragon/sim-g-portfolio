import { createHash } from 'node:crypto';

import {
  DriveClientFailure,
  type DriveClient,
} from '../adapters/drive/drive-client.js';
import type { DriveGovernedRoot } from '../adapters/drive/drive-root-guard.js';
import {
  canonicalNotionId,
  NotionClientFailure,
  type NotionObjectReference,
  type NotionParentReference,
  type NotionRetrievalClient,
} from '../adapters/notion/notion-client.js';
import type { NotionGovernedRoot } from '../adapters/notion/notion-scope-guard.js';
import { mayNestDirectlyInside } from '../domain/policy/container-policy.js';
import type { ExecutablePolicy } from '../domain/policy/policy-loader.js';

/** What nesting needs to know about one configured root. */
export interface AreaFacts {
  readonly area: string;
  readonly legalHold: boolean;
}

export type NotionAreaRoot = NotionGovernedRoot & AreaFacts;
export type DriveAreaRoot = DriveGovernedRoot & AreaFacts;

/**
 * One root's place in the tree. `allowed` and `refused` name the nearest
 * registered ancestor's area (`null` at the top); `unresolved` means the root
 * or its ancestry cannot be established (missing, unseen, other shared drive,
 * several parents, too deep); `unavailable` is a transient provider failure.
 */
export interface RootNestingEntry {
  readonly provider: 'notion' | 'drive';
  readonly rootRef: string;
  readonly area: string;
  readonly status: 'allowed' | 'refused' | 'unresolved' | 'unavailable';
  readonly outerRootRef?: string;
  readonly outerArea?: string | null;
}

export interface RootNestingReport {
  readonly entries: readonly RootNestingEntry[];
  /**
   * Pages and databases directly under a Notion People container that no
   * personal root covers (security review SR-14): invisible to everyone, but
   * the owner should place them. `null` when People could not be listed.
   */
  readonly unassignedUnderPeople?: number | null;
}

const maximumPeoplePages = 10;

const maximumAncestryDepth = 64;
const maximumAttempts = 3;

function invalidProviderConfiguration(): TypeError {
  return new TypeError('invalid_provider_configuration');
}
function invalidRootNesting(): TypeError {
  return new TypeError('invalid_root_nesting');
}
function ancestryUnavailable(): TypeError {
  return new TypeError('root_ancestry_unavailable');
}

/** Retries only a transient provider failure, a bounded number of times. */
async function withRetry<Value>(
  run: () => Promise<Value>,
  transient: (error: unknown) => boolean,
  signal: AbortSignal,
): Promise<Value> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      if (signal.aborted || attempt >= maximumAttempts || !transient(error)) {
        throw error;
      }
    }
  }
}

function isTransient(error: unknown): boolean {
  return (
    (error instanceof NotionClientFailure && error.kind === 'unavailable') ||
    (error instanceof DriveClientFailure && error.kind === 'unavailable')
  );
}

/**
 * Walks each configured root's ancestry to its nearest registered ancestor and
 * checks the pair against the policy's reviewed nesting table (security review
 * SR-4). The guards resolve a record to its most specific root, so a pair the
 * table does not list could expose a subtree. A walk stops at the first
 * registered ancestor, whose own walk covers everything above it. An ancestor
 * the integration cannot see fails closed rather than being treated as the top.
 */
export class RootNestingInspector {
  readonly #policy: ExecutablePolicy;
  readonly #notionRoots: readonly NotionAreaRoot[];
  readonly #driveRoots: readonly DriveAreaRoot[];
  readonly #notion: Pick<
    NotionRetrievalClient,
    'retrieveParent' | 'listBlockChildren'
  >;
  readonly #drive: Pick<DriveClient, 'getFile'>;

  constructor(options: {
    readonly policy: ExecutablePolicy;
    readonly notionRoots: readonly NotionAreaRoot[];
    readonly driveRoots: readonly DriveAreaRoot[];
    readonly notionClient: Pick<
      NotionRetrievalClient,
      'retrieveParent' | 'listBlockChildren'
    >;
    readonly driveClient: Pick<DriveClient, 'getFile'>;
  }) {
    this.#policy = options.policy;
    this.#notionRoots = options.notionRoots;
    this.#driveRoots = options.driveRoots;
    this.#notion = options.notionClient;
    this.#drive = options.driveClient;
  }

  /** Startup: the first problem fails closed with its own reason. */
  async verify(signal: AbortSignal): Promise<RootNestingReport> {
    const entries: RootNestingEntry[] = [];
    for (const root of this.#notionRoots) {
      const outer = await this.#nearestNotion(root, signal);
      entries.push(this.#judge('notion', root, outer));
    }
    for (const root of this.#driveRoots) {
      const outer = await this.#nearestDrive(root, signal);
      entries.push(this.#judge('drive', root, outer));
    }
    if (entries.some((entry) => entry.status !== 'allowed')) {
      throw invalidRootNesting();
    }
    return {
      entries,
      unassignedUnderPeople: await this.#unassignedUnderPeople(signal),
    };
  }

  /** Scheduled: every root is judged; only cancellation is thrown. */
  async inspect(signal: AbortSignal): Promise<RootNestingReport> {
    const entries: RootNestingEntry[] = [];
    const judge = async <Root extends AreaFacts & { readonly rootRef: string }>(
      provider: 'notion' | 'drive',
      root: Root,
      nearest: (
        root: Root,
      ) => Promise<(AreaFacts & { rootRef: string }) | undefined>,
    ) => {
      try {
        entries.push(this.#judge(provider, root, await nearest(root)));
      } catch (error) {
        if (signal.aborted) throw error;
        entries.push({
          provider,
          rootRef: root.rootRef,
          area: root.area,
          status: isTransient(error) ? 'unavailable' : 'unresolved',
        });
      }
    };
    for (const root of this.#notionRoots) {
      await judge('notion', root, (candidate) =>
        this.#nearestNotion(candidate, signal),
      );
    }
    for (const root of this.#driveRoots) {
      await judge('drive', root, (candidate) =>
        this.#nearestDrive(candidate, signal),
      );
    }
    return {
      entries,
      unassignedUnderPeople: await this.#unassignedUnderPeople(signal),
    };
  }

  /** Counts only; a title or ID never leaves this method. */
  async #unassignedUnderPeople(signal: AbortSignal): Promise<number | null> {
    const registered = new Set(
      this.#notionRoots.map((root) => canonicalNotionId(root.notionObject.id)),
    );
    let count = 0;
    try {
      for (const people of this.#notionRoots) {
        if (people.area !== 'people') continue;
        let cursor: string | undefined;
        for (let page = 0; ; page += 1) {
          if (page >= maximumPeoplePages) return null;
          const listed = await this.#notion.listBlockChildren(
            {
              blockId: people.notionObject.id,
              pageSize: 100,
              ...(cursor === undefined ? {} : { startCursor: cursor }),
            },
            signal,
          );
          for (const block of listed.blocks) {
            if (
              (block.role.kind === 'child_page' ||
                block.role.kind === 'child_database') &&
              !registered.has(canonicalNotionId(block.id))
            ) {
              count += 1;
            }
          }
          if (!listed.hasMore || listed.nextCursor === undefined) break;
          cursor = listed.nextCursor;
        }
      }
    } catch (error) {
      if (signal.aborted) throw error;
      return null;
    }
    return count;
  }

  #judge(
    provider: 'notion' | 'drive',
    root: AreaFacts & { readonly rootRef: string },
    outer: (AreaFacts & { readonly rootRef: string }) | undefined,
  ): RootNestingEntry {
    if (outer === undefined) {
      return {
        provider,
        rootRef: root.rootRef,
        area: root.area,
        status: 'allowed',
        outerArea: null,
      };
    }
    return {
      provider,
      rootRef: root.rootRef,
      area: root.area,
      status: mayNestDirectlyInside(this.#policy, root, outer)
        ? 'allowed'
        : 'refused',
      outerRootRef: outer.rootRef,
      outerArea: outer.area,
    };
  }

  async #nearestNotion(
    root: NotionAreaRoot,
    signal: AbortSignal,
  ): Promise<NotionAreaRoot | undefined> {
    const byId = new Map(
      this.#notionRoots.map((candidate) => [
        canonicalNotionId(candidate.notionObject.id),
        candidate,
      ]),
    );
    let current: NotionObjectReference = root.notionObject;
    for (let depth = 0; ; depth += 1) {
      if (depth >= maximumAncestryDepth) throw invalidRootNesting();
      let parent: NotionParentReference;
      try {
        parent = await withRetry(
          () => this.#notion.retrieveParent(current, signal),
          isTransient,
          signal,
        );
      } catch (error) {
        if (
          error instanceof NotionClientFailure &&
          error.kind === 'not_found'
        ) {
          // The root itself missing is a configuration error; an unseen
          // ancestor fails closed as unavailable ancestry.
          throw depth === 0
            ? invalidProviderConfiguration()
            : ancestryUnavailable();
        }
        throw error;
      }
      if (parent.kind === 'terminal') return undefined;
      const ancestor = byId.get(canonicalNotionId(parent.id));
      if (ancestor !== undefined) return ancestor;
      current = parent;
    }
  }

  async #nearestDrive(
    root: DriveAreaRoot,
    signal: AbortSignal,
  ): Promise<DriveAreaRoot | undefined> {
    const byId = new Map(
      this.#driveRoots.map((candidate) => [candidate.folderId, candidate]),
    );
    const getFolder = async (id: string, ancestor: boolean) => {
      try {
        return await withRetry(
          () => this.#drive.getFile(id, signal),
          isTransient,
          signal,
        );
      } catch (error) {
        if (error instanceof DriveClientFailure && error.kind === 'not_found') {
          throw ancestor
            ? ancestryUnavailable()
            : invalidProviderConfiguration();
        }
        throw error;
      }
    };
    let folder = await getFolder(root.folderId, false);
    // The guard requires every record to stay on the root's shared drive.
    if (folder.sharedDriveId !== root.sharedDriveId) {
      throw invalidProviderConfiguration();
    }
    for (let depth = 0; ; depth += 1) {
      if (depth >= maximumAncestryDepth || folder.parents.length > 1) {
        throw invalidRootNesting();
      }
      const parentId = folder.parents[0];
      if (parentId === undefined) return undefined;
      const ancestor = byId.get(parentId);
      if (ancestor !== undefined) return ancestor;
      folder = await getFolder(parentId, true);
    }
  }
}

/**
 * Roots the scheduled check has taken out of service. The guards drop a
 * suspended root from every access scope, so its records are neither read nor
 * written and never fall back to an outer root. A suspension lasts until the
 * process restarts, when startup verification runs again.
 */
export class RootSuspensions {
  readonly #suspended = new Set<string>();

  has(rootRef: string): boolean {
    return this.#suspended.has(rootRef);
  }

  /** Returns the references that were not already suspended. */
  suspend(rootRefs: Iterable<string>): readonly string[] {
    const added: string[] = [];
    for (const rootRef of rootRefs) {
      if (!this.#suspended.has(rootRef)) {
        this.#suspended.add(rootRef);
        added.push(rootRef);
      }
    }
    return added;
  }

  list(): readonly string[] {
    return [...this.#suspended].sort();
  }
}

/** A stable fingerprint of the area map: provider, area, reference and object. */
export function areaMapFingerprint(
  notionRoots: readonly NotionAreaRoot[],
  driveRoots: readonly DriveAreaRoot[],
): string {
  const lines = [
    ...notionRoots.map(
      (root) =>
        `notion|${root.area}|${root.rootRef}|${root.notionObject.kind}:${canonicalNotionId(root.notionObject.id)}|${String(root.legalHold)}`,
    ),
    ...driveRoots.map(
      (root) =>
        `drive|${root.area}|${root.rootRef}|${root.folderId}|${root.sharedDriveId ?? ''}|${String(root.legalHold)}`,
    ),
  ].sort();
  return createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex');
}

/**
 * The owner's area report (security review SR-14): roots per area, each
 * nesting pair, problems and the area-map fingerprint. Areas and counts only:
 * no titles, provider IDs or content.
 */
export function areaReportLine(
  report: RootNestingReport,
  fingerprint: string,
  suspended: readonly string[],
  areaMapCommitted?: boolean,
): string {
  const rootsPerArea: Record<string, number> = {};
  const nesting: Record<string, number> = {};
  for (const entry of report.entries) {
    const key = `${entry.provider}.${entry.area}`;
    rootsPerArea[key] = (rootsPerArea[key] ?? 0) + 1;
    if (entry.status === 'allowed' || entry.status === 'refused') {
      const pair = `${entry.provider}:${entry.area} in ${entry.outerArea ?? 'top'}`;
      nesting[pair] = (nesting[pair] ?? 0) + 1;
    }
  }
  const count = (status: RootNestingEntry['status']) =>
    report.entries.filter((entry) => entry.status === status).length;
  return `${JSON.stringify({
    severity: 'INFO',
    msg: 'brain_area_report',
    areaMapSha256: fingerprint,
    ...(areaMapCommitted === undefined ? {} : { areaMapCommitted }),
    rootsPerArea,
    nesting,
    refused: count('refused'),
    unresolved: count('unresolved'),
    unavailable: count('unavailable'),
    ...(report.unassignedUnderPeople === undefined
      ? {}
      : { unassignedUnderPeople: report.unassignedUnderPeople }),
    suspendedRoots: suspended.length,
  })}\n`;
}

/**
 * The scheduled nesting check (security review SR-4, item 4), run before each
 * reconciliation scan. A refused or unresolved root is suspended together with
 * its registered outer root, and the `root_nesting_violation` operational
 * event pages the owner. A transient provider failure suspends nothing.
 */
export class RootNestingMonitor {
  readonly #inspector: Pick<RootNestingInspector, 'inspect'>;
  readonly #suspensions: RootSuspensions;
  readonly #fingerprint: string;
  readonly #log: (line: string) => void;

  constructor(options: {
    readonly inspector: Pick<RootNestingInspector, 'inspect'>;
    readonly suspensions: RootSuspensions;
    readonly fingerprint: string;
    readonly log: (line: string) => void;
  }) {
    this.#inspector = options.inspector;
    this.#suspensions = options.suspensions;
    this.#fingerprint = options.fingerprint;
    this.#log = options.log;
  }

  async check(signal: AbortSignal): Promise<RootNestingReport> {
    const report = await this.#inspector.inspect(signal);
    const affected = new Set<string>();
    for (const entry of report.entries) {
      if (entry.status === 'refused' || entry.status === 'unresolved') {
        affected.add(entry.rootRef);
        if (entry.outerRootRef !== undefined) affected.add(entry.outerRootRef);
      }
    }
    const added = this.#suspensions.suspend(affected);
    this.#write(
      areaReportLine(report, this.#fingerprint, this.#suspensions.list()),
    );
    if (added.length > 0) {
      this.#write(
        `${JSON.stringify({
          severity: 'ERROR',
          msg: 'root_nesting_violation',
          newlySuspendedRoots: added.length,
          suspendedRoots: this.#suspensions.list().length,
          refused: report.entries.filter((entry) => entry.status === 'refused')
            .length,
          unresolved: report.entries.filter(
            (entry) => entry.status === 'unresolved',
          ).length,
        })}\n`,
      );
    }
    return report;
  }

  #write(line: string): void {
    try {
      this.#log(line);
    } catch {
      // Diagnostics are best effort; suspension already applies.
    }
  }
}

/** The reconciliation scan, preceded by the scheduled nesting check (SR-4). */
export function withNestingCheck<Mode, Result>(
  service: { runScan(mode: Mode, signal: AbortSignal): Promise<Result> },
  monitor: Pick<RootNestingMonitor, 'check'>,
): { runScan(mode: Mode, signal: AbortSignal): Promise<Result> } {
  return {
    runScan: async (mode, signal) => {
      await monitor.check(signal);
      return service.runScan(mode, signal);
    },
  };
}
