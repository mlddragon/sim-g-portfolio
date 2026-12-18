import { describe, expect, it } from 'vitest';

import { renderConfirmPage } from '../../../src/api/oauth-routes.js';
import type { FindingReadout } from '../../../src/application/reconciliation-service.js';
import { brainRecordId } from '../../../src/domain/identifiers.js';

// Fictional values only.
const finding = {
  id: 'rcf_' + 'p'.repeat(22),
  provider: 'notion' as const,
  providerRecordId: 'page-synthetic',
  rootRef: 'notion.family_shared',
  kind: 'unmanaged' as const,
  status: 'open' as const,
  detectedBy: 'scan' as const,
  observedProviderVersion: '2045-05-06T06:00:00.000Z',
  firstDetectedAt: new Date('2045-05-06T06:30:00.000Z'),
  lastDetectedAt: new Date('2045-05-06T06:30:00.000Z'),
};

function page(readout?: FindingReadout) {
  return renderConfirmPage({
    kind: 'confirm',
    host: 'brain-dev.example.invalid',
    displayName: 'Synthetic Parent',
    request: {
      kind: 'reconciliation',
      findingKind: 'unmanaged',
      provider: 'notion',
      rootRef: 'notion.family_shared',
      ...(readout === undefined ? {} : { readout }),
    },
    expiresAt: new Date('2045-05-06T07:00:00.000Z'),
    csrfToken: 'synthetic-csrf',
  });
}

describe('The adoption confirmation page (owner request 2026-11-18)', () => {
  it('shows the record the owner is adopting, with a safe link', () => {
    const html = page({
      finding,
      record: {
        state: 'present',
        brainRecordId: brainRecordId('brn_notion_pagesynthetic'),
        title: 'Synthetic <garden> plan',
        link: 'https://www.notion.so/page-synthetic',
        canonicalLocation: {
          provider: 'notion',
          containerRef: 'notion.family_shared',
          displayPath: 'Synthetic Brain / Family Shared',
        },
        createdAt: new Date('2045-05-01T10:00:00.000Z'),
        createdBy: 'Synthetic Parent',
        lastEditedAt: new Date('2045-05-06T06:00:00.000Z'),
      },
    });
    expect(html).toContain('Synthetic &lt;garden&gt; plan');
    expect(html).toContain(
      '<a href="https://www.notion.so/page-synthetic" target="_blank" rel="noopener noreferrer">',
    );
    expect(html).toContain('Synthetic Brain / Family Shared');
    expect(html).toContain('Created 2045-05-01 10:00 UTC by Synthetic Parent.');
    expect(html).toContain('title and text are not changed');
    expect(html).not.toContain('notion.family_shared)');
  });

  it('still asks plainly when the record cannot be described', () => {
    const html = page();
    expect(html).toContain('adopt');
    expect(html).toContain('Confirm</button>');
  });
});
