import { DomainError } from '../errors.js';
import type {
  MutationOperationName,
  PlacementSource,
  SemanticMetadata,
} from '../operations.js';
import type { ExecutablePolicy } from '../policy/policy-loader.js';
import {
  areaRecordPolicy,
  isPersonalRootRef,
} from '../policy/container-policy.js';
import type {
  CanonicalLocation,
  KnowledgeProviderName,
  Sensitivity,
} from '../records.js';

/** `/<key>`: an additional root of an area (see configuredRootRef). */
const keyedRootPattern = /^\/[a-z0-9][a-z0-9-]{0,62}$/u;

export type WritableKnowledgeProviderName = Exclude<
  KnowledgeProviderName,
  'github'
>;

/**
 * How a new record's location was chosen (amendment 2026-11-21, section 4.4):
 * a client placement hint, an area's subject route, or its landing location
 * for the record type. Absent for the policy's routed container.
 */
export type { PlacementSource };

/** A configured landing location: a Notion page, or a writable registered database. */
export type PlacementTarget =
  | { readonly kind: 'page'; readonly pageId: string }
  | { readonly kind: 'data_source'; readonly rootRef: string };

export interface SubjectRoute {
  /** Subjects, compared after `normalizeSubject`. */
  readonly match: readonly string[];
  /** Notion record types it applies to; every one when absent. */
  readonly recordTypes?: readonly string[];
  readonly target: PlacementTarget;
}

export interface AreaPlacement {
  /** `family_shared`, `parent_and_stewardship`, `business` or `personal:<key>`. */
  readonly area: string;
  readonly landings: Readonly<Partial<Record<string, PlacementTarget>>>;
  readonly subjects: readonly SubjectRoute[];
}

/** Server configuration only (the on-VM file); never client input. */
export interface PlacementTable {
  readonly areas: readonly AreaPlacement[];
}

/** A resolved placement: the area and, for a page, the page created under. */
export interface RoutePlacement {
  readonly source: PlacementSource;
  readonly area: string;
  readonly parentRecordId?: string;
}

/**
 * A location the gateway must still resolve by a fresh ancestry walk before
 * the write: a landing or subject page, or the client's hint. Until then the
 * route's `containerKey` is only the routed default and must not be used.
 */
export interface PendingPlacement {
  readonly source: PlacementSource;
  /** The area the location was configured in; absent for a hint. */
  readonly area?: string;
  /** The configured page; absent for a hint. */
  readonly pageId?: string;
}

export interface CanonicalRoute {
  readonly provider: WritableKnowledgeProviderName;
  readonly containerKey: string;
  readonly operation: MutationOperationName;
  readonly policyVersion: string;
  readonly routingReason: string;
  readonly placement?: RoutePlacement;
  readonly pending?: PendingPlacement;
}

export interface NewKnowledgeRouteRequest {
  readonly operation: 'persist_knowledge';
  readonly semanticMetadata: SemanticMetadata;
  /** The caller's principal key: `restricted` means their own personal area. */
  readonly principalKey?: string;
  /** True when the request carries a placement hint to resolve server-side. */
  readonly placementHint?: boolean;
}

/** How an area compares with a stated sensitivity (security review SR-12). */
export type PlacementFit = 'match' | 'wider' | 'narrower';

// Widest audience first. An unregistered area is never narrower than anything.
const sensitivityRank: Readonly<Record<Sensitivity, number>> = {
  family_shared: 0,
  parent_and_stewardship: 1,
  restricted: 2,
  protected: 3,
};

/** Case, spacing, hyphens and underscores do not distinguish subjects. */
export function normalizeSubject(subject: string): string {
  return subject
    .trim()
    .toLowerCase()
    .replace(/[\s_-]+/gu, ' ');
}

export interface ExistingKnowledgeRouteRequest {
  readonly operation: Exclude<MutationOperationName, 'persist_knowledge'>;
  readonly canonicalLocation: CanonicalLocation;
}

const routingQuestion =
  'Confirm whether this is durable structured knowledge or a canonical source file.';

function githubReadOnly(): never {
  throw new DomainError('provider_capability_unsupported', false, {
    provider: 'github',
    reason: 'github_read_only',
  });
}

export class CanonicalRouter {
  private readonly placements: ReadonlyMap<string, AreaPlacement>;

  constructor(
    private readonly policy: ExecutablePolicy,
    placement: PlacementTable = { areas: [] },
  ) {
    this.placements = new Map(
      placement.areas.map((entry) => [entry.area, entry]),
    );
  }

  /** Whether an area's audience matches a stated sensitivity. */
  placementFit(area: string, sensitivity: Sensitivity): PlacementFit {
    const areaSensitivity = areaRecordPolicy(this.policy, area)?.sensitivity;
    if (areaSensitivity === undefined) return 'wider';
    const difference =
      sensitivityRank[areaSensitivity] - sensitivityRank[sensitivity];
    return difference === 0 ? 'match' : difference < 0 ? 'wider' : 'narrower';
  }

  route(request: NewKnowledgeRouteRequest): CanonicalRoute {
    const metadata = request.semanticMetadata;
    const missing: string[] = [];
    const recordType = metadata.recordType;
    const durability = metadata.durability;
    const sensitivity = metadata.sensitivity;
    if (recordType === undefined) missing.push('record_type');
    if (durability === undefined) missing.push('durability');
    if (sensitivity === undefined) missing.push('sensitivity');
    if (missing.length > 0) {
      throw new DomainError('insufficient_metadata', true, { missing });
    }

    // The exhaustive missing-field check above is the public error contract.
    if (
      recordType === undefined ||
      durability === undefined ||
      sensitivity === undefined
    ) {
      throw new DomainError('internal_error', false, {
        reason: 'routing_metadata_narrowing_failed',
      });
    }

    if (metadata.canonicalHint?.provider === 'github') {
      githubReadOnly();
    }

    const provider = this.providerForRecordType(recordType);
    if (
      metadata.canonicalHint?.provider !== undefined &&
      metadata.canonicalHint.provider !== provider
    ) {
      throw new DomainError('routing_ambiguous', true, {
        candidates: [provider, metadata.canonicalHint.provider],
        required_decision: routingQuestion,
      });
    }

    const routedContainer =
      this.policy.routing.containers[provider][sensitivity];
    const base = {
      provider,
      containerKey: routedContainer,
      operation: request.operation,
      policyVersion: this.policy.version,
      routingReason: `record_type_${recordType}`,
    } as const;
    const placed = this.placedLocation(request, provider, recordType);
    if (placed !== undefined) {
      // A raw container is never client authority over a placed location.
      if (metadata.canonicalHint?.containerRef !== undefined) {
        throw new DomainError('routing_ambiguous', true, {
          candidates: [provider],
          reason: 'canonical_container_hint_conflict',
          required_decision: 'Remove the unregistered container hint.',
        });
      }
      return { ...base, ...placed };
    }

    if (
      metadata.canonicalHint?.containerRef !== undefined &&
      metadata.canonicalHint.containerRef !== routedContainer
    ) {
      throw new DomainError('routing_ambiguous', true, {
        candidates: [provider],
        reason: 'canonical_container_hint_conflict',
        required_decision: 'Remove the unregistered container hint.',
      });
    }
    // A personal area that adopted placement but has no location for this
    // record type has no routed container either: the client must say where.
    if (
      provider === 'notion' &&
      sensitivity === 'restricted' &&
      request.placementHint !== true &&
      request.principalKey !== undefined &&
      this.placements.has(`personal:${request.principalKey}`)
    ) {
      throw new DomainError('routing_ambiguous', true, {
        candidates: [provider],
        reason: 'placement_location_required',
        required_decision:
          'Name an existing record to place this under (placement.brainRecordId).',
      });
    }
    return base;
  }

  /**
   * The placed location of a new record, if any: the client's hint first
   * (resolved later, server-side), then the area's subject route, then its
   * landing for the record type. Only Notion records are placed.
   */
  private placedLocation(
    request: NewKnowledgeRouteRequest,
    provider: WritableKnowledgeProviderName,
    recordType: string,
  ):
    | Partial<Pick<CanonicalRoute, 'containerKey' | 'placement' | 'pending'>>
    | undefined {
    if (request.placementHint === true) {
      if (provider !== 'notion') {
        throw new DomainError('provider_capability_unsupported', false, {
          provider,
          reason: 'placement_provider_unsupported',
        });
      }
      return { pending: { source: 'hint' } };
    }
    if (provider !== 'notion') return undefined;
    const sensitivity = request.semanticMetadata.sensitivity;
    const area =
      sensitivity === 'restricted'
        ? request.principalKey !== undefined &&
          this.policy.personalAreaOwners.includes(request.principalKey)
          ? `personal:${request.principalKey}`
          : undefined
        : sensitivity === 'family_shared' ||
            sensitivity === 'parent_and_stewardship'
          ? sensitivity
          : undefined;
    const entry = area === undefined ? undefined : this.placements.get(area);
    if (area === undefined || entry === undefined) return undefined;
    const subject =
      request.semanticMetadata.subject === undefined
        ? undefined
        : normalizeSubject(request.semanticMetadata.subject);
    const subjectRoute =
      subject === undefined
        ? undefined
        : entry.subjects.find(
            (route) =>
              route.match.some(
                (value) => normalizeSubject(value) === subject,
              ) &&
              (route.recordTypes === undefined ||
                route.recordTypes.includes(recordType)),
          );
    const source: PlacementSource =
      subjectRoute === undefined ? 'landing' : 'subject';
    const target = subjectRoute?.target ?? entry.landings[recordType];
    if (target === undefined) return undefined;
    return target.kind === 'page'
      ? { pending: { source, area, pageId: target.pageId } }
      : { containerKey: target.rootRef, placement: { source, area } };
  }

  routeExisting(request: ExistingKnowledgeRouteRequest): CanonicalRoute {
    const provider = request.canonicalLocation.provider;
    if (provider === 'github') {
      githubReadOnly();
    }
    const governedContainers = Object.values(
      this.policy.routing.containers[provider],
    );
    const containerRef = request.canonicalLocation.containerRef;
    // Owner decision SR-11 (a), 2026-11-22: the owner deletes records in their
    // own section; authorization checks the owner.
    const personalDelete =
      request.operation === 'delete_record' &&
      isPersonalRootRef(containerRef, provider);
    if (
      !personalDelete &&
      !governedContainers.includes(containerRef) &&
      !this.editableAdoptedRoot(provider, containerRef, request.operation)
    ) {
      throw new DomainError('provider_capability_unsupported', false, {
        provider,
        reason: 'canonical_container_not_governed',
      });
    }
    return {
      provider,
      containerKey: request.canonicalLocation.containerRef,
      operation: request.operation,
      policyVersion: this.policy.version,
      routingReason: 'authoritative_existing_record_location',
    };
  }

  /**
   * Owner decision 2026-12-13: changes to existing Notion pages in the
   * adopted Brain tree, beyond the launch databases. Appends and updates open
   * in the keyed roots of the routed areas (Family Shared, Parent &
   * Stewardship, Protected), in Business, and in personal sections. Who may
   * change what stays with authorization: Business is a parent scope, a
   * personal section is its owner's alone, Protected needs elevation and
   * legal hold is immutable. Governance, the People container and Drive files
   * stay closed; deletes keep their own rules.
   */
  private editableAdoptedRoot(
    provider: WritableKnowledgeProviderName,
    containerRef: string,
    operation: MutationOperationName,
  ): boolean {
    if (provider !== 'notion') return false;
    if (operation !== 'update_record' && operation !== 'append_to_record') {
      return false;
    }
    if (isPersonalRootRef(containerRef, 'notion')) return true;
    const containers = this.policy.routing.containers.notion;
    const editable = [
      containers.family_shared,
      containers.parent_and_stewardship,
      containers.protected,
    ];
    if (
      editable.some(
        (key) =>
          containerRef.startsWith(`${key}/`) &&
          keyedRootPattern.test(containerRef.slice(key.length)),
      )
    ) {
      return true;
    }
    return /^notion\.business(?:\/[a-z0-9][a-z0-9-]{0,62})?$/u.test(
      containerRef,
    );
  }

  private providerForRecordType(
    recordType: string,
  ): WritableKnowledgeProviderName {
    if (
      (this.policy.routing.notionRecordTypes as readonly string[]).includes(
        recordType,
      )
    ) {
      return 'notion';
    }
    if (
      (this.policy.routing.driveRecordTypes as readonly string[]).includes(
        recordType,
      )
    ) {
      return 'drive';
    }
    throw new DomainError('routing_ambiguous', true, {
      candidates: ['notion', 'drive'],
      reason: 'unsupported_record_type',
      required_decision: routingQuestion,
      // Tester's dev QA, 2026-12-15: "receipt" was refused with no hint of
      // what would be accepted.
      supported_record_types: [
        ...this.policy.routing.notionRecordTypes,
        ...this.policy.routing.driveRecordTypes,
      ],
    });
  }
}
