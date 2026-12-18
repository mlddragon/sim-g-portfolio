import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DriveClientFailure,
  type DriveClient,
  type DriveFileSnapshot,
} from '../../../src/adapters/drive/drive-client.js';
import { DriveRootGuard } from '../../../src/adapters/drive/drive-root-guard.js';
import {
  NotionClientFailure,
  type NotionBlockSnapshot,
  type NotionParentReference,
  type NotionRetrievalClient,
} from '../../../src/adapters/notion/notion-client.js';
import { NotionScopeGuard } from '../../../src/adapters/notion/notion-scope-guard.js';
import { areaRecordPolicy } from '../../../src/domain/policy/container-policy.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import {
  areaMapFingerprint,
  RootNestingInspector,
  RootNestingMonitor,
  RootSuspensions,
  withNestingCheck,
  type NotionAreaRoot,
} from '../../../src/runtime/root-nesting.js';

const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const live = () => new AbortController().signal;

const id = (suffix: string) => `50000000-0000-4000-8000-0000000000${suffix}`;
const ids = {
  household: id('01'),
  familyShared: id('02'),
  people: id('03'),
  steward: id('04'),
  note: id('11'),
};

function notionRoot(
  rootRef: string,
  objectId: string,
  area: string,
): NotionAreaRoot {
  const policyFor = areaRecordPolicy(policy, area);
  if (policyFor === undefined) throw new Error(area);
  return {
    rootRef,
    notionObject: { kind: 'page', id: objectId },
    displayPath: rootRef,
    policy: policyFor,
    area,
    legalHold: false,
  };
}
const roots = [
  notionRoot(
    'notion.parent_and_stewardship',
    ids.household,
    'parent_and_stewardship',
  ),
  notionRoot('notion.family_shared', ids.familyShared, 'family_shared'),
  notionRoot('notion.people', ids.people, 'people'),
  notionRoot('notion.personal:steward', ids.steward, 'personal:steward'),
];

/** A Notion tree the test can rearrange between checks. */
function tree(initial: Record<string, NotionParentReference | Error>) {
  const parents = { ...initial };
  const client = {
    retrieveParent: (object: { id: string }) => {
      const next = parents[object.id];
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? { kind: 'terminal' });
    },
  } as unknown as NotionRetrievalClient;
  return { parents, client };
}
const b2 = (): Record<string, NotionParentReference | Error> => ({
  [ids.familyShared]: { kind: 'page', id: ids.household },
  [ids.people]: { kind: 'page', id: ids.household },
  [ids.steward]: { kind: 'page', id: ids.people },
});
const noDrive = {
  getFile: () => Promise.reject(new DriveClientFailure('not_found')),
} as unknown as DriveClient;

function monitorFor(client: NotionRetrievalClient) {
  const suspensions = new RootSuspensions();
  const lines: string[] = [];
  const inspector = new RootNestingInspector({
    policy,
    notionRoots: roots,
    driveRoots: [],
    notionClient: client,
    driveClient: noDrive,
  });
  const monitor = new RootNestingMonitor({
    inspector,
    suspensions,
    fingerprint: areaMapFingerprint(roots, []),
    log: (line) => lines.push(line),
  });
  return { inspector, monitor, suspensions, lines };
}

describe('scheduled nesting check (security review SR-4, T-12)', () => {
  it('passes the B2 layout at startup and on schedule, suspending nothing', async () => {
    const { client } = tree(b2());
    const { inspector, monitor, suspensions, lines } = monitorFor(client);

    await expect(inspector.verify(live())).resolves.toBeDefined();
    await monitor.check(live());

    expect(suspensions.list()).toEqual([]);
    expect(lines.map((line) => JSON.parse(line) as { msg: string })).toEqual([
      expect.objectContaining({ msg: 'brain_area_report', refused: 0 }),
    ]);
  });

  it('detects a root moved into a disallowed parent, suspends it and its outer root, and alerts', async () => {
    const { parents, client } = tree(b2());
    const { monitor, suspensions, lines } = monitorFor(client);
    // Someone drags Family Shared into Steward's section after startup.
    parents[ids.familyShared] = { kind: 'page', id: ids.steward };

    await monitor.check(live());

    expect(suspensions.list()).toEqual([
      'notion.family_shared',
      'notion.personal:steward',
    ]);
    const events = lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        severity: 'ERROR',
        msg: 'root_nesting_violation',
        newlySuspendedRoots: 2,
        refused: 1,
      }),
    );
    // Areas and counts only: no titles or provider IDs reach the log.
    expect(lines.join('')).not.toContain(ids.steward);

    // A second check does not page again for the same suspension.
    lines.length = 0;
    await monitor.check(live());
    expect(lines.join('')).not.toContain('root_nesting_violation');
  });

  it('suspends a root whose ancestry can no longer be seen, but not on a transient failure', async () => {
    const { parents, client } = tree(b2());
    const { monitor, suspensions } = monitorFor(client);

    parents[ids.steward] = new NotionClientFailure('unavailable');
    await monitor.check(live());
    expect(suspensions.list()).toEqual([]);

    parents[ids.steward] = { kind: 'page', id: id('99') };
    parents[id('99')] = new NotionClientFailure('not_found');
    await monitor.check(live());
    expect(suspensions.list()).toEqual(['notion.personal:steward']);
  });

  it('stops serving a suspended root: its records are denied, with no fallback to the outer root', async () => {
    const { client } = tree({
      ...b2(),
      [ids.note]: { kind: 'page', id: ids.familyShared },
    });
    const suspensions = new RootSuspensions();
    const guard = new NotionScopeGuard(client, roots, {
      suspended: suspensions,
    });
    const page = {
      id: ids.note,
      title: 'Synthetic note',
      createdTime: '2042-01-01T00:00:00.000Z',
      updatedTime: '2042-01-01T00:00:00.000Z',
      inTrash: false,
      parent: { kind: 'page' as const, id: ids.familyShared },
    };
    const access = {
      brainScopes: ['family_shared', 'parent_and_stewardship'] as const,
      rootRefs: ['notion.family_shared', 'notion.parent_and_stewardship'],
    };

    await expect(
      guard.resolveAuthorizedRoot(page, access, live()),
    ).resolves.toMatchObject({ rootRef: 'notion.family_shared' });
    suspensions.suspend(['notion.family_shared']);
    await expect(
      guard.resolveAuthorizedRoot(page, access, live()),
    ).resolves.toBeUndefined();
    expect(guard.snapshotAccess(access).rootRefs).toEqual([
      'notion.parent_and_stewardship',
    ]);
  });

  it('stops serving a suspended Drive root for search and creates', () => {
    const suspensions = new RootSuspensions();
    const folder = (folderId: string): DriveFileSnapshot => ({
      id: folderId,
      name: folderId,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [],
      sharedDriveId: 'shared-drive-synthetic',
      createdTime: '2042-01-01T00:00:00.000Z',
      modifiedTime: '2042-01-01T00:00:00.000Z',
      version: '1',
      trashed: false,
      appProperties: {},
    });
    const guard = new DriveRootGuard(
      { getFile: (fileId) => Promise.resolve(folder(fileId)) },
      [
        {
          rootRef: 'drive.family_shared',
          folderId: 'folder-family',
          sharedDriveId: 'shared-drive-synthetic',
          displayPath: 'Family Shared',
          policy: policy.containerPolicies.family_shared,
        },
      ],
      { suspended: suspensions },
    );
    const access = {
      brainScopes: ['family_shared' as const],
      rootRefs: ['drive.family_shared'],
    };
    expect(guard.rootForCreate('drive.family_shared', access)).toBeDefined();
    suspensions.suspend(['drive.family_shared']);
    expect(guard.authorizedRoots(access)).toEqual([]);
    expect(guard.rootForCreate('drive.family_shared', access)).toBeUndefined();
  });
});

describe('the nesting check rides on the reconciliation schedule', () => {
  it('checks nesting before every reconciliation scan', async () => {
    const calls: string[] = [];
    const scans = withNestingCheck(
      {
        runScan: (mode: string) => {
          calls.push(`scan:${mode}`);
          return Promise.resolve();
        },
      },
      {
        check: () => {
          calls.push('nesting');
          return Promise.resolve({ entries: [] });
        },
      },
    );
    await scans.runScan('incremental', live());
    await scans.runScan('full', live());
    expect(calls).toEqual([
      'nesting',
      'scan:incremental',
      'nesting',
      'scan:full',
    ]);
  });
});

describe('pages under People outside every section (security review SR-14)', () => {
  const block = (
    blockId: string,
    role: NotionBlockSnapshot['role'],
  ): NotionBlockSnapshot => ({
    id: blockId,
    text: '',
    viewText: '',
    hasChildren: role.kind !== 'content',
    role,
    createdTime: '2042-01-01T00:00:00.000Z',
    updatedTime: '2042-01-01T00:00:00.000Z',
  });

  function withChildren(
    children: Record<string, NotionBlockSnapshot[] | Error>,
  ) {
    const base = tree(b2()).client;
    return {
      retrieveParent: base.retrieveParent.bind(base),
      listBlockChildren: (request: { blockId: string }) => {
        const found = children[request.blockId] ?? [];
        if (found instanceof Error) return Promise.reject(found);
        return Promise.resolve({ blocks: found, hasMore: false });
      },
    } as unknown as NotionRetrievalClient;
  }

  it('counts pages and databases directly under People that no personal root covers, without titles', async () => {
    const client = withChildren({
      [ids.people]: [
        block(ids.steward, { kind: 'child_page', title: 'Steward — Personal' }),
        block(id('31'), { kind: 'child_page', title: 'Synthetic stray page' }),
        block(id('32'), {
          kind: 'child_database',
          title: 'Synthetic stray table',
        }),
        block(id('33'), { kind: 'content' }),
      ],
    });
    const { monitor, lines } = monitorFor(client);

    await monitor.check(live());

    const report = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(report).toMatchObject({
      msg: 'brain_area_report',
      unassignedUnderPeople: 2,
    });
    expect(lines.join('')).not.toContain('Synthetic stray');
    expect(lines.join('')).not.toContain(id('31'));
  });

  it('reports the count as unknown when People cannot be listed', async () => {
    const client = withChildren({
      [ids.people]: new NotionClientFailure('unavailable'),
    });
    const { monitor, lines } = monitorFor(client);

    await monitor.check(live());

    expect(JSON.parse(lines[0] ?? '{}')).toMatchObject({
      unassignedUnderPeople: null,
    });
  });
});
