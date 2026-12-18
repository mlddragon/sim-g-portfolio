import type { PrincipalId } from '../domain/identifiers.js';

/**
 * Provider reconciliation findings
 * (docs/engineering/2026-11-10-reconciliation-design.md). Identifiers,
 * provider versions and content hashes only: never titles or content.
 */
export type ReconcilableProvider = 'notion' | 'drive';

/** `unmanaged`: no gateway markers; `drifted`: the body no longer hashes to
 * the stored hash; `unknown_operation`: markers name an operation the
 * database does not know (the lost window after a restore). */
export type FindingKind = 'unmanaged' | 'drifted' | 'unknown_operation';

export type FindingStatus = 'open' | 'adopted' | 'dismissed' | 'superseded';

export type FindingDetector = 'scan' | 'operation' | 'restore';

export interface ReconciliationFinding {
  readonly id: string;
  readonly provider: ReconcilableProvider;
  readonly providerRecordId: string;
  readonly rootRef: string;
  readonly kind: FindingKind;
  readonly status: FindingStatus;
  readonly detectedBy: FindingDetector;
  readonly observedProviderVersion: string;
  readonly observedContentHash?: string;
  readonly firstDetectedAt: Date;
  readonly lastDetectedAt: Date;
  readonly decidedByPrincipalId?: PrincipalId;
  readonly decidedAt?: Date;
}

export interface RecordObservation {
  /** Used only when the observation opens a new finding. */
  readonly candidateId: string;
  readonly provider: ReconcilableProvider;
  readonly providerRecordId: string;
  readonly rootRef: string;
  readonly kind: FindingKind;
  readonly detectedBy: FindingDetector;
  readonly providerVersion: string;
  readonly contentHash?: string;
  readonly observedAt: Date;
}

export type ObservationResult =
  /** A new open finding: the owner is told. */
  | { readonly outcome: 'opened'; readonly finding: ReconciliationFinding }
  /** The record already had an open finding; its observation is refreshed. */
  | { readonly outcome: 'updated'; readonly finding: ReconciliationFinding }
  /** The owner dismissed this exact provider version before. */
  | { readonly outcome: 'suppressed' };

export interface ScanState {
  readonly rootRef: string;
  readonly provider: ReconcilableProvider;
  readonly watermark?: Date;
  readonly lastFullScanAt?: Date;
  readonly lastScanAt: Date;
  readonly lastOutcome: 'completed' | 'partial' | 'failed';
}

export interface ReconciliationStore {
  recordObservation(observation: RecordObservation): Promise<ObservationResult>;
  /** The record is consistent again: its open finding, if any, is superseded. */
  supersedeOpenForRecord(request: {
    readonly provider: ReconcilableProvider;
    readonly providerRecordId: string;
    readonly at: Date;
  }): Promise<boolean>;
  /** Supersedes one open finding (it changed since it was observed). */
  supersedeFinding(request: {
    readonly id: string;
    readonly at: Date;
  }): Promise<boolean>;
  getFinding(id: string): Promise<ReconciliationFinding | null>;
  listOpenFindings(limit: number): Promise<readonly ReconciliationFinding[]>;
  /**
   * Records a person's decision on an open finding. Returns null when the
   * finding is not open any more. Today only the owner decides
   * (owner ruling 2026-11-10); a later slice may let the record's creator
   * or another parent decide, which changes the caller's policy check, not
   * this method.
   */
  decideFinding(request: {
    readonly id: string;
    readonly status: 'adopted' | 'dismissed';
    readonly principalId: PrincipalId;
    readonly at: Date;
  }): Promise<ReconciliationFinding | null>;
  /** When the owner was last alerted or reminded, across restarts. */
  getLastReminder(): Promise<Date | null>;
  recordReminder(at: Date): Promise<void>;
  getScanState(rootRef: string): Promise<ScanState | null>;
  recordScan(state: ScanState): Promise<void>;
}
