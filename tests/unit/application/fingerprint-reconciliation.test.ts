import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { ReconciliationService } from '../../../src/application/reconciliation-service.js';
import { operationId, requestId } from '../../../src/domain/identifiers.js';
import { IntegrityKeys } from '../../../src/domain/integrity-keys.js';
import type {
  ReconcilingKnowledgeProvider,
  RecordObservationRequest,
  RecordObservationResult,
} from '../../../src/ports/knowledge-provider.js';
import { brainReadPrincipal } from '../../support/brain-read-fixtures.js';
import { InMemoryFingerprintStore } from '../../support/in-memory-fingerprint-store.js';
import { InMemoryReconciliationStore } from '../../support/in-memory-reconciliation-store.js';

// Amendment 4.3: reconciliation scans fingerprinted records; an
// unfingerprinted page in an adopted area is normal. Fictional values only.
const t0 = new Date('2045-05-06T07:00:00.000Z');
const keys = IntegrityKeys.fromSecret(
  'synthetic-reconcile-secret-'.padEnd(48, 'r'),
);
const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');
const treeRoot = 'notion://dev/family-shared-tree';

class TreeProvider implements ReconcilingKnowledgeProvider {
  readonly provider = 'notion' as const;
  readonly observed: RecordObservationRequest[] = [];
  state = new Map<string, RecordObservationResult>();
  adoptions = 0;

  reconciliationRoots(): readonly string[] {
    return [];
  }

  scanForReconciliation(): never {
    throw new Error('no legacy roots in this test');
  }

  adoptRecord(): Promise<never> {
    this.adoptions += 1;
    return Promise.reject(new Error('legacy adoption must not run'));
  }

  describeForReconciliation(): Promise<{ state: 'missing' }> {
    return Promise.resolve({ state: 'missing' });
  }

  observeRecord(
    request: RecordObservationRequest,
  ): Promise<RecordObservationResult> {
    this.observed.push(request);
    const found = this.state.get(request.providerRecordId) ?? {
      state: 'missing' as const,
    };
    if (
      found.state === 'present' &&
      found.providerVersion === request.knownProviderVersion
    ) {
      const { contentHash: _hidden, ...withoutBody } = found;
      return Promise.resolve(withoutBody);
    }
    return Promise.resolve(found);
  }
}

async function setup() {
  const store = new InMemoryReconciliationStore();
  const fingerprints = new InMemoryFingerprintStore();
  const provider = new TreeProvider();
  const lines: string[] = [];
  let next = 0;
  const service = new ReconciliationService({
    store,
    operations: { getOperation: () => Promise.resolve(null) },
    providers: [provider],
    clock: { now: () => t0 },
    newFindingId: () => {
      next += 1;
      return `rcf_${String(next).padStart(22, '0')}`;
    },
    log: (line) => lines.push(line),
    fingerprints: { store: fingerprints, keys },
  });
  for (const [id, body] of [
    ['page-a', 'Synthetic body A.'],
    ['page-b', 'Synthetic body B.'],
    ['page-legacy', 'Synthetic legacy body.'],
  ] as const) {
    await fingerprints.recordFingerprint({
      provider: 'notion',
      providerRecordId: id,
      contentHash: keys.fingerprint('notion', id, sha256(body)),
      providerVersion: '2045-05-06T06:00:00.000Z',
      adoptedHow: id === 'page-legacy' ? 'legacy_property' : 'adopted_on_write',
      operationId: operationId(`op_${id}`),
      at: t0,
    });
  }
  return { store, fingerprints, provider, service, lines };
}

describe('fingerprint reconciliation (amendment 4.3)', () => {
  it('reads bodies only for records whose version moved, and reports only drift', async () => {
    const harness = await setup();
    harness.provider.state.set('page-a', {
      state: 'present',
      rootRef: treeRoot,
      providerVersion: '2045-05-06T06:00:00.000Z',
      contentHash: sha256('Synthetic body A.'),
      legacyMarkers: false,
    });
    harness.provider.state.set('page-b', {
      state: 'present',
      rootRef: treeRoot,
      providerVersion: '2045-05-06T06:30:00.000Z',
      contentHash: sha256('Edited outside SIM-G.'),
      legacyMarkers: false,
    });
    harness.provider.state.set('page-legacy', {
      state: 'present',
      rootRef: 'notion://dev/gateway-records',
      providerVersion: '2045-05-06T06:30:00.000Z',
      contentHash: sha256('Changed, but the root scan owns it.'),
      legacyMarkers: true,
    });
    const summary = await harness.service.runScan(
      'incremental',
      new AbortController().signal,
    );
    expect(summary.opened).toEqual({
      unmanaged: 0,
      drifted: 1,
      unknown_operation: 0,
    });
    const open = await harness.store.listOpenFindings(10);
    expect(open).toMatchObject([
      {
        providerRecordId: 'page-b',
        rootRef: treeRoot,
        kind: 'drifted',
        detectedBy: 'scan',
        observedProviderVersion: '2045-05-06T06:30:00.000Z',
      },
    ]);
  });

  it('refreshes the version when only metadata changed, so the next scan stays cheap', async () => {
    const harness = await setup();
    harness.provider.state.set('page-a', {
      state: 'present',
      rootRef: treeRoot,
      providerVersion: '2045-05-06T06:45:00.000Z',
      contentHash: sha256('Synthetic body A.'),
      legacyMarkers: false,
    });
    await harness.service.runScan('incremental', new AbortController().signal);
    expect(
      (await harness.fingerprints.findFingerprint('notion', 'page-a'))
        ?.providerVersion,
    ).toBe('2045-05-06T06:45:00.000Z');
    expect(await harness.store.listOpenFindings(10)).toEqual([]);
  });

  it('adopting a drift finding re-baselines the keyed fingerprint without writing the page', async () => {
    const harness = await setup();
    harness.provider.state.set('page-b', {
      state: 'present',
      rootRef: treeRoot,
      providerVersion: '2045-05-06T06:30:00.000Z',
      contentHash: sha256('Edited outside SIM-G.'),
      legacyMarkers: false,
    });
    await harness.service.runScan('incremental', new AbortController().signal);
    const [finding] = await harness.store.listOpenFindings(10);
    if (finding === undefined) throw new Error('expected a finding');
    const outcome = await harness.service.decide(
      brainReadPrincipal().principal,
      {
        findingId: finding.id,
        decision: 'adopt',
        requestId: requestId('req_adopt_tree'),
      },
      new AbortController().signal,
    );
    expect(outcome.outcome).toBe('adopted');
    expect(harness.provider.adoptions).toBe(0);
    expect(
      await harness.fingerprints.findFingerprint('notion', 'page-b'),
    ).toMatchObject({
      contentHash: keys.fingerprint(
        'notion',
        'page-b',
        sha256('Edited outside SIM-G.'),
      ),
      providerVersion: '2045-05-06T06:30:00.000Z',
      lastFindingId: finding.id,
    });
  });

  it('supersedes the finding instead when the page changed again', async () => {
    const harness = await setup();
    harness.provider.state.set('page-b', {
      state: 'present',
      rootRef: treeRoot,
      providerVersion: '2045-05-06T06:30:00.000Z',
      contentHash: sha256('Edited outside SIM-G.'),
      legacyMarkers: false,
    });
    await harness.service.runScan('incremental', new AbortController().signal);
    const [finding] = await harness.store.listOpenFindings(10);
    if (finding === undefined) throw new Error('expected a finding');
    harness.provider.state.set('page-b', {
      state: 'present',
      rootRef: treeRoot,
      providerVersion: '2045-05-06T06:31:00.000Z',
      contentHash: sha256('Edited again.'),
      legacyMarkers: false,
    });
    await expect(
      harness.service.decide(
        brainReadPrincipal().principal,
        {
          findingId: finding.id,
          decision: 'adopt',
          requestId: requestId('req_adopt_tree_again'),
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ outcome: 'superseded' });
  });
});

describe('personal sections in reconciliation (security review SR-11, T-26)', () => {
  it('never opens a finding for a personal record; the operator sees a count only', async () => {
    const harness = await setup();
    harness.provider.state.set('page-a', {
      state: 'present',
      rootRef: 'notion.personal:participant',
      providerVersion: '2045-05-06T06:30:00.000Z',
      contentHash: sha256('Edited in Participant’s own section.'),
      legacyMarkers: false,
    });
    harness.provider.state.set('page-b', {
      state: 'present',
      rootRef: 'notion.personal:steward/journal',
      providerVersion: '2045-05-06T06:30:00.000Z',
      contentHash: sha256('Edited in Steward’s journal.'),
      legacyMarkers: false,
    });

    const summary = await harness.service.runScan(
      'incremental',
      new AbortController().signal,
    );

    expect(summary.opened).toEqual({
      unmanaged: 0,
      drifted: 0,
      unknown_operation: 0,
    });
    expect(await harness.store.listOpenFindings(10)).toEqual([]);
    const events = harness.lines.map(
      (line) => JSON.parse(line) as Record<string, unknown>,
    );
    expect(events).toContainEqual({
      severity: 'INFO',
      msg: 'reconciliation_personal_drift',
      records: 2,
    });
    expect(harness.lines.join('')).not.toContain('page-a');
    expect(harness.lines.join('')).not.toContain('personal:');
  });
});

describe('the operator readout skips any stored personal finding (SR-11, T-26)', () => {
  it('never describes or offers a decision on a personal finding', async () => {
    const harness = await setup();
    await harness.store.recordObservation({
      candidateId: 'rcf_0000000000000000000099',
      provider: 'notion',
      providerRecordId: 'page-a',
      rootRef: 'notion.personal:participant',
      kind: 'drifted',
      detectedBy: 'scan',
      providerVersion: '2045-05-06T06:30:00.000Z',
      contentHash: sha256('Synthetic private body.'),
      observedAt: t0,
    });
    const readout = await harness.service.describeOpenFindings(
      brainReadPrincipal('owner_operator').principal,
      10,
      new AbortController().signal,
    );
    expect(readout.findings).toEqual([]);
    expect(
      await harness.service.describeFinding(
        'rcf_0000000000000000000099',
        new AbortController().signal,
      ),
    ).toBeNull();
    await expect(
      harness.service.decide(
        brainReadPrincipal('owner_operator').principal,
        {
          findingId: 'rcf_0000000000000000000099',
          decision: 'dismiss',
          requestId: requestId('req_synthetic_personal_decision'),
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
  });
});
