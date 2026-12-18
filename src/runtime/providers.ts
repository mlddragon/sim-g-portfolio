import {
  createOfficialDriveSdkClient,
  OfficialDriveClient,
  type CreateOfficialDriveSdkClientOptions,
  type DriveClient,
} from '../adapters/drive/drive-client.js';
import { DriveKnowledgeProvider } from '../adapters/drive/drive-knowledge-provider.js';
import { WorkerPdfTextReader } from '../adapters/drive/pdf-text.js';
import type { DriveGovernedRoot } from '../adapters/drive/drive-root-guard.js';
import { UnregisteredGitHubProvider } from '../adapters/github/unregistered-github-provider.js';
import {
  createOfficialNotionFamilyInboxSdkClient,
  createOfficialNotionMutationSdkClient,
  createOfficialNotionSdkClient,
  OfficialNotionRetrievalClient,
  type NotionFamilyInboxSdkClient,
  type NotionMutationSdkClient,
  type NotionRetrievalClient,
} from '../adapters/notion/notion-client.js';
import { NotionFamilyInboxProjection } from '../adapters/notion/notion-family-inbox.js';
import { NotionMutableKnowledgeProvider } from '../adapters/notion/notion-mutations.js';
import type { NotionGovernedRoot } from '../adapters/notion/notion-scope-guard.js';
import type { GatewayPorts } from '../bootstrap.js';
import type { EnvironmentConfig } from '../config/environment.js';
import type { RegisteredKnowledgeSurface } from '../domain/authorization/authorization-engine.js';
import {
  areaContainerKey,
  areaOwnerKey,
  areaRecordPolicy,
} from '../domain/policy/container-policy.js';
import type {
  PlacementTable,
  PlacementTarget,
} from '../domain/routing/canonical-router.js';
import type { ExecutablePolicy } from '../domain/policy/policy-loader.js';
import type { RecordPolicyMetadata } from '../domain/records.js';
import type { ApprovalProjectionPort } from '../ports/approval-projection.js';
import type { ReconcilingKnowledgeProvider } from '../ports/knowledge-provider.js';
import type { SecretProvider } from '../ports/secret-provider.js';
import {
  areaMapFingerprint,
  RootNestingInspector,
  RootSuspensions,
  type AreaFacts,
  type DriveAreaRoot,
  type NotionAreaRoot,
  type RootNestingReport,
} from './root-nesting.js';

export interface NotionClients {
  readonly retrieval: NotionRetrievalClient;
  readonly mutation: NotionMutationSdkClient;
  readonly inbox: NotionFamilyInboxSdkClient;
}

export interface RuntimeProviderOptions {
  readonly config: EnvironmentConfig;
  readonly policy: ExecutablePolicy;
  readonly secrets: SecretProvider;
  readonly signal: AbortSignal;
  /** The Drive machine identity's workload credentials (built by the entry point). */
  readonly driveAuth?: CreateOfficialDriveSdkClientOptions['auth'];
  /** Shared with the scheduled nesting check; created here when omitted. */
  readonly suspensions?: RootSuspensions;
  /** Test seams; production builds the official clients. */
  readonly clients?: {
    readonly notion?: (token: string) => NotionClients;
    readonly drive?: () => DriveClient;
  };
}

export interface RuntimeProviders {
  readonly providers: GatewayPorts['providers'];
  readonly surfaces: readonly RegisteredKnowledgeSurface[];
  /** Where new records land in each area (amendment 4.4). */
  readonly placement?: PlacementTable;
  readonly approvalProjection: ApprovalProjectionPort;
  /** The writable providers the reconciliation scan covers (2026-11-10). */
  readonly reconciling?: readonly ReconcilingKnowledgeProvider[];
  /** The nesting check, its suspensions and the area-map fingerprint (SR-4, SR-14). */
  readonly nesting?: {
    readonly inspector: RootNestingInspector;
    readonly suspensions: RootSuspensions;
    readonly startupReport: RootNestingReport;
    readonly fingerprint: string;
  };
}

const routedAreaNames: ReadonlySet<string> = new Set([
  'family_shared',
  'parent_and_stewardship',
  'protected',
]);

function invalidProviderConfiguration(): TypeError {
  return new TypeError('invalid_provider_configuration');
}

/** The root policy from the executable policy; legal hold only tightens it. */
function rootPolicy(
  policy: ExecutablePolicy,
  area: string,
  legalHold: boolean,
): RecordPolicyMetadata {
  const base = areaRecordPolicy(policy, area);
  if (base === undefined) throw invalidProviderConfiguration();
  return legalHold ? { ...base, protectedClass: 'legal_hold' } : base;
}

interface ConfiguredRoot {
  readonly container: string;
  readonly key?: string | undefined;
}

/**
 * A root's own reference: its area's container key, plus `/<key>` for an
 * additional root of the same area (amendment 2026-11-21, section 4.1).
 */
export function configuredRootRef(
  policy: ExecutablePolicy,
  provider: 'notion' | 'drive',
  root: ConfiguredRoot,
): string {
  const containerKey = areaContainerKey(policy, provider, root.container);
  return root.key === undefined ? containerKey : `${containerKey}/${root.key}`;
}

export function notionGovernedRoots(
  config: EnvironmentConfig,
  policy: ExecutablePolicy,
): readonly NotionGovernedRoot[] {
  return config.providers.notion.roots.map((root) => ({
    rootRef: configuredRootRef(policy, 'notion', root),
    notionObject: { kind: root.object.kind, id: root.object.id },
    displayPath: root.displayPath,
    policy: rootPolicy(policy, root.container, root.legalHold === true),
  }));
}

export function driveGovernedRoots(
  config: EnvironmentConfig,
  policy: ExecutablePolicy,
): readonly DriveGovernedRoot[] {
  return config.providers.drive.roots.map((root) => ({
    rootRef: configuredRootRef(policy, 'drive', root),
    folderId: root.folderId,
    ...(root.sharedDriveId === undefined
      ? {}
      : { sharedDriveId: root.sharedDriveId }),
    displayPath: root.displayPath,
    policy: rootPolicy(policy, root.container, root.legalHold === true),
  }));
}

/**
 * The router's placement table (amendment 4.4) from the on-VM configuration.
 * A database landing becomes its root's reference; a page stays an ID the
 * gateway resolves by a fresh ancestry walk before each write. A personal
 * area must belong to a principal the policy lists.
 */
export function notionPlacementTable(
  config: EnvironmentConfig,
  policy: ExecutablePolicy,
): PlacementTable {
  const { notion } = config.providers;
  const target = (configured: {
    readonly kind: 'page' | 'data_source';
    readonly id: string;
  }): PlacementTarget => {
    if (configured.kind === 'page') {
      return { kind: 'page', pageId: configured.id };
    }
    const root = notion.roots.find(
      (candidate) =>
        candidate.object.kind === 'data_source' &&
        candidate.object.id === configured.id,
    );
    if (root === undefined) throw invalidProviderConfiguration();
    return {
      kind: 'data_source',
      rootRef: configuredRootRef(policy, 'notion', root),
    };
  };
  return {
    areas: (notion.placement ?? []).map((entry) => {
      const owner = areaOwnerKey(entry.area);
      if (owner !== undefined && !policy.personalAreaOwners.includes(owner)) {
        throw invalidProviderConfiguration();
      }
      return {
        area: entry.area,
        landings: Object.fromEntries(
          Object.entries(entry.landings).map(([recordType, landing]) => [
            recordType,
            target(landing),
          ]),
        ),
        subjects: entry.subjects.map((route) => ({
          match: route.match,
          ...(route.recordTypes === undefined
            ? {}
            : { recordTypes: route.recordTypes }),
          target: target(route.target),
        })),
      };
    }),
  };
}

function configuredArea(
  configured: readonly ConfiguredRoot[],
  index: number,
): string {
  const area = configured[index]?.container;
  if (area === undefined) throw invalidProviderConfiguration();
  return area;
}

function defaultNotionClients(token: string): NotionClients {
  return {
    retrieval: new OfficialNotionRetrievalClient(
      createOfficialNotionSdkClient({ auth: token }),
    ),
    mutation: createOfficialNotionMutationSdkClient({ auth: token }),
    inbox: createOfficialNotionFamilyInboxSdkClient({ auth: token }),
  };
}

/**
 * Builds the governed provider adapters from configuration. Root policy comes
 * only from the executable policy, the Notion token only from the configured
 * secret handle, and Drive authenticates as its workload identity. GitHub is
 * visibly unavailable until the Project Registry is bound.
 */
export async function createRuntimeProviders(
  options: RuntimeProviderOptions,
): Promise<RuntimeProviders> {
  const { config, policy, signal } = options;
  const { notion, drive } = config.providers;
  if (
    notion.credential.kind !== 'secret' ||
    drive.credential.kind !== 'workload_identity'
  ) {
    throw invalidProviderConfiguration();
  }
  const driveAuth = options.driveAuth;
  const createDriveClient =
    options.clients?.drive ??
    (driveAuth === undefined
      ? undefined
      : () =>
          new OfficialDriveClient(
            createOfficialDriveSdkClient({ auth: driveAuth }),
          ));
  if (createDriveClient === undefined) throw invalidProviderConfiguration();

  const notionRoots = notionGovernedRoots(config, policy);
  const placement = notionPlacementTable(config, policy);
  const driveRoots = driveGovernedRoots(config, policy);
  // Governed roots keep the configuration's order, so each lines up with the
  // area it was configured in.
  const notionAreas: NotionAreaRoot[] = notionRoots.map((root, index) => ({
    ...root,
    area: configuredArea(notion.roots, index),
    legalHold: root.policy.protectedClass === 'legal_hold',
  }));
  const driveAreas: DriveAreaRoot[] = driveRoots.map((root, index) => ({
    ...root,
    area: configuredArea(drive.roots, index),
    legalHold: root.policy.protectedClass === 'legal_hold',
  }));

  const { value: token } = await options.secrets.get(
    { environment: config.environment, name: notion.credential.name },
    signal,
  );
  const notionClients = (options.clients?.notion ?? defaultNotionClients)(
    token,
  );
  const driveClient = createDriveClient();

  // Security review SR-4: the reviewed nesting table, at startup and (through
  // the monitor) on a schedule.
  const inspector = new RootNestingInspector({
    policy,
    notionRoots: notionAreas,
    driveRoots: driveAreas,
    notionClient: notionClients.retrieval,
    driveClient,
  });
  const startupReport = await inspector.verify(signal);
  const suspensions = options.suspensions ?? new RootSuspensions();

  // Only an unkeyed root of a routed area can carry write properties (the
  // configuration schema refuses the rest), so its reference is the routed
  // container key the canonical router selects.
  const mutationTargets = config.providers.notion.roots.flatMap((root) =>
    root.mutationPropertyIds === undefined
      ? []
      : [
          {
            rootRef: configuredRootRef(policy, 'notion', root),
            propertyIds: root.mutationPropertyIds,
          },
        ],
  );
  const surface = (
    provider: 'notion' | 'drive',
    root: NotionAreaRoot | DriveAreaRoot,
  ): RegisteredKnowledgeSurface => {
    const ownerPrincipalKey = areaOwnerKey(root.area);
    return {
      provider,
      containerKey: root.rootRef,
      scope: root.policy.scope,
      protectedClass: root.policy.protectedClass,
      area: root.area,
      ...(ownerPrincipalKey === undefined ? {} : { ownerPrincipalKey }),
    };
  };
  // The People container takes part in root resolution but is never a
  // surface, so a page under it outside every personal section has no
  // readers (security review SR-4, item 1).
  const readable = (root: AreaFacts) => root.area !== 'people';
  const surfaces: RegisteredKnowledgeSurface[] = [
    ...notionAreas.filter(readable).map((root) => surface('notion', root)),
    ...driveAreas.filter(readable).map((root) => surface('drive', root)),
  ];
  const { environment: _environment, ...inbox } = notion.familyInbox;

  const notionProvider = new NotionMutableKnowledgeProvider(
    notionClients.retrieval,
    notionClients.mutation,
    { roots: notionRoots, mutationTargets },
    { suspended: suspensions },
  );
  // Only the roots that accept writes are reconciled: a Drive root of a read
  // area or a keyed root would report every existing file, and a personal
  // one would show its records to the operator (security review SR-11).
  const driveProvider = new DriveKnowledgeProvider(driveClient, {
    roots: driveRoots,
    suspended: suspensions,
    reconciledRootRefs: drive.roots.flatMap((root) =>
      root.key === undefined && routedAreaNames.has(root.container)
        ? [configuredRootRef(policy, 'drive', root)]
        : [],
    ),
    // Text-layer PDFs are read on fetch, one at a time in a capped worker.
    pdfText: new WorkerPdfTextReader(),
  });
  return {
    providers: {
      notion: notionProvider,
      drive: driveProvider,
      github: new UnregisteredGitHubProvider(),
    },
    reconciling: [notionProvider, driveProvider],
    surfaces,
    placement,
    nesting: {
      inspector,
      suspensions,
      startupReport,
      fingerprint: areaMapFingerprint(notionAreas, driveAreas),
    },
    approvalProjection: new NotionFamilyInboxProjection(
      notionClients.inbox,
      inbox,
    ),
  };
}
