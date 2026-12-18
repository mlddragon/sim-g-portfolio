import type { FiledFile } from './filed-files.js';
import type {
  ApprovalRequestId,
  BrainRecordId,
  ElevationChallengeId,
  OperationId,
  PrincipalId,
  ProviderRecordId,
  RequestId,
} from './identifiers.js';
import type {
  FetchView,
  OutlineChildRecord,
  OutlineHeading,
  VersionToken,
} from './record-views.js';
import type {
  BrainRecord,
  BrainRecordSummary,
  BrainScope,
  CanonicalLocation,
  KnowledgeProviderName,
  SearchCompleteness,
  Sensitivity,
} from './records.js';

export const brainOperationNames = [
  'search_brain',
  'fetch_record',
  'persist_knowledge',
  'update_record',
  'append_to_record',
  'delete_record',
  'list_approvals',
  'resolve_approval',
] as const;

export type BrainOperationName = (typeof brainOperationNames)[number];
export type MutationOperationName =
  'persist_knowledge' | 'update_record' | 'append_to_record' | 'delete_record';

export interface CanonicalHint {
  readonly provider?: KnowledgeProviderName;
  readonly containerRef?: string;
}

export interface SemanticMetadata {
  readonly subject?: string;
  readonly domain?: string;
  readonly recordType?: string;
  readonly durability?: string;
  readonly sensitivity?: Sensitivity;
  readonly provenance?: string;
  readonly projectReference?: string;
  /** Advisory only. The deterministic router remains authoritative. */
  readonly canonicalHint?: CanonicalHint;
}

export type UpdateMutation =
  | {
      readonly mode: 'patch';
      readonly patch: Readonly<Record<string, unknown>>;
    }
  | {
      readonly mode: 'replace';
      readonly replacement: {
        readonly title?: string;
        readonly content: string;
      };
    };

export type OperationState =
  | 'RECEIVED'
  | 'AUTHORIZATION_REQUIRED'
  | 'APPROVAL_PENDING'
  | 'ELEVATION_PENDING'
  | 'EXECUTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'OUTCOME_UNKNOWN'
  | 'CANCELLED'
  | 'SUPERSEDED';

export type AuthorizationDecisionKind =
  'ALLOW' | 'DENY' | 'APPROVAL_REQUIRED' | 'ELEVATION_REQUIRED';

export interface AuthorizationDecision {
  readonly kind: AuthorizationDecisionKind;
  readonly reasonCode: string;
  readonly policyVersion: string;
}

export interface OperationIdentity {
  readonly operationId: OperationId;
  readonly requestId: RequestId;
  readonly principalId: PrincipalId;
  readonly clientId?: string;
}

export interface SearchBrainRequest {
  readonly query: string;
  readonly limit: number;
}

export interface SearchBrainResponse {
  readonly requestId: RequestId;
  readonly results: readonly BrainRecordSummary[];
  readonly completeness: SearchCompleteness;
}

/**
 * Outline and section fetch (amendment 4.5). `sectionId` and `cursor` are
 * opaque references the gateway issued; the full view is the default.
 */
export type FetchRecordView =
  | { readonly kind: 'full' }
  | { readonly kind: 'outline' }
  | { readonly kind: 'section'; readonly sectionId: string }
  | { readonly kind: 'continue'; readonly cursor: string };

export interface FetchRecordRequest {
  readonly brainRecordId: BrainRecordId;
  readonly view?: FetchRecordView;
}

export interface FetchRecordResponse {
  /** Metadata always; `content` is empty for an outline, the section for a section. */
  readonly record: BrainRecord;
  readonly view: FetchView;
  /** The version the view was read at, when the provider reports one. */
  readonly version?: VersionToken;
  /** True when the view was cut at its size cap; `continuation` resumes it. */
  readonly truncated: boolean;
  readonly continuation?: string;
  readonly outline?: { readonly headings: readonly OutlineHeading[] };
  readonly section?: OutlineHeading;
  /** Pages under this one, as their own records; never their content. */
  readonly childRecords?: readonly OutlineChildRecord[];
}

/**
 * How a new record's location was chosen (amendment 2026-11-21, 4.4): the
 * client's placement hint, an area's subject route, or its landing location.
 */
export type PlacementSource = 'hint' | 'subject' | 'landing';

/**
 * An existing record the client found by search, to place a new one under
 * (amendment 3.6). Only the alias is accepted, never a provider or raw ID;
 * the gateway resolves it again by a fresh ancestry walk (SR-12).
 */
export interface PlacementHint {
  readonly brainRecordId: BrainRecordId;
}

export interface PersistKnowledgeRequest extends OperationIdentity {
  readonly title: string;
  readonly content: string;
  readonly semanticMetadata: SemanticMetadata;
  readonly placement?: PlacementHint;
  /**
   * An original file to store as is in Drive (owner, 2026-12-13); `content`
   * is then its short note and may be empty. Its bytes and type are checked
   * again by the gateway; only its SHA-256 enters the request fingerprint.
   */
  readonly file?: FiledFile;
  /**
   * Existing folder names below the area's Drive folder, outermost first.
   * Only with `file`.
   */
  readonly folderPath?: readonly string[];
  /** Second call of the elevation flow; never part of the request fingerprint. */
  readonly elevation?: ElevationConfirmation;
}

export interface UpdateRecordRequest extends OperationIdentity {
  readonly brainRecordId: BrainRecordId;
  readonly mutation: UpdateMutation;
  /**
   * The version token `fetch_record` returned (amendment 4.3, security
   * review SR-5): a server-minted MAC over what this principal read.
   * Required to write a page-tree page; a record that changed since fails
   * with `stale_version`. Not part of the request fingerprint.
   */
  readonly expectedVersion?: string;
  /** Second call of the elevation flow; never part of the request fingerprint. */
  readonly elevation?: ElevationConfirmation;
}

export interface AppendRecordRequest extends OperationIdentity {
  readonly brainRecordId: BrainRecordId;
  readonly content: string;
  /**
   * The version token `fetch_record` returned (amendment 4.3, security
   * review SR-5): a server-minted MAC over what this principal read.
   * Required to write a page-tree page; a record that changed since fails
   * with `stale_version`. Not part of the request fingerprint.
   */
  readonly expectedVersion?: string;
  /** Second call of the elevation flow; never part of the request fingerprint. */
  readonly elevation?: ElevationConfirmation;
}

/**
 * The second call of the elevation flow: the one-time token over HTTP, or,
 * through MCP, the challenge ID alone once its own principal confirmed it in
 * a browser (14b design, section 4). Only the MCP transport sets
 * `browserConfirmed`; the HTTP schema cannot.
 */
export type ElevationConfirmation =
  | {
      readonly challengeId: ElevationChallengeId;
      readonly confirmationToken: string;
      readonly browserConfirmed?: never;
    }
  | {
      readonly challengeId: ElevationChallengeId;
      readonly browserConfirmed: true;
      readonly confirmationToken?: never;
    };

/** One-time, five-minute challenge returned only to the elevating principal. */
export interface ElevationChallengeGrant {
  readonly challengeId: ElevationChallengeId;
  readonly confirmationToken: string;
  readonly expiresAt: Date;
}

export interface DeleteRecordRequest extends OperationIdentity {
  readonly brainRecordId: BrainRecordId;
  readonly explicitIntent: true;
  /**
   * The version token `fetch_record` returned (amendment 4.3, security
   * review SR-5): a server-minted MAC over what this principal read.
   * Required to write a page-tree page; a record that changed since fails
   * with `stale_version`. Not part of the request fingerprint.
   */
  readonly expectedVersion?: string;
  readonly elevation?: ElevationConfirmation;
}

export interface ProviderMutationReference {
  readonly provider: KnowledgeProviderName;
  readonly providerRecordId: ProviderRecordId;
  readonly providerVersion?: string;
  readonly canonicalLocation: CanonicalLocation;
  readonly integrityHash?: string;
  /**
   * `fingerprint`: SIM-G's stored fingerprint is the record's only integrity
   * record (a page-tree page, Brain adoption amendment 4.3). Absent: the
   * record also carries the gateway's legacy property markers (a gateway
   * database page or a Drive file).
   */
  readonly integrityBasis?: 'fingerprint';
}

export type ClientOperationState =
  | 'completed'
  | 'failed'
  | 'approval_required'
  | 'elevation_required'
  | 'outcome_unknown';

export interface MutationResponse {
  readonly operationId: OperationId;
  readonly state: ClientOperationState;
  /** A failed operation's fixed reason code (never provider text). */
  readonly reason?: string;
  /**
   * Set when the failure was a record the gateway cannot verify: whether the
   * owner was told (reconciliation design 2026-11-10).
   */
  readonly ownerNotified?: boolean;
  /**
   * Stable gateway alias of the record a completed write created or changed;
   * clients never parse provider IDs.
   */
  readonly brainRecordId?: BrainRecordId;
  /**
   * Who can read the destination of a completed write (security review
   * SR-17): its Brain scope.
   */
  readonly audience?: BrainScope;
  /** How a created record's location was chosen, when it was placed. */
  readonly placement?: PlacementSource;
  readonly record?: ProviderMutationReference;
  readonly elevation?: ElevationChallengeGrant;
  /** A queued parent request's ID, for its creator to check or cancel it. */
  readonly approvalRequestId?: ApprovalRequestId;
}

export interface TargetAuthorizationFacts {
  readonly scope: BrainScope;
  readonly creatorPrincipalId?: PrincipalId;
  readonly createdAt: Date;
  readonly protectedClass:
    'none' | 'protected' | 'legal_hold' | 'governance' | 'security';
  readonly providerVersion?: string;
}
