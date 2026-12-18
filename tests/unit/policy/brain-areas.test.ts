import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  areaContainerKey,
  areaOwnerKey,
  areaRecordPolicy,
  isPersonalRootRef,
  mayNestDirectlyInside,
  storableLocation,
} from '../../../src/domain/policy/container-policy.js';
import {
  loadExecutablePolicy,
  loadProjectRegistry,
} from '../../../src/domain/policy/policy-loader.js';

const policyText = readFileSync(
  new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
  'utf8',
);
const policy = loadExecutablePolicy(policyText);

describe('Brain areas (amendment 2026-11-21, sections 3.1 and 4.1)', () => {
  it('registers governance, business and principal-owned personal areas', () => {
    expect(policy.version).toBe('family-brain-v1.3.0');
    expect(policy.containerPolicies.governance).toEqual({
      scope: 'governance',
      sensitivity: 'restricted',
      protectedClass: 'governance',
    });
    expect(policy.containerPolicies.business).toEqual({
      scope: 'business',
      sensitivity: 'restricted',
      protectedClass: 'none',
    });
    expect(policy.containerPolicies.personal).toEqual({
      scope: 'personal',
      sensitivity: 'restricted',
      protectedClass: 'none',
    });
    expect(policy.personalAreaAccess).toBe('owner_only');
  });

  it('gives business to Operator and Steward (B1), governance to Operator only, and personal to everyone', () => {
    expect(policy.roleScopes.owner_operator).toEqual([
      'family_shared',
      'parent_and_stewardship',
      'governance',
      'security',
      'legal',
      'business',
      'personal',
    ]);
    expect(policy.roleScopes.parent_steward).toEqual([
      'family_shared',
      'parent_and_stewardship',
      'legal',
      'business',
      'personal',
    ]);
    expect(policy.roleScopes.family_participant).toEqual([
      'family_shared',
      'personal',
    ]);
  });

  it.each([
    [
      'business for Participant',
      policyText.replace(
        '  family_participant:\n    - family_shared\n    - personal\n',
        '  family_participant:\n    - family_shared\n    - personal\n    - business\n',
      ),
    ],
    [
      'governance for Steward',
      policyText.replace(
        '  parent_steward:\n    - family_shared\n',
        '  parent_steward:\n    - family_shared\n    - governance\n',
      ),
    ],
    [
      'personal areas readable beyond their owner',
      policyText.replace(
        'personalAreaAccess: owner_only',
        'personalAreaAccess: owner_and_parents',
      ),
    ],
    [
      'an unprotected governance area',
      policyText.replace(
        '  governance:\n    scope: governance\n    sensitivity: restricted\n    protectedClass: governance',
        '  governance:\n    scope: governance\n    sensitivity: restricted\n    protectedClass: none',
      ),
    ],
    [
      'a personal area with a shared scope',
      policyText.replace(
        '  personal:\n    scope: personal',
        '  personal:\n    scope: family_shared',
      ),
    ],
  ])('refuses %s', (_, text) => {
    expect(text).not.toBe(policyText);
    expect(() => loadExecutablePolicy(text)).toThrow();
  });

  it('resolves each configured area to its record policy and owner', () => {
    expect(areaRecordPolicy(policy, 'family_shared')).toEqual(
      policy.containerPolicies.family_shared,
    );
    expect(areaRecordPolicy(policy, 'protected')).toEqual(
      policy.containerPolicies.protected,
    );
    expect(areaRecordPolicy(policy, 'governance')).toEqual(
      policy.containerPolicies.governance,
    );
    expect(areaRecordPolicy(policy, 'business')).toEqual(
      policy.containerPolicies.business,
    );
    expect(areaRecordPolicy(policy, 'personal:participant')).toEqual(
      policy.containerPolicies.personal,
    );
    expect(areaOwnerKey('personal:participant')).toBe('participant');
    expect(areaOwnerKey('family_shared')).toBeUndefined();
    for (const unregistered of [
      'restricted',
      'personal',
      'personal:',
      'personal:Operator',
      'security',
      'legal',
    ]) {
      expect(areaRecordPolicy(policy, unregistered)).toBeUndefined();
    }
  });

  it('keys each area container by provider, keeping the routed containers unchanged', () => {
    expect(areaContainerKey(policy, 'notion', 'family_shared')).toBe(
      'notion.family_shared',
    );
    expect(areaContainerKey(policy, 'drive', 'protected')).toBe(
      'drive.protected',
    );
    expect(areaContainerKey(policy, 'notion', 'governance')).toBe(
      'notion.governance',
    );
    expect(areaContainerKey(policy, 'drive', 'business')).toBe(
      'drive.business',
    );
    expect(areaContainerKey(policy, 'notion', 'personal:steward')).toBe(
      'notion.personal:steward',
    );
    // The canonical router never selects a read-only area as a destination.
    expect(Object.values(policy.routing.containers.notion)).not.toContain(
      'notion.governance',
    );
    expect(Object.values(policy.routing.containers.notion)).not.toContain(
      'notion.personal:steward',
    );
  });

  it('refuses a Project Registry entry scoped to a personal area', () => {
    const registry = (scope: string) =>
      [
        'schemaVersion: 1',
        'version: synthetic-registry',
        'canonicalMarker: SYNTHETIC',
        'repositories:',
        '  - repository: example/synthetic',
        '    projectKey: synthetic',
        `    scopes: [${scope}]`,
        '    knowledgePaths: [docs]',
        '',
      ].join('\n');
    expect(() => loadProjectRegistry(registry('family_shared'))).not.toThrow();
    expect(() => loadProjectRegistry(registry('personal'))).toThrow();
  });
});

describe('reviewed area nesting (security review SR-4, 2026-11-22)', () => {
  it('pins the People container and the nesting table exactly', () => {
    expect(policy.containerPolicies.people).toEqual({
      scope: 'personal',
      sensitivity: 'restricted',
      protectedClass: 'none',
    });
    expect(policy.areaNesting).toEqual({
      family_shared: ['parent_and_stewardship'],
      parent_and_stewardship: [],
      protected: ['family_shared', 'parent_and_stewardship'],
      governance: [],
      business: [],
      people: ['parent_and_stewardship'],
      personal: ['people'],
    });
    expect(areaRecordPolicy(policy, 'people')).toEqual(
      policy.containerPolicies.people,
    );
    expect(areaOwnerKey('people')).toBeUndefined();
  });

  it.each([
    [
      'a personal section directly inside Parent & Stewardship',
      policyText.replace(
        '  personal: [people]',
        '  personal: [people, parent_and_stewardship]',
      ),
    ],
    [
      'a shared area inside the People container',
      policyText.replace(
        '  family_shared: [parent_and_stewardship]',
        '  family_shared: [parent_and_stewardship, people]',
      ),
    ],
  ])('refuses a policy that allows %s', (_, text) => {
    expect(text).not.toBe(policyText);
    expect(() => loadExecutablePolicy(text)).toThrow();
  });

  const root = (area: string, legalHold = false) => ({ area, legalHold });
  it.each([
    [
      'Family Shared inside Parent & Stewardship (B2)',
      root('family_shared'),
      root('parent_and_stewardship'),
    ],
    [
      'Legal Holds inside Parent & Stewardship',
      root('protected', true),
      root('parent_and_stewardship'),
    ],
    [
      'Protected inside Family Shared',
      root('protected'),
      root('family_shared'),
    ],
    [
      'the People container inside Parent & Stewardship',
      root('people'),
      root('parent_and_stewardship'),
    ],
    [
      'a personal section inside the People container',
      root('personal:steward'),
      root('people'),
    ],
    [
      'a second root of one personal section inside the first',
      root('personal:steward'),
      root('personal:steward'),
    ],
    [
      'a second root of one area inside the first',
      root('business'),
      root('business'),
    ],
    [
      'a legal-hold root inside a protected one',
      root('protected', true),
      root('protected'),
    ],
  ])('allows %s', (_, inner, outer) => {
    expect(mayNestDirectlyInside(policy, inner, outer)).toBe(true);
  });

  it.each([
    [
      'a personal section directly inside Parent & Stewardship',
      root('personal:steward'),
      root('parent_and_stewardship'),
    ],
    [
      'Parent & Stewardship inside a personal section',
      root('parent_and_stewardship'),
      root('personal:participant'),
    ],
    [
      'Protected inside a personal section',
      root('protected'),
      root('personal:participant'),
    ],
    [
      "one person's section inside another's",
      root('personal:participant'),
      root('personal:steward'),
    ],
    [
      'Family Shared inside the People container',
      root('family_shared'),
      root('people'),
    ],
    [
      'governance inside Parent & Stewardship (unlisted)',
      root('governance'),
      root('parent_and_stewardship'),
    ],
    ['Family Shared inside business', root('family_shared'), root('business')],
    [
      'Parent & Stewardship inside Family Shared',
      root('parent_and_stewardship'),
      root('family_shared'),
    ],
    [
      'a protected root without hold inside a legal-hold root',
      root('protected'),
      root('protected', true),
    ],
  ])('refuses %s', (_, inner, outer) => {
    expect(mayNestDirectlyInside(policy, inner, outer)).toBe(false);
  });
});

describe('personal root references (security review SR-11, SR-14)', () => {
  it.each([
    ['notion.personal:participant', true],
    ['drive.personal:steward/journal', true],
    ['notion.family_shared', false],
    ['notion.people', false],
    ['notion.personal:Participant', false],
    ['github.personal:operator', false],
  ])('recognises %s: %s', (rootRef, expected) => {
    expect(isPersonalRootRef(rootRef)).toBe(expected);
  });

  it('drops the title-bearing display path from a personal location only', () => {
    expect(
      storableLocation({
        provider: 'drive',
        containerRef: 'drive.personal:steward',
        displayPath: 'People / Steward / Synthetic note',
      }),
    ).toEqual({ provider: 'drive', containerRef: 'drive.personal:steward' });
    const shared = {
      provider: 'drive' as const,
      containerRef: 'drive.family_shared',
      displayPath: 'Family Shared / Synthetic note',
    };
    expect(storableLocation(shared)).toEqual(shared);
  });
});
