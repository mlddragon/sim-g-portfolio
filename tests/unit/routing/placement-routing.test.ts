import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  CanonicalRouter,
  type PlacementTable,
} from '../../../src/domain/routing/canonical-router.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';

// Amendment 2026-11-21, sections 3.6 and 4.4: landing locations per record
// type and subject routes, chosen deterministically before any provider call.
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);

const familyLanding = '11111111-1111-4111-8111-111111111111';
const familyDecisions = '22222222-2222-4222-8222-222222222222';
const operatorLanding = '33333333-3333-4333-8333-333333333333';
const operatorGigWork = '44444444-4444-4444-8444-444444444444';

const table: PlacementTable = {
  areas: [
    {
      area: 'family_shared',
      landings: {
        knowledge: { kind: 'page', pageId: familyLanding },
        decision: { kind: 'page', pageId: familyDecisions },
        procedure: { kind: 'data_source', rootRef: 'notion.family_shared' },
      },
      subjects: [],
    },
    {
      area: 'personal:operator',
      landings: { knowledge: { kind: 'page', pageId: operatorLanding } },
      subjects: [
        {
          match: ['gig work'],
          target: { kind: 'page', pageId: operatorGigWork },
        },
      ],
    },
  ],
};

const router = new CanonicalRouter(policy, table);

function metadata(
  recordType: string,
  sensitivity:
    'family_shared' | 'parent_and_stewardship' | 'restricted' | 'protected',
  subject = 'Synthetic household subject',
) {
  return {
    subject,
    domain: 'household',
    recordType,
    durability: 'durable',
    sensitivity,
    provenance: 'synthetic_test',
  };
}

describe('CanonicalRouter placement (amendment 4.4)', () => {
  it('sends a record type with a page landing to that page, to be resolved by fresh ancestry', () => {
    const route = router.route({
      operation: 'persist_knowledge',
      semanticMetadata: metadata('knowledge', 'family_shared'),
      principalKey: 'steward',
    });
    expect(route).toMatchObject({
      provider: 'notion',
      routingReason: 'record_type_knowledge',
      pending: {
        source: 'landing',
        area: 'family_shared',
        pageId: familyLanding,
      },
    });
    expect(route.placement).toBeUndefined();
  });

  it('uses a data-source landing directly as the container', () => {
    expect(
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('procedure', 'family_shared'),
        principalKey: 'steward',
      }),
    ).toMatchObject({
      provider: 'notion',
      containerKey: 'notion.family_shared',
      placement: { source: 'landing', area: 'family_shared' },
    });
  });

  it('keeps the routed container for a record type with no landing', () => {
    const route = router.route({
      operation: 'persist_knowledge',
      semanticMetadata: metadata('structured_record', 'family_shared'),
      principalKey: 'steward',
    });
    expect(route).toEqual({
      provider: 'notion',
      containerKey: 'notion.family_shared',
      operation: 'persist_knowledge',
      policyVersion: policy.version,
      routingReason: 'record_type_structured_record',
    });
  });

  it('routes restricted Notion records to the caller’s own personal area', () => {
    expect(
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('knowledge', 'restricted'),
        principalKey: 'operator',
      }),
    ).toMatchObject({
      pending: {
        source: 'landing',
        area: 'personal:operator',
        pageId: operatorLanding,
      },
    });
  });

  it('prefers a matching subject route, normalising case, spacing and dashes', () => {
    expect(
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('knowledge', 'restricted', '  Gig-Work '),
        principalKey: 'operator',
      }),
    ).toMatchObject({
      pending: {
        source: 'subject',
        area: 'personal:operator',
        pageId: operatorGigWork,
      },
    });
  });

  it('never applies one person’s subject routes or landings to another', () => {
    const route = router.route({
      operation: 'persist_knowledge',
      semanticMetadata: metadata('knowledge', 'restricted', 'gig work'),
      principalKey: 'steward',
    });
    // Steward's area has not adopted placement: the legacy routed container,
    // which no surface registers, so the create fails closed.
    expect(route).toEqual({
      provider: 'notion',
      containerKey: 'notion.restricted',
      operation: 'persist_knowledge',
      policyVersion: policy.version,
      routingReason: 'record_type_knowledge',
    });
  });

  it('asks for a placement hint when a restricted Notion record has no location', () => {
    expect(() =>
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('decision', 'restricted'),
        principalKey: 'operator',
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'routing_ambiguous',
        details: expect.objectContaining({
          reason: 'placement_location_required',
        }) as unknown,
      }),
    );
  });

  it('defers a placement hint to server-side resolution and lets it win over landings', () => {
    expect(
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('knowledge', 'family_shared'),
        principalKey: 'steward',
        placementHint: true,
      }),
    ).toMatchObject({ provider: 'notion', pending: { source: 'hint' } });
  });

  it('accepts a hint for a restricted record even without a landing location', () => {
    expect(
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('decision', 'restricted'),
        principalKey: 'steward',
        placementHint: true,
      }),
    ).toMatchObject({ pending: { source: 'hint' } });
  });

  it('refuses a placement hint for a Drive record type: the client never picks the provider', () => {
    expect(() =>
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('source_document', 'family_shared'),
        principalKey: 'steward',
        placementHint: true,
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'provider_capability_unsupported',
        retryable: false,
        details: {
          provider: 'drive',
          reason: 'placement_provider_unsupported',
        },
      }),
    );
  });

  it('refuses a raw container hint alongside a placed location', () => {
    expect(() =>
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: {
          ...metadata('knowledge', 'family_shared'),
          canonicalHint: { containerRef: 'notion.family_shared' },
        },
        principalKey: 'steward',
      }),
    ).toThrow(
      expect.objectContaining({
        code: 'routing_ambiguous',
        details: expect.objectContaining({
          reason: 'canonical_container_hint_conflict',
        }) as unknown,
      }),
    );
  });

  it('never places protected records, which keep their routed container', () => {
    expect(
      router.route({
        operation: 'persist_knowledge',
        semanticMetadata: metadata('knowledge', 'protected'),
        principalKey: 'operator',
      }),
    ).toEqual({
      provider: 'notion',
      containerKey: 'notion.protected',
      operation: 'persist_knowledge',
      policyVersion: policy.version,
      routingReason: 'record_type_knowledge',
    });
  });

  it('compares an area with the stated sensitivity', () => {
    expect(router.placementFit('family_shared', 'family_shared')).toBe('match');
    expect(router.placementFit('family_shared', 'parent_and_stewardship')).toBe(
      'wider',
    );
    expect(router.placementFit('personal:steward', 'family_shared')).toBe(
      'narrower',
    );
    expect(router.placementFit('business', 'restricted')).toBe('match');
    expect(router.placementFit('family_shared', 'restricted')).toBe('wider');
    expect(router.placementFit('unregistered', 'restricted')).toBe('wider');
  });
});
