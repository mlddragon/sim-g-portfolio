import { DomainError } from '../domain/errors.js';
import { isPersonalRootRef } from '../domain/policy/container-policy.js';
import {
  approvalRequestId,
  providerRecordId,
  type BrainRecordId,
  type OperationId,
  type RequestId,
} from '../domain/identifiers.js';
import type {
  BrainOperationName,
  OperationState,
} from '../domain/operations.js';
import type { IntegrityKeys } from '../domain/integrity-keys.js';
import type { BrainPrincipal } from '../domain/principal.js';
import type { AuditEvent } from '../ports/audit-sink.js';
import type { Clock } from '../ports/clock.js';
import type {
  GatewayMarkerKind,
  ReconcilingKnowledgeProvider,
  ReconciliationCandidate,
  ReconciliationRecordDescription,
} from '../ports/knowledge-provider.js';
import type { BrainRecordAlias } from '../ports/operational-state-store.js';
import type {
  RecordFingerprint,
  RecordFingerprintStore,
} from '../ports/record-fingerprint-store.js';
import type {
  FindingKind,
  FindingStatus,
  ReconcilableProvider,
  ReconciliationFinding,
  ReconciliationStore,
} from '../ports/reconciliation-store.js';

/**
 * Provider reconciliation (docs/engineering/2026-11-10-reconciliation-design.md).
 *
 * SIM-G finds records whose integrity markers do not match (owner ruling
 * 2026-11-10), tells the owner with one alert line per scan, and applies the
 * owner's decision. It never writes content and never replays a mutation.
 */

export type ScanMode = 'incremental' | 'full' | 'restore';

export interface ScanSummary {
  readonly roots: number;
  readonly complete: boolean;
  readonly opened: Readonly<Record<FindingKind, number>>;
}

export type FindingDecision = 'adopt' | 'dismiss';

export type DecisionOutcome =
  | { readonly outcome: 'adopted'; readonly finding: ReconciliationFinding }
  | { readonly outcome: 'dismissed'; readonly finding: ReconciliationFinding }
  /** The record changed or disappeared; the finding was superseded. */
  | { readonly outcome: 'superseded' }
  /** The record cannot carry markers; the finding stays open. */
  | { readonly outcome: 'not_adoptable' };

/** What the readout needs from a stored gateway operation. */
export interface GatewayOperationSummary {
  readonly operation: BrainOperationName;
  readonly state: OperationState;
  readonly updatedAt: Date;
}

/**
 * One open finding as the owner reads it before deciding (owner request
 * 2026-11-18): the record's metadata, a `brainRecordId` that
 * `fetch_record` resolves, and the gateway's last write when the record's
 * marker names one. Never the body.
 */
export interface FindingReadout {
  readonly finding: ReconciliationFinding;
  readonly record:
    ReconciliationRecordDescription | { readonly state: 'unavailable' };
  readonly brainRecordId?: BrainRecordId;
  readonly lastGatewayWrite?: {
    readonly kind: GatewayMarkerKind;
    readonly operation?: BrainOperationName;
    readonly at?: Date;
  };
}

export interface FindingReadoutList {
  readonly findings: readonly FindingReadout[];
  /** More open findings exist than were described. */
  readonly more: boolean;
}

export interface ReconciliationServiceOptions {
  readonly store: ReconciliationStore;
  readonly operations: {
    getOperation(
      operationId: OperationId,
    ): Promise<GatewayOperationSummary | null>;
  };
  /** Keeps a finding's record fetchable by one stable `brainRecordId`. */
  readonly aliases?: {
    ensureBrainRecordAlias(alias: BrainRecordAlias): Promise<BrainRecordAlias>;
  };
  readonly providers: readonly ReconcilingKnowledgeProvider[];
  readonly clock: Clock;
  readonly newFindingId: () => string;
  /** One JSON line per call, to the gateway's structured log. */
  readonly log: (line: string) => void;
  readonly audit?: { enqueueAuditEvent(event: AuditEvent): Promise<unknown> };
  readonly maxRecordsPerRoot?: number;
  /**
   * Fingerprinted records (amendment 4.3): scanned for drift one by one, and
   * re-baselined when the owner adopts a finding. Stored hashes are keyed
   * (SR-19), so the keys are needed to compare them.
   */
  readonly fingerprints?: {
    readonly store: Pick<
      RecordFingerprintStore,
      | 'findFingerprint'
      | 'listFingerprints'
      | 'recordFingerprint'
      | 'rebaselineFingerprint'
    >;
    readonly keys: IntegrityKeys;
  };
}

/** A version no provider reports, so an observation always reads the body. */
const forceBodyRead = 'sim-g-force-body-read';
/** Fingerprinted records observed per provider per scan. */
const maxFingerprintsPerScan = 1_000;

const overlapMs = 10 * 60_000;
/** Each record description is bounded so one slow provider cannot stall the list. */
const describeTimeoutMs = 5_000;
const fullScanEveryMs = 24 * 60 * 60_000;
const reminderEveryMs = 24 * 60 * 60_000;
const safeReason = /^[a-z][a-z0-9_]{0,95}$/u;

/**
 * Who may decide a finding. Today only the owner (owner ruling 2026-11-10).
 * A later slice may let the record's creator, or another parent, decide
 * findings on their own records and receive their own alerts; that change
 * belongs here and in the alert routing, not in the store.
 */
export function mayDecideReconciliation(principal: BrainPrincipal): boolean {
  return principal.status === 'active' && principal.role === 'owner_operator';
}

function emptyCounts(): Record<FindingKind, number> {
  return { unmanaged: 0, drifted: 0, unknown_operation: 0 };
}

function reasonOf(error: unknown): string {
  const reason: unknown =
    error instanceof DomainError ? error.details['reason'] : undefined;
  return typeof reason === 'string' && safeReason.test(reason)
    ? reason
    : 'unexpected_reconciliation_failure';
}

export class ReconciliationService {
  readonly #options: ReconciliationServiceOptions;
  readonly #maxRecords: number;
  #personalDrift = 0;

  constructor(options: ReconciliationServiceOptions) {
    const maxRecords = options.maxRecordsPerRoot ?? 200;
    if (!Number.isInteger(maxRecords) || maxRecords < 1 || maxRecords > 1_000) {
      throw new TypeError('invalid_reconciliation_options');
    }
    this.#options = options;
    this.#maxRecords = maxRecords;
  }

  /** Scans every writable root once, oldest change first. */
  async runScan(mode: ScanMode, signal: AbortSignal): Promise<ScanSummary> {
    const opened = emptyCounts();
    this.#personalDrift = 0;
    let roots = 0;
    let complete = true;
    for (const provider of this.#options.providers) {
      for (const rootRef of provider.reconciliationRoots()) {
        if (signal.aborted) throw signal.reason;
        roots += 1;
        const rootComplete = await this.scanRoot(
          provider,
          rootRef,
          mode,
          opened,
          signal,
        );
        complete &&= rootComplete;
      }
    }
    for (const provider of this.#options.providers) {
      if (signal.aborted) throw signal.reason;
      complete &&= await this.scanFingerprints(provider, mode, opened, signal);
    }
    if (this.#personalDrift > 0) {
      // Security review SR-11: the operator sees a count, never a personal
      // record's title, link or editor.
      this.#options.log(
        `${JSON.stringify({
          severity: 'INFO',
          msg: 'reconciliation_personal_drift',
          records: this.#personalDrift,
        })}\n`,
      );
    }
    const total = opened.unmanaged + opened.drifted + opened.unknown_operation;
    if (total > 0) {
      await this.alert(opened, false);
    } else {
      await this.remindIfStale();
    }
    return { roots, complete, opened };
  }

  private async scanRoot(
    provider: ReconcilingKnowledgeProvider,
    rootRef: string,
    mode: ScanMode,
    opened: Record<FindingKind, number>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { store, clock } = this.#options;
    const startedAt = clock.now();
    const state = await store.getScanState(rootRef);
    const full =
      mode !== 'incremental' ||
      state?.watermark === undefined ||
      state.lastFullScanAt === undefined ||
      startedAt.getTime() - state.lastFullScanAt.getTime() >= fullScanEveryMs;
    const editedSince = full
      ? undefined
      : new Date(state.watermark.getTime() - overlapMs);
    try {
      const page = await provider.scanForReconciliation(
        {
          rootRef,
          ...(editedSince === undefined ? {} : { editedSince }),
          maxRecords: this.#maxRecords,
        },
        signal,
      );
      let watermark = state?.watermark;
      for (const candidate of page.candidates) {
        await this.observe(
          provider.provider,
          candidate,
          mode === 'restore' ? 'restore' : 'scan',
          opened,
        );
        if (watermark === undefined || candidate.editedAt > watermark) {
          watermark = candidate.editedAt;
        }
      }
      await store.recordScan({
        rootRef,
        provider: provider.provider,
        ...(watermark === undefined ? {} : { watermark }),
        ...(full && page.complete ? { lastFullScanAt: startedAt } : {}),
        lastScanAt: startedAt,
        lastOutcome: page.complete ? 'completed' : 'partial',
      });
      return page.complete;
    } catch (error) {
      if (signal.aborted) throw error;
      this.#options.log(
        `${JSON.stringify({
          severity: 'WARNING',
          msg: 'reconciliation_scan_failed',
          provider: provider.provider,
          reason: reasonOf(error),
        })}\n`,
      );
      await store
        .recordScan({
          rootRef,
          provider: provider.provider,
          lastScanAt: startedAt,
          lastOutcome: 'failed',
        })
        .catch(() => undefined);
      return false;
    }
  }

  /**
   * Amendment 4.3: only fingerprinted records can drift. A page in an
   * adopted area that SIM-G never wrote is not observed at all. Legacy
   * gateway-database records stay with their root scan.
   */
  private async scanFingerprints(
    provider: ReconcilingKnowledgeProvider,
    mode: ScanMode,
    opened: Record<FindingKind, number>,
    signal: AbortSignal,
  ): Promise<boolean> {
    const support = this.#options.fingerprints;
    if (support === undefined || provider.observeRecord === undefined) {
      return true;
    }
    let complete = true;
    let after: string | undefined;
    let seen = 0;
    for (;;) {
      let page: readonly RecordFingerprint[];
      try {
        page = await support.store.listFingerprints({
          provider: provider.provider,
          ...(after === undefined ? {} : { after }),
          limit: 100,
        });
      } catch {
        return false;
      }
      for (const fingerprint of page) {
        if (signal.aborted) throw signal.reason;
        if (seen >= maxFingerprintsPerScan) return false;
        seen += 1;
        try {
          await this.observeFingerprinted(
            provider,
            fingerprint,
            mode === 'restore' ? 'restore' : 'scan',
            opened,
            signal,
          );
        } catch {
          signal.throwIfAborted();
          complete = false;
        }
      }
      const last = page.at(-1);
      if (page.length < 100 || last === undefined) return complete;
      after = last.providerRecordId;
    }
  }

  private async observeFingerprinted(
    provider: ReconcilingKnowledgeProvider,
    fingerprint: RecordFingerprint,
    detectedBy: 'scan' | 'restore',
    opened: Record<FindingKind, number>,
    signal: AbortSignal,
  ): Promise<void> {
    const support = this.#options.fingerprints;
    if (support === undefined || provider.observeRecord === undefined) return;
    const { store, clock } = this.#options;
    const observed = await provider.observeRecord(
      {
        providerRecordId: providerRecordId(fingerprint.providerRecordId),
        knownProviderVersion: fingerprint.providerVersion,
      },
      signal,
    );
    if (observed.state !== 'present' || observed.legacyMarkers) return;
    if (observed.contentHash === undefined) {
      await store.supersedeOpenForRecord({
        provider: provider.provider,
        providerRecordId: fingerprint.providerRecordId,
        at: clock.now(),
      });
      return;
    }
    const keyed = support.keys.fingerprint(
      provider.provider,
      fingerprint.providerRecordId,
      observed.contentHash,
    );
    if (keyed === fingerprint.contentHash) {
      // Only metadata moved: remember the version so the next scan is cheap.
      await support.store.recordFingerprint({
        provider: provider.provider,
        providerRecordId: fingerprint.providerRecordId,
        contentHash: fingerprint.contentHash,
        providerVersion: observed.providerVersion,
        adoptedHow: fingerprint.adoptedHow,
        operationId: fingerprint.lastOperationId,
        at: clock.now(),
      });
      await store.supersedeOpenForRecord({
        provider: provider.provider,
        providerRecordId: fingerprint.providerRecordId,
        at: clock.now(),
      });
      return;
    }
    if (isPersonalRootRef(observed.rootRef)) {
      // Security review SR-11: no finding (and so no readout) ever names a
      // record in someone's personal section; only a count is logged.
      this.#personalDrift += 1;
      return;
    }
    const result = await store.recordObservation({
      candidateId: this.#options.newFindingId(),
      provider: provider.provider,
      providerRecordId: fingerprint.providerRecordId,
      rootRef: observed.rootRef,
      kind: 'drifted',
      detectedBy,
      providerVersion: observed.providerVersion,
      contentHash: observed.contentHash,
      observedAt: clock.now(),
    });
    if (result.outcome === 'opened') opened.drifted += 1;
  }

  /**
   * The owner adopts a drifted page-tree record: its current body becomes
   * the fingerprint, nothing is written to the page. Undefined when the
   * record is not a fingerprint-only record (the legacy path applies).
   */
  private async rebaselineIfFingerprinted(
    provider: ReconcilingKnowledgeProvider,
    finding: ReconciliationFinding,
    signal: AbortSignal,
  ): Promise<'adopted' | 'changed' | undefined> {
    const support = this.#options.fingerprints;
    if (support === undefined || provider.observeRecord === undefined) {
      return undefined;
    }
    const fingerprint = await support.store.findFingerprint(
      finding.provider,
      finding.providerRecordId,
    );
    if (fingerprint === null) return undefined;
    const observed = await provider.observeRecord(
      {
        providerRecordId: providerRecordId(finding.providerRecordId),
        knownProviderVersion: forceBodyRead,
      },
      signal,
    );
    if (observed.state !== 'present') return 'changed';
    if (observed.legacyMarkers) return undefined;
    if (
      observed.providerVersion !== finding.observedProviderVersion ||
      observed.contentHash === undefined ||
      observed.contentHash !== finding.observedContentHash
    ) {
      return 'changed';
    }
    const rebased = await support.store.rebaselineFingerprint({
      provider: finding.provider,
      providerRecordId: finding.providerRecordId,
      contentHash: support.keys.fingerprint(
        finding.provider,
        finding.providerRecordId,
        observed.contentHash,
      ),
      providerVersion: observed.providerVersion,
      findingId: finding.id,
      at: this.#options.clock.now(),
    });
    return rebased === null ? 'changed' : 'adopted';
  }

  private async observe(
    provider: ReconcilableProvider,
    candidate: ReconciliationCandidate,
    detectedBy: 'scan' | 'restore',
    opened: Record<FindingKind, number>,
  ): Promise<void> {
    const { store, clock, operations } = this.#options;
    let kind: FindingKind | undefined;
    if (candidate.integrity === 'unmanaged') kind = 'unmanaged';
    else if (candidate.integrity === 'drifted') kind = 'drifted';
    else if (
      candidate.markerOperationId !== undefined &&
      (await operations.getOperation(candidate.markerOperationId)) === null
    ) {
      // Written by an operation this database does not know: the lost
      // window after a restore. Never replayed; the owner decides.
      kind = 'unknown_operation';
    }
    if (kind === undefined) {
      await store.supersedeOpenForRecord({
        provider,
        providerRecordId: candidate.providerRecordId,
        at: clock.now(),
      });
      return;
    }
    const result = await store.recordObservation({
      candidateId: this.#options.newFindingId(),
      provider,
      providerRecordId: candidate.providerRecordId,
      rootRef: candidate.rootRef,
      kind,
      detectedBy,
      providerVersion: candidate.providerVersion,
      ...(candidate.contentHash === undefined
        ? {}
        : { contentHash: candidate.contentHash }),
      observedAt: clock.now(),
    });
    if (result.outcome === 'opened') opened[kind] += 1;
  }

  /**
   * An operation reached a record that is unmanaged or drifted: record the
   * finding and tell the owner, instead of failing silently (owner ruling
   * 2026-11-10). Returns whether the owner was told about a new finding.
   */
  async recordOperationFinding(finding: {
    readonly provider: ReconcilableProvider;
    readonly providerRecordId: string;
    readonly rootRef: string;
    readonly kind: 'unmanaged' | 'drifted';
    readonly providerVersion: string;
    readonly contentHash?: string;
  }): Promise<boolean> {
    const result = await this.#options.store.recordObservation({
      candidateId: this.#options.newFindingId(),
      ...finding,
      detectedBy: 'operation',
      observedAt: this.#options.clock.now(),
    });
    if (result.outcome === 'opened') {
      const opened = emptyCounts();
      opened[finding.kind] = 1;
      await this.alert(opened, false);
      return true;
    }
    return result.outcome === 'updated';
  }

  listOpenFindings(limit: number): Promise<readonly ReconciliationFinding[]> {
    return this.#options.store.listOpenFindings(limit);
  }

  /**
   * The owner's readout of open findings (owner request 2026-11-18). Each
   * record is described by its provider within a bound; a provider that
   * cannot answer leaves that finding `unavailable` and the rest intact.
   * Nothing here is logged or audited.
   */
  async describeOpenFindings(
    principal: BrainPrincipal,
    limit: number,
    signal: AbortSignal,
  ): Promise<FindingReadoutList> {
    this.assertMayDescribe(principal);
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new DomainError('invalid_request', false, {
        reason: 'invalid_readout_limit',
      });
    }
    // Security review SR-11: a personal section's finding is never described
    // to the operator.
    const open = (await this.#options.store.listOpenFindings(limit + 1)).filter(
      (finding) => !isPersonalRootRef(finding.rootRef),
    );
    const findings: FindingReadout[] = [];
    for (const finding of open.slice(0, limit)) {
      if (signal.aborted) throw signal.reason;
      findings.push(await this.describe(finding, signal));
    }
    return { findings, more: open.length > limit };
  }

  /**
   * One open finding's readout, for the browser confirmation page. That
   * confirmation exists only for the owner (issued after
   * `mayDecideReconciliation`) and the page renders only after the owner's
   * own Google sign-in, so no principal is checked again here.
   */
  async describeFinding(
    findingId: string,
    signal: AbortSignal,
  ): Promise<FindingReadout | null> {
    const finding = await this.#options.store.getFinding(findingId);
    if (
      finding === null ||
      finding.status !== 'open' ||
      isPersonalRootRef(finding.rootRef)
    ) {
      return null;
    }
    return await this.describe(finding, signal);
  }

  private assertMayDescribe(principal: BrainPrincipal): void {
    if (!mayDecideReconciliation(principal)) {
      throw new DomainError('unauthorized', false, {
        reason: 'reconciliation_owner_only',
      });
    }
  }

  private async describe(
    finding: ReconciliationFinding,
    signal: AbortSignal,
  ): Promise<FindingReadout> {
    const provider = this.#options.providers.find(
      (candidate) => candidate.provider === finding.provider,
    );
    if (provider === undefined) {
      return { finding, record: { state: 'unavailable' } };
    }
    let record: ReconciliationRecordDescription;
    try {
      record = await provider.describeForReconciliation(
        providerRecordId(finding.providerRecordId),
        AbortSignal.any([signal, AbortSignal.timeout(describeTimeoutMs)]),
      );
    } catch {
      if (signal.aborted) throw signal.reason;
      return { finding, record: { state: 'unavailable' } };
    }
    if (record.state !== 'present') return { finding, record };
    const brainRecordId = await this.aliasFor(finding, record);
    const lastGatewayWrite = await this.lastGatewayWrite(record);
    return {
      finding,
      record,
      ...(brainRecordId === undefined ? {} : { brainRecordId }),
      ...(lastGatewayWrite === undefined ? {} : { lastGatewayWrite }),
    };
  }

  private async aliasFor(
    finding: ReconciliationFinding,
    record: Extract<ReconciliationRecordDescription, { state: 'present' }>,
  ): Promise<BrainRecordId | undefined> {
    const aliases = this.#options.aliases;
    if (aliases === undefined) return undefined;
    const now = this.#options.clock.now();
    try {
      const alias = await aliases.ensureBrainRecordAlias({
        brainRecordId: record.brainRecordId,
        provider: finding.provider,
        providerRecordId: providerRecordId(finding.providerRecordId),
        canonicalLocation: record.canonicalLocation,
        createdAt: now,
        updatedAt: now,
      });
      return alias.provider === finding.provider &&
        alias.providerRecordId === finding.providerRecordId
        ? alias.brainRecordId
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async lastGatewayWrite(
    record: Extract<ReconciliationRecordDescription, { state: 'present' }>,
  ): Promise<FindingReadout['lastGatewayWrite']> {
    const marker = record.gatewayMarker;
    if (marker === undefined) return undefined;
    if (marker.operationId === undefined) return { kind: marker.kind };
    let stored: GatewayOperationSummary | null;
    try {
      stored = await this.#options.operations.getOperation(marker.operationId);
    } catch {
      stored = null;
    }
    return stored === null
      ? { kind: marker.kind }
      : {
          kind: marker.kind,
          operation: stored.operation,
          at: stored.updatedAt,
        };
  }

  /** Applies the owner's decision on one open finding. */
  /**
   * A finding's current status, for the model's check after Confirm already
   * decided it in the browser (owner decision 2026-12-10). Owner only.
   */
  async findingStatus(
    principal: BrainPrincipal,
    findingId: string,
  ): Promise<FindingStatus | null> {
    if (!mayDecideReconciliation(principal)) {
      throw new DomainError('unauthorized', false, {
        reason: 'reconciliation_owner_only',
      });
    }
    const finding = await this.#options.store.getFinding(findingId);
    return finding === null || isPersonalRootRef(finding.rootRef)
      ? null
      : finding.status;
  }

  async decide(
    principal: BrainPrincipal,
    request: {
      readonly findingId: string;
      readonly decision: FindingDecision;
      readonly requestId: RequestId;
      readonly clientId?: string;
    },
    signal: AbortSignal,
  ): Promise<DecisionOutcome> {
    if (!mayDecideReconciliation(principal)) {
      throw new DomainError('unauthorized', false, {
        reason: 'reconciliation_owner_only',
      });
    }
    const { store, clock } = this.#options;
    const finding = await store.getFinding(request.findingId);
    if (
      finding === null ||
      finding.status !== 'open' ||
      isPersonalRootRef(finding.rootRef)
    ) {
      throw new DomainError('not_found', false, {
        resource: 'reconciliation_finding',
      });
    }
    if (request.decision === 'dismiss') {
      const dismissed = await store.decideFinding({
        id: finding.id,
        status: 'dismissed',
        principalId: principal.id,
        at: clock.now(),
      });
      if (dismissed === null) {
        throw new DomainError('not_found', false, {
          resource: 'reconciliation_finding',
        });
      }
      await this.auditDecision(principal, request, dismissed, 'dismissed');
      return { outcome: 'dismissed', finding: dismissed };
    }
    const provider = this.#options.providers.find(
      (candidate) => candidate.provider === finding.provider,
    );
    if (provider === undefined) {
      throw new DomainError('provider_unavailable', true, {
        reason: 'reconciliation_provider_unavailable',
      });
    }
    const rebased = await this.rebaselineIfFingerprinted(
      provider,
      finding,
      signal,
    );
    const adopted: Awaited<ReturnType<typeof provider.adoptRecord>> =
      rebased === 'adopted'
        ? {
            outcome: 'adopted',
            providerVersion: finding.observedProviderVersion,
            contentHash: finding.observedContentHash ?? '',
          }
        : rebased === 'changed'
          ? { outcome: 'changed' }
          : await provider.adoptRecord(
              {
                findingId: finding.id,
                providerRecordId: providerRecordId(finding.providerRecordId),
                expectedProviderVersion: finding.observedProviderVersion,
                ...(finding.observedContentHash === undefined
                  ? {}
                  : { expectedContentHash: finding.observedContentHash }),
              },
              signal,
            );
    if (adopted.outcome === 'not_adoptable') {
      return { outcome: 'not_adoptable' };
    }
    if (adopted.outcome !== 'adopted') {
      // The record changed or is gone: the next scan observes it afresh.
      await store.supersedeFinding({ id: finding.id, at: clock.now() });
      await this.auditDecision(principal, request, finding, 'superseded');
      return { outcome: 'superseded' };
    }
    const decided = await store.decideFinding({
      id: finding.id,
      status: 'adopted',
      principalId: principal.id,
      at: clock.now(),
    });
    if (decided === null) {
      throw new DomainError('not_found', false, {
        resource: 'reconciliation_finding',
      });
    }
    await this.auditDecision(principal, request, decided, 'adopted', {
      providerVersion: adopted.providerVersion,
      integrityHash: adopted.contentHash,
    });
    return { outcome: 'adopted', finding: decided };
  }

  private async auditDecision(
    principal: BrainPrincipal,
    request: { readonly requestId: RequestId; readonly clientId?: string },
    finding: ReconciliationFinding,
    result: 'adopted' | 'dismissed' | 'superseded',
    provenance: { providerVersion?: string; integrityHash?: string } = {},
  ): Promise<void> {
    await this.#options.audit?.enqueueAuditEvent({
      eventType: `brain.reconciliation.${result}`,
      requestId: request.requestId,
      principalId: principal.id,
      ...(request.clientId === undefined ? {} : { clientId: request.clientId }),
      operation: 'resolve_approval',
      provider: finding.provider,
      providerRecordId: providerRecordId(finding.providerRecordId),
      approvalRequestId: approvalRequestId(finding.id),
      ...provenance,
      outcome: result === 'superseded' ? 'SUPERSEDED' : 'COMPLETED',
      reasonCode: `reconciliation_${finding.kind}_${result}`,
      timestamp: this.#options.clock.now(),
    });
  }

  /** One alert line; its time is kept so restarts do not repeat it. */
  private async alert(
    opened: Readonly<Record<FindingKind, number>>,
    reminder: boolean,
  ): Promise<void> {
    this.#options.log(
      `${JSON.stringify({
        severity: 'WARNING',
        msg: 'reconciliation_needed',
        reminder,
        unmanaged: opened.unmanaged,
        drifted: opened.drifted,
        unknownOperation: opened.unknown_operation,
      })}\n`,
    );
    await this.#options.store
      .recordReminder(this.#options.clock.now())
      .catch(() => undefined);
  }

  private async remindIfStale(): Promise<void> {
    const now = this.#options.clock.now().getTime();
    const last = await this.#options.store.getLastReminder();
    if (last !== null && now - last.getTime() < reminderEveryMs) return;
    const open = await this.#options.store.listOpenFindings(500);
    const stale = open.filter(
      (finding) => now - finding.firstDetectedAt.getTime() >= reminderEveryMs,
    );
    if (stale.length === 0) return;
    const counts = emptyCounts();
    for (const finding of open) counts[finding.kind] += 1;
    await this.alert(counts, true);
  }
}
