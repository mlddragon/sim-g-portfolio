import type {
  FingerprintProvider,
  FingerprintRebaseline,
  ListFingerprintsRequest,
  RecordFingerprint,
  RecordFingerprintStore,
  RecordFingerprintWrite,
} from '../../src/ports/record-fingerprint-store.js';

/** Same contract as the PostgreSQL store, in memory, for unit tests. */
export class InMemoryFingerprintStore implements RecordFingerprintStore {
  readonly rows = new Map<string, RecordFingerprint>();
  failNext = false;

  private key(provider: FingerprintProvider, id: string): string {
    return `${provider}\n${id}`;
  }

  private maybeFail(): void {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('synthetic_fingerprint_store_down');
    }
  }

  findFingerprint(
    provider: FingerprintProvider,
    providerRecordId: string,
  ): Promise<RecordFingerprint | null> {
    this.maybeFail();
    return Promise.resolve(
      this.rows.get(this.key(provider, providerRecordId)) ?? null,
    );
  }

  recordFingerprint(write: RecordFingerprintWrite): Promise<RecordFingerprint> {
    this.maybeFail();
    const key = this.key(write.provider, write.providerRecordId);
    const existing = this.rows.get(key);
    const row: RecordFingerprint = {
      provider: write.provider,
      providerRecordId: write.providerRecordId,
      contentHash: write.contentHash,
      providerVersion: write.providerVersion,
      adoptedHow: existing?.adoptedHow ?? write.adoptedHow,
      adoptedByOperationId: existing?.adoptedByOperationId ?? write.operationId,
      lastOperationId: write.operationId,
      recordedAt: existing?.recordedAt ?? write.at,
      updatedAt: write.at,
    };
    this.rows.set(key, row);
    return Promise.resolve(row);
  }

  rebaselineFingerprint(
    request: FingerprintRebaseline,
  ): Promise<RecordFingerprint | null> {
    this.maybeFail();
    const key = this.key(request.provider, request.providerRecordId);
    const existing = this.rows.get(key);
    if (existing === undefined) return Promise.resolve(null);
    const row: RecordFingerprint = {
      ...existing,
      contentHash: request.contentHash,
      providerVersion: request.providerVersion,
      lastFindingId: request.findingId,
      updatedAt: request.at,
    };
    this.rows.set(key, row);
    return Promise.resolve(row);
  }

  listFingerprints(
    request: ListFingerprintsRequest,
  ): Promise<readonly RecordFingerprint[]> {
    this.maybeFail();
    return Promise.resolve(
      [...this.rows.values()]
        .filter(
          (row) =>
            row.provider === request.provider &&
            (request.after === undefined ||
              row.providerRecordId > request.after),
        )
        .sort((a, b) => (a.providerRecordId < b.providerRecordId ? -1 : 1))
        .slice(0, request.limit),
    );
  }
}
