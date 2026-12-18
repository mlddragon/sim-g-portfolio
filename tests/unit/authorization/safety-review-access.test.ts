import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  AuthorizationEngine,
  type RegisteredKnowledgeSurface,
} from '../../../src/domain/authorization/authorization-engine.js';
import { principalId } from '../../../src/domain/identifiers.js';
import type { BrainOperationName } from '../../../src/domain/operations.js';
import type {
  BrainPrincipal,
  PrincipalRole,
} from '../../../src/domain/principal.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';

/**
 * A parent's safety review of a minor's personal section (amendment
 * 2026-11-21, 3.3 and 4.6; security review SR-8): read-only, the child's
 * section only, never a write. Fictional household.
 */
const now = new Date('2042-06-07T08:09:10.000Z');
const engine = new AuthorizationEngine(
  loadExecutablePolicy(
    readFileSync(
      new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
      'utf8',
    ),
  ),
  { now: () => now },
);
const keys: Record<PrincipalRole, string> = {
  owner_operator: 'operator',
  parent_steward: 'steward',
  family_participant: 'participant',
};
const principal = (role: PrincipalRole): BrainPrincipal => ({
  id: principalId(`prn_${keys[role]}`),
  key: keys[role],
  displayName: keys[role],
  role,
  status: 'active',
});
const target = {
  scope: 'personal' as const,
  createdAt: new Date(now.getTime() - 60_000),
  protectedClass: 'none' as const,
};

function evaluate(
  role: PrincipalRole,
  operation: BrainOperationName,
  areaOwner: string,
  childKey: string | undefined,
) {
  return engine.evaluate({
    principal: principal(role),
    operation,
    scope: 'personal',
    areaOwner,
    ...(operation === 'search_brain' ? {} : { target }),
    ...(operation === 'search_brain' || operation === 'fetch_record'
      ? {}
      : { destructive: { kind: 'NON_DESTRUCTIVE', reasonCode: 'routine' } }),
    ...(childKey === undefined ? {} : { safetyReview: { childKey } }),
  });
}

describe('safety review access', () => {
  it.each(['owner_operator', 'parent_steward'] as const)(
    'lets a %s read the reviewed child section, and says why',
    (role) => {
      for (const operation of ['search_brain', 'fetch_record'] as const) {
        expect(
          evaluate(role, operation, 'participant', 'participant'),
        ).toMatchObject({
          kind: 'ALLOW',
          reasonCode: 'safety_review_read',
        });
      }
    },
  );

  it('still hides the child section without an active review', () => {
    expect(
      evaluate('owner_operator', 'fetch_record', 'participant', undefined),
    ).toMatchObject({ kind: 'DENY', reasonCode: 'personal_area_owner_only' });
  });

  it("never reaches another person's section than the reviewed child", () => {
    expect(
      evaluate('owner_operator', 'fetch_record', 'steward', 'participant'),
    ).toMatchObject({ kind: 'DENY', reasonCode: 'personal_area_owner_only' });
  });

  it('gives a child nothing through a review', () => {
    expect(
      evaluate('family_participant', 'fetch_record', 'steward', 'steward'),
    ).toMatchObject({ kind: 'DENY' });
  });

  it.each([
    'persist_knowledge',
    'update_record',
    'append_to_record',
    'delete_record',
  ] as const)('denies %s in the reviewed section (T-20)', (operation) => {
    expect(
      evaluate('owner_operator', operation, 'participant', 'participant'),
    ).toMatchObject({ kind: 'DENY', reasonCode: 'safety_review_read_only' });
  });

  it('refuses a review context outside the personal scope', () => {
    expect(
      engine.evaluate({
        principal: principal('owner_operator'),
        operation: 'search_brain',
        scope: 'family_shared',
        safetyReview: { childKey: 'participant' },
      }),
    ).toMatchObject({
      kind: 'DENY',
      reasonCode: 'safety_review_scope_mismatch',
    });
  });

  it('offers the reviewed child surfaces to search only for the review', () => {
    const surfaces: RegisteredKnowledgeSurface[] = [
      { provider: 'notion', scope: 'family_shared', containerKey: 'notion.fs' },
      {
        provider: 'notion',
        scope: 'personal',
        containerKey: 'notion.personal:participant',
        ownerPrincipalKey: 'participant',
      },
      {
        provider: 'notion',
        scope: 'personal',
        containerKey: 'notion.personal:participant/school',
        ownerPrincipalKey: 'participant',
      },
      {
        provider: 'notion',
        scope: 'personal',
        containerKey: 'notion.personal:steward',
        ownerPrincipalKey: 'steward',
      },
    ];
    const keysOf = (list: readonly RegisteredKnowledgeSurface[]) =>
      list.map((surface) => surface.containerKey);

    expect(
      keysOf(
        engine.authorizedSearchSurfaces(principal('owner_operator'), surfaces),
      ),
    ).toEqual(['notion.fs']);
    expect(
      keysOf(
        engine.authorizedSearchSurfaces(principal('owner_operator'), surfaces, {
          childKey: 'participant',
          rootRefs: ['notion.personal:participant/school'],
        }),
      ),
    ).toEqual(['notion.fs', 'notion.personal:participant/school']);
    // A child cannot widen their own access through a review context.
    expect(
      keysOf(
        engine.authorizedSearchSurfaces(
          principal('family_participant'),
          surfaces,
          { childKey: 'steward', rootRefs: ['notion.personal:steward'] },
        ),
      ),
    ).toEqual([
      'notion.fs',
      'notion.personal:participant',
      'notion.personal:participant/school',
    ]);
  });
});
