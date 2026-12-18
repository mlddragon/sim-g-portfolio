import type { ConfirmedElevation } from '../../application/elevation-service.js';
import type { Clock } from '../../ports/clock.js';
import type { ExecutablePolicy } from '../policy/policy-loader.js';
import type { BrainRecordId, OperationId } from '../identifiers.js';
import type {
  AuthorizationDecision,
  BrainOperationName,
  TargetAuthorizationFacts,
} from '../operations.js';
import type { BrainPrincipal } from '../principal.js';
import type {
  BrainScope,
  KnowledgeProviderName,
  ProtectedClass,
} from '../records.js';
import type { DestructiveClassification } from './destructive-classifier.js';

const mutationOperations = new Set<BrainOperationName>([
  'persist_knowledge',
  'update_record',
  'append_to_record',
  'delete_record',
]);
const authoritativeTargetOperations = new Set<BrainOperationName>([
  'fetch_record',
  'update_record',
  'append_to_record',
  'delete_record',
]);

export interface RegisteredKnowledgeSurface {
  readonly provider: KnowledgeProviderName;
  readonly scope: BrainScope;
  readonly containerKey: string;
  /** From the executable policy's container policy; `none` when omitted. */
  readonly protectedClass?: ProtectedClass;
  /** The configured area, such as `family_shared` or `personal:<principal>`. */
  readonly area?: string;
  /** The owner of a `personal` surface, from configuration; never a client value. */
  readonly ownerPrincipalKey?: string;
}

export interface AuthorizationOperationContext {
  readonly operationId: OperationId;
  readonly requestFingerprint: string;
  readonly targetIds: readonly BrainRecordId[];
}

export interface AuthorizationRequest {
  readonly principal: BrainPrincipal;
  readonly operation: BrainOperationName;
  readonly scope?: BrainScope;
  readonly target?: TargetAuthorizationFacts;
  readonly destructive?: DestructiveClassification;
  readonly operationContext?: AuthorizationOperationContext;
  readonly confirmedElevation?: ConfirmedElevation;
  /**
   * The principal key owning the target's `personal` area, resolved from
   * server configuration (amendment 2026-11-21, section 4.6). Required for
   * the `personal` scope and refused for every other scope.
   */
  readonly areaOwner?: string;
  /**
   * A parent request (amendment 2026-11-21, 4.7): `create` queues one for the
   * caller with `persist_knowledge`; `creator` lets its creator see and cancel
   * their own with `list_approvals` and `resolve_approval`. Neither reaches
   * any Brain scope; the service enforces the creator match.
   */
  readonly parentRequest?: 'create' | 'creator';
  /**
   * The caller's active safety review (amendment 2026-11-21, 3.3 and 4.6;
   * security review SR-8), from server state bound to the caller's client
   * grant, never a client value. It lets a parent read the reviewed child's
   * personal section and nothing else, and it never permits a write.
   */
  readonly safetyReview?: SafetyReviewAccess;
}

/** What an active safety review reaches: one child, read-only. */
export interface SafetyReviewAccess {
  /** The reviewed child's principal key. */
  readonly childKey: string;
}

/** The surfaces an active review adds to search: in-scope roots only. */
export interface SafetyReviewSurfaces extends SafetyReviewAccess {
  /** The reviewed child's personal roots chosen for the review. */
  readonly rootRefs: readonly string[];
}

const safetyReviewReadOperations = new Set<BrainOperationName>([
  'search_brain',
  'fetch_record',
]);

function decision(
  kind: AuthorizationDecision['kind'],
  reasonCode: string,
  policyVersion: string,
): AuthorizationDecision {
  return { kind, reasonCode, policyVersion };
}

function sameTargets(
  first: readonly BrainRecordId[],
  second: readonly BrainRecordId[],
): boolean {
  const sortedFirst = [...first].sort();
  const sortedSecond = [...second].sort();
  return (
    sortedFirst.length === sortedSecond.length &&
    sortedFirst.every((value, index) => value === sortedSecond[index])
  );
}

export class AuthorizationEngine {
  constructor(
    private readonly policy: ExecutablePolicy,
    private readonly clock: Clock,
  ) {}

  private allowedScopes(principal: BrainPrincipal): readonly BrainScope[] {
    return this.policy.roleScopes[principal.role];
  }

  private hasExactElevation(request: AuthorizationRequest): boolean {
    const elevation = request.confirmedElevation;
    const context = request.operationContext;
    return (
      request.principal.role !== 'family_participant' &&
      elevation !== undefined &&
      context !== undefined &&
      elevation.principalId === request.principal.id &&
      elevation.operationId === context.operationId &&
      elevation.operation === request.operation &&
      elevation.requestFingerprint === context.requestFingerprint &&
      elevation.policyVersion === this.policy.version &&
      sameTargets(elevation.frozenTargetIds, context.targetIds)
    );
  }

  private elevationDecision(
    request: AuthorizationRequest,
  ): AuthorizationDecision {
    return this.hasExactElevation(request)
      ? decision('ALLOW', 'elevated_action_confirmed', this.policy.version)
      : decision(
          'ELEVATION_REQUIRED',
          'explicit_elevation_required',
          this.policy.version,
        );
  }

  /** Any active person may ask a parent, and see or cancel what they asked. */
  private parentRequestDecision(
    request: AuthorizationRequest,
  ): AuthorizationDecision {
    const { principal, operation, parentRequest } = request;
    const allowed =
      (parentRequest === 'create' &&
        operation === 'persist_knowledge' &&
        (
          this.policy.roleOperations[
            principal.role
          ] as readonly BrainOperationName[]
        ).includes(operation)) ||
      (parentRequest === 'creator' &&
        (operation === 'list_approvals' || operation === 'resolve_approval'));
    return allowed &&
      request.scope === undefined &&
      request.target === undefined &&
      request.areaOwner === undefined &&
      request.confirmedElevation === undefined
      ? decision(
          'ALLOW',
          parentRequest === 'create'
            ? 'parent_request_self'
            : 'parent_request_creator',
          this.policy.version,
        )
      : decision('DENY', 'parent_request_invalid', this.policy.version);
  }

  evaluate(request: AuthorizationRequest): AuthorizationDecision {
    const result = this.decide(request);
    // Owner decision SR-11 (a), 2026-11-22: no approval request, and so no
    // Family Inbox entry, ever references a personal record.
    if (request.scope === 'personal' && result.kind === 'APPROVAL_REQUIRED') {
      return decision('DENY', 'personal_area_no_approval', this.policy.version);
    }
    return result;
  }

  private decide(request: AuthorizationRequest): AuthorizationDecision {
    const { principal, operation } = request;
    if (principal.status !== 'active') {
      return decision('DENY', 'principal_disabled', this.policy.version);
    }

    if (request.parentRequest !== undefined) {
      return this.parentRequestDecision(request);
    }

    if (
      !(
        this.policy.roleOperations[
          principal.role
        ] as readonly BrainOperationName[]
      ).includes(operation)
    ) {
      return decision('DENY', 'role_operation_forbidden', this.policy.version);
    }

    if (operation === 'list_approvals' || operation === 'resolve_approval') {
      return decision(
        'ALLOW',
        'parent_approval_authority',
        this.policy.version,
      );
    }

    if (
      request.scope === undefined ||
      !this.allowedScopes(principal).includes(request.scope)
    ) {
      return decision('DENY', 'role_scope_forbidden', this.policy.version);
    }

    if (request.safetyReview !== undefined) {
      if (request.scope !== 'personal') {
        return decision(
          'DENY',
          'safety_review_scope_mismatch',
          this.policy.version,
        );
      }
      if (mutationOperations.has(operation)) {
        return decision('DENY', 'safety_review_read_only', this.policy.version);
      }
    }

    // Policy `personalAreaAccess: owner_only`: no role, the owner-operator
    // included, reaches another principal's personal area, except a parent
    // reading the child of their active safety review (amendment 3.3).
    let safetyReviewRead = false;
    if (request.scope === 'personal') {
      if (
        request.safetyReview !== undefined &&
        principal.role !== 'family_participant' &&
        safetyReviewReadOperations.has(operation) &&
        request.areaOwner !== undefined &&
        request.areaOwner !== principal.key &&
        request.areaOwner === request.safetyReview.childKey
      ) {
        safetyReviewRead = true;
      } else if (request.areaOwner !== principal.key) {
        return decision(
          'DENY',
          'personal_area_owner_only',
          this.policy.version,
        );
      }
    } else if (request.areaOwner !== undefined) {
      return decision('DENY', 'area_owner_scope_mismatch', this.policy.version);
    }

    if (
      authoritativeTargetOperations.has(operation) &&
      request.target === undefined
    ) {
      return decision(
        'DENY',
        'authoritative_target_required',
        this.policy.version,
      );
    }
    if (
      request.target !== undefined &&
      request.target.scope !== request.scope
    ) {
      return decision('DENY', 'target_scope_mismatch', this.policy.version);
    }

    const mutation = mutationOperations.has(operation);
    if (mutation && request.destructive === undefined) {
      return decision(
        'DENY',
        'destructive_classification_required',
        this.policy.version,
      );
    }

    const protectedClass = request.target?.protectedClass ?? 'none';
    const destructiveKind = request.destructive?.kind ?? 'NON_DESTRUCTIVE';
    const destructive = destructiveKind !== 'NON_DESTRUCTIVE';

    // Original evidence under legal hold is immutable through the gateway
    // (policy `legalHoldEvidence: immutable`, the only value the schema admits):
    // no edit, title change, append, replacement or trash, even with approval
    // or elevation. New evidence and commentary are separate linked records.
    if (mutation && protectedClass === 'legal_hold') {
      return decision(
        'DENY',
        'legal_hold_evidence_immutable',
        this.policy.version,
      );
    }

    // Approval and elevation can authorize only otherwise-permitted actions.
    // A malformed or forbidden mutation cannot be rescued by protected scope.
    if (destructiveKind === 'FORBIDDEN_DESTRUCTIVE') {
      return decision(
        'DENY',
        request.destructive?.reasonCode ?? 'destructive_action_forbidden',
        this.policy.version,
      );
    }

    // Unreachable for mutations since the immutability rule above; kept as a
    // defense in depth should a destructive non-mutation operation appear.
    if (destructive && protectedClass === 'legal_hold') {
      return decision(
        'DENY',
        'legal_hold_destructive_forbidden',
        this.policy.version,
      );
    }
    if (protectedClass === 'governance' || protectedClass === 'security') {
      if (principal.role !== 'owner_operator') {
        return decision(
          'DENY',
          'control_plane_owner_only',
          this.policy.version,
        );
      }
      if (mutation) {
        return this.elevationDecision(request);
      }
    }
    if (mutation && protectedClass === 'protected') {
      if (principal.role === 'family_participant') {
        return decision(
          'APPROVAL_REQUIRED',
          'protected_action_parent_approval_required',
          this.policy.version,
        );
      }
      return this.elevationDecision(request);
    }

    if (
      mutation &&
      (this.policy.controlPlaneScopes as readonly BrainScope[]).includes(
        request.scope,
      )
    ) {
      if (principal.role !== 'owner_operator') {
        return decision(
          'DENY',
          'control_plane_owner_only',
          this.policy.version,
        );
      }
      return this.elevationDecision(request);
    }
    if (
      mutation &&
      (this.policy.protectedMutationScopes as readonly BrainScope[]).includes(
        request.scope,
      )
    ) {
      return this.elevationDecision(request);
    }

    // Owner decision SR-11 (a), 2026-11-22: inside their own section (the
    // owner check above), a person deletes a non-protected record directly,
    // without the 15-minute window or an approval. Legal hold, forbidden and
    // protected rules above still win.
    if (
      request.scope === 'personal' &&
      destructiveKind === 'ROUTINE_DESTRUCTIVE'
    ) {
      return decision(
        'ALLOW',
        'personal_area_owner_delete',
        this.policy.version,
      );
    }

    if (principal.role === 'family_participant') {
      if (
        destructiveKind === 'HIGH_BLAST_RADIUS' ||
        destructiveKind === 'PROTECTED_DESTRUCTIVE'
      ) {
        return decision(
          'APPROVAL_REQUIRED',
          'participant_parent_approval_required',
          this.policy.version,
        );
      }
      if (destructiveKind === 'ROUTINE_DESTRUCTIVE') {
        const createdAt = request.target?.createdAt;
        const creator = request.target?.creatorPrincipalId;
        const elapsed =
          createdAt === undefined
            ? Number.POSITIVE_INFINITY
            : this.clock.now().getTime() - createdAt.getTime();
        if (
          creator === principal.id &&
          elapsed >= 0 &&
          elapsed <= this.policy.correctionWindowMs
        ) {
          return decision(
            'ALLOW',
            'participant_creator_correction_window',
            this.policy.version,
          );
        }
        return decision(
          'APPROVAL_REQUIRED',
          'participant_parent_approval_required',
          this.policy.version,
        );
      }
    }

    if (
      destructiveKind === 'HIGH_BLAST_RADIUS' ||
      destructiveKind === 'PROTECTED_DESTRUCTIVE'
    ) {
      return this.elevationDecision(request);
    }

    return decision(
      'ALLOW',
      safetyReviewRead ? 'safety_review_read' : 'routine_authorized',
      this.policy.version,
    );
  }

  /**
   * The caller's own surfaces, plus, for a parent with an active safety
   * review, the reviewed child's in-scope personal roots.
   */
  authorizedSearchSurfaces(
    principal: BrainPrincipal,
    surfaces: readonly RegisteredKnowledgeSurface[],
    safetyReview?: SafetyReviewSurfaces,
  ): readonly RegisteredKnowledgeSurface[] {
    if (principal.status !== 'active') {
      return [];
    }
    const scopes = this.allowedScopes(principal);
    const reviewing =
      safetyReview !== undefined &&
      principal.role !== 'family_participant' &&
      safetyReview.childKey !== principal.key;
    return surfaces.filter(
      (surface) =>
        (scopes.includes(surface.scope) &&
          (surface.scope === 'personal'
            ? surface.ownerPrincipalKey === principal.key
            : surface.ownerPrincipalKey === undefined)) ||
        (reviewing &&
          surface.scope === 'personal' &&
          surface.ownerPrincipalKey === safetyReview.childKey &&
          safetyReview.rootRefs.includes(surface.containerKey)),
    );
  }
}
