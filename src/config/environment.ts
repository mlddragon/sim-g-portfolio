import { z } from 'zod';

import { DomainError } from '../domain/errors.js';
import {
  personalAreaPattern,
  sharedAreaNames,
} from '../domain/policy/container-policy.js';
import { normalizeSubject } from '../domain/routing/canonical-router.js';

export const environmentNames = ['development', 'test', 'production'] as const;
export type EnvironmentName = (typeof environmentNames)[number];

const environmentNameSchema = z.enum(environmentNames);

const resourceReferenceSchema = z
  .string()
  .min(1)
  .max(1024)
  .regex(/^[a-z][a-z0-9+.-]*:\/\/[\x21-\x7e]+$/u);

const scopedResourceReferenceSchema = z.strictObject({
  environment: environmentNameSchema,
  reference: resourceReferenceSchema,
});

export type ScopedResourceReference = z.infer<
  typeof scopedResourceReferenceSchema
>;

const logicalHandleNameSchema = z.string().regex(/^[a-z][a-z0-9_-]{0,127}$/u);

const scopedSecretHandleSchema = z.strictObject({
  environment: environmentNameSchema,
  name: logicalHandleNameSchema,
});

export type ScopedSecretHandle = z.infer<typeof scopedSecretHandleSchema>;

const scopedMachineIdentitySchema = z.strictObject({
  environment: environmentNameSchema,
  id: z.string().regex(/^[\x21-\x7e]{1,512}$/u),
});

export type ScopedMachineIdentity = z.infer<typeof scopedMachineIdentitySchema>;

const providerCredentialSchema = z.strictObject({
  environment: environmentNameSchema,
  kind: z.enum(['secret', 'workload_identity']),
  name: logicalHandleNameSchema,
});

export type ProviderCredential = z.infer<typeof providerCredentialSchema>;

/**
 * A governed root names a registered policy area, never a scope: its record
 * policy comes only from the executable policy. `legalHold` can only tighten a
 * `protected` root. Amendment 2026-11-21 (section 4.1) adds the read areas
 * `governance`, `business` and `personal:<principal key>`.
 */
const containerNameSchema = z.union([
  z.enum(sharedAreaNames),
  z.string().regex(personalAreaPattern),
]);
// Distinguishes several roots of one area. A root without a key keeps the
// area's own container key, so existing aliases and write targets stay valid.
const rootKeySchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/u);
/** The routed areas, whose unkeyed roots may carry Notion write properties. */
const routedAreas: ReadonlySet<string> = new Set([
  'family_shared',
  'parent_and_stewardship',
  'protected',
]);
// Accepted dashed or undashed in any case, then canonicalised to Notion's own
// dashed lower-case form so every comparison matches.
const notionObjectIdSchema = z
  .string()
  .regex(
    /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu,
  )
  .transform((id) => {
    const hex = id.replaceAll('-', '').toLowerCase();
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  });
const configurationIdSchema = z.string().regex(/^[\x21-\x7e]{1,256}$/u);
const driveIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u);
function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const displayPathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => value.trim() === value && !containsControlCharacter(value),
  );

const notionRootSchema = z.strictObject({
  environment: environmentNameSchema,
  container: containerNameSchema,
  key: rootKeySchema.optional(),
  object: z.strictObject({
    kind: z.enum(['page', 'data_source']),
    id: notionObjectIdSchema,
  }),
  displayPath: displayPathSchema,
  legalHold: z.literal(true).optional(),
  mutationPropertyIds: z
    .strictObject({
      title: configurationIdSchema,
      operationMarker: configurationIdSchema,
      contentType: configurationIdSchema,
      contentHash: configurationIdSchema,
    })
    .optional(),
});

const familyInboxSchema = z.strictObject({
  environment: environmentNameSchema,
  dataSourceId: notionObjectIdSchema,
  propertyIds: z.strictObject({
    title: configurationIdSchema,
    approvalRequestId: configurationIdSchema,
    operationId: configurationIdSchema,
    requestId: configurationIdSchema,
    requestedBy: configurationIdSchema,
    action: configurationIdSchema,
    safeTargetDescription: configurationIdSchema,
    status: configurationIdSchema,
    safeResolutionReason: configurationIdSchema,
  }),
  statusOptionIds: z.strictObject({
    pending: configurationIdSchema,
    approved: configurationIdSchema,
    declined: configurationIdSchema,
    cancelled: configurationIdSchema,
    superseded: configurationIdSchema,
    impossible: configurationIdSchema,
  }),
});

const driveRootSchema = z.strictObject({
  environment: environmentNameSchema,
  container: containerNameSchema,
  key: rootKeySchema.optional(),
  folderId: driveIdSchema,
  sharedDriveId: driveIdSchema.optional(),
  displayPath: displayPathSchema,
  legalHold: z.literal(true).optional(),
});

const maximumGovernedRoots = 32;

/**
 * Where new records land in an area (amendment 2026-11-21, section 4.4): a
 * page, verified by a fresh ancestry walk before each write, or a writable
 * registered database of the same area. IDs live only in the on-VM file.
 */
const placementTargetSchema = z.strictObject({
  kind: z.enum(['page', 'data_source']),
  id: notionObjectIdSchema,
});
// The policy's Notion record types, pinned exactly by the policy schema.
const notionRecordTypeSchema = z.enum([
  'structured_record',
  'knowledge',
  'decision',
  'procedure',
]);
// Protected, governance and the People container never take placed records:
// they need elevation, hold evidence or have no readers.
const placementAreaSchema = z.union([
  z.enum(['family_shared', 'parent_and_stewardship', 'business']),
  z.string().regex(personalAreaPattern),
]);
const subjectSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) =>
      !containsControlCharacter(value) && normalizeSubject(value).length > 0,
  );
const notionPlacementSchema = z.strictObject({
  environment: environmentNameSchema,
  area: placementAreaSchema,
  landings: z.partialRecord(notionRecordTypeSchema, placementTargetSchema),
  subjects: z
    .array(
      z.strictObject({
        match: z.array(subjectSchema).min(1).max(16),
        recordTypes: z.array(notionRecordTypeSchema).min(1).max(4).optional(),
        target: placementTargetSchema,
      }),
    )
    .max(32),
});

export type NotionPlacementConfig = z.infer<typeof notionPlacementSchema>;

/**
 * Where credential handles resolve: process environment variables (local
 * development and tests only) or Google Secret Manager (deployed
 * environments). Bindings map each logical handle to its source.
 */
const secretsSchema = z.discriminatedUnion('provider', [
  z.strictObject({
    provider: z.literal('environment'),
    bindings: z.record(
      logicalHandleNameSchema,
      z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/u),
    ),
  }),
  z.strictObject({
    provider: z.literal('google_secret_manager'),
    projectNumber: z.string().regex(/^[1-9][0-9]{0,19}$/u),
    bindings: z.record(
      logicalHandleNameSchema,
      z.string().regex(/^[A-Za-z0-9_-]{1,255}$/u),
    ),
  }),
]);

const allowedSecretProviders: Readonly<
  Record<EnvironmentName, ReadonlySet<string>>
> = {
  development: new Set(['environment', 'google_secret_manager']),
  test: new Set(['environment']),
  production: new Set(['google_secret_manager']),
};

/**
 * The ChatGPT connector (14b design, sections 5 and 7): the gateway's own
 * issuer and MCP resource, the one pre-registered ChatGPT client, and the
 * Google web client's secret. The Google client ID is `identity.audience`, so
 * the existing verifier is reused unchanged. Secrets appear only as handles.
 */
const canonicalHttpsOriginSchema = z
  .string()
  .max(253 + 'https://'.length + ':65535'.length)
  .refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value;
  });
// Only ChatGPT's callback-specific redirect (5.2): the shared stable redirect
// would drop the binding of codes to the family's own app.
const chatgptRedirectUriSchema = z
  .string()
  .regex(/^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,256}$/u);
const connectorClientIdSchema = z.string().regex(/^[A-Za-z0-9._-]{16,128}$/u);

export const connectorLifetimeCaps = {
  accessTokenSeconds: 900,
  refreshIdleSeconds: 1_209_600,
  grantMaxSeconds: 2_592_000,
} as const;

/**
 * Development's access tokens last up to 4 hours, and do by default (owner
 * decision 2026-12-17, thread "Run dev on demand with auto-wake"). ChatGPT
 * renews a connector's sign-in each time its access token runs out, around
 * the clock and with nobody using it, and each renewal woke the napping
 * development VM through the front door: about every 20 minutes. Every
 * other environment keeps the 15-minute cap.
 */
export const developmentAccessTokenSeconds = 14_400;

function defaultConnectorLifetimes(environment: EnvironmentName) {
  return {
    ...connectorLifetimeCaps,
    ...(environment === 'development'
      ? { accessTokenSeconds: developmentAccessTokenSeconds }
      : {}),
  };
}

const connectorLifetimesSchema = z
  .strictObject({
    accessTokenSeconds: z
      .number()
      .int()
      .min(60)
      .max(developmentAccessTokenSeconds),
    refreshIdleSeconds: z
      .number()
      .int()
      .min(3_600)
      .max(connectorLifetimeCaps.refreshIdleSeconds),
    grantMaxSeconds: z
      .number()
      .int()
      .min(86_400)
      .max(connectorLifetimeCaps.grantMaxSeconds),
  })
  .refine((value) => value.grantMaxSeconds >= value.refreshIdleSeconds);

const chatgptConnectorSchema = z
  .strictObject({
    environment: environmentNameSchema,
    issuer: canonicalHttpsOriginSchema,
    resource: z.string().max(512),
    chatgptClient: z.strictObject({
      clientId: connectorClientIdSchema,
      redirectUri: chatgptRedirectUriSchema,
      clientSecretHash: scopedSecretHandleSchema,
    }),
    googleClientSecret: scopedSecretHandleSchema,
    lifetimes: connectorLifetimesSchema.optional(),
    // Origins `/mcp` accepts besides none (14b design, section 4). Only
    // ChatGPT's, and only if 14f shows its backend sends one.
    mcpAllowedOrigins: z
      .array(z.literal('https://chatgpt.com'))
      .max(1)
      .optional(),
  })
  .refine((value) => value.resource === `${value.issuer}/mcp`)
  .refine(
    (value) =>
      value.environment === 'development' ||
      value.lifetimes === undefined ||
      value.lifetimes.accessTokenSeconds <=
        connectorLifetimeCaps.accessTokenSeconds,
  )
  .transform((value) => ({
    ...value,
    lifetimes: value.lifetimes ?? defaultConnectorLifetimes(value.environment),
  }));

export type ChatgptConnectorConfig = z.infer<typeof chatgptConnectorSchema>;

/**
 * The release canary (overnight releases, 2026-12-10): one made-up Notion
 * page and one made-up Drive document, under configured roots, whose title
 * and body carry `marker`. The canary command searches for and reads both
 * through the providers after each switch and during the watch hour. IDs
 * live only in the on-VM file; the gateway itself never reads this section.
 */
const canaryLocationSchema = {
  container: containerNameSchema,
  key: rootKeySchema.optional(),
};
const canarySchema = z.strictObject({
  marker: z.string().regex(/^[a-z0-9][a-z0-9-]{11,63}$/u),
  notion: z.strictObject({
    ...canaryLocationSchema,
    pageId: notionObjectIdSchema,
  }),
  drive: z.strictObject({ ...canaryLocationSchema, fileId: driveIdSchema }),
});

export type CanaryConfig = z.infer<typeof canarySchema>;

const environmentConfigSchema = z.strictObject({
  environment: environmentNameSchema,
  secrets: secretsSchema,
  server: z.strictObject({
    port: z.number().int().min(1).max(65_535),
    logLevel: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']),
  }),
  database: z.strictObject({
    connectionSecret: scopedSecretHandleSchema,
  }),
  identity: z.strictObject({
    issuer: z.url({ protocol: /^https$/u }),
    audience: z.string().min(1).max(512),
    hostedDomain: z.string().min(1).max(253),
  }),
  policy: z.strictObject({
    executablePolicy: scopedResourceReferenceSchema,
    governanceSource: scopedResourceReferenceSchema,
    projectRegistry: scopedResourceReferenceSchema,
  }),
  providers: z.strictObject({
    notion: z.strictObject({
      machineIdentity: scopedMachineIdentitySchema,
      credential: providerCredentialSchema,
      roots: z.array(notionRootSchema).min(1).max(maximumGovernedRoots),
      familyInbox: familyInboxSchema,
      placement: z
        .array(notionPlacementSchema)
        .min(1)
        .max(maximumGovernedRoots)
        .optional(),
    }),
    drive: z.strictObject({
      machineIdentity: scopedMachineIdentitySchema,
      credential: providerCredentialSchema,
      roots: z.array(driveRootSchema).min(1).max(maximumGovernedRoots),
    }),
    github: z.strictObject({
      machineIdentity: scopedMachineIdentitySchema,
      credential: providerCredentialSchema,
      projectRegistry: scopedResourceReferenceSchema,
    }),
  }),
  chatgptConnector: chatgptConnectorSchema.optional(),
  // Owner-provisioned key that seals fetch_record version tokens, section IDs
  // and continuations (security review SR-3, SR-5). Without it, a random
  // per-process key is used and references stop working at each restart.
  fetchReferences: z
    .strictObject({ keySecret: scopedSecretHandleSchema })
    .optional(),
  // Set once ChatGPT use is approved, so a lost section fails startup.
  requireChatgptConnector: z.literal(true).optional(),
  canary: canarySchema.optional(),
});

export type EnvironmentConfig = z.infer<typeof environmentConfigSchema>;

interface LocatedReference {
  readonly path: string;
  readonly resource: { readonly environment: EnvironmentName };
}

function locatedReferences(
  config: EnvironmentConfig,
): readonly LocatedReference[] {
  return [
    {
      path: 'database.connectionSecret',
      resource: config.database.connectionSecret,
    },
    {
      path: 'policy.executablePolicy',
      resource: config.policy.executablePolicy,
    },
    {
      path: 'policy.governanceSource',
      resource: config.policy.governanceSource,
    },
    {
      path: 'policy.projectRegistry',
      resource: config.policy.projectRegistry,
    },
    {
      path: 'providers.notion.machineIdentity',
      resource: config.providers.notion.machineIdentity,
    },
    {
      path: 'providers.notion.credential',
      resource: config.providers.notion.credential,
    },
    ...config.providers.notion.roots.map((resource, index) => ({
      path: `providers.notion.roots[${String(index)}]`,
      resource,
    })),
    {
      path: 'providers.notion.familyInbox',
      resource: config.providers.notion.familyInbox,
    },
    ...(config.providers.notion.placement ?? []).map((resource, index) => ({
      path: `providers.notion.placement[${String(index)}]`,
      resource,
    })),
    {
      path: 'providers.drive.machineIdentity',
      resource: config.providers.drive.machineIdentity,
    },
    {
      path: 'providers.drive.credential',
      resource: config.providers.drive.credential,
    },
    ...config.providers.drive.roots.map((resource, index) => ({
      path: `providers.drive.roots[${String(index)}]`,
      resource,
    })),
    {
      path: 'providers.github.machineIdentity',
      resource: config.providers.github.machineIdentity,
    },
    {
      path: 'providers.github.credential',
      resource: config.providers.github.credential,
    },
    {
      path: 'providers.github.projectRegistry',
      resource: config.providers.github.projectRegistry,
    },
    ...(config.chatgptConnector === undefined
      ? []
      : [
          { path: 'chatgptConnector', resource: config.chatgptConnector },
          {
            path: 'chatgptConnector.chatgptClient.clientSecretHash',
            resource: config.chatgptConnector.chatgptClient.clientSecretHash,
          },
          {
            path: 'chatgptConnector.googleClientSecret',
            resource: config.chatgptConnector.googleClientSecret,
          },
        ]),
    ...(config.fetchReferences === undefined
      ? []
      : [
          {
            path: 'fetchReferences.keySecret',
            resource: config.fetchReferences.keySecret,
          },
        ]),
  ];
}

function containsDuplicate(values: readonly string[]): boolean {
  return new Set(values).size !== values.length;
}

/** Cross-field root rules the schema alone cannot express. */
function validGovernedRoots(config: EnvironmentConfig): boolean {
  const { notion, drive } = config.providers;
  const allRoots = [...notion.roots, ...drive.roots];
  if (
    allRoots.some(
      (root) => root.legalHold === true && root.container !== 'protected',
    )
  ) {
    return false;
  }
  const rootIdentity = (root: {
    readonly container: string;
    readonly key?: string | undefined;
  }) => `${root.container}/${root.key ?? ''}`;
  if (
    containsDuplicate(notion.roots.map(rootIdentity)) ||
    containsDuplicate(drive.roots.map(rootIdentity)) ||
    containsDuplicate([
      ...notion.roots.map((root) => root.object.id),
      notion.familyInbox.dataSourceId,
    ]) ||
    containsDuplicate(drive.roots.map((root) => root.folderId))
  ) {
    return false;
  }
  const targets = notion.roots.filter(
    (root) => root.mutationPropertyIds !== undefined,
  );
  if (
    targets.length === 0 ||
    targets.some(
      (root) =>
        root.object.kind !== 'data_source' ||
        root.key !== undefined ||
        !routedAreas.has(root.container) ||
        containsDuplicate(Object.values(root.mutationPropertyIds ?? {})),
    )
  ) {
    return false;
  }
  return (
    !containsDuplicate(Object.values(notion.familyInbox.propertyIds)) &&
    !containsDuplicate(Object.values(notion.familyInbox.statusOptionIds))
  );
}

/**
 * Placement rules the schema alone cannot express: one entry per area, an
 * area with a Notion root, database landings that are writable roots of that
 * same area, page landings that are not another area's root, a database root
 * or the Family Inbox, and subjects that stay distinct once normalised.
 */
function validPlacement(config: EnvironmentConfig): boolean {
  const { notion } = config.providers;
  const placement = notion.placement ?? [];
  if (containsDuplicate(placement.map((entry) => entry.area))) return false;
  return placement.every((entry) => {
    if (!notion.roots.some((root) => root.container === entry.area)) {
      return false;
    }
    const targets = [
      ...Object.values(entry.landings),
      ...entry.subjects.map((route) => route.target),
    ];
    const validTarget = (target: { kind: string; id: string }): boolean => {
      const root = notion.roots.find(
        (candidate) => candidate.object.id === target.id,
      );
      if (target.kind === 'data_source') {
        return (
          root !== undefined &&
          root.object.kind === 'data_source' &&
          root.mutationPropertyIds !== undefined &&
          root.container === entry.area
        );
      }
      return (
        target.id !== notion.familyInbox.dataSourceId &&
        (root === undefined ||
          (root.object.kind === 'page' && root.container === entry.area))
      );
    };
    return (
      targets.every(validTarget) &&
      !containsDuplicate(
        entry.subjects.flatMap((route) =>
          route.match.map((value) => normalizeSubject(value)),
        ),
      )
    );
  });
}

/** Each canary record sits under a configured root of its provider. */
function validCanary(config: EnvironmentConfig): boolean {
  const { canary } = config;
  if (canary === undefined) return true;
  const names =
    (location: {
      readonly container: string;
      readonly key?: string | undefined;
    }) =>
    (root: { readonly container: string; readonly key?: string | undefined }) =>
      root.container === location.container && root.key === location.key;
  return (
    config.providers.notion.roots.some(names(canary.notion)) &&
    config.providers.drive.roots.some(names(canary.drive))
  );
}

export function parseEnvironment(input: unknown): EnvironmentConfig {
  const parsed = environmentConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new TypeError('invalid_environment_configuration');
  }
  const connector = parsed.data.chatgptConnector;
  if (parsed.data.requireChatgptConnector === true && connector === undefined) {
    throw new TypeError('invalid_environment_configuration');
  }
  const connectorSecretNames = [
    ...(connector === undefined
      ? []
      : [
          connector.chatgptClient.clientSecretHash.name,
          connector.googleClientSecret.name,
        ]),
    ...(parsed.data.fetchReferences === undefined
      ? []
      : [parsed.data.fetchReferences.keySecret.name]),
  ];

  const paths = locatedReferences(parsed.data)
    .filter(({ resource }) => resource.environment !== parsed.data.environment)
    .map(({ path }) => path);

  if (paths.length > 0) {
    throw new DomainError('environment_boundary_violation', false, { paths });
  }

  const credentialHandleNames = [
    parsed.data.database.connectionSecret.name,
    parsed.data.providers.notion.credential.name,
    parsed.data.providers.drive.credential.name,
    parsed.data.providers.github.credential.name,
    ...connectorSecretNames,
  ];
  const machineIdentityIds = [
    parsed.data.providers.notion.machineIdentity.id,
    parsed.data.providers.drive.machineIdentity.id,
    parsed.data.providers.github.machineIdentity.id,
  ];
  if (
    containsDuplicate(credentialHandleNames) ||
    containsDuplicate(machineIdentityIds)
  ) {
    throw new TypeError('invalid_environment_configuration');
  }

  if (
    !validGovernedRoots(parsed.data) ||
    !validPlacement(parsed.data) ||
    !validCanary(parsed.data)
  ) {
    throw new TypeError('invalid_environment_configuration');
  }

  const { secrets } = parsed.data;
  if (!allowedSecretProviders[parsed.data.environment].has(secrets.provider)) {
    throw new DomainError('environment_boundary_violation', false, {
      paths: ['secrets.provider'],
    });
  }
  // Exactly the secret-backed handles are bound: no missing binding and no
  // extra secret the service could read.
  const required = [
    parsed.data.database.connectionSecret.name,
    ...[
      parsed.data.providers.notion.credential,
      parsed.data.providers.drive.credential,
      parsed.data.providers.github.credential,
    ]
      .filter((credential) => credential.kind === 'secret')
      .map((credential) => credential.name),
    ...connectorSecretNames,
  ].sort();
  const bound = Object.keys(secrets.bindings).sort();
  if (
    required.length !== bound.length ||
    required.some((name, index) => name !== bound[index])
  ) {
    throw new TypeError('invalid_environment_configuration');
  }

  return parsed.data;
}
