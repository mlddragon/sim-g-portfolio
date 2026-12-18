import { readFile as readFileFromDisk } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

import type { EnvironmentConfig } from '../config/environment.js';
import { loadAreaMap, verifyAreaMap } from '../domain/policy/area-map.js';
import type { ExecutablePolicy } from '../domain/policy/policy-loader.js';
import {
  createSecretProvider,
  loadEnvironmentConfig,
  loadVerifiedPolicyBundle,
} from './configuration.js';
import { createDriveWorkloadAuth } from './drive-auth.js';
import {
  createRuntimeProviders,
  type RuntimeProviderOptions,
  type RuntimeProviders,
} from './providers.js';

/** Everything a one-shot host command touches outside the process, injectable for tests. */
export interface OneShotDependencies {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: { write(line: string): unknown };
  readonly readFile?: (path: string) => Promise<string>;
  /** The governed policy files; defaults to `config/policy/` in the working directory. */
  readonly policyDirectory?: URL;
  readonly createDriveAuth?: typeof createDriveWorkloadAuth;
  readonly createProviders?: (
    options: RuntimeProviderOptions,
  ) => Promise<RuntimeProviders>;
  readonly timeoutMs?: number;
}

export interface OneShotRuntime {
  readonly config: EnvironmentConfig;
  readonly policy: ExecutablePolicy;
  readonly runtime: RuntimeProviders;
  readonly areaMapCommitted: ReturnType<typeof verifyAreaMap>['committed'];
}

/** A failure whose reason is already safe to print. */
export class OneShotFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/**
 * The gateway's own startup steps up to the governed providers, with no
 * database, no port and no writes: configuration, the verified policy and
 * area map, secrets, the Drive workload identity and the providers (whose
 * construction resolves every configured root). Shared by the root probe
 * and the canary reads, which run as one-shot containers of the gateway
 * image on the VM.
 */
export async function loadOneShotRuntime(
  dependencies: OneShotDependencies,
  signal: AbortSignal,
): Promise<OneShotRuntime> {
  const { env } = dependencies;
  const configPath = env['GATEWAY_CONFIG_PATH'];
  if (configPath === undefined || configPath.length === 0) {
    throw new OneShotFailure('gateway_config_path_required');
  }
  const readFile =
    dependencies.readFile ?? ((path: string) => readFileFromDisk(path, 'utf8'));
  const config = await loadEnvironmentConfig(configPath, readFile);
  const policyDirectory =
    dependencies.policyDirectory ??
    pathToFileURL(`${process.cwd()}/config/policy/`);
  const bundle = await loadVerifiedPolicyBundle(policyDirectory);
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
  const driveAuth = await (
    dependencies.createDriveAuth ?? createDriveWorkloadAuth
  )(config);
  const runtime = await (
    dependencies.createProviders ?? createRuntimeProviders
  )({ config, policy: bundle.policy, secrets, signal, driveAuth });
  return {
    config,
    policy: bundle.policy,
    runtime,
    areaMapCommitted: areaMap.committed,
  };
}

/**
 * Runs a one-shot command against a deadline. `work` resolves to the final
 * result line; any failure prints `<failedMsg>` with a safe reason only.
 * Resolves the process status: 0 on success, 1 otherwise.
 */
export async function runOneShot(
  dependencies: OneShotDependencies,
  defaults: {
    readonly timeoutMs: number;
    readonly failedMsg: string;
    readonly timeoutReason: string;
    readonly unexpectedReason: string;
    readonly safeReason: (error: unknown) => string | undefined;
  },
  work: (signal: AbortSignal) => Promise<string>,
): Promise<number> {
  const { stdout } = dependencies;
  const signal = AbortSignal.timeout(
    dependencies.timeoutMs ?? defaults.timeoutMs,
  );
  const expiry = new Promise<never>((_, reject) => {
    signal.addEventListener(
      'abort',
      () => {
        reject(new OneShotFailure(defaults.timeoutReason));
      },
      { once: true },
    );
  });
  const working = work(signal);
  try {
    stdout.write(await Promise.race([working, expiry]));
    return 0;
  } catch (error) {
    stdout.write(
      `${JSON.stringify({
        severity: 'ERROR',
        msg: defaults.failedMsg,
        reason:
          error instanceof OneShotFailure
            ? error.reason
            : (defaults.safeReason(error) ?? defaults.unexpectedReason),
      })}\n`,
    );
    void working.catch(() => undefined);
    return 1;
  }
}
