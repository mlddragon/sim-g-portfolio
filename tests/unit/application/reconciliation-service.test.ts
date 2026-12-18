import { describe, expect, it } from 'vitest';

import {
  mayDecideReconciliation,
  ReconciliationService,
} from '../../../src/application/reconciliation-service.js';
import {
  brainRecordId,
  operationId,
  providerRecordId,
  requestId,
} from '../../../src/domain/identifiers.js';
import type { AuditEvent } from '../../../src/ports/audit-sink.js';
import type {
  AdoptionRequest,
  AdoptionResult,
  ReconcilingKnowledgeProvider,
  ReconciliationCandidate,
  ReconciliationRecordDescription,
  ReconciliationScanPage,
  ReconciliationScanRequest,
} from '../../../src/ports/knowledge-provider.js';
import type { BrainRecordAlias } from '../../../src/ports/operational-state-store.js';
import { brainReadPrincipal } from '../../support/brain-read-fixtures.js';
import { InMemoryReconciliationStore } from '../../support/in-memory-reconciliation-store.js';

// Fictional values only.
const t0 = new Date('2045-05-06T07:00:00.000Z');
const rootRef = 'notion://dev/family_shared';
const hex = (char: string) => char.repeat(64);
const owner = brainReadPrincipal().principal;
const participant = brainReadPrincipal('family_participant').principal;

function candidate(
  id: string,
  integrity: ReconciliationCandidate['integrity'],
  overrides: Partial<ReconciliationCandidate> = {},
): ReconciliationCandidate {
  return {
    providerRecordId: providerRecordId(id),
    rootRef,
    providerVersion: '2045-05-06T06:50:00.000Z',
    editedAt: new Date('2045-05-06T06:50:00.000Z'),
    integrity,
    contentHash: hex('a'),
    ...overrides,
  };
}

class FakeProvider implements ReconcilingKnowledgeProvider {
  readonly provider = 'notion' as const;
  readonly scans: ReconciliationScanRequest[] = [];
  readonly adoptions: AdoptionRequest[] = [];
  pages: (ReconciliationScanPage | Error)[] = [];
  adoption: AdoptionResult = {
    outcome: 'adopted',
    providerVersion: '2045-05-06T07:30:00.000Z',
    contentHash: hex('a'),
  };

  reconciliationRoots(): readonly string[] {
    return [rootRef];
  }

  scanForReconciliation(
    request: ReconciliationScanRequest,
  ): Promise<ReconciliationScanPage> {
    this.scans.push(request);
    const next = this.pages.shift() ?? { candidates: [], complete: true };
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }

  adoptRecord(request: AdoptionRequest): Promise<AdoptionResult> {
    this.adoptions.push(request);
    return Promise.resolve(this.adoption);
  }

  readonly described: string[] = [];
  descriptions = new Map<string, ReconciliationRecordDescription | Error>();

  describeForReconciliation(
    id: string,
  ): Promise<ReconciliationRecordDescription> {
    this.described.push(id);
    const found = this.descriptions.get(id) ?? { state: 'missing' as const };
    return found instanceof Error
      ? Promise.reject(found)
      : Promise.resolve(found);
  }
}

function presentRecord(
  id: string,
  overrides: Partial<
    Extract<ReconciliationRecordDescription, { state: 'present' }>
  > = {},
): ReconciliationRecordDescription {
  return {
    state: 'present',
    brainRecordId: brainRecordId(`brn_notion_${id.replaceAll('-', '')}`),
    title: 'Synthetic garden plan',
    link: `https://www.notion.so/${id}`,
    canonicalLocation: {
      provider: 'notion',
      containerRef: rootRef,
      displayPath: 'Synthetic Brain / Family Shared',
    },
    createdAt: new Date('2045-05-06T06:00:00.000Z'),
    createdBy: 'Synthetic Parent',
    lastEditedAt: new Date('2045-05-06T06:50:00.000Z'),
    lastEditedBy: 'Synthetic Parent',
    ...overrides,
  };
}

function setup(knownOperations: readonly string[] = []) {
  const store = new InMemoryReconciliationStore();
  const provider = new FakeProvider();
  const lines: Record<string, unknown>[] = [];
  const audit: AuditEvent[] = [];
  const aliases: BrainRecordAlias[] = [];
  const clock = { current: t0, now: () => clock.current };
  let next = 0;
  const service = new ReconciliationService({
    store,
    operations: {
      getOperation: (id) =>
        Promise.resolve(
          knownOperations.includes(String(id))
            ? {
                operation: 'update_record' as const,
                state: 'COMPLETED' as const,
                updatedAt: new Date('2045-05-06T06:40:00.000Z'),
              }
            : null,
        ),
    },
    aliases: {
      ensureBrainRecordAlias: (alias) => {
        const existing = aliases.find(
          (candidate) =>
            candidate.provider === alias.provider &&
            candidate.providerRecordId === alias.providerRecordId,
        );
        if (existing !== undefined) return Promise.resolve(existing);
        aliases.push(alias);
        return Promise.resolve(alias);
      },
    },
    providers: [provider],
    clock,
    newFindingId: () => {
      next += 1;
      return 'rcf_' + String(next).padStart(22, '0');
    },
    log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    audit: {
      enqueueAuditEvent: (event) => {
        audit.push(event);
        return Promise.resolve();
      },
    },
  });
  return { store, provider, lines, audit, aliases, clock, service };
}

const signal = () => AbortSignal.timeout(1_000);

describe('ReconciliationService', () => {
  it('opens findings for unmanaged, drifted and unknown-operation records, with one alert', async () => {
    const { store, provider, lines, service } = setup(['op_known']);
    provider.pages = [
      {
        complete: true,
        candidates: [
          candidate('page-unmanaged', 'unmanaged'),
          candidate('page-drifted', 'drifted'),
          candidate('page-lost', 'consistent', {
            markerOperationId: operationId('op_unknown'),
          }),
          candidate('page-known', 'consistent', {
            markerOperationId: operationId('op_known'),
          }),
        ],
      },
    ];
    const summary = await service.runScan('full', signal());
    expect(summary).toEqual({
      roots: 1,
      complete: true,
      opened: { unmanaged: 1, drifted: 1, unknown_operation: 1 },
    });
    expect(
      store.findings.map((finding) => [finding.providerRecordId, finding.kind]),
    ).toEqual([
      ['page-unmanaged', 'unmanaged'],
      ['page-drifted', 'drifted'],
      ['page-lost', 'unknown_operation'],
    ]);
    expect(lines).toEqual([
      {
        severity: 'WARNING',
        msg: 'reconciliation_needed',
        reminder: false,
        unmanaged: 1,
        drifted: 1,
        unknownOperation: 1,
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('page-');
  });

  it('scans incrementally from the watermark, without alerting twice', async () => {
    const { provider, lines, clock, service } = setup();
    provider.pages = [
      {
        complete: true,
        candidates: [candidate('page-unmanaged', 'unmanaged')],
      },
      {
        complete: true,
        candidates: [candidate('page-unmanaged', 'unmanaged')],
      },
    ];
    await service.runScan('full', signal());
    clock.current = new Date(t0.getTime() + 6 * 60 * 60_000);
    await service.runScan('incremental', signal());
    expect(provider.scans[0]).not.toHaveProperty('editedSince');
    expect(provider.scans[1]).toMatchObject({
      editedSince: new Date('2045-05-06T06:40:00.000Z'),
    });
    expect(lines).toHaveLength(1);
  });

  it('runs a full scan when the last one is a day old', async () => {
    const { provider, clock, service } = setup();
    provider.pages = [
      { complete: true, candidates: [candidate('page-a', 'consistent')] },
    ];
    await service.runScan('full', signal());
    clock.current = new Date(t0.getTime() + 25 * 60 * 60_000);
    await service.runScan('incremental', signal());
    expect(provider.scans[1]).not.toHaveProperty('editedSince');
  });

  it('supersedes an open finding once its record is consistent again', async () => {
    const { store, provider, service } = setup();
    provider.pages = [
      { complete: true, candidates: [candidate('page-a', 'drifted')] },
      { complete: true, candidates: [candidate('page-a', 'consistent')] },
    ];
    await service.runScan('full', signal());
    await service.runScan('full', signal());
    expect(store.findings[0]).toMatchObject({ status: 'superseded' });
  });

  it('logs a failed root by its fixed reason and keeps going', async () => {
    const { store, provider, lines, service } = setup();
    provider.pages = [new Error('synthetic provider failure with detail')];
    const summary = await service.runScan('full', signal());
    expect(summary.complete).toBe(false);
    expect(lines).toEqual([
      {
        severity: 'WARNING',
        msg: 'reconciliation_scan_failed',
        provider: 'notion',
        reason: 'unexpected_reconciliation_failure',
      },
    ]);
    expect(store.scans.get(rootRef)).toMatchObject({ lastOutcome: 'failed' });
  });

  it('reminds the owner once a day while findings stay open', async () => {
    const { provider, lines, clock, service } = setup();
    provider.pages = [
      { complete: true, candidates: [candidate('page-a', 'unmanaged')] },
    ];
    await service.runScan('full', signal());
    clock.current = new Date(t0.getTime() + 12 * 60 * 60_000);
    await service.runScan('incremental', signal());
    clock.current = new Date(t0.getTime() + 25 * 60 * 60_000);
    await service.runScan('incremental', signal());
    await service.runScan('incremental', signal());
    expect(lines.map((line) => line['reminder'])).toEqual([false, true]);
  });

  it('does not repeat the reminder after a restart within the day (dev validation, 2026-11-14)', async () => {
    const first = setup();
    first.provider.pages = [
      { complete: true, candidates: [candidate('page-a', 'unmanaged')] },
    ];
    await first.service.runScan('full', signal());
    first.clock.current = new Date(t0.getTime() + 25 * 60 * 60_000);
    await first.service.runScan('incremental', signal());
    expect(first.lines.map((line) => line['reminder'])).toEqual([false, true]);
    // A new process (a restart or a deploy) over the same store.
    const lines: Record<string, unknown>[] = [];
    const restarted = new ReconciliationService({
      store: first.store,
      operations: { getOperation: () => Promise.resolve(null) },
      providers: [first.provider],
      clock: { now: () => new Date(t0.getTime() + 26 * 60 * 60_000) },
      newFindingId: () => 'rcf_' + 'r'.repeat(22),
      log: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    });
    await restarted.runScan('incremental', signal());
    expect(lines).toEqual([]);
  });

  it('records a finding met during an operation and alerts once', async () => {
    const { lines, service } = setup();
    const finding = {
      provider: 'notion' as const,
      providerRecordId: 'page-op',
      rootRef,
      kind: 'drifted' as const,
      providerVersion: '2045-05-06T06:50:00.000Z',
    };
    expect(await service.recordOperationFinding(finding)).toBe(true);
    expect(await service.recordOperationFinding(finding)).toBe(true);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      msg: 'reconciliation_needed',
      drifted: 1,
    });
  });

  describe('decisions', () => {
    async function withFinding() {
      const context = setup();
      context.provider.pages = [
        {
          complete: true,
          candidates: [candidate('page-a', 'unmanaged')],
        },
      ];
      await context.service.runScan('full', signal());
      const id = context.store.findings[0]?.id ?? '';
      return { ...context, id };
    }
    const request = (findingId: string, decision: 'adopt' | 'dismiss') => ({
      findingId,
      decision,
      requestId: requestId('req_synthetic_decision'),
      clientId: 'chatgpt',
    });

    it('lets only the owner decide, for now', async () => {
      expect(mayDecideReconciliation(owner)).toBe(true);
      expect(mayDecideReconciliation(participant)).toBe(false);
      expect(mayDecideReconciliation({ ...owner, status: 'disabled' })).toBe(
        false,
      );
      const { id, service } = await withFinding();
      await expect(
        service.decide(participant, request(id, 'adopt'), signal()),
      ).rejects.toMatchObject({ code: 'unauthorized' });
    });

    it('adopts at the observed version and hash, then audits it', async () => {
      const { id, provider, store, audit, service } = await withFinding();
      const result = await service.decide(
        owner,
        request(id, 'adopt'),
        signal(),
      );
      expect(result).toMatchObject({
        outcome: 'adopted',
        finding: { status: 'adopted', decidedByPrincipalId: owner.id },
      });
      expect(provider.adoptions).toEqual([
        {
          findingId: id,
          providerRecordId: providerRecordId('page-a'),
          expectedProviderVersion: '2045-05-06T06:50:00.000Z',
          expectedContentHash: hex('a'),
        },
      ]);
      expect(store.findings[0]?.status).toBe('adopted');
      expect(audit).toEqual([
        expect.objectContaining({
          eventType: 'brain.reconciliation.adopted',
          principalId: owner.id,
          operation: 'resolve_approval',
          approvalRequestId: id,
          providerRecordId: 'page-a',
          providerVersion: '2045-05-06T07:30:00.000Z',
          integrityHash: hex('a'),
          outcome: 'COMPLETED',
          reasonCode: 'reconciliation_unmanaged_adopted',
        }),
      ]);
    });

    it('supersedes instead of adopting a record that changed', async () => {
      const { id, provider, store, service } = await withFinding();
      provider.adoption = { outcome: 'changed' };
      expect(
        await service.decide(owner, request(id, 'adopt'), signal()),
      ).toEqual({ outcome: 'superseded' });
      expect(store.findings[0]?.status).toBe('superseded');
    });

    it('dismisses without touching the provider, and refuses a second decision', async () => {
      const { id, provider, store, service } = await withFinding();
      expect(
        await service.decide(owner, request(id, 'dismiss'), signal()),
      ).toMatchObject({ outcome: 'dismissed' });
      expect(provider.adoptions).toEqual([]);
      expect(store.findings[0]?.status).toBe('dismissed');
      await expect(
        service.decide(owner, request(id, 'adopt'), signal()),
      ).rejects.toMatchObject({ code: 'not_found' });
    });
  });
});

describe('Finding readout for the owner (owner request 2026-11-18)', () => {
  async function withFindings(
    candidates: readonly ReconciliationCandidate[],
    knownOperations: readonly string[] = [],
  ) {
    const context = setup(knownOperations);
    context.provider.pages = [{ complete: true, candidates }];
    await context.service.runScan('full', signal());
    return context;
  }

  it('describes each open finding with its record, a fetchable ID and the last gateway write', async () => {
    const { provider, aliases, service } = await withFindings(
      [
        candidate('page-unmanaged', 'unmanaged'),
        candidate('page-drifted', 'drifted', {
          markerOperationId: operationId('op_known'),
        }),
      ],
      ['op_known'],
    );
    provider.descriptions.set(
      'page-unmanaged',
      presentRecord('page-unmanaged'),
    );
    provider.descriptions.set(
      'page-drifted',
      presentRecord('page-drifted', {
        title: 'Synthetic chore chart',
        lastEditedBy: 'Synthetic Teen',
        gatewayMarker: { kind: 'update', operationId: operationId('op_known') },
      }),
    );
    const readouts = await service.describeOpenFindings(owner, 20, signal());
    expect(readouts.findings).toHaveLength(2);
    expect(readouts.more).toBe(false);
    const [unmanaged, drifted] = readouts.findings;
    expect(unmanaged).toMatchObject({
      finding: { kind: 'unmanaged', providerRecordId: 'page-unmanaged' },
      record: { state: 'present', title: 'Synthetic garden plan' },
      brainRecordId: 'brn_notion_pageunmanaged',
    });
    expect(unmanaged?.lastGatewayWrite).toBeUndefined();
    expect(drifted).toMatchObject({
      finding: { kind: 'drifted' },
      record: { state: 'present', lastEditedBy: 'Synthetic Teen' },
      lastGatewayWrite: {
        kind: 'update',
        operation: 'update_record',
        at: new Date('2045-05-06T06:40:00.000Z'),
      },
    });
    expect(aliases.map((alias) => alias.providerRecordId)).toEqual([
      'page-unmanaged',
      'page-drifted',
    ]);
  });

  it('keeps an existing alias so fetch_record finds the same record', async () => {
    const { provider, aliases, service } = await withFindings([
      candidate('page-a', 'unmanaged'),
    ]);
    aliases.push({
      brainRecordId: brainRecordId(
        'brn_notion_existingalias000000000000000000',
      ),
      provider: 'notion',
      providerRecordId: providerRecordId('page-a'),
      canonicalLocation: { provider: 'notion', containerRef: rootRef },
      createdAt: t0,
      updatedAt: t0,
    });
    provider.descriptions.set('page-a', presentRecord('page-a'));
    const { findings } = await service.describeOpenFindings(
      owner,
      20,
      signal(),
    );
    expect(findings[0]?.brainRecordId).toBe(
      'brn_notion_existingalias000000000000000000',
    );
  });

  it('reports a missing record and a provider that cannot answer, without failing the list', async () => {
    const { provider, service } = await withFindings([
      candidate('page-gone', 'unmanaged'),
      candidate('page-flaky', 'drifted'),
    ]);
    provider.descriptions.set('page-flaky', new Error('synthetic outage'));
    const { findings } = await service.describeOpenFindings(
      owner,
      20,
      signal(),
    );
    expect(findings.map((readout) => readout.record.state)).toEqual([
      'missing',
      'unavailable',
    ]);
    expect(
      findings.every((readout) => readout.brainRecordId === undefined),
    ).toBe(true);
  });

  it('describes at most the limit and says there are more', async () => {
    const { provider, service } = await withFindings([
      candidate('page-1', 'unmanaged'),
      candidate('page-2', 'unmanaged'),
      candidate('page-3', 'unmanaged'),
    ]);
    const result = await service.describeOpenFindings(owner, 2, signal());
    expect(result.findings).toHaveLength(2);
    expect(result.more).toBe(true);
    expect(provider.described).toHaveLength(2);
  });

  it('describes one finding by ID for the confirmation page', async () => {
    const { provider, store, service } = await withFindings([
      candidate('page-a', 'unmanaged'),
    ]);
    provider.descriptions.set('page-a', presentRecord('page-a'));
    const id = store.findings[0]?.id ?? '';
    expect(await service.describeFinding(id, signal())).toMatchObject({
      finding: { id },
      record: { state: 'present', title: 'Synthetic garden plan' },
    });
    expect(
      await service.describeFinding('rcf_' + 'z'.repeat(22), signal()),
    ).toBeNull();
  });

  it('describes nothing for anyone but the owner', async () => {
    const { provider, service } = await withFindings([
      candidate('page-a', 'unmanaged'),
    ]);
    await expect(
      service.describeOpenFindings(participant, 20, signal()),
    ).rejects.toMatchObject({ code: 'unauthorized' });
    expect(provider.described).toEqual([]);
  });

  it('never logs or audits what it describes', async () => {
    const { provider, lines, audit, service } = await withFindings([
      candidate('page-a', 'unmanaged'),
    ]);
    provider.descriptions.set('page-a', presentRecord('page-a'));
    const before = { lines: lines.length, audit: audit.length };
    await service.describeOpenFindings(owner, 20, signal());
    expect(lines.length).toBe(before.lines);
    expect(audit.length).toBe(before.audit);
    expect(JSON.stringify([lines, audit])).not.toContain(
      'Synthetic garden plan',
    );
  });
});
