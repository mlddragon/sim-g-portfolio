import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  AuthorizationEngine,
  type RegisteredKnowledgeSurface,
} from '../../../src/domain/authorization/authorization-engine.js';
import { principalId } from '../../../src/domain/identifiers.js';
import type {
  BrainPrincipal,
  PrincipalRole,
} from '../../../src/domain/principal.js';
import type { BrainScope } from '../../../src/domain/records.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';

const now = new Date('2042-06-07T08:09:10.000Z');
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const engine = new AuthorizationEngine(policy, { now: () => now });

const keys: Record<PrincipalRole, string> = {
  owner_operator: 'operator',
  parent_steward: 'steward',
  family_participant: 'participant',
};

function principal(role: PrincipalRole): BrainPrincipal {
  const key = keys[role];
  return {
    id: principalId(`prn_${key}`),
    key,
    displayName: key,
    role,
    status: 'active',
  };
}

function read(role: PrincipalRole, scope: BrainScope, areaOwner?: string) {
  return engine.evaluate({
    principal: principal(role),
    operation: 'fetch_record',
    scope,
    target: {
      scope,
      createdAt: new Date(now.getTime() - 60_000),
      protectedClass: scope === 'governance' ? 'governance' : 'none',
    },
    ...(areaOwner === undefined ? {} : { areaOwner }),
  });
}

describe('area access (amendment 2026-11-21, section 3.1)', () => {
  it.each([
    ['owner_operator', 'business', 'ALLOW'],
    ['parent_steward', 'business', 'ALLOW'],
    ['family_participant', 'business', 'DENY'],
    ['owner_operator', 'governance', 'ALLOW'],
    ['parent_steward', 'governance', 'DENY'],
    ['family_participant', 'governance', 'DENY'],
  ] as const)('%s reading %s: %s', (role, scope, kind) => {
    expect(read(role, scope).kind).toBe(kind);
  });

  it.each(['owner_operator', 'parent_steward', 'family_participant'] as const)(
    '%s reads their own personal area',
    (role) => {
      expect(read(role, 'personal', keys[role])).toMatchObject({
        kind: 'ALLOW',
      });
    },
  );

  it.each([
    ['owner_operator', 'steward'],
    ['owner_operator', 'participant'],
    ['parent_steward', 'operator'],
    ['parent_steward', 'participant'],
    ['family_participant', 'operator'],
  ] as const)(
    '%s cannot read the personal area of %s, with no operator override',
    (role, owner) => {
      expect(read(role, 'personal', owner)).toMatchObject({
        kind: 'DENY',
        reasonCode: 'personal_area_owner_only',
      });
    },
  );

  it('denies a personal read that does not name the area owner', () => {
    expect(read('owner_operator', 'personal')).toMatchObject({
      kind: 'DENY',
      reasonCode: 'personal_area_owner_only',
    });
  });

  it('denies an area owner on a shared scope', () => {
    expect(read('owner_operator', 'family_shared', 'operator')).toMatchObject({
      kind: 'DENY',
      reasonCode: 'area_owner_scope_mismatch',
    });
  });

  it('denies a personal-area mutation by anyone but its owner', () => {
    const decision = engine.evaluate({
      principal: principal('owner_operator'),
      operation: 'append_to_record',
      scope: 'personal',
      areaOwner: 'participant',
      target: {
        scope: 'personal',
        createdAt: new Date(now.getTime() - 60_000),
        protectedClass: 'none',
      },
      destructive: { kind: 'NON_DESTRUCTIVE', reasonCode: 'append_only' },
    });
    expect(decision).toMatchObject({
      kind: 'DENY',
      reasonCode: 'personal_area_owner_only',
    });
  });

  describe('owner decision SR-11 (a), 2026-11-22: deletes inside your own section', () => {
    const remove = (
      role: PrincipalRole,
      areaOwner: string,
      kind: 'ROUTINE_DESTRUCTIVE' | 'HIGH_BLAST_RADIUS',
      createdBy = 'operator',
    ) =>
      engine.evaluate({
        principal: principal(role),
        operation: 'delete_record',
        scope: 'personal',
        areaOwner,
        target: {
          scope: 'personal',
          // Well outside the 15-minute correction window.
          createdAt: new Date(now.getTime() - 24 * 60 * 60_000),
          creatorPrincipalId: principalId(`prn_${createdBy}`),
          protectedClass: 'none',
        },
        destructive: { kind, reasonCode: 'synthetic' },
      });

    it.each([
      'owner_operator',
      'parent_steward',
      'family_participant',
    ] as const)(
      '%s deletes a record in their own section directly, whoever created it',
      (role) => {
        expect(remove(role, keys[role], 'ROUTINE_DESTRUCTIVE')).toMatchObject({
          kind: 'ALLOW',
          reasonCode: 'personal_area_owner_delete',
        });
      },
    );

    it("never sends a personal-section action to the parents' approval queue", () => {
      expect(
        remove('family_participant', 'participant', 'HIGH_BLAST_RADIUS'),
      ).toMatchObject({
        kind: 'DENY',
        reasonCode: 'personal_area_no_approval',
      });
    });

    it("keeps a parent's own elevation for a broad delete in their own section", () => {
      expect(
        remove('parent_steward', 'steward', 'HIGH_BLAST_RADIUS'),
      ).toMatchObject({
        kind: 'ELEVATION_REQUIRED',
      });
    });

    it("still refuses a delete in someone else's section", () => {
      expect(
        remove('owner_operator', 'participant', 'ROUTINE_DESTRUCTIVE'),
      ).toMatchObject({ kind: 'DENY', reasonCode: 'personal_area_owner_only' });
    });
  });

  it('offers each principal only their own personal surfaces when searching', () => {
    const surface = (
      containerKey: string,
      scope: BrainScope,
      ownerPrincipalKey?: string,
    ): RegisteredKnowledgeSurface => ({
      provider: 'notion',
      containerKey,
      scope,
      area:
        ownerPrincipalKey === undefined
          ? scope
          : `personal:${ownerPrincipalKey}`,
      ...(ownerPrincipalKey === undefined ? {} : { ownerPrincipalKey }),
    });
    const surfaces = [
      surface('notion.family_shared', 'family_shared'),
      surface('notion.business', 'business'),
      surface('notion.personal:operator', 'personal', 'operator'),
      surface('notion.personal:steward', 'personal', 'steward'),
      surface('notion.personal:participant', 'personal', 'participant'),
      // A malformed personal surface with no owner is never offered.
      surface('notion.personal:unowned', 'personal'),
    ];
    const offered = (role: PrincipalRole) =>
      engine
        .authorizedSearchSurfaces(principal(role), surfaces)
        .map((entry) => entry.containerKey);

    expect(offered('owner_operator')).toEqual([
      'notion.family_shared',
      'notion.business',
      'notion.personal:operator',
    ]);
    expect(offered('parent_steward')).toEqual([
      'notion.family_shared',
      'notion.business',
      'notion.personal:steward',
    ]);
    expect(offered('family_participant')).toEqual([
      'notion.family_shared',
      'notion.personal:participant',
    ]);
  });
});
