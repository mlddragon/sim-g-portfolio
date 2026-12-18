import { describe, expect, it } from 'vitest';

import { runProbe, type ProbeDependencies } from '../../../src/probe-main.js';
import type { RuntimeProviders } from '../../../src/runtime/providers.js';
import type { RootNestingEntry } from '../../../src/runtime/root-nesting.js';
import { syntheticConfigDocument } from '../../support/environment-fixtures.js';

function runtimeWith(entries: readonly RootNestingEntry[] | undefined) {
  return {
    providers: {},
    surfaces: [],
    approvalProjection: {},
    ...(entries === undefined
      ? {}
      : {
          nesting: {
            inspector: {},
            suspensions: {},
            startupReport: { entries },
            fingerprint: 'a'.repeat(64),
          },
        }),
  } as unknown as RuntimeProviders;
}

const allowed: RootNestingEntry[] = [
  {
    provider: 'notion',
    rootRef: 'notion-root-1',
    area: 'family_shared',
    status: 'allowed',
  },
  {
    provider: 'drive',
    rootRef: 'drive-root-1',
    area: 'family_shared',
    status: 'allowed',
  },
];

function harness(overrides: Partial<ProbeDependencies> = {}) {
  const lines: string[] = [];
  const dependencies: ProbeDependencies = {
    env: {
      GATEWAY_CONFIG_PATH: '/etc/gateway/config.json',
      DATABASE_URL: 'postgresql://unused@127.0.0.1/unused',
      NOTION_TOKEN: 'synthetic-notion-integration-token',
      GITHUB_APP_PRIVATE_KEY: 'synthetic-github-key',
    },
    stdout: { write: (line: string) => lines.push(line) },
    readFile: (path) =>
      path === '/etc/gateway/config.json'
        ? Promise.resolve(JSON.stringify(syntheticConfigDocument()))
        : Promise.reject(new Error(`ENOENT ${path}`)),
    policyDirectory: new URL('../../../config/policy/', import.meta.url),
    createDriveAuth: () => Promise.resolve({} as never),
    createProviders: () => Promise.resolve(runtimeWith(allowed)),
    ...overrides,
  };
  const parsed = () =>
    lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { dependencies, lines, parsed };
}

describe('runProbe', () => {
  it('passes when every root is allowed, printing the area report then the result', async () => {
    const { dependencies, parsed } = harness();

    await expect(runProbe(dependencies)).resolves.toBe(0);

    const [report, result] = parsed();
    expect(report).toMatchObject({
      msg: 'brain_area_report',
      refused: 0,
      unresolved: 0,
    });
    expect(result).toEqual({
      severity: 'INFO',
      msg: 'probe_passed',
      roots: 2,
      areaMapSha256: 'a'.repeat(64),
    });
  });

  it('fails when any root is not allowed, after printing the report', async () => {
    const { dependencies, parsed } = harness({
      createProviders: () =>
        Promise.resolve(
          runtimeWith([
            ...allowed,
            {
              provider: 'notion',
              rootRef: 'r',
              area: 'family_shared',
              status: 'unavailable',
            },
          ]),
        ),
    });

    await expect(runProbe(dependencies)).resolves.toBe(1);

    const [report, result] = parsed();
    expect(report).toMatchObject({ msg: 'brain_area_report', unavailable: 1 });
    expect(result).toEqual({
      severity: 'ERROR',
      msg: 'probe_failed',
      reason: 'probe_roots_not_allowed',
    });
  });

  it("reports the providers' own refusal reason", async () => {
    const { dependencies, parsed } = harness({
      createProviders: () =>
        Promise.reject(new TypeError('invalid_root_nesting')),
    });

    await expect(runProbe(dependencies)).resolves.toBe(1);
    expect(parsed()).toEqual([
      {
        severity: 'ERROR',
        msg: 'probe_failed',
        reason: 'invalid_root_nesting',
      },
    ]);
  });

  it('never echoes an unexpected error message', async () => {
    const { dependencies, lines } = harness({
      createProviders: () => Promise.reject(new Error('secret-ish detail')),
    });

    await expect(runProbe(dependencies)).resolves.toBe(1);
    expect(lines.join('')).not.toContain('secret-ish');
    expect(lines.join('')).toContain('unexpected_probe_failure');
  });

  it('fails without a report to judge', async () => {
    const { dependencies, parsed } = harness({
      createProviders: () => Promise.resolve(runtimeWith(undefined)),
    });

    await expect(runProbe(dependencies)).resolves.toBe(1);
    expect(parsed().at(-1)).toMatchObject({ reason: 'probe_no_root_report' });
  });

  it('requires the configuration path', async () => {
    const { dependencies, parsed } = harness({ env: {} });

    await expect(runProbe(dependencies)).resolves.toBe(1);
    expect(parsed().at(-1)).toMatchObject({
      reason: 'gateway_config_path_required',
    });
  });

  it('gives up at its deadline', async () => {
    const { dependencies, parsed } = harness({
      timeoutMs: 20,
      createProviders: () => new Promise<RuntimeProviders>(() => undefined),
    });

    await expect(runProbe(dependencies)).resolves.toBe(1);
    expect(parsed().at(-1)).toMatchObject({ reason: 'probe_timeout' });
  });
});
