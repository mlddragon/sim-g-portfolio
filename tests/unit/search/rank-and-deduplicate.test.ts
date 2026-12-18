import { describe, expect, it } from 'vitest';

import { rankAndDeduplicate } from '../../../src/domain/search/rank-and-deduplicate.js';
import {
  brainRecordId,
  providerRecordId,
} from '../../../src/domain/identifiers.js';
import type {
  BrainRecordSummary,
  KnowledgeProviderName,
} from '../../../src/domain/records.js';

function result(
  provider: KnowledgeProviderName,
  suffix: string,
  fields: Partial<
    Pick<
      BrainRecordSummary,
      'title' | 'excerpt' | 'canonicalLocation' | 'relevanceScore'
    >
  > = {},
): BrainRecordSummary {
  return {
    brainRecordId: brainRecordId(`brn_${suffix}`),
    title: `Unrelated ${suffix}`,
    excerpt: 'Unrelated excerpt',
    canonicalLocation: {
      provider,
      containerRef: `${provider}://synthetic/root`,
      displayPath: `Synthetic / ${suffix}`,
    },
    provenance: {
      provider,
      providerRecordId: providerRecordId(`${provider}-record-${suffix}`),
      createdAt: new Date('2042-01-01T00:00:00.000Z'),
      updatedAt: new Date('2042-01-02T00:00:00.000Z'),
    },
    policy: {
      scope: 'family_shared',
      sensitivity: 'family_shared',
      protectedClass: 'none',
    },
    ...fields,
  };
}

describe('rankAndDeduplicate', () => {
  it('uses local token overlap, canonical match, provider order, stable ID, deduplication, and limit', () => {
    const exactTitle = result('notion', 'exact-title', {
      title: 'NAS Backup Architecture',
      relevanceScore: 0,
    });
    const titleAndExcerpt = result('drive', 'title-excerpt', {
      title: 'Backup notes',
      excerpt: 'NAS architecture decisions',
      relevanceScore: 0,
    });
    const canonical = result('github', 'canonical', {
      canonicalLocation: {
        provider: 'github',
        containerRef: 'repo:synthetic/nas',
        displayPath: 'Projects / NAS backup architecture',
      },
      relevanceScore: 999,
    });
    const duplicateLowerMatch = {
      ...titleAndExcerpt,
      title: 'Backup only',
      excerpt: 'Unrelated',
    };
    const stableTieA = result('github', 'a-stable-tie', {
      title: 'NAS',
      relevanceScore: 500,
    });
    const stableTieB = result('github', 'b-stable-tie', {
      title: 'NAS',
      relevanceScore: 1,
    });

    const ranked = rankAndDeduplicate(
      'nas, BACKUP architecture',
      [
        stableTieB,
        canonical,
        duplicateLowerMatch,
        exactTitle,
        stableTieA,
        titleAndExcerpt,
      ],
      5,
    );

    expect(ranked).toEqual([
      exactTitle,
      titleAndExcerpt,
      canonical,
      stableTieA,
      stableTieB,
    ]);
    expect(ranked).not.toContain(duplicateLowerMatch);
  });
});

describe('rankAndDeduplicate puts the exact title first (Tester QA, 2026-12-08)', () => {
  it('ranks an exact title above a near match that shares every token', () => {
    // Same token set as the query, different order and date: the Dec. 3 row
    // outranked the Dec. 8 exact title on token overlap alone.
    const near = result('notion', 'a-near', {
      title: '2026-12-03 Delivery Shift Example Depot DEP1/DEP2 03:30-08:00',
      excerpt: '',
    });
    const exact = result('notion', 'z-exact', {
      title: '2026-12-08 Delivery Shift Example Depot DEP1/DEP2 03:30-08:00',
      excerpt: '',
    });
    const ranked = rankAndDeduplicate(
      '2026-12-08 Delivery Shift Example Depot DEP1/DEP2 03:30-08:00',
      [near, exact],
      5,
    );
    expect(ranked.map((record) => record.title)).toEqual([
      exact.title,
      near.title,
    ]);
  });

  it('keeps a full-text Drive hit above loose suggestions that share one word', () => {
    const query = 'synthetic orchard irrigation schedule for the north field';
    const loose = Array.from({ length: 25 }, (_, index) =>
      result('notion', `loose-${String(index).padStart(2, '0')}`, {
        title: `Orchard note ${String(index)}`,
        relevanceScore: 0,
      }),
    );
    const pdfText = result('drive', 'pdf-text', {
      title: 'Scan 0042.pdf',
      excerpt: 'Drive file',
      relevanceScore: 0,
    });
    const ranked = rankAndDeduplicate(query, [...loose, pdfText], 20);
    expect(ranked[0]?.title).toBe('Scan 0042.pdf');
    expect(ranked).toHaveLength(20);
  });

  it('ranks a Notion excerpt holding every query word with confirmed matches', () => {
    const query = 'fictional pump warranty';
    const loose = result('notion', 'loose', {
      title: 'Pump notes',
      excerpt: 'Unrelated excerpt',
    });
    const confirmed = result('notion', 'confirmed', {
      title: 'Barn equipment',
      excerpt: 'The fictional pump warranty ends in 2043.',
    });
    expect(
      rankAndDeduplicate(query, [loose, confirmed], 2).map(
        (entry) => entry.title,
      ),
    ).toEqual(['Barn equipment', 'Pump notes']);
  });
});
