import type {
  ObservationResult,
  ReconcilableProvider,
  ReconciliationFinding,
  ReconciliationStore,
  RecordObservation,
  ScanState,
} from '../../src/ports/reconciliation-store.js';

/** The PostgreSQL store's rules, in memory, for unit tests. */
export class InMemoryReconciliationStore implements ReconciliationStore {
  readonly findings: ReconciliationFinding[] = [];
  readonly scans = new Map<string, ScanState>();

  recordObservation(
    observation: RecordObservation,
  ): Promise<ObservationResult> {
    const index = this.findings.findIndex(
      (finding) =>
        finding.provider === observation.provider &&
        finding.providerRecordId === observation.providerRecordId &&
        finding.status === 'open',
    );
    const existing = this.findings[index];
    if (existing !== undefined) {
      const updated: ReconciliationFinding = {
        ...existing,
        kind: observation.kind,
        observedProviderVersion: observation.providerVersion,
        ...(observation.contentHash === undefined
          ? {}
          : { observedContentHash: observation.contentHash }),
        lastDetectedAt: observation.observedAt,
      };
      this.findings[index] = updated;
      return Promise.resolve({ outcome: 'updated', finding: updated });
    }
    const latest = this.findings
      .filter(
        (finding) =>
          finding.provider === observation.provider &&
          finding.providerRecordId === observation.providerRecordId &&
          (finding.status === 'adopted' || finding.status === 'dismissed'),
      )
      .at(-1);
    if (
      latest?.status === 'dismissed' &&
      latest.observedProviderVersion === observation.providerVersion
    ) {
      return Promise.resolve({ outcome: 'suppressed' });
    }
    const finding: ReconciliationFinding = {
      id: observation.candidateId,
      provider: observation.provider,
      providerRecordId: observation.providerRecordId,
      rootRef: observation.rootRef,
      kind: observation.kind,
      status: 'open',
      detectedBy: observation.detectedBy,
      observedProviderVersion: observation.providerVersion,
      ...(observation.contentHash === undefined
        ? {}
        : { observedContentHash: observation.contentHash }),
      firstDetectedAt: observation.observedAt,
      lastDetectedAt: observation.observedAt,
    };
    this.findings.push(finding);
    return Promise.resolve({ outcome: 'opened', finding });
  }

  supersedeOpenForRecord(request: {
    readonly provider: ReconcilableProvider;
    readonly providerRecordId: string;
    readonly at: Date;
  }): Promise<boolean> {
    const index = this.findings.findIndex(
      (finding) =>
        finding.provider === request.provider &&
        finding.providerRecordId === request.providerRecordId &&
        finding.status === 'open',
    );
    return Promise.resolve(this.supersede(index, request.at));
  }

  supersedeFinding(request: {
    readonly id: string;
    readonly at: Date;
  }): Promise<boolean> {
    const index = this.findings.findIndex(
      (finding) => finding.id === request.id && finding.status === 'open',
    );
    return Promise.resolve(this.supersede(index, request.at));
  }

  private supersede(index: number, at: Date): boolean {
    const existing = this.findings[index];
    if (existing === undefined) return false;
    this.findings[index] = { ...existing, status: 'superseded', decidedAt: at };
    return true;
  }

  getFinding(id: string): Promise<ReconciliationFinding | null> {
    return Promise.resolve(
      this.findings.find((finding) => finding.id === id) ?? null,
    );
  }

  listOpenFindings(limit: number): Promise<readonly ReconciliationFinding[]> {
    return Promise.resolve(
      this.findings
        .filter((finding) => finding.status === 'open')
        .sort(
          (left, right) =>
            left.firstDetectedAt.getTime() - right.firstDetectedAt.getTime(),
        )
        .slice(0, limit),
    );
  }

  decideFinding(request: {
    readonly id: string;
    readonly status: 'adopted' | 'dismissed';
    readonly principalId: ReconciliationFinding['decidedByPrincipalId'] &
      string;
    readonly at: Date;
  }): Promise<ReconciliationFinding | null> {
    const index = this.findings.findIndex(
      (finding) => finding.id === request.id && finding.status === 'open',
    );
    const existing = this.findings[index];
    if (existing === undefined) return Promise.resolve(null);
    const decided: ReconciliationFinding = {
      ...existing,
      status: request.status,
      decidedByPrincipalId: request.principalId,
      decidedAt: request.at,
    };
    this.findings[index] = decided;
    return Promise.resolve(decided);
  }

  lastReminder: Date | null = null;

  getLastReminder(): Promise<Date | null> {
    return Promise.resolve(this.lastReminder);
  }

  recordReminder(at: Date): Promise<void> {
    this.lastReminder = at;
    return Promise.resolve();
  }

  getScanState(rootRef: string): Promise<ScanState | null> {
    return Promise.resolve(this.scans.get(rootRef) ?? null);
  }

  recordScan(state: ScanState): Promise<void> {
    const previous = this.scans.get(state.rootRef);
    this.scans.set(state.rootRef, {
      ...state,
      ...(state.watermark === undefined && previous?.watermark !== undefined
        ? { watermark: previous.watermark }
        : {}),
      ...(state.lastFullScanAt === undefined &&
      previous?.lastFullScanAt !== undefined
        ? { lastFullScanAt: previous.lastFullScanAt }
        : {}),
    });
    return Promise.resolve();
  }
}
