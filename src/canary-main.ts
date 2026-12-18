import type { CanaryConfig } from './config/environment.js';
import { providerRecordId } from './domain/identifiers.js';
import { safeFailureReason } from './probe-main.js';
import {
  loadOneShotRuntime,
  OneShotFailure,
  runOneShot,
  type OneShotDependencies,
} from './runtime/one-shot.js';
import { configuredRootRef } from './runtime/providers.js';
import type { ProviderAccessScope } from './ports/knowledge-provider.js';

/** Everything the canary touches outside the process, injectable for tests. */
export type CanaryDependencies = OneShotDependencies & {
  readonly now?: () => number;
};

const canaryTimeoutMs = 90_000;
const searchLimit = 10;

type CanaryProvider = 'notion' | 'drive';

/** Notion IDs compare without dashes or case; Drive IDs never hold dashes that matter here. */
function sameId(id: string): string {
  return /^[0-9a-f-]{32,36}$/iu.test(id)
    ? id.replaceAll('-', '').toLowerCase()
    : id;
}
type CanaryCheck = 'search' | 'fetch';

/**
 * The release canary (overnight releases, PR 2): after a switch and every
 * few minutes of the watch hour, the window script runs this as a one-shot
 * container of the serving gateway image. It searches for, then reads, one
 * made-up Notion page and one made-up Drive document through the same
 * provider adapters ChatGPT's calls use, limited to the root each sits under.
 * There is no principal and no MCP call; nothing is written. It prints one
 * `canary_check` line per check (pass or fail and how long it took, never a
 * title, body or ID) and then `canary_passed` or `canary_failed`.
 *
 * Without a `canary` section in the configuration it prints
 * `canary_skipped` and succeeds, so a host without a canary keeps the other
 * smoke checks.
 */
export function runCanary(dependencies: CanaryDependencies): Promise<number> {
  const now = dependencies.now ?? Date.now;
  return runOneShot(
    dependencies,
    {
      timeoutMs: canaryTimeoutMs,
      failedMsg: 'canary_failed',
      timeoutReason: 'canary_timeout',
      unexpectedReason: 'unexpected_canary_failure',
      safeReason: safeFailureReason,
    },
    async (signal) => {
      const { config, policy, runtime } = await loadOneShotRuntime(
        dependencies,
        signal,
      );
      const { canary } = config;
      if (canary === undefined) {
        return `${JSON.stringify({
          severity: 'INFO',
          msg: 'canary_skipped',
          reason: 'canary_not_configured',
        })}\n`;
      }

      const access = (
        provider: CanaryProvider,
        location: CanaryConfig['notion'] | CanaryConfig['drive'],
      ): ProviderAccessScope => {
        const rootRef = configuredRootRef(policy, provider, location);
        const surface = runtime.surfaces.find(
          (candidate) =>
            candidate.provider === provider &&
            candidate.containerKey === rootRef,
        );
        if (surface === undefined) {
          throw new OneShotFailure(`canary_${provider}_root_not_served`);
        }
        return { brainScopes: [surface.scope], rootRefs: [rootRef] };
      };

      const failures: string[] = [];
      const check = async (
        provider: CanaryProvider,
        name: CanaryCheck,
        run: () => Promise<boolean>,
      ): Promise<void> => {
        const started = now();
        let outcome: 'passed' | 'missing' | 'error';
        try {
          outcome = (await run()) ? 'passed' : 'missing';
        } catch {
          if (signal.aborted) throw new OneShotFailure('canary_timeout');
          outcome = 'error';
        }
        dependencies.stdout.write(
          `${JSON.stringify({
            severity: outcome === 'passed' ? 'INFO' : 'WARNING',
            msg: 'canary_check',
            provider,
            check: name,
            outcome,
            durationMs: Math.max(0, Math.round(now() - started)),
          })}\n`,
        );
        if (outcome !== 'passed') {
          failures.push(`canary_${provider}_${name}_${outcome}`);
        }
      };

      const targets: readonly {
        readonly provider: CanaryProvider;
        readonly id: string;
        readonly access: ProviderAccessScope;
      }[] = [
        {
          provider: 'notion',
          id: canary.notion.pageId,
          access: access('notion', canary.notion),
        },
        {
          provider: 'drive',
          id: canary.drive.fileId,
          access: access('drive', canary.drive),
        },
      ];
      for (const target of targets) {
        const reader = runtime.providers[target.provider];
        await check(target.provider, 'search', async () => {
          const found = await reader.search(
            {
              query: canary.marker,
              limit: searchLimit,
              access: target.access,
            },
            signal,
          );
          return found.records.some(
            (record) =>
              sameId(record.provenance.providerRecordId) === sameId(target.id),
          );
        });
        await check(target.provider, 'fetch', async () => {
          const record = await reader.fetch(
            {
              providerRecordId: providerRecordId(target.id),
              access: target.access,
            },
            signal,
          );
          return record.content.includes(canary.marker);
        });
      }

      const [first] = failures;
      if (first !== undefined) throw new OneShotFailure(first);
      return `${JSON.stringify({
        severity: 'INFO',
        msg: 'canary_passed',
        checks: targets.length * 2,
      })}\n`;
    },
  );
}
