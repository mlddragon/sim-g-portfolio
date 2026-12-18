import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DriveKnowledgeProvider } from '../../../src/adapters/drive/drive-knowledge-provider.js';
import {
  DriveClientFailure,
  type DriveClient,
  type DriveFileSnapshot,
} from '../../../src/adapters/drive/drive-client.js';
import { UnregisteredGitHubProvider } from '../../../src/adapters/github/unregistered-github-provider.js';
import {
  NotionClientFailure,
  NOTION_API_VERSION,
  type NotionParentReference,
  type NotionRetrievalClient,
} from '../../../src/adapters/notion/notion-client.js';
import { NotionFamilyInboxProjection } from '../../../src/adapters/notion/notion-family-inbox.js';
import { NotionMutableKnowledgeProvider } from '../../../src/adapters/notion/notion-mutations.js';
import {
  parseEnvironment,
  type EnvironmentConfig,
} from '../../../src/config/environment.js';
import { DomainError } from '../../../src/domain/errors.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import type { SecretProvider } from '../../../src/ports/secret-provider.js';
import {
  createRuntimeProviders,
  driveGovernedRoots,
  notionGovernedRoots,
  notionPlacementTable,
} from '../../../src/runtime/providers.js';
import { syntheticConfigDocument } from '../../support/environment-fixtures.js';

const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const token = 'synthetic-notion-integration-token';
const sharedId = '30000000-0000-4000-8000-000000000001';
const legalId = '30000000-0000-4000-8000-000000000002';
const live = () => new AbortController().signal;

/** The parts of the synthetic document these tests change. */
interface SyntheticDocument {
  secrets: { bindings: Record<string, string> };
  providers: {
    notion: { credential: { kind: string } };
    drive: { credential: { kind: string }; roots: unknown[] };
  };
}

function config(
  mutate: (document: SyntheticDocument) => void = () => undefined,
) {
  const document = syntheticConfigDocument() as unknown as SyntheticDocument;
  mutate(document);
  return parseEnvironment(document);
}

function secrets(value = token): SecretProvider & { requested: string[] } {
  const requested: string[] = [];
  return {
    requested,
    get: (reference) => {
      requested.push(`${reference.environment}:${reference.name}`);
      return Promise.resolve({ value, version: 'environment' });
    },
  };
}

const rejecting = () => Promise.reject(new Error('unused synthetic SDK call'));

function notionClients(
  parents: Record<string, NotionParentReference | Error | Error[]>,
  lookups: string[] = [],
) {
  const tokens: string[] = [];
  const retrieval = {
    searchPages: rejecting,
    retrievePage: rejecting,
    listBlockChildren: rejecting,
    retrieveParent: (object: { id: string }) => {
      lookups.push(object.id);
      const next = parents[object.id];
      if (Array.isArray(next)) {
        const failure = next.shift();
        if (failure !== undefined) return Promise.reject(failure);
        return Promise.resolve({ kind: 'terminal' } as const);
      }
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next ?? { kind: 'terminal' });
    },
  } as unknown as NotionRetrievalClient;
  const pages = {
    create: rejecting,
    retrieve: rejecting,
    update: rejecting,
    retrieveMarkdown: rejecting,
    updateMarkdown: rejecting,
  };
  return {
    tokens,
    factory: (auth: string) => {
      tokens.push(auth);
      return {
        retrieval,
        mutation: {
          apiVersion: NOTION_API_VERSION,
          pages,
          dataSources: { query: rejecting },
        },
        inbox: {
          apiVersion: NOTION_API_VERSION,
          pages: { create: rejecting, retrieve: rejecting, update: rejecting },
          dataSources: { query: rejecting },
        },
      } as never;
    },
  };
}

function driveFolder(
  id: string,
  parents: readonly string[],
): DriveFileSnapshot {
  return {
    id,
    name: id,
    mimeType: 'application/vnd.google-apps.folder',
    parents,
    sharedDriveId: 'shared-drive-synthetic',
    createdTime: '2042-01-01T00:00:00.000Z',
    modifiedTime: '2042-01-01T00:00:00.000Z',
    version: '1',
    trashed: false,
    appProperties: {},
  };
}

function driveClient(folders: readonly DriveFileSnapshot[]) {
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  return {
    getFile: (id: string) => {
      const found = byId.get(id);
      return found === undefined
        ? Promise.reject(new DriveClientFailure('not_found'))
        : Promise.resolve(found);
    },
  } as unknown as DriveClient;
}

async function build(
  environment: EnvironmentConfig = config(),
  options: {
    readonly notionParents?: Record<
      string,
      NotionParentReference | Error | Error[]
    >;
    readonly notionLookups?: string[];
    readonly driveFolders?: readonly DriveFileSnapshot[];
    readonly secretProvider?: SecretProvider;
  } = {},
) {
  const notion = notionClients(
    options.notionParents ?? {},
    options.notionLookups,
  );
  const result = await createRuntimeProviders({
    config: environment,
    policy,
    secrets: options.secretProvider ?? secrets(),
    signal: live(),
    clients: {
      notion: notion.factory,
      drive: () =>
        driveClient(
          options.driveFolders ?? [driveFolder('folder-family-shared', [])],
        ),
    },
  });
  return { ...result, notion };
}

describe('governed roots from the policy', () => {
  it('derives each root policy from its container, tightening only to legal hold', () => {
    expect(notionGovernedRoots(config(), policy)).toEqual([
      {
        rootRef: 'notion.family_shared',
        notionObject: { kind: 'data_source', id: sharedId },
        displayPath: 'Family Shared',
        policy: policy.containerPolicies.family_shared,
      },
      {
        rootRef: 'notion.protected',
        notionObject: { kind: 'page', id: legalId },
        displayPath: 'Family Shared / Legal',
        policy: {
          ...policy.containerPolicies.protected,
          protectedClass: 'legal_hold',
        },
      },
    ]);
    expect(driveGovernedRoots(config(), policy)).toEqual([
      {
        rootRef: 'drive.family_shared',
        folderId: 'folder-family-shared',
        sharedDriveId: 'shared-drive-synthetic',
        displayPath: 'Family Shared',
        policy: policy.containerPolicies.family_shared,
      },
    ]);
  });
});

describe('Notion ID canonical form', () => {
  it('canonicalises configured Notion IDs to dashed lower case', () => {
    const parsed = config((document) => {
      const notion = document.providers.notion as unknown as {
        roots: { object: { id: string } }[];
        familyInbox: { dataSourceId: string };
      };
      const [shared, legal] = notion.roots;
      if (shared === undefined || legal === undefined)
        throw new Error('fixture');
      shared.object.id = sharedId.toUpperCase();
      legal.object.id = legalId.replaceAll('-', '').toUpperCase();
      notion.familyInbox.dataSourceId = '30000000000040008000000000000009';
    });

    expect(parsed.providers.notion.roots.map((root) => root.object.id)).toEqual(
      [sharedId, legalId],
    );
    expect(parsed.providers.notion.familyInbox.dataSourceId).toBe(
      '30000000-0000-4000-8000-000000000009',
    );
    expect(notionGovernedRoots(parsed, policy)[1]?.notionObject.id).toBe(
      legalId,
    );
  });
});

describe('createRuntimeProviders', () => {
  it('builds the governed adapters and registers only configured containers', async () => {
    const { providers, surfaces, approvalProjection } = await build();

    expect(providers.notion).toBeInstanceOf(NotionMutableKnowledgeProvider);
    expect(typeof (providers.notion as { fetchView?: unknown }).fetchView).toBe(
      'function',
    );
    expect(providers.drive).toBeInstanceOf(DriveKnowledgeProvider);
    expect(providers.github).toBeInstanceOf(UnregisteredGitHubProvider);
    expect(approvalProjection).toBeInstanceOf(NotionFamilyInboxProjection);
    expect(surfaces).toEqual([
      expect.objectContaining({
        provider: 'notion',
        containerKey: 'notion.family_shared',
        scope: 'family_shared',
      }),
      expect.objectContaining({
        provider: 'notion',
        containerKey: 'notion.protected',
        scope: 'legal',
        protectedClass: 'legal_hold',
      }),
      expect.objectContaining({
        provider: 'drive',
        containerKey: 'drive.family_shared',
        scope: 'family_shared',
      }),
    ]);
  });

  it('hands the reconciliation scan exactly the writable Notion and Drive providers', async () => {
    const { providers, reconciling } = await build();
    expect(reconciling).toEqual([providers.notion, providers.drive]);
  });

  it('resolves the Notion token only through the configured secret handle', async () => {
    const provider = secrets();
    const { notion } = await build(config(), { secretProvider: provider });

    expect(provider.requested).toEqual(['development:notion_development']);
    expect(notion.tokens).toEqual([token]);
  });

  it('propagates a secret failure without building anything', async () => {
    const failing: SecretProvider = {
      get: () =>
        Promise.reject(
          new DomainError('not_found', false, {
            reason: 'secret_not_configured',
          }),
        ),
    };

    await expect(
      build(config(), { secretProvider: failing }),
    ).rejects.toMatchObject({
      code: 'not_found',
    });
  });

  it.each([
    [
      'a Notion credential that is not a secret',
      (document: SyntheticDocument) => {
        document.providers.notion.credential.kind = 'workload_identity';
        const { notion_development: _notion, ...rest } =
          document.secrets.bindings;
        document.secrets.bindings = rest;
      },
    ],
    [
      'a Drive credential that is not a workload identity',
      (document: SyntheticDocument) => {
        document.providers.drive.credential.kind = 'secret';
        document.secrets.bindings = {
          ...document.secrets.bindings,
          drive_development: 'DRIVE_KEY',
        };
      },
    ],
  ])('refuses %s', async (_, mutate) => {
    await expect(build(config(mutate))).rejects.toThrow(
      'invalid_provider_configuration',
    );
  });

  it('refuses to build Drive without its workload identity auth', async () => {
    await expect(
      createRuntimeProviders({
        config: config(),
        policy,
        secrets: secrets(),
        signal: live(),
        clients: { notion: notionClients({}).factory },
      }),
    ).rejects.toThrow('invalid_provider_configuration');
  });

  it('accepts a protected Notion root nested inside Family Shared', async () => {
    await expect(
      build(config(), {
        notionParents: { [legalId]: { kind: 'data_source', id: sharedId } },
      }),
    ).resolves.toBeDefined();
  });

  it('refuses a Family Shared Notion root nested inside a protected root', async () => {
    await expect(
      build(config(), {
        notionParents: { [sharedId]: { kind: 'page', id: legalId } },
      }),
    ).rejects.toThrow('invalid_root_nesting');
  });

  it('fails closed when a root ancestor is not visible to the integration', async () => {
    await expect(
      build(config(), {
        notionParents: {
          [legalId]: {
            kind: 'page',
            id: '30000000-0000-4000-8000-0000000000aa',
          },
          '30000000-0000-4000-8000-0000000000aa': new NotionClientFailure(
            'not_found',
          ),
        },
      }),
    ).rejects.toThrow('root_ancestry_unavailable');
  });

  it('reports a missing Notion root itself as a configuration error', async () => {
    await expect(
      build(config(), {
        notionParents: { [legalId]: new NotionClientFailure('not_found') },
      }),
    ).rejects.toThrow('invalid_provider_configuration');
  });

  it('retries a transient ancestry failure a bounded number of times', async () => {
    await expect(
      build(config(), {
        notionParents: { [legalId]: [new NotionClientFailure('unavailable')] },
      }),
    ).resolves.toBeDefined();
    await expect(
      build(config(), {
        notionParents: {
          [legalId]: [1, 2, 3].map(
            () => new NotionClientFailure('unavailable'),
          ),
        },
      }),
    ).rejects.toThrow(NotionClientFailure);
  });

  it('stops walking at the first configured ancestor', async () => {
    const lookups: string[] = [];
    await build(config(), {
      notionLookups: lookups,
      notionParents: {
        [legalId]: { kind: 'data_source', id: sharedId },
        [sharedId]: {
          kind: 'page',
          id: '30000000-0000-4000-8000-0000000000bb',
        },
      },
    });

    // The protected root's walk ends at the Family Shared root, whose own walk
    // covers everything above it.
    expect(lookups.filter((id) => id === legalId)).toHaveLength(1);
    expect(lookups.filter((id) => id === sharedId)).toHaveLength(1);
  });

  it('refuses a Drive root on another shared drive than configured', async () => {
    await expect(
      build(config(), {
        driveFolders: [
          {
            ...driveFolder('folder-family-shared', []),
            sharedDriveId: 'other-drive',
          },
        ],
      }),
    ).rejects.toThrow('invalid_provider_configuration');
  });

  it('nests Drive roots only as the reviewed table lists (security review SR-4)', async () => {
    const nested = config((document) => {
      document.providers.drive.roots.push({
        environment: 'development',
        container: 'parent_and_stewardship',
        folderId: 'folder-parents',
        sharedDriveId: 'shared-drive-synthetic',
        displayPath: 'Parents',
      });
    });

    // B2: Family Shared inside Parent & Stewardship is listed.
    await expect(
      build(nested, {
        driveFolders: [
          driveFolder('folder-parents', []),
          driveFolder('folder-family-shared', ['folder-parents']),
        ],
      }),
    ).resolves.toBeDefined();
    // Parent & Stewardship inside Family Shared is not.
    await expect(
      build(nested, {
        driveFolders: [
          driveFolder('folder-family-shared', []),
          driveFolder('folder-parents', ['folder-family-shared']),
        ],
      }),
    ).rejects.toThrow('invalid_root_nesting');
  });
});

describe('Brain page-tree roots (amendment 2026-11-21, section 4.1)', () => {
  const ids = {
    parents: '30000000-0000-4000-8000-000000000031',
    legalHolds: '30000000-0000-4000-8000-000000000032',
    governance: '30000000-0000-4000-8000-000000000033',
    business: '30000000-0000-4000-8000-000000000034',
    operatorPersonal: '30000000-0000-4000-8000-000000000035',
    stewardPersonal: '30000000-0000-4000-8000-000000000036',
    stewardJournal: '30000000-0000-4000-8000-000000000037',
    participantPersonal: '30000000-0000-4000-8000-000000000038',
    familyNotes: '30000000-0000-4000-8000-000000000039',
    people: '30000000-0000-4000-8000-000000000040',
    household: '30000000-0000-4000-8000-000000000041',
  } as const;
  type RootName = keyof typeof ids;
  const areas: Record<RootName, { container: string; key?: string }> = {
    parents: { container: 'parent_and_stewardship' },
    legalHolds: { container: 'protected', key: 'legal-holds' },
    governance: { container: 'governance' },
    business: { container: 'business', key: 'llc' },
    operatorPersonal: { container: 'personal:operator' },
    stewardPersonal: { container: 'personal:steward' },
    stewardJournal: { container: 'personal:steward', key: 'journal' },
    participantPersonal: { container: 'personal:participant' },
    familyNotes: { container: 'family_shared', key: 'notes' },
    people: { container: 'people' },
    household: { container: 'parent_and_stewardship', key: 'household' },
  };

  function treeConfig(names: readonly RootName[]) {
    return config((document) => {
      const notion = document.providers.notion as unknown as {
        roots: Record<string, unknown>[];
      };
      // Keep only the Family Shared write target from the fixture.
      notion.roots = [
        ...notion.roots.slice(0, 1),
        ...names.map((name) => ({
          environment: 'development',
          ...areas[name],
          object: { kind: 'page', id: ids[name] },
          displayPath: `Synthetic ${name}`,
        })),
      ];
    });
  }

  const under = (name: RootName): NotionParentReference => ({
    kind: 'page',
    id: ids[name],
  });

  it('gives each root its own reference and the policy of its area', () => {
    const roots = notionGovernedRoots(
      treeConfig(['parents', 'legalHolds', 'business', 'stewardPersonal']),
      policy,
    );

    expect(
      roots.map((root) => [root.rootRef, root.notionObject.kind, root.policy]),
    ).toEqual([
      [
        'notion.family_shared',
        'data_source',
        policy.containerPolicies.family_shared,
      ],
      [
        'notion.parent_and_stewardship',
        'page',
        policy.containerPolicies.parent_and_stewardship,
      ],
      [
        'notion.protected/legal-holds',
        'page',
        policy.containerPolicies.protected,
      ],
      ['notion.business/llc', 'page', policy.containerPolicies.business],
      ['notion.personal:steward', 'page', policy.containerPolicies.personal],
    ]);
  });

  it('registers one surface per root, with its area and personal owner', async () => {
    const { surfaces } = await build(
      treeConfig(['legalHolds', 'stewardPersonal', 'stewardJournal']),
    );

    expect(surfaces.filter((surface) => surface.provider === 'notion')).toEqual(
      [
        {
          provider: 'notion',
          containerKey: 'notion.family_shared',
          scope: 'family_shared',
          protectedClass: 'none',
          area: 'family_shared',
        },
        {
          provider: 'notion',
          containerKey: 'notion.protected/legal-holds',
          scope: 'legal',
          protectedClass: 'protected',
          area: 'protected',
        },
        {
          provider: 'notion',
          containerKey: 'notion.personal:steward',
          scope: 'personal',
          protectedClass: 'none',
          area: 'personal:steward',
          ownerPrincipalKey: 'steward',
        },
        {
          provider: 'notion',
          containerKey: 'notion.personal:steward/journal',
          scope: 'personal',
          protectedClass: 'none',
          area: 'personal:steward',
          ownerPrincipalKey: 'steward',
        },
      ],
    );
  });

  const nestingCase = (
    names: readonly RootName[],
    nesting: Record<string, RootName>,
  ) => ({
    config: treeConfig(names),
    notionParents: Object.fromEntries(
      Object.entries(nesting).map(([inner, outer]) => [
        ids[inner as RootName],
        under(outer),
      ]),
    ),
  });

  // Security review SR-4 / T-11: the B2 layout passes only through the
  // reviewed nesting table.
  it('accepts the B2 layout: Family & Household holding Family Shared, Legal Holds and People', async () => {
    const layout = nestingCase(
      [
        'household',
        'familyNotes',
        'legalHolds',
        'people',
        'stewardPersonal',
        'stewardJournal',
        'participantPersonal',
      ],
      {
        familyNotes: 'household',
        legalHolds: 'household',
        people: 'household',
        stewardPersonal: 'people',
        stewardJournal: 'stewardPersonal',
        participantPersonal: 'people',
      },
    );
    await expect(
      build(layout.config, { notionParents: layout.notionParents }),
    ).resolves.toBeDefined();
  });

  it.each<readonly [string, readonly RootName[], Record<string, RootName>]>([
    // T-11: unlisted pairs.
    [
      'a personal section directly inside Parent & Stewardship',
      ['parents', 'stewardPersonal'],
      { stewardPersonal: 'parents' },
    ],
    [
      'governance inside Parent & Stewardship',
      ['parents', 'governance'],
      { governance: 'parents' },
    ],
    [
      'Family Shared inside business',
      ['business', 'familyNotes'],
      { familyNotes: 'business' },
    ],
    [
      'Parent & Stewardship inside governance',
      ['governance', 'parents'],
      { parents: 'governance' },
    ],
    [
      'Family Shared inside the People container',
      ['people', 'familyNotes'],
      { familyNotes: 'people' },
    ],
    [
      'a personal section inside Legal Holds',
      ['legalHolds', 'stewardPersonal'],
      { stewardPersonal: 'legalHolds' },
    ],
    // T-10: personal sections are leaves.
    [
      'Parent & Stewardship inside a personal section',
      ['participantPersonal', 'parents'],
      { parents: 'participantPersonal' },
    ],
    [
      'Legal Holds inside a personal section',
      ['participantPersonal', 'legalHolds'],
      { legalHolds: 'participantPersonal' },
    ],
    [
      'a business root inside a personal section',
      ['operatorPersonal', 'business'],
      { business: 'operatorPersonal' },
    ],
    [
      "one person's section inside another's",
      ['people', 'stewardPersonal', 'participantPersonal'],
      { stewardPersonal: 'people', participantPersonal: 'stewardPersonal' },
    ],
  ])('refuses %s', async (_, names, nesting) => {
    const layout = nestingCase(names, nesting);
    await expect(
      build(layout.config, { notionParents: layout.notionParents }),
    ).rejects.toThrow('invalid_root_nesting');
  });

  it('registers no surface for the People container, so it has no readers', async () => {
    const layout = nestingCase(['people', 'stewardPersonal'], {
      stewardPersonal: 'people',
    });
    const { surfaces } = await build(layout.config, {
      notionParents: layout.notionParents,
    });
    expect(surfaces.map((surface) => surface.containerKey)).toEqual([
      'notion.family_shared',
      'notion.personal:steward',
      'drive.family_shared',
    ]);
  });

  it('refuses a Drive folder of a shared area inside a personal folder', async () => {
    const drive = config((document) => {
      document.providers.drive.roots = [
        ...document.providers.drive.roots,
        {
          environment: 'development',
          container: 'people',
          folderId: 'folder-people',
          sharedDriveId: 'shared-drive-synthetic',
          displayPath: 'People',
        },
        {
          environment: 'development',
          container: 'personal:steward',
          folderId: 'folder-steward',
          sharedDriveId: 'shared-drive-synthetic',
          displayPath: 'People / Steward',
        },
        {
          environment: 'development',
          container: 'family_shared',
          key: 'photos',
          folderId: 'folder-photos',
          sharedDriveId: 'shared-drive-synthetic',
          displayPath: 'People / Steward / Photos',
        },
      ];
    });
    const folders = [
      driveFolder('folder-family-shared', []),
      driveFolder('folder-people', []),
      driveFolder('folder-steward', ['folder-people']),
      driveFolder('folder-photos', ['folder-steward']),
    ];
    await expect(build(drive, { driveFolders: folders })).rejects.toThrow(
      'invalid_root_nesting',
    );
    // The same personal folder alone inside the People folder is fine.
    {
      const alone = config((document) => {
        document.providers.drive.roots = [
          ...document.providers.drive.roots,
          {
            environment: 'development',
            container: 'people',
            folderId: 'folder-people',
            sharedDriveId: 'shared-drive-synthetic',
            displayPath: 'People',
          },
          {
            environment: 'development',
            container: 'personal:steward',
            folderId: 'folder-steward',
            sharedDriveId: 'shared-drive-synthetic',
            displayPath: 'People / Steward',
          },
        ];
      });
      const { surfaces } = await build(alone, { driveFolders: folders });
      expect(surfaces.map((surface) => surface.containerKey)).toContain(
        'drive.personal:steward',
      );
    }
  });
});

describe('reconciliation covers only the roots that accept writes (SR-11)', () => {
  it('leaves keyed, read-area and personal roots out of the scan', async () => {
    const layout = config((document) => {
      document.providers.drive.roots = [
        ...document.providers.drive.roots,
        {
          environment: 'development',
          container: 'family_shared',
          key: 'photos',
          folderId: 'folder-photos',
          sharedDriveId: 'shared-drive-synthetic',
          displayPath: 'Family Shared / Photos',
        },
        {
          environment: 'development',
          container: 'business',
          folderId: 'folder-business',
          sharedDriveId: 'shared-drive-synthetic',
          displayPath: 'Business',
        },
        {
          environment: 'development',
          container: 'personal:steward',
          folderId: 'folder-steward',
          sharedDriveId: 'shared-drive-synthetic',
          displayPath: 'Steward',
        },
      ];
    });
    const { reconciling } = await build(layout, {
      driveFolders: [
        driveFolder('folder-family-shared', []),
        driveFolder('folder-photos', []),
        driveFolder('folder-business', []),
        driveFolder('folder-steward', []),
      ],
    });
    expect(reconciling?.map((entry) => entry.reconciliationRoots())).toEqual([
      ['notion.family_shared'],
      ['drive.family_shared'],
    ]);
  });
});

describe('placement table (amendment 4.4)', () => {
  const sharedSource = '30000000-0000-4000-8000-000000000001';
  const landing = '30000000-0000-4000-8000-000000000051';
  const gig = '30000000-0000-4000-8000-000000000052';
  const operatorRoot = '30000000-0000-4000-8000-000000000053';

  function placementConfig() {
    return config((document) => {
      const notion = document.providers.notion as unknown as {
        roots: Record<string, unknown>[];
        placement?: unknown;
      };
      notion.roots = [
        ...notion.roots.slice(0, 1),
        {
          environment: 'development',
          container: 'personal:operator',
          object: { kind: 'page', id: operatorRoot },
          displayPath: 'Synthetic Operator',
        },
      ];
      notion.placement = [
        {
          environment: 'development',
          area: 'family_shared',
          landings: {
            knowledge: { kind: 'page', id: landing.toUpperCase() },
            procedure: { kind: 'data_source', id: sharedSource },
          },
          subjects: [],
        },
        {
          environment: 'development',
          area: 'personal:operator',
          landings: {},
          subjects: [
            {
              match: ['gig work'],
              recordTypes: ['knowledge'],
              target: { kind: 'page', id: gig },
            },
          ],
        },
      ];
    });
  }

  it('turns configured placement into the router’s table, database landings by root reference', () => {
    expect(notionPlacementTable(placementConfig(), policy)).toEqual({
      areas: [
        {
          area: 'family_shared',
          landings: {
            knowledge: { kind: 'page', pageId: landing },
            procedure: { kind: 'data_source', rootRef: 'notion.family_shared' },
          },
          subjects: [],
        },
        {
          area: 'personal:operator',
          landings: {},
          subjects: [
            {
              match: ['gig work'],
              recordTypes: ['knowledge'],
              target: { kind: 'page', pageId: gig },
            },
          ],
        },
      ],
    });
  });

  it('is empty when no placement is configured', () => {
    expect(notionPlacementTable(config(), policy)).toEqual({ areas: [] });
  });

  it('refuses a personal area whose owner the policy does not list', () => {
    const document = placementConfig();
    const placement = document.providers.notion.placement ?? [];
    expect(() =>
      notionPlacementTable(
        {
          ...document,
          providers: {
            ...document.providers,
            notion: {
              ...document.providers.notion,
              placement: placement.map((entry) =>
                entry.area === 'personal:operator'
                  ? { ...entry, area: 'personal:zed' }
                  : entry,
              ),
            },
          },
        },
        policy,
      ),
    ).toThrow('invalid_provider_configuration');
  });
});
