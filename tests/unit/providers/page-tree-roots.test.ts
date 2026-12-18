import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  DriveClientFailure,
  type DriveClient,
  type DriveFileSnapshot,
} from '../../../src/adapters/drive/drive-client.js';
import {
  DriveRootGuard,
  type DriveGovernedRoot,
} from '../../../src/adapters/drive/drive-root-guard.js';
import type {
  NotionParentReference,
  NotionRetrievalClient,
} from '../../../src/adapters/notion/notion-client.js';
import {
  NotionScopeGuard,
  type NotionGovernedRoot,
} from '../../../src/adapters/notion/notion-scope-guard.js';
import { areaRecordPolicy } from '../../../src/domain/policy/container-policy.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import type {
  BrainScope,
  RecordPolicyMetadata,
} from '../../../src/domain/records.js';

/**
 * A synthetic Brain page tree (amendment 2026-11-21, sections 4.1 and 4.2):
 *
 *   Family & Household (not registered)
 *   ├── Family Shared                      notion.family_shared
 *   │   └── moved note (was here, now under Participant's section)
 *   └── Parent & Stewardship               notion.parent_and_stewardship
 *       ├── Legal Holds                    notion.protected/legal-holds (hold)
 *       │   └── held evidence
 *       ├── People / Steward — Personal       notion.personal:steward
 *       │   └── Steward's note
 *       └── People / Participant — Personal    notion.personal:participant
 *           └── moved note
 */
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const live = () => new AbortController().signal;

function areaPolicy(area: string, legalHold = false): RecordPolicyMetadata {
  const found = areaRecordPolicy(policy, area);
  if (found === undefined) throw new Error(`missing synthetic area ${area}`);
  return legalHold ? { ...found, protectedClass: 'legal_hold' } : found;
}

const id = (suffix: string) => `40000000-0000-4000-8000-0000000000${suffix}`;
const ids = {
  household: id('01'),
  familyShared: id('02'),
  parents: id('03'),
  legalHolds: id('04'),
  steward: id('05'),
  participant: id('06'),
  evidence: id('11'),
  stewardNote: id('12'),
  movedNote: id('13'),
};
const parents: Record<string, NotionParentReference> = {
  [ids.household]: { kind: 'terminal' },
  [ids.familyShared]: { kind: 'page', id: ids.household },
  [ids.parents]: { kind: 'page', id: ids.household },
  [ids.legalHolds]: { kind: 'page', id: ids.parents },
  [ids.steward]: { kind: 'page', id: ids.parents },
  [ids.participant]: { kind: 'page', id: ids.parents },
};
const lookups: string[] = [];
const notionClient = {
  retrieveParent: (object: { id: string }) => {
    lookups.push(object.id);
    return Promise.resolve(parents[object.id] ?? { kind: 'terminal' });
  },
} as unknown as NotionRetrievalClient;

const notionRoot = (
  rootRef: string,
  objectId: string,
  area: string,
  legalHold = false,
): NotionGovernedRoot => ({
  rootRef,
  notionObject: { kind: 'page', id: objectId },
  displayPath: rootRef,
  policy: areaPolicy(area, legalHold),
});
const notionRoots = [
  notionRoot('notion.family_shared', ids.familyShared, 'family_shared'),
  notionRoot(
    'notion.parent_and_stewardship',
    ids.parents,
    'parent_and_stewardship',
  ),
  notionRoot('notion.protected/legal-holds', ids.legalHolds, 'protected', true),
  notionRoot('notion.personal:steward', ids.steward, 'personal:steward'),
  notionRoot(
    'notion.personal:participant',
    ids.participant,
    'personal:participant',
  ),
];

const notionPage = (pageId: string, parentId: string) => ({
  id: pageId,
  title: 'Synthetic page',
  createdTime: '2042-01-01T00:00:00.000Z',
  updatedTime: '2042-01-01T00:00:00.000Z',
  inTrash: false,
  parent: { kind: 'page' as const, id: parentId },
});

/** As the services build it: the caller's authorized surfaces only. */
function access(rootRefs: readonly string[]) {
  const scopes = new Set<BrainScope>();
  for (const root of notionRoots) {
    if (rootRefs.includes(root.rootRef)) scopes.add(root.policy.scope);
  }
  return { brainScopes: [...scopes], rootRefs };
}
const operatorAccess = access([
  'notion.family_shared',
  'notion.parent_and_stewardship',
  'notion.protected/legal-holds',
]);
const stewardAccess = access([
  'notion.family_shared',
  'notion.parent_and_stewardship',
  'notion.protected/legal-holds',
  'notion.personal:steward',
]);

describe('Notion page-tree root resolution', () => {
  const guard = new NotionScopeGuard(notionClient, notionRoots);

  it('resolves a page to its most specific root: Legal Holds inside Parent & Stewardship is protected', async () => {
    await expect(
      guard.resolveAuthorizedRoot(
        notionPage(ids.evidence, ids.legalHolds),
        operatorAccess,
        live(),
      ),
    ).resolves.toMatchObject({
      rootRef: 'notion.protected/legal-holds',
      policy: { scope: 'legal', protectedClass: 'legal_hold' },
    });
  });

  it('never falls back to the outer root when the most specific one is not authorized', async () => {
    await expect(
      guard.resolveAuthorizedRoot(
        notionPage(ids.evidence, ids.legalHolds),
        access(['notion.family_shared', 'notion.parent_and_stewardship']),
        live(),
      ),
    ).resolves.toBeUndefined();
  });

  it("never reaches another person's section through Parent & Stewardship", async () => {
    const stewardNote = notionPage(ids.stewardNote, ids.steward);
    await expect(
      guard.resolveAuthorizedRoot(stewardNote, operatorAccess, live()),
    ).resolves.toBeUndefined();
    await expect(
      guard.resolveAuthorizedRoot(stewardNote, stewardAccess, live()),
    ).resolves.toMatchObject({
      rootRef: 'notion.personal:steward',
      policy: { scope: 'personal' },
    });
  });

  it('refuses a page moved into a personal section when fetched through its old root', async () => {
    await expect(
      guard.resolveAuthorizedRoot(
        notionPage(ids.movedNote, ids.participant),
        access(['notion.family_shared']),
        live(),
      ),
    ).resolves.toBeUndefined();
  });
});

const driveFile = (
  fileId: string,
  parentIds: readonly string[],
): DriveFileSnapshot => ({
  id: fileId,
  name: fileId,
  mimeType: 'text/markdown',
  parents: parentIds,
  sharedDriveId: 'shared-drive-synthetic',
  createdTime: '2042-01-01T00:00:00.000Z',
  modifiedTime: '2042-01-01T00:00:00.000Z',
  version: '1',
  trashed: false,
  appProperties: {},
});
const folders = new Map(
  [
    driveFile('folder-parents', []),
    driveFile('folder-holds', ['folder-parents']),
    driveFile('folder-steward', ['folder-parents']),
    driveFile('folder-steward-school', ['folder-steward']),
  ].map((folder) => [folder.id, folder]),
);
const driveClient: Pick<DriveClient, 'getFile'> = {
  getFile: (fileId) => {
    const found = folders.get(fileId);
    return found === undefined
      ? Promise.reject(new DriveClientFailure('not_found'))
      : Promise.resolve(found);
  },
};
const driveRoot = (
  rootRef: string,
  folderId: string,
  area: string,
  legalHold = false,
): DriveGovernedRoot => ({
  rootRef,
  folderId,
  sharedDriveId: 'shared-drive-synthetic',
  displayPath: rootRef,
  policy: areaPolicy(area, legalHold),
});

describe('Drive folder-tree root resolution with several folders per area', () => {
  const guard = new DriveRootGuard(driveClient, [
    driveRoot(
      'drive.parent_and_stewardship',
      'folder-parents',
      'parent_and_stewardship',
    ),
    driveRoot('drive.protected/holds', 'folder-holds', 'protected', true),
    driveRoot('drive.personal:steward', 'folder-steward', 'personal:steward'),
    driveRoot(
      'drive.personal:steward/school',
      'folder-steward-school',
      'personal:steward',
    ),
  ]);
  const driveAccess = (
    rootRefs: readonly string[],
    scopes: readonly BrainScope[],
  ) => ({
    brainScopes: scopes,
    rootRefs,
  });

  it('resolves a file to the most specific of several folders of one area', async () => {
    await expect(
      guard.resolveAuthorizedRoot(
        driveFile('file-report', ['folder-steward-school']),
        driveAccess(
          ['drive.personal:steward', 'drive.personal:steward/school'],
          ['personal'],
        ),
        live(),
      ),
    ).resolves.toMatchObject({ rootRef: 'drive.personal:steward/school' });
  });

  it("never reaches a person's folder through the outer area", async () => {
    await expect(
      guard.resolveAuthorizedRoot(
        driveFile('file-report', ['folder-steward-school']),
        driveAccess(
          ['drive.parent_and_stewardship', 'drive.protected/holds'],
          ['parent_and_stewardship', 'legal'],
        ),
        live(),
      ),
    ).resolves.toBeUndefined();
  });

  it('gives a file under a held folder the legal-hold policy', async () => {
    await expect(
      guard.resolveAuthorizedRoot(
        driveFile('file-evidence', ['folder-holds']),
        driveAccess(
          ['drive.parent_and_stewardship', 'drive.protected/holds'],
          ['parent_and_stewardship', 'legal'],
        ),
        live(),
      ),
    ).resolves.toMatchObject({
      rootRef: 'drive.protected/holds',
      policy: { protectedClass: 'legal_hold' },
    });
  });
});

describe('the People container has no readers (security review SR-4, T-9)', () => {
  const peopleIds = {
    people: id('21'),
    steward: id('22'),
    stray: id('23'),
  };
  const peopleParents: Record<string, NotionParentReference> = {
    [peopleIds.people]: { kind: 'page', id: ids.parents },
    [peopleIds.steward]: { kind: 'page', id: peopleIds.people },
    [ids.parents]: { kind: 'page', id: ids.household },
    [ids.household]: { kind: 'terminal' },
  };
  const client = {
    retrieveParent: (object: { id: string }) =>
      Promise.resolve(peopleParents[object.id] ?? { kind: 'terminal' }),
  } as unknown as NotionRetrievalClient;
  const roots = [
    notionRoot(
      'notion.parent_and_stewardship',
      ids.parents,
      'parent_and_stewardship',
    ),
    notionRoot('notion.people', peopleIds.people, 'people'),
    notionRoot(
      'notion.personal:steward',
      peopleIds.steward,
      'personal:steward',
    ),
  ];
  const guard = new NotionScopeGuard(client, roots);
  // A page dropped beside the personal sections, under People directly.
  const stray = notionPage(peopleIds.stray, peopleIds.people);
  // Every access a principal can hold: never the People root, which is no
  // surface; each person at most their own section.
  const accessFor = (personal?: string) => ({
    brainScopes: ['parent_and_stewardship', 'personal'] as BrainScope[],
    rootRefs: [
      'notion.parent_and_stewardship',
      ...(personal === undefined ? [] : [personal]),
    ],
  });

  it.each([
    ['Operator', accessFor()],
    ['Steward', accessFor('notion.personal:steward')],
    [
      'Participant',
      { brainScopes: ['personal'] as BrainScope[], rootRefs: [] },
    ],
  ])(
    'hides a stray page under People from %s, with no fallback to Parent & Stewardship',
    async (_, access) => {
      await expect(
        guard.resolveAuthorizedRoot(stray, access, live()),
      ).resolves.toBeUndefined();
    },
  );

  it('still gives Steward her own section under People', async () => {
    await expect(
      guard.resolveAuthorizedRoot(
        notionPage(id('24'), peopleIds.steward),
        accessFor('notion.personal:steward'),
        live(),
      ),
    ).resolves.toMatchObject({ rootRef: 'notion.personal:steward' });
  });
});
