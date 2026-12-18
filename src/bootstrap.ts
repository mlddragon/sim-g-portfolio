import type { FastifyInstance } from 'fastify';

import { OpenAiChatFileSource } from './adapters/chat-files/openai-chat-file-source.js';
import { buildApp, type ApiOptions } from './api/build-app.js';
import {
  ApprovalRequestCoordinator,
  ApprovalService,
} from './application/approval-service.js';
import { AuditedBrainOperations } from './application/audited-brain-operations.js';
import { AuthenticationService } from './application/authentication-service.js';
import { BrainQueryService } from './application/brain-query-service.js';
import { confirmationCompleter } from './application/confirmation-completer.js';
import { ElevationService } from './application/elevation-service.js';
import { FetchReferenceCodec } from './application/fetch-references.js';
import {
  MutationService,
  type IntegrityFindingSink,
  type PageTreeWriteSupport,
} from './application/mutation-service.js';
import type { ReconciliationService } from './application/reconciliation-service.js';
import {
  AuthorizationEngine,
  type RegisteredKnowledgeSurface,
} from './domain/authorization/authorization-engine.js';
import { DestructiveClassifier } from './domain/authorization/destructive-classifier.js';
import type { ExecutablePolicy } from './domain/policy/policy-loader.js';
import {
  CanonicalRouter,
  type PlacementTable,
} from './domain/routing/canonical-router.js';
import type { ApprovalProjectionPort } from './ports/approval-projection.js';
import type { ChatFileSource } from './ports/chat-file-source.js';
import type { Clock } from './ports/clock.js';
import type { IdentityProvider } from './ports/identity-provider.js';
import type {
  FetchableKnowledgeProvider,
  MutableKnowledgeProvider,
} from './ports/knowledge-provider.js';
import type { OperationalStateStore } from './ports/operational-state-store.js';
import type { TelemetrySink } from './ports/telemetry-sink.js';
import type { GatewayConnector } from './runtime/connector.js';

/**
 * Already-constructed adapters behind their ports. Building them from the
 * environment configuration (secrets, provider clients) is the runtime
 * entry point's job; this module only wires the application.
 */
export interface GatewayPorts {
  readonly store: OperationalStateStore;
  readonly identity: IdentityProvider;
  readonly providers: {
    readonly notion: MutableKnowledgeProvider;
    readonly drive: MutableKnowledgeProvider;
    /** GitHub is read-only. */
    readonly github: FetchableKnowledgeProvider;
  };
  readonly surfaces: readonly RegisteredKnowledgeSurface[];
  /** Landing locations and subject routes per area (amendment 4.4). */
  readonly placement?: PlacementTable;
  readonly approvalProjection: ApprovalProjectionPort;
  readonly policy: ExecutablePolicy;
  readonly clock: Clock;
  readonly telemetry?: TelemetrySink;
  readonly providerTimeoutMs?: number;
  /** The ChatGPT connector (14b design), when configured. */
  readonly connector?: GatewayConnector;
  /**
   * Where a write that meets a record the gateway cannot verify records a
   * reconciliation finding and tells the owner (2026-11-10 design).
   */
  readonly integrity?: IntegrityFindingSink;
  /**
   * Writes to existing Brain pages (amendment 4.3), when the persistent
   * fetchReferences secret is configured. Version tokens open with the same
   * codec that fetch_record seals them with.
   */
  readonly pageTree?: Omit<PageTreeWriteSupport, 'references'>;
  /** Open findings and the owner's decisions, through the MCP tools. */
  readonly reconciliation?: Pick<
    ReconciliationService,
    'describeOpenFindings' | 'decide' | 'findingStatus'
  >;
  /**
   * Fetches files attached in ChatGPT for file_document (owner,
   * 2026-12-13); ChatGPT's own file hosts by default.
   */
  readonly chatFiles?: ChatFileSource;
  /**
   * Seals fetch_record references (security review SR-3, SR-5); a random
   * per-process key when absent.
   */
  readonly fetchReferences?: FetchReferenceCodec;
}

/**
 * The single composition of the gateway: every Brain operation reaches the
 * client only through `AuditedBrainOperations`, and identity only through
 * `AuthenticationService`.
 */
export async function composeGateway(
  ports: GatewayPorts,
  api: ApiOptions = {},
): Promise<FastifyInstance> {
  // A provider call that cannot finish before the request deadline could
  // never produce a usable partial result.
  const operationTimeoutMs = api.operationTimeoutMs ?? 25_000;
  if (
    ports.providerTimeoutMs !== undefined &&
    ports.providerTimeoutMs >= operationTimeoutMs
  ) {
    throw new TypeError('invalid_gateway_options');
  }
  const { store, clock, policy, telemetry } = ports;
  // One codec seals version tokens on fetch and opens them on write.
  const references = ports.fetchReferences ?? FetchReferenceCodec.ephemeral();
  const authorization = new AuthorizationEngine(policy, clock);
  const mutations = new MutationService(
    authorization,
    new DestructiveClassifier(),
    new CanonicalRouter(policy, ports.placement),
    store,
    [ports.providers.notion, ports.providers.drive],
    ports.surfaces,
    clock,
    new ApprovalRequestCoordinator(
      store,
      ports.approvalProjection,
      clock,
      telemetry,
    ),
    new ElevationService(store, clock),
    ports.integrity,
    ports.pageTree === undefined
      ? undefined
      : { ...ports.pageTree, references },
  );
  const query = new BrainQueryService(
    authorization,
    store,
    [ports.providers.notion, ports.providers.drive, ports.providers.github],
    ports.surfaces,
    {
      clock,
      ...(telemetry === undefined ? {} : { telemetry }),
      ...(ports.providerTimeoutMs === undefined
        ? {}
        : { providerTimeoutMs: ports.providerTimeoutMs }),
      references,
      ...(ports.connector?.safetyReviews === undefined
        ? {}
        : { safetyReviews: ports.connector.safetyReviews }),
    },
  );
  const approvals = new ApprovalService(
    authorization,
    store,
    ports.approvalProjection,
    mutations,
    clock,
    telemetry,
    ports.connector?.safetyReviews,
  );
  const operations = new AuditedBrainOperations(
    { query, mutations, approvals },
    store,
    clock,
  );
  const { connector } = ports;
  // Confirm finishes approvals and adoptions itself (owner decision
  // 2026-12-10).
  connector?.confirm.completeWith(
    confirmationCompleter({
      principals: store,
      confirmations: connector.confirm,
      operations,
      ...(ports.reconciliation === undefined
        ? {}
        : { reconciliation: ports.reconciliation }),
    }),
  );
  return buildApp(
    {
      authentication: new AuthenticationService(ports.identity, store),
      operations,
      clock,
      ...(connector === undefined
        ? {}
        : {
            oauth: connector.oauth,
            confirm: connector.confirm,
            ...(connector.safetyReview === undefined
              ? {}
              : { safetyReview: connector.safetyReview }),
            mcp: {
              authentication: connector.mcpAuthentication,
              resourceMetadataUrl: connector.resourceMetadataUrl,
              confirmations: connector.confirm,
              allowedOrigins: connector.allowedOrigins,
              chatFiles: ports.chatFiles ?? new OpenAiChatFileSource(),
              ...(ports.reconciliation === undefined
                ? {}
                : { reconciliation: ports.reconciliation }),
            },
          }),
    },
    connector === undefined
      ? api
      : { ...api, oauthMetadata: connector.metadata },
  );
}
