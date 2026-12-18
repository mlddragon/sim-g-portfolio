import { describe, expect, it } from 'vitest';

import {
  runCanary,
  type CanaryDependencies,
} from '../../../src/canary-main.js';
import { parseEnvironment } from '../../../src/config/environment.js';
import type {
  ProviderFetchRequest,
  ProviderSearchRequest,
} from '../../../src/ports/knowledge-provider.js';
import {
  configuredRootRef,
  type RuntimeProviderOptions,
  type RuntimeProviders,
} from '../../../src/runtime/providers.js';
import { syntheticConfigDocument } from '../../support/environment-fixtures.js';

// Fictional canary records only.
const marker = 'sim-g-canary-synthetic-0001';
const notionPage = '40000000-0000-4000-8000-000000000001';
const driveFile = 'drive-canary-synthetic';
const canary = {
  marker,
  notion: {
    container: 'family_shared',
    pageId: notionPage.replaceAll('-', ''),
  },
  drive: { container: 'family_shared', fileId: driveFile },
};

interface Behaviour {
  readonly searchIds?: Partial<Record<'notion' | 'drive', readonly string[]>>;
  readonly body?: Partial<Record<'notion' | 'drive', string>>;
  readonly fail?: Partial<Record<'notion' | 'drive', 'search' | 'fetch'>>;
}

function reader(
  provider: 'notion' | 'drive',
  id: string,
  behaviour: Behaviour,
  calls: { provider: string; access: unknown }[],
) {
  return {
    provider,
    search: (request: ProviderSearchRequest) => {
      calls.push({ provider, access: request.access });
      if (behaviour.fail?.[provider] === 'search') {
        return Promise.reject(new Error('upstream detail'));
      }
      return Promise.resolve({
        records: (behaviour.searchIds?.[provider] ?? [id]).map((found) => ({
          provenance: { providerRecordId: found },
        })),
        completeness: { provider, state: 'partial' },
      });
    },
    fetch: (request: ProviderFetchRequest) => {
      calls.push({ provider, access: request.access });
      if (behaviour.fail?.[provider] === 'fetch') {
        return Promise.reject(new Error('upstream detail'));
      }
      return Promise.resolve({
        content: behaviour.body?.[provider] ?? `Canary page.\n\n${marker}\n`,
      });
    },
  };
}

function harness(
  behaviour: Behaviour = {},
  overrides: Partial<CanaryDependencies> = {},
  config: Record<string, unknown> = {
    ...syntheticConfigDocument(),
    canary,
  },
) {
  const lines: string[] = [];
  const calls: { provider: string; access: unknown }[] = [];
  const createProviders = (options: RuntimeProviderOptions) =>
    Promise.resolve({
      providers: {
        notion: reader('notion', notionPage, behaviour, calls),
        drive: reader('drive', driveFile, behaviour, calls),
      },
      surfaces: (['notion', 'drive'] as const).map((provider) => ({
        provider,
        scope: 'family',
        containerKey: configuredRootRef(options.policy, provider, {
          container: 'family_shared',
        }),
      })),
      approvalProjection: {},
    } as unknown as RuntimeProviders);
  const dependencies: CanaryDependencies = {
    env: {
      GATEWAY_CONFIG_PATH: '/etc/gateway/config.json',
      DATABASE_URL: 'postgresql://unused@127.0.0.1/unused',
      NOTION_TOKEN: 'synthetic-notion-integration-token',
      GITHUB_APP_PRIVATE_KEY: 'synthetic-github-key',
    },
    stdout: { write: (line: string) => lines.push(line) },
    readFile: (path) =>
      path === '/etc/gateway/config.json'
        ? Promise.resolve(JSON.stringify(config))
        : Promise.reject(new Error(`ENOENT ${path}`)),
    policyDirectory: new URL('../../../config/policy/', import.meta.url),
    createDriveAuth: () => Promise.resolve({} as never),
    createProviders,
    now: () => 1000,
    ...overrides,
  };
  const parsed = () =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { dependencies, lines, calls, parsed };
}

describe('runCanary', () => {
  it('searches for and reads both canary records, within their own roots', async () => {
    const { dependencies, parsed, calls } = harness();

    await expect(runCanary(dependencies)).resolves.toBe(0);

    expect(parsed()).toEqual([
      ...(['notion', 'drive'] as const).flatMap((provider) =>
        (['search', 'fetch'] as const).map((check) => ({
          severity: 'INFO',
          msg: 'canary_check',
          provider,
          check,
          outcome: 'passed',
          durationMs: 0,
        })),
      ),
      { severity: 'INFO', msg: 'canary_passed', checks: 4 },
    ]);
    for (const call of calls) {
      expect(call.access).toMatchObject({ rootRefs: [expect.any(String)] });
      expect((call.access as { rootRefs: string[] }).rootRefs).toHaveLength(1);
    }
  });

  it('fails when search does not find the record, naming the check', async () => {
    const { dependencies, parsed } = harness({
      searchIds: { drive: ['some-other-file'] },
    });

    await expect(runCanary(dependencies)).resolves.toBe(1);
    expect(parsed()).toContainEqual(
      expect.objectContaining({
        msg: 'canary_check',
        provider: 'drive',
        check: 'search',
        outcome: 'missing',
      }),
    );
    expect(parsed().at(-1)).toEqual({
      severity: 'ERROR',
      msg: 'canary_failed',
      reason: 'canary_drive_search_missing',
    });
  });

  it('fails when the body lacks the marker, and on a provider error, never echoing either', async () => {
    const { dependencies, lines, parsed } = harness({
      body: { notion: 'Private-looking body text without it' },
      fail: { drive: 'fetch' },
    });

    await expect(runCanary(dependencies)).resolves.toBe(1);
    expect(parsed().at(-1)).toMatchObject({
      reason: 'canary_notion_fetch_missing',
    });
    expect(parsed()).toContainEqual(
      expect.objectContaining({
        provider: 'drive',
        check: 'fetch',
        outcome: 'error',
      }),
    );
    const output = lines.join('');
    expect(output).not.toContain('Private-looking');
    expect(output).not.toContain('upstream detail');
    expect(output).not.toContain(marker);
    expect(output).not.toContain(driveFile);
    expect(output).not.toContain(notionPage.replaceAll('-', ''));
    expect(output).not.toContain(notionPage);
  });

  it('skips, and succeeds, without a canary section', async () => {
    const { dependencies, parsed } = harness({}, {}, syntheticConfigDocument());

    await expect(runCanary(dependencies)).resolves.toBe(0);
    expect(parsed()).toEqual([
      {
        severity: 'INFO',
        msg: 'canary_skipped',
        reason: 'canary_not_configured',
      },
    ]);
  });

  it('gives up at its deadline', async () => {
    const { dependencies, parsed } = harness(
      {},
      {
        timeoutMs: 20,
        createProviders: () => new Promise<RuntimeProviders>(() => undefined),
      },
    );

    await expect(runCanary(dependencies)).resolves.toBe(1);
    expect(parsed().at(-1)).toMatchObject({ reason: 'canary_timeout' });
  });
});

describe('the canary configuration', () => {
  it('accepts canary records under configured roots', () => {
    expect(
      parseEnvironment({ ...syntheticConfigDocument(), canary }).canary,
    ).toEqual({ ...canary, notion: { ...canary.notion, pageId: notionPage } });
  });

  it('refuses a canary under a root the configuration does not have', () => {
    expect(() =>
      parseEnvironment({
        ...syntheticConfigDocument(),
        canary: {
          ...canary,
          drive: { container: 'protected', fileId: driveFile },
        },
      }),
    ).toThrow('invalid_environment_configuration');
  });

  it('refuses a weak marker', () => {
    expect(() =>
      parseEnvironment({
        ...syntheticConfigDocument(),
        canary: { ...canary, marker: 'canary' },
      }),
    ).toThrow('invalid_environment_configuration');
  });
});
