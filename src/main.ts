import { randomBytes } from 'node:crypto';
import { readFile as readFileFromDisk } from 'node:fs/promises';
import type { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';

import type { Pool } from 'pg';

import { PostgresOperationalStateStore } from './adapters/state/postgres/postgres-operational-state-store.js';
import { PostgresReconciliationStore } from './adapters/state/postgres/postgres-reconciliation-store.js';
import { FetchReferenceCodec } from './application/fetch-references.js';
import { PostgresRecordFingerprintStore } from './adapters/state/postgres/postgres-record-fingerprint-store.js';
import { IntegrityKeys } from './domain/integrity-keys.js';
import { ReconciliationService } from './application/reconciliation-service.js';
import { ReconciliationLoop } from './runtime/reconciliation-loop.js';
import { loadAreaMap, verifyAreaMap } from './domain/policy/area-map.js';
import {
  areaReportLine,
  RootNestingMonitor,
  withNestingCheck,
} from './runtime/root-nesting.js';
import { CloudLoggingAuditSink } from './adapters/audit/cloud-logging-audit-sink.js';
import { CloudLoggingTelemetrySink } from './adapters/telemetry/cloud-logging-telemetry-sink.js';
import {
  AuditOutboxService,
  defaultAuditBatchSize,
} from './application/audit-outbox-service.js';
import type { ApiOptions } from './api/build-app.js';
import { composeGateway } from './bootstrap.js';
import type { EnvironmentConfig } from './config/environment.js';
import type { SecretProvider } from './ports/secret-provider.js';
import type { IdentityProvider } from './ports/identity-provider.js';
import type { TelemetrySink } from './ports/telemetry-sink.js';
import { AuditDeliveryLoop } from './runtime/audit-delivery.js';
import {
  ParentRequestPurgeLoop,
  parentRequestRetentionDays,
} from './runtime/parent-request-purge.js';
import { SafetyReviewSweepLoop } from './runtime/safety-review-sweep.js';
import type { SafetyReviewStore } from './ports/safety-review-store.js';
import { DomainError } from './domain/errors.js';
import type { Clock } from './ports/clock.js';
import {
  createDatabasePool,
  createIdentityProvider,
  createSecretProvider,
  loadEnvironmentConfig,
  loadVerifiedPolicyBundle,
  resolveDatabaseUrl,
} from './runtime/configuration.js';
import {
  createChatgptConnector,
  type ConnectorOptions,
} from './runtime/connector.js';
import { createDriveWorkloadAuth } from './runtime/drive-auth.js';
import {
  createRuntimeProviders,
  type RuntimeProviderOptions,
  type RuntimeProviders,
} from './runtime/providers.js';
import { startServer, type SignalSource } from './server.js';

/** Everything `main` touches outside the process, injectable for tests. */
export interface MainDependencies {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly readFile?: (path: string) => Promise<string>;
  /** The governed policy files; defaults to `config/policy/` in the working directory. */
  readonly policyDirectory?: URL;
  readonly createPool?: (connectionString: string) => Pool;
  readonly createDriveAuth?: typeof createDriveWorkloadAuth;
  readonly createProviders?: (
    options: RuntimeProviderOptions,
  ) => Promise<RuntimeProviders>;
  readonly signals?: SignalSource;
  readonly stderr?: { write(line: string): unknown };
  readonly logStream?: Writable;
  readonly clock?: Clock;
  readonly onListening?: (url: string) => void;
  readonly startupTimeoutMs?: number;
  readonly telemetry?: TelemetrySink;
  readonly createIdentity?: (config: EnvironmentConfig) => IdentityProvider;
  readonly auditOutbox?: (
    store: PostgresOperationalStateStore,
  ) => Pick<AuditOutboxService, 'flush'>;
  readonly auditDeliveryIntervalMs?: number;
  /** The reconciliation scan's first delay and interval; production defaults. */
  readonly reconciliationTiming?: {
    readonly initialDelayMs: number;
    readonly intervalMs: number;
  };
  /** Test seam for the connector's Google adapters; production builds the real ones. */
  readonly connectorGoogle?: Pick<ConnectorOptions, 'signIn' | 'googleCodes'>;
  /** Overrides the API's per-minute limits; production uses the defaults. */
  readonly rateLimits?: ApiOptions['rateLimits'];
}

const startupTimeoutMs = 30_000;
const safeReason = /^[a-z][a-z0-9_]{0,95}$/u;

class StartupFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * The key that seals fetch_record references, from the owner-provisioned
 * secret when configured (security review SR-3); otherwise a random
 * per-process key, so references stop working at restart.
 */
async function resolveFetchReferences(
  config: EnvironmentConfig,
  secrets: SecretProvider,
  signal: AbortSignal,
): Promise<FetchReferenceCodec> {
  const handle = config.fetchReferences?.keySecret;
  if (handle === undefined) return FetchReferenceCodec.ephemeral();
  const { value } = await secrets.get(
    { environment: config.environment, name: handle.name },
    signal,
  );
  try {
    return FetchReferenceCodec.fromSecret(value);
  } catch {
    throw new StartupFailure('invalid_fetch_reference_key');
  }
}

/** A fixed reason for any startup failure; never a message, path or secret. */
function failureReason(error: unknown): string {
  if (error instanceof StartupFailure) return error.reason;
  if (error instanceof DomainError) {
    const reason: unknown = error.details['reason'];
    return typeof reason === 'string' && safeReason.test(reason)
      ? reason
      : error.code;
  }
  if (error instanceof TypeError && safeReason.test(error.message)) {
    return error.message;
  }
  return 'unexpected_startup_failure';
}

function integerFrom(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  reason: string,
): number {
  if (value === undefined) return fallback;
  if (!/^[0-9]{1,5}$/u.test(value)) throw new StartupFailure(reason);
  const parsed = Number(value);
  if (parsed < minimum || parsed > maximum) throw new StartupFailure(reason);
  return parsed;
}

interface Prepared {
  readonly app: Awaited<ReturnType<typeof composeGateway>>;
  readonly pool: Pool;
  readonly store: PostgresOperationalStateStore;
  readonly port: number;
  readonly reconciliation: ReconciliationService;
  /** The scheduled scan: the nesting check, then reconciliation. */
  readonly scans: Pick<ReconciliationService, 'runScan'>;
  /** Safety review state, when the ChatGPT connector is configured. */
  readonly safetyReviews?: Pick<SafetyReviewStore, 'endLapsedReviews'>;
}

const defaultAuditDeliveryIntervalMs = 5_000;
// Owner ruling 2026-11-10: a light scan, shortly after start, then every 6 hours.
const defaultReconciliationTiming = {
  initialDelayMs: 2 * 60_000,
  intervalMs: 6 * 60 * 60_000,
} as const;

/** Everything before listening; the pool lands in `holder` as soon as it exists. */
async function prepare(
  dependencies: MainDependencies,
  holder: { pool?: Pool },
  signal: AbortSignal,
  stderr: { write(line: string): unknown },
): Promise<Prepared> {
  const { env } = dependencies;
  const configPath = env['GATEWAY_CONFIG_PATH'];
  if (configPath === undefined || configPath.length === 0) {
    throw new StartupFailure('gateway_config_path_required');
  }
  const config = await loadEnvironmentConfig(
    configPath,
    dependencies.readFile ?? ((path) => readFileFromDisk(path, 'utf8')),
  );
  // Cloud Run provides PORT and fronts the service with one proxy hop. Outside
  // production the hop count must be explicit, so a direct run never trusts a
  // client-supplied X-Forwarded-For by default.
  const port = integerFrom(
    env['PORT'],
    config.server.port,
    0,
    65_535,
    'invalid_port',
  );
  if (
    config.environment !== 'production' &&
    env['GATEWAY_TRUSTED_PROXY_HOPS'] === undefined
  ) {
    throw new StartupFailure('trusted_proxy_hops_required');
  }
  const trustedProxyHops = integerFrom(
    env['GATEWAY_TRUSTED_PROXY_HOPS'],
    1,
    0,
    2,
    'invalid_trusted_proxy_hops',
  );
  const policyDirectory =
    dependencies.policyDirectory ??
    pathToFileURL(`${process.cwd()}/config/policy/`);
  const bundle = await loadVerifiedPolicyBundle(policyDirectory);
  // Security review SR-14: the VM area map against the committed structure.
  const areaMap = verifyAreaMap(
    bundle.policy,
    loadAreaMap(
      await readFileFromDisk(new URL('area-map.yaml', policyDirectory), 'utf8'),
    ),
    config,
  );
  const secrets = createSecretProvider(
    config,
    config.secrets.provider === 'environment' ? { environmentValues: env } : {},
  );
  // The client reads PG* variables for anything the URL leaves out (port,
  // user, session options), behind the validated URL; refuse them, as the
  // migration command does.
  if (
    Object.entries(env).some(
      ([name, value]) => /^PG[A-Z]/u.test(name) && value !== undefined,
    )
  ) {
    throw new StartupFailure('postgres_environment_override_refused');
  }
  // The e2-micro host sets `unix_socket`, so the VM refuses any TCP database
  // URL, whatever the configuration's secret holds.
  const transport = env['GATEWAY_DATABASE_TRANSPORT'];
  if (transport !== undefined && transport !== 'unix_socket') {
    throw new StartupFailure('invalid_database_transport');
  }
  const databaseUrl = await resolveDatabaseUrl(
    config,
    secrets,
    signal,
    transport === undefined ? {} : { transport },
  );
  const pool = (
    dependencies.createPool ??
    ((url: string) =>
      createDatabasePool(url, (line) => {
        stderr.write(line);
      }))
  )(databaseUrl);
  holder.pool = pool;
  const driveAuth = await (
    dependencies.createDriveAuth ?? createDriveWorkloadAuth
  )(config);
  const runtime = await (
    dependencies.createProviders ?? createRuntimeProviders
  )({ config, policy: bundle.policy, secrets, signal, driveAuth });
  const store = new PostgresOperationalStateStore(pool);
  const clock = dependencies.clock ?? { now: () => new Date() };
  const fetchReferences = await resolveFetchReferences(config, secrets, signal);
  // Amendment 4.3, SR-19: fingerprints must survive restarts, so writes to
  // existing Brain pages need the owner-provisioned fetchReferences secret
  // (its own HKDF derivation); without it they stay refused.
  const fingerprintSecret = config.fetchReferences?.keySecret;
  const pageTree =
    fingerprintSecret === undefined
      ? undefined
      : {
          fingerprints: new PostgresRecordFingerprintStore(pool),
          keys: IntegrityKeys.fromSecret(
            (
              await secrets.get(
                {
                  environment: config.environment,
                  name: fingerprintSecret.name,
                },
                signal,
              )
            ).value,
          ),
        };
  const reconciliation = new ReconciliationService({
    store: new PostgresReconciliationStore(pool),
    operations: store,
    aliases: store,
    providers: runtime.reconciling ?? [],
    clock,
    newFindingId: () => `rcf_${randomBytes(16).toString('base64url')}`,
    log: (line) => {
      stderr.write(line);
    },
    audit: store,
    ...(pageTree === undefined
      ? {}
      : {
          fingerprints: { store: pageTree.fingerprints, keys: pageTree.keys },
        }),
  });
  // Security review SR-4 and SR-14: the owner's area report at startup, then
  // the nesting check before every reconciliation scan.
  let scans: Pick<ReconciliationService, 'runScan'> = reconciliation;
  if (runtime.nesting !== undefined) {
    const { inspector, suspensions, startupReport, fingerprint } =
      runtime.nesting;
    stderr.write(
      areaReportLine(startupReport, fingerprint, [], areaMap.committed),
    );
    scans = withNestingCheck(
      reconciliation,
      new RootNestingMonitor({
        inspector,
        suspensions,
        fingerprint,
        log: (line) => {
          stderr.write(line);
        },
      }),
    );
  }
  const connector = await createChatgptConnector({
    config,
    secrets,
    signal,
    pool,
    store,
    clock,
    describeFinding: (findingId, findingSignal) =>
      reconciliation.describeFinding(findingId, findingSignal),
    surfaces: runtime.surfaces,
    ...dependencies.connectorGoogle,
  });
  const app = await composeGateway(
    {
      store,
      identity: (dependencies.createIdentity ?? createIdentityProvider)(config),
      telemetry: dependencies.telemetry ?? new CloudLoggingTelemetrySink(),
      providers: runtime.providers,
      surfaces: runtime.surfaces,
      ...(runtime.placement === undefined
        ? {}
        : { placement: runtime.placement }),
      approvalProjection: runtime.approvalProjection,
      policy: bundle.policy,
      clock,
      ...(connector === undefined ? {} : { connector }),
      integrity: reconciliation,
      reconciliation,
      fetchReferences,
      ...(pageTree === undefined ? {} : { pageTree }),
    },
    {
      trustedProxyHops,
      ...(dependencies.rateLimits === undefined
        ? {}
        : { rateLimits: dependencies.rateLimits }),
      ...(dependencies.logStream === undefined
        ? {}
        : { logStream: dependencies.logStream }),
    },
  );
  return {
    app,
    pool,
    store,
    port,
    reconciliation,
    scans,
    ...(connector?.safetyReviews === undefined
      ? {}
      : { safetyReviews: connector.safetyReviews }),
  };
}

/**
 * The gateway process: load and verify configuration and policy, resolve
 * credentials only through the configured secret provider, build the governed
 * adapters, compose the audited gateway and serve until a shutdown signal.
 * Every startup step runs under one deadline. Resolves the process exit code.
 */
export async function main(dependencies: MainDependencies): Promise<number> {
  const stderr = dependencies.stderr ?? process.stderr;
  const holder: { pool?: Pool } = {};
  let poolClosed = false;
  const closePool = async (): Promise<void> => {
    if (poolClosed || holder.pool === undefined) return;
    poolClosed = true;
    await holder.pool.end().catch(() => undefined);
  };
  const deadline = AbortSignal.timeout(
    dependencies.startupTimeoutMs ?? startupTimeoutMs,
  );
  let onDeadline: (() => void) | undefined;
  const expiry = new Promise<never>((_, reject) => {
    onDeadline = () => {
      reject(new StartupFailure('startup_timeout'));
    };
    deadline.addEventListener('abort', onDeadline, { once: true });
  });
  const preparing = prepare(dependencies, holder, deadline, stderr);
  try {
    let prepared: Prepared;
    try {
      prepared = await Promise.race([preparing, expiry]);
    } finally {
      if (onDeadline !== undefined) {
        deadline.removeEventListener('abort', onDeadline);
      }
    }
    const { app, pool, store, port, scans: scanService } = prepared;
    // Lapsed safety reviews are ended, with their audit rows, every minute.
    const sweeps =
      prepared.safetyReviews === undefined
        ? undefined
        : new SafetyReviewSweepLoop(prepared.safetyReviews, {
            clock: dependencies.clock ?? { now: () => new Date() },
            log: (line) => {
              stderr.write(line);
            },
          });
    // Parent request text is purged a fixed time after resolution (SR-13).
    const purges = new ParentRequestPurgeLoop(store, {
      retentionDays: parentRequestRetentionDays(
        dependencies.env['GATEWAY_PARENT_REQUEST_RETENTION_DAYS'],
      ),
      clock: dependencies.clock ?? { now: () => new Date() },
      log: (line) => {
        stderr.write(line);
      },
    });
    const scans = new ReconciliationLoop(scanService, {
      ...(dependencies.reconciliationTiming ?? defaultReconciliationTiming),
      log: (line) => {
        stderr.write(line);
      },
    });
    // Audit events reach Cloud Logging from the durable outbox; the loop stops
    // before the pool closes, and anything undelivered stays queued.
    const delivery = new AuditDeliveryLoop(
      (
        dependencies.auditOutbox ??
        ((outboxStore) =>
          new AuditOutboxService(outboxStore, new CloudLoggingAuditSink()))
      )(store),
      {
        batchSize: defaultAuditBatchSize,
        intervalMs:
          dependencies.auditDeliveryIntervalMs ??
          defaultAuditDeliveryIntervalMs,
        log: (line) => {
          stderr.write(line);
        },
      },
    );
    const server = await startServer(app, {
      port,
      host: dependencies.env['GATEWAY_HOST'] ?? '0.0.0.0',
      resources: [
        {
          name: 'database',
          close: async () => {
            await scans.close();
            await purges.close();
            await sweeps?.close();
            await delivery.close();
            await pool.end();
          },
        },
      ],
      ...(dependencies.signals === undefined
        ? {}
        : { signals: dependencies.signals }),
    });
    // The server owns the pool from here; shutdown closes it.
    poolClosed = true;
    delivery.start();
    scans.start();
    purges.start();
    sweeps?.start();
    dependencies.onListening?.(server.url);
    await server.closed;
    return 0;
  } catch (error) {
    stderr.write(
      `${JSON.stringify({
        severity: 'ERROR',
        msg: 'startup_failed',
        reason: failureReason(error),
      })}\n`,
    );
    await closePool();
    // A startup that finishes after the deadline still has its pool closed.
    void preparing.then(closePool, closePool);
    return 1;
  }
}
