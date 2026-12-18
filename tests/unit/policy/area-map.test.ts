import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { parseEnvironment } from '../../../src/config/environment.js';
import {
  loadAreaMap,
  verifyAreaMap,
} from '../../../src/domain/policy/area-map.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import { syntheticConfigDocument } from '../../support/environment-fixtures.js';

/**
 * Security review SR-14 / T-32: the committed, non-secret structure of each
 * environment's area map, checked against the VM configuration.
 */
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const committed = readFileSync(
  new URL('../../../config/policy/area-map.yaml', import.meta.url),
  'utf8',
);

interface Document {
  providers: {
    notion: { roots: Record<string, unknown>[] };
    drive: { roots: Record<string, unknown>[] };
  };
}
function vmConfig(mutate: (document: Document) => void = () => undefined) {
  const document = syntheticConfigDocument() as unknown as Document;
  mutate(document);
  return parseEnvironment(document);
}
const personalRoot = (owner: string) => ({
  environment: 'development',
  container: `personal:${owner}`,
  object: { kind: 'page', id: '30000000-0000-4000-8000-000000000061' },
  displayPath: 'People / Synthetic',
});

const developmentMap = [
  'schemaVersion: 1',
  'environments:',
  '  development:',
  '    notion:',
  '      - area: family_shared',
  '      - area: protected',
  '    drive:',
  '      - area: family_shared',
  '',
].join('\n');

describe('committed area map (security review SR-14, T-32)', () => {
  it('names the personal-area owners in the executable policy', () => {
    expect(policy.personalAreaOwners).toEqual([
      'operator',
      'steward',
      'participant',
    ]);
  });

  it('loads the committed area map', () => {
    expect(() => loadAreaMap(committed)).not.toThrow();
  });

  it('accepts a VM configuration matching its environment section', () => {
    expect(
      verifyAreaMap(policy, loadAreaMap(developmentMap), vmConfig()),
    ).toEqual({ committed: true });
  });

  it('reports an environment with no committed section without failing', () => {
    expect(
      verifyAreaMap(
        policy,
        loadAreaMap('schemaVersion: 1\nenvironments: {}\n'),
        vmConfig(),
      ),
    ).toEqual({ committed: false });
  });

  it.each([
    [
      'an extra root',
      (document: Document) => {
        document.providers.drive.roots.push({
          environment: 'development',
          container: 'business',
          folderId: 'folder-business',
          displayPath: 'Business',
        });
      },
    ],
    [
      'a root moved to another area',
      (document: Document) => {
        const [first] = document.providers.drive.roots;
        if (first !== undefined) first['container'] = 'parent_and_stewardship';
      },
    ],
    [
      'a missing root',
      (document: Document) => {
        document.providers.notion.roots.pop();
      },
    ],
  ])('fails on %s', (_, mutate) => {
    expect(() =>
      verifyAreaMap(policy, loadAreaMap(developmentMap), vmConfig(mutate)),
    ).toThrow(
      expect.objectContaining({
        code: 'policy_drift',
        details: { kind: 'area_map', reason: 'area_map_root_mismatch' },
      }),
    );
  });

  it('fails on a personal area naming an unknown principal, committed or not', () => {
    const config = vmConfig((document) => {
      document.providers.notion.roots.push(personalRoot('stranger'));
    });
    for (const map of [
      developmentMap,
      'schemaVersion: 1\nenvironments: {}\n',
    ]) {
      expect(() => verifyAreaMap(policy, loadAreaMap(map), config)).toThrow(
        expect.objectContaining({
          code: 'policy_drift',
          details: {
            kind: 'area_map',
            reason: 'area_map_unknown_personal_owner',
          },
        }),
      );
    }
  });

  it('fails on a repeated root before any comparison', () => {
    expect(() =>
      vmConfig((document) => {
        document.providers.drive.roots.push({
          ...document.providers.drive.roots[0],
          key: 'again',
        });
      }),
    ).toThrow('invalid_environment_configuration');
  });

  it.each([
    [
      'an unknown area',
      'schemaVersion: 1\nenvironments:\n  production:\n    notion:\n      - area: restricted\n    drive: []\n',
    ],
    [
      'a provider ID',
      'schemaVersion: 1\nenvironments:\n  production:\n    notion:\n      - area: family_shared\n        id: 30000000-0000-4000-8000-000000000001\n    drive: []\n',
    ],
  ])('refuses a committed map with %s', (_, content) => {
    expect(() => loadAreaMap(content)).toThrow();
  });
});
