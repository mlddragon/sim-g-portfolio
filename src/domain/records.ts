import type {
  BrainRecordId,
  PrincipalId,
  ProviderRecordId,
} from './identifiers.js';

export const knowledgeProviderNames = ['notion', 'drive', 'github'] as const;
export type KnowledgeProviderName = (typeof knowledgeProviderNames)[number];

/**
 * Providers whose search returns only records that hold every query word in
 * their name, description or text (Drive's full-text search): each of their
 * results is a match, even when its title and excerpt do not show why.
 */
export const fullTextSearchProviders: ReadonlySet<KnowledgeProviderName> =
  new Set(['drive']);

export const brainScopes = [
  'family_shared',
  'parent_and_stewardship',
  'governance',
  'security',
  'legal',
  'business',
  'personal',
] as const;
export type BrainScope = (typeof brainScopes)[number];

export type Sensitivity =
  'family_shared' | 'parent_and_stewardship' | 'restricted' | 'protected';

export type ProtectedClass =
  'none' | 'protected' | 'legal_hold' | 'governance' | 'security';

export interface CanonicalLocation {
  readonly provider: KnowledgeProviderName;
  readonly containerRef: string;
  readonly displayPath?: string;
}

export interface RecordProvenance {
  readonly provider: KnowledgeProviderName;
  readonly providerRecordId: ProviderRecordId;
  readonly providerVersion?: string;
  readonly creatorPrincipalId?: PrincipalId;
  readonly createdAt: Date;
  readonly updatedAt: Date;
  readonly integrityHash?: string;
}

export interface RecordPolicyMetadata {
  readonly scope: BrainScope;
  readonly sensitivity: Sensitivity;
  readonly protectedClass: ProtectedClass;
}

export interface BrainRecordSummary {
  readonly brainRecordId: BrainRecordId;
  readonly title: string;
  readonly excerpt: string;
  readonly canonicalLocation: CanonicalLocation;
  readonly provenance: RecordProvenance;
  readonly policy: RecordPolicyMetadata;
  /**
   * The Brain area the record resolved to, such as `family_shared` or
   * `personal:<principal>` (amendment 2026-11-21, section 3.5). Set by the
   * read services from server configuration, never by a provider or client.
   */
  readonly area?: string;
  readonly relevanceScore?: number;
  /**
   * For a provider that holds files (Drive): the file's own type, such as
   * `application/pdf`, so a client can tell what it found before reading it.
   */
  readonly fileType?: string;
  /**
   * False when SIM-G cannot read the file's text (an unsupported type or a
   * file over the size cap): fetch_record then returns the record's details
   * without a body. Absent for providers whose records are always text.
   */
  readonly readable?: boolean;
  /**
   * Set only when the record was reached through the caller's active
   * safety review (amendment 2026-11-21, 4.6): the session's ID.
   */
  readonly safetyReviewId?: string;
}

/**
 * Why a fetched record carries no body: SIM-G cannot read this file type,
 * the file is over the size SIM-G reads, a PDF has no text layer (a scan),
 * or a PDF could not be read (password-protected, damaged, too slow).
 */
export const bodyUnavailableReasons = [
  'file_type_not_readable',
  'file_too_large',
  'no_text_layer',
  'pdf_not_readable',
] as const;
export type BodyUnavailableReason = (typeof bodyUnavailableReasons)[number];

/**
 * A record whose details are readable but whose body SIM-G cannot read. The
 * provider supplies the file's own link; the gateway, after authorization,
 * decides whether the caller sees it (never for a protected class).
 */
export interface BodyUnavailable {
  readonly reason: BodyUnavailableReason;
  readonly link?: string;
}

export interface BrainRecord extends BrainRecordSummary {
  readonly content: string;
  readonly contentType: string;
  /** Set only when `content` is empty because SIM-G cannot read the body. */
  readonly bodyUnavailable?: BodyUnavailable;
}

export type ProviderCompletenessState =
  'complete' | 'partial' | 'unavailable' | 'timed_out';

export interface ProviderCompleteness {
  readonly provider: KnowledgeProviderName;
  readonly state: ProviderCompletenessState;
  readonly errorCode?: 'provider_unavailable' | 'partial_results';
  /** False for a provider not connected at all (GitHub until D6): never transient. */
  readonly connected?: false;
}

export interface SearchCompleteness {
  readonly complete: boolean;
  readonly providers: readonly ProviderCompleteness[];
}
