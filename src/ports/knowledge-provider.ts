import type {
  BrainRecordId,
  OperationId,
  ProviderRecordId,
} from '../domain/identifiers.js';
import type {
  ProviderMutationReference,
  UpdateMutation,
} from '../domain/operations.js';
import type {
  BrainRecord,
  BrainRecordSummary,
  BrainScope,
  CanonicalLocation,
  KnowledgeProviderName,
  ProviderCompleteness,
  RecordPolicyMetadata,
} from '../domain/records.js';
import type { FiledFile } from '../domain/filed-files.js';
import type { OutlineEntry } from '../domain/record-views.js';

export type { VersionToken } from '../domain/record-views.js';

/**
 * Server-derived bounds that every adapter must enforce again. Values are
 * provider-native opaque root/repository identifiers, never client authority.
 */
export interface ProviderAccessScope {
  readonly brainScopes: readonly BrainScope[];
  readonly rootRefs: readonly string[];
}

export interface ProviderSearchRequest {
  readonly query: string;
  readonly limit: number;
  readonly access: ProviderAccessScope;
}

export interface ProviderSearchResponse {
  readonly records: readonly BrainRecordSummary[];
  readonly completeness: ProviderCompleteness;
}

export interface ProviderFetchRequest {
  readonly providerRecordId: ProviderRecordId;
  readonly access: ProviderAccessScope;
}

/**
 * Outline and section fetch (amendment 4.5). A section request names a
 * heading by the provider's own identity and the version it was listed at.
 */
export type ProviderViewRequest =
  | { readonly kind: 'full' }
  | { readonly kind: 'outline' }
  | {
      readonly kind: 'section';
      /** A provider heading identity, or `intro` for the preamble. */
      readonly headingRef: string;
      readonly expectedProviderVersion: string;
    };

export interface ProviderViewFetchRequest extends ProviderFetchRequest {
  readonly view: ProviderViewRequest;
}

/**
 * `record` carries the record's metadata for the gateway's authorization;
 * its `content` is empty for an outline or a stale result and holds only the
 * section for a section. `childRecords` are pages under this one, in the
 * caller's granted roots, returned as references only (never their content).
 */
export type ProviderViewResult =
  | {
      readonly kind: 'full';
      readonly record: BrainRecord;
      readonly childRecords: readonly BrainRecordSummary[];
      /**
       * The raw body `fetch()` returns and writes compare against, when the
       * presented `record.content` differs from it (database row fields, the
       * empty-body marker). A full read's version token names this body, so
       * an edit after a fresh full fetch verifies (Tester dev QA, 2026-12-14).
       */
      readonly writeBody?: string;
    }
  | {
      readonly kind: 'outline';
      readonly record: BrainRecord;
      readonly entries: readonly OutlineEntry[];
      readonly childRecords: readonly BrainRecordSummary[];
    }
  | {
      readonly kind: 'section';
      readonly record: BrainRecord;
      readonly entry: OutlineEntry;
      readonly childRecords: readonly BrainRecordSummary[];
    }
  /** The record changed after the section reference was issued. */
  | { readonly kind: 'stale'; readonly record: BrainRecord };

/**
 * A provider that can read an outline and one section natively, with fewer
 * provider calls than a full read. Providers without it get views computed
 * by the gateway from the full markdown body.
 */
export interface ViewableKnowledgeProvider {
  fetchView(
    request: ProviderViewFetchRequest,
    signal: AbortSignal,
  ): Promise<ProviderViewResult>;
}

interface RoutedMutation {
  readonly operationId: OperationId;
  readonly access: ProviderAccessScope;
}

export interface RoutedCreate extends RoutedMutation {
  readonly title: string;
  readonly content: string;
  readonly contentType: string;
  readonly canonicalLocation: CanonicalLocation;
  readonly policy: RecordPolicyMetadata;
  /**
   * A page inside `canonicalLocation`'s root to create the record under
   * (amendment 4.4). The provider walks its ancestry again just before the
   * write and refuses one that is no longer under that root.
   */
  readonly parentRecordId?: ProviderRecordId;
  /**
   * An original file to store as is (owner, 2026-12-13), in place of a text
   * body: `content` is then the file's short note. Drive only.
   */
  readonly file?: FiledFile;
  /**
   * Folder names, outermost first, below the root's own folder. The provider
   * resolves each to exactly one existing folder and refuses one that is no
   * longer inside that root. Drive files only; folders are never created.
   */
  readonly folderPath?: readonly string[];
}

/**
 * Where an existing record sits, by a fresh ancestry walk over every
 * configured root (security review SR-12). The gateway, never the provider,
 * decides from `rootRef` whether the caller may place a new record there.
 */
export type PlacementResolution =
  /** A page in a page tree, or a page root itself: new records go under it. */
  | {
      readonly kind: 'page';
      readonly providerRecordId: ProviderRecordId;
      readonly rootRef: string;
    }
  /** A row of a registered database: new records go into that database. */
  | {
      readonly kind: 'database_row';
      readonly providerRecordId: ProviderRecordId;
      readonly rootRef: string;
    }
  | { readonly kind: 'unregistered_database_row' }
  /** Not a page or a row a record can be placed by (for example under a row). */
  | { readonly kind: 'unsupported_parent' }
  | { readonly kind: 'outside_roots' }
  | { readonly kind: 'not_found' };

/** A provider that can place new records inside its page trees. */
export interface PlacingKnowledgeProvider {
  resolvePlacement(
    providerRecordId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<PlacementResolution>;
}

/**
 * What the client read before this write (Brain adoption amendment 4.3,
 * security review SR-2 and SR-5). The gateway opens the client's version
 * token, checks its principal, record, version and body hash against its
 * own fresh read, and passes this on. `fullRead`: the token came from a
 * full, untruncated fetch, the only kind that may authorize a replacement.
 * `contentHash`, when given, is the SHA-256 (hex) of the provider's own
 * body the provider must still find. Without integrity, only records with
 * legacy property markers can be written; any other is `version_required`.
 */
export interface TargetIntegrity {
  readonly fullRead: boolean;
  readonly contentHash?: string;
}

interface RoutedTargetMutation extends RoutedMutation {
  readonly providerRecordId: ProviderRecordId;
  readonly expectedProviderVersion?: string;
  readonly integrity?: TargetIntegrity;
}

export interface RoutedUpdate extends RoutedTargetMutation {
  readonly mutation: UpdateMutation;
}

export interface RoutedAppend extends RoutedTargetMutation {
  readonly content: string;
}

/** v1 provider deletion is recoverable trash/archive, never permanent deletion. */
export type RoutedTrash = RoutedTargetMutation;

/** A target write to plan before it runs (security review SR-6). */
export type PlannedTargetWrite =
  | { readonly operation: 'update'; readonly request: RoutedUpdate }
  | { readonly operation: 'append'; readonly request: RoutedAppend }
  | { readonly operation: 'trash'; readonly request: RoutedTrash };

/**
 * The write-ahead anchor of a write whose record carries no operation
 * marker: the exact reconciliation key the write would report if its answer
 * were lost (the body hash before it and the one it intends). The gateway
 * stores it with the operation before any provider write.
 */
export interface WriteIntent {
  readonly reconciliationKey: string;
}

export type ProviderMutationResult =
  | {
      readonly outcome: 'completed';
      readonly record: ProviderMutationReference;
    }
  | {
      readonly outcome: 'unknown';
      readonly reconciliationKey?: string;
    };

export interface ReconciliationRequest {
  readonly operationId: OperationId;
  readonly operation: 'create' | 'update' | 'append' | 'trash';
  readonly access: ProviderAccessScope;
  readonly providerRecordId?: ProviderRecordId;
  readonly reconciliationKey?: string;
}

export type ReconciliationResult =
  | {
      readonly outcome: 'completed';
      readonly record: ProviderMutationReference;
    }
  | { readonly outcome: 'not_found' }
  | { readonly outcome: 'inconclusive' };

export interface SearchableKnowledgeProvider {
  readonly provider: KnowledgeProviderName;
  /**
   * `unavailable` marks a provider that cannot serve at all (for example
   * GitHub before its Registry is bound): search reports it unavailable
   * without calling it, rather than complete for lack of surfaces.
   */
  readonly availability?: 'unavailable';
  search(
    request: ProviderSearchRequest,
    signal: AbortSignal,
  ): Promise<ProviderSearchResponse>;
}

export interface FetchableKnowledgeProvider extends SearchableKnowledgeProvider {
  fetch(
    request: ProviderFetchRequest,
    signal: AbortSignal,
  ): Promise<BrainRecord>;
}

export interface MutableKnowledgeProvider extends FetchableKnowledgeProvider {
  readonly provider: Exclude<KnowledgeProviderName, 'github'>;
  create(
    request: RoutedCreate,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult>;
  update(
    request: RoutedUpdate,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult>;
  append(
    request: RoutedAppend,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult>;
  trash(
    request: RoutedTrash,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult>;
  reconcile(
    request: ReconciliationRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationResult>;
  /**
   * Runs the write's own checks without writing and returns its write-ahead
   * intent, or undefined when the record carries its own marker (SR-6).
   * Optional: a provider without it writes only marker-carrying records.
   */
  planTargetWrite?(
    plan: PlannedTargetWrite,
    signal: AbortSignal,
  ): Promise<WriteIntent | undefined>;
  /**
   * The write-ahead intent of a create that leaves no operation marker (a
   * page under a page-tree page, amendment 4.3 and 4.4), or undefined for a
   * marker-carrying database row (SR-6). Pure: it never writes.
   */
  planCreate?(
    request: RoutedCreate,
    signal: AbortSignal,
  ): Promise<WriteIntent | undefined>;
}

/**
 * Provider reconciliation (docs/engineering/2026-11-10-reconciliation-design.md).
 * `consistent`: gateway markers present and the body hashes to them;
 * `unmanaged`: no gateway markers; `drifted`: markers present, body changed.
 */
export type ReconciliationIntegrity = 'consistent' | 'unmanaged' | 'drifted';

export interface ReconciliationCandidate {
  readonly providerRecordId: ProviderRecordId;
  readonly rootRef: string;
  /** The provider version the classification was made against. */
  readonly providerVersion: string;
  readonly editedAt: Date;
  readonly integrity: ReconciliationIntegrity;
  /** SHA-256 of the current body, when it was read. Never the body. */
  readonly contentHash?: string;
  /** The gateway operation named by the record's marker, when it names one. */
  readonly markerOperationId?: OperationId;
}

export interface ReconciliationScanRequest {
  readonly rootRef: string;
  /** Only records edited at or after this time; a full scan when absent. */
  readonly editedSince?: Date;
  readonly maxRecords: number;
}

export interface ReconciliationScanPage {
  readonly candidates: readonly ReconciliationCandidate[];
  /** False when the root holds more than `maxRecords` matches or a read failed. */
  readonly complete: boolean;
}

export interface AdoptionRequest {
  readonly findingId: string;
  readonly providerRecordId: ProviderRecordId;
  /** Nothing is written unless the record is still at this version. */
  readonly expectedProviderVersion: string;
  /** Nothing is written unless the body still hashes to this, when given. */
  readonly expectedContentHash?: string;
}

export type AdoptionResult =
  | {
      readonly outcome: 'adopted';
      readonly providerVersion: string;
      readonly contentHash: string;
    }
  /** The record changed after it was observed; nothing was written. */
  | { readonly outcome: 'changed' }
  | { readonly outcome: 'not_found' }
  /** The record cannot carry gateway markers (for example a non-text file). */
  | { readonly outcome: 'not_adoptable' };

/**
 * A writable provider that can list its records for reconciliation and adopt
 * one by re-baselining its integrity markers to its current body. Adoption
 * never writes content.
 */
export interface ReconcilingKnowledgeProvider {
  readonly provider: Exclude<KnowledgeProviderName, 'github'>;
  /** The governed roots that accept writes, and so can be reconciled. */
  reconciliationRoots(): readonly string[];
  scanForReconciliation(
    request: ReconciliationScanRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationScanPage>;
  adoptRecord(
    request: AdoptionRequest,
    signal: AbortSignal,
  ): Promise<AdoptionResult>;
  /**
   * The current state of one fingerprinted record, for the reconciliation
   * scan (amendment section 4.3). The body is read only when the version
   * differs from `knownProviderVersion`; it is hashed, never returned.
   * Optional: a provider without it has only legacy-marker records.
   */
  observeRecord?(
    request: RecordObservationRequest,
    signal: AbortSignal,
  ): Promise<RecordObservationResult>;
  /** What the owner reads about a finding's record before deciding. */
  describeForReconciliation(
    providerRecordId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<ReconciliationRecordDescription>;
}

export interface RecordObservationRequest {
  readonly providerRecordId: ProviderRecordId;
  readonly knownProviderVersion: string;
}

export type RecordObservationResult =
  | {
      readonly state: 'present';
      readonly rootRef: string;
      readonly providerVersion: string;
      /** Absent when the version matched and the body was not read. */
      readonly contentHash?: string;
      /** The record carries legacy property markers; the root scan covers it. */
      readonly legacyMarkers: boolean;
    }
  /** Gone, in the trash, or no longer in a governed root. */
  | { readonly state: 'missing' };

/** The kind of the gateway write a record's marker names, when it has one. */
export type GatewayMarkerKind =
  'create' | 'update' | 'append' | 'trash' | 'adopt' | 'other';

/**
 * What the owner reads about a finding's record before deciding (finding
 * readout, owner request 2026-11-18): who made and last edited it, when,
 * where it lives and a provider link. Metadata only: never the body, which
 * `fetch_record` returns under the normal read policy.
 */
export type ReconciliationRecordDescription =
  | {
      readonly state: 'present';
      /** The provider's own candidate ID; the gateway's alias always wins. */
      readonly brainRecordId: BrainRecordId;
      readonly title: string;
      /** An https link into Notion or Google Drive, when the provider gave one. */
      readonly link?: string;
      readonly canonicalLocation: CanonicalLocation;
      readonly createdAt: Date;
      /** The provider's display name for the creator, never an address. */
      readonly createdBy?: string;
      readonly lastEditedAt: Date;
      readonly lastEditedBy?: string;
      readonly gatewayMarker?: {
        readonly kind: GatewayMarkerKind;
        readonly operationId?: OperationId;
      };
    }
  /** Gone, in the trash, or no longer in a governed root. */
  | { readonly state: 'missing' };

/**
 * What a writable provider says about a target before the gateway asks the
 * owner for a browser confirmation (fix round item 2, 2026-11-10), so a
 * confirmation is never issued for a write that cannot happen.
 */
export type RecordInspection =
  | {
      readonly integrity: 'consistent' | 'unmanaged' | 'drifted';
      readonly providerVersion: string;
      readonly contentHash?: string;
    }
  /**
   * No gateway markers, but writable by adopt-on-write (a page in a page
   * tree): SIM-G compares the body hash with its stored fingerprint, or needs
   * the client's version to adopt it.
   */
  | {
      readonly integrity: 'adoptable';
      readonly providerVersion: string;
      readonly contentHash: string;
    }
  /** The record can never carry the gateway's markers (e.g. a non-text file). */
  | { readonly integrity: 'not_writable' }
  | { readonly integrity: 'not_found' };

export interface WritabilityInspector {
  /** Whether a routed create into this container can be written at all. */
  acceptsCreate(containerRef: string): boolean;
  inspectRecord(
    providerRecordId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<RecordInspection>;
}

/**
 * Why a provider call failed upstream, from a closed list a provider may put
 * in a `provider_unavailable` error's `details.upstream`.
 */
export const providerUpstreamFailures = [
  'rate_limited',
  'timeout',
  'server_error',
  'refused',
  'unauthorized',
  'network',
  'unexpected_response',
] as const;

export type ProviderUpstreamFailure = (typeof providerUpstreamFailures)[number];
