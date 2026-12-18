import { DomainError } from '../../domain/errors.js';
import {
  brainScopes,
  type BrainScope,
  type ProtectedClass,
  type RecordPolicyMetadata,
  type Sensitivity,
} from '../../domain/records.js';
import {
  canonicalNotionId,
  NotionClientFailure,
  type NotionObjectReference,
  type NotionParentReference,
  type NotionPageSnapshot,
  type NotionRetrievalClient,
} from './notion-client.js';

export interface NotionGovernedRoot {
  readonly rootRef: string;
  readonly notionObject: {
    readonly kind: 'page' | 'data_source';
    readonly id: string;
  };
  readonly displayPath: string;
  readonly policy: RecordPolicyMetadata;
}

/**
 * Roots the scheduled nesting check has taken out of service (security review
 * SR-4). A suspended root is dropped from every access scope.
 */
export interface SuspendedRoots {
  has(rootRef: string): boolean;
}

export interface NotionScopeGuardOptions {
  readonly suspended?: SuspendedRoots;
}

export interface NotionAccessScope {
  readonly brainScopes: readonly BrainScope[];
  readonly rootRefs: readonly string[];
}

const validScopes = new Set<BrainScope>(brainScopes);
const validSensitivities = new Set<Sensitivity>([
  'family_shared',
  'parent_and_stewardship',
  'restricted',
  'protected',
]);
const validProtectedClasses = new Set<ProtectedClass>([
  'none',
  'protected',
  'legal_hold',
  'governance',
  'security',
]);
const maxConfiguredRoots = 32;
const maxAncestryDepth = 64;

function safeString(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 512 ||
    value.trim() !== value
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 31 || codePoint === 127)) {
      return false;
    }
  }
  return true;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidConfiguration(): TypeError {
  return new TypeError('invalid_notion_provider_configuration');
}

function rejectedAccess(): DomainError {
  return new DomainError('unauthorized', false, {
    reason: 'provider_scope_rejected',
  });
}

function cancellation(): DOMException {
  return new DOMException('Provider operation cancelled', 'AbortError');
}

function rootKey(object: NotionObjectReference): string {
  return `${object.kind}:${canonicalNotionId(object.id)}`;
}

function isScopeArray(value: unknown): value is readonly BrainScope[] {
  return (
    Array.isArray(value) &&
    value.every(
      (scope: unknown) =>
        typeof scope === 'string' && validScopes.has(scope as BrainScope),
    )
  );
}

function isBrainScope(value: unknown): value is BrainScope {
  return typeof value === 'string' && validScopes.has(value as BrainScope);
}

function isSensitivity(value: unknown): value is Sensitivity {
  return (
    typeof value === 'string' && validSensitivities.has(value as Sensitivity)
  );
}

function isProtectedClass(value: unknown): value is ProtectedClass {
  return (
    typeof value === 'string' &&
    validProtectedClasses.has(value as ProtectedClass)
  );
}

function isRootRefArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every(safeString);
}

function copyRoot(candidate: unknown): NotionGovernedRoot {
  if (!isRecord(candidate)) throw invalidConfiguration();
  const object = candidate['notionObject'];
  const policy = candidate['policy'];
  if (
    !safeString(candidate['rootRef']) ||
    !safeString(candidate['displayPath']) ||
    !isRecord(object) ||
    (object['kind'] !== 'page' && object['kind'] !== 'data_source') ||
    !safeString(object['id']) ||
    !isRecord(policy) ||
    !isBrainScope(policy['scope']) ||
    !isSensitivity(policy['sensitivity']) ||
    !isProtectedClass(policy['protectedClass'])
  ) {
    throw invalidConfiguration();
  }

  return Object.freeze({
    rootRef: candidate['rootRef'],
    notionObject: Object.freeze({
      kind: object['kind'],
      id: canonicalNotionId(object['id']),
    }),
    displayPath: candidate['displayPath'],
    policy: Object.freeze({
      scope: policy['scope'],
      sensitivity: policy['sensitivity'],
      protectedClass: policy['protectedClass'],
    }),
  });
}

export class NotionScopeGuard {
  readonly #client: NotionRetrievalClient;
  readonly #rootsByObject = new Map<string, NotionGovernedRoot>();
  readonly #configuredRootRefs = new Set<string>();
  readonly #configuredScopes = new Set<BrainScope>();
  readonly #suspended: SuspendedRoots | undefined;

  constructor(
    client: NotionRetrievalClient,
    roots: readonly NotionGovernedRoot[],
    options: NotionScopeGuardOptions = {},
  ) {
    if (
      !Array.isArray(roots) ||
      roots.length === 0 ||
      roots.length > maxConfiguredRoots
    ) {
      throw invalidConfiguration();
    }
    this.#client = client;
    this.#suspended = options.suspended;

    for (const candidate of roots) {
      const root = copyRoot(candidate);
      const key = rootKey(root.notionObject);
      if (
        this.#rootsByObject.has(key) ||
        this.#configuredRootRefs.has(root.rootRef)
      ) {
        throw invalidConfiguration();
      }
      this.#rootsByObject.set(key, root);
      this.#configuredRootRefs.add(root.rootRef);
      this.#configuredScopes.add(root.policy.scope);
    }
  }

  snapshotAccess(access: NotionAccessScope): NotionAccessScope {
    const candidate: unknown = access;
    if (!isRecord(candidate)) throw rejectedAccess();
    const brainScopes = candidate['brainScopes'];
    const rootRefs = candidate['rootRefs'];
    if (
      !Array.isArray(brainScopes) ||
      brainScopes.length > validScopes.size ||
      !Array.isArray(rootRefs) ||
      rootRefs.length > maxConfiguredRoots
    ) {
      throw rejectedAccess();
    }

    const scopeSnapshot: unknown[] = brainScopes.map(
      (scope: unknown): unknown => scope,
    );
    const rootSnapshot: unknown[] = rootRefs.map(
      (rootRef: unknown): unknown => rootRef,
    );
    if (!isScopeArray(scopeSnapshot) || !isRootRefArray(rootSnapshot)) {
      throw rejectedAccess();
    }
    const validatedScopes: readonly BrainScope[] = scopeSnapshot;
    const validatedRoots: readonly string[] = rootSnapshot;
    if (
      new Set(validatedScopes).size !== validatedScopes.length ||
      new Set(validatedRoots).size !== validatedRoots.length ||
      validatedScopes.some((scope) => !this.#configuredScopes.has(scope)) ||
      validatedRoots.some((rootRef) => !this.#configuredRootRefs.has(rootRef))
    ) {
      throw rejectedAccess();
    }

    const suspended = this.#suspended;
    return Object.freeze({
      brainScopes: Object.freeze(validatedScopes),
      rootRefs: Object.freeze(
        suspended === undefined
          ? validatedRoots
          : validatedRoots.filter((rootRef) => !suspended.has(rootRef)),
      ),
    });
  }

  assertAccess(access: NotionAccessScope): void {
    this.snapshotAccess(access);
  }

  /**
   * The root of a page directly under `parentRoot`'s page tree, without a
   * provider call: a page that is itself a configured root is governed by it
   * (the most specific root wins), any other inherits its parent's root.
   * Undefined when the caller was not granted that root.
   */
  resolveChildPageRoot(
    childPageId: string,
    parentRoot: NotionGovernedRoot,
    access: NotionAccessScope,
  ): NotionGovernedRoot | undefined {
    const authorizedAccess = this.snapshotAccess(access);
    const root =
      this.#rootsByObject.get(rootKey({ kind: 'page', id: childPageId })) ??
      parentRoot;
    return authorizedAccess.rootRefs.includes(root.rootRef) &&
      authorizedAccess.brainScopes.includes(root.policy.scope)
      ? root
      : undefined;
  }

  /**
   * `parents` memoizes parent lookups for one request only (a search checks
   * many sibling rows that share every ancestor: production, 2026-12-08,
   * searches spent their budget re-reading the same parents). Nothing is
   * kept between requests, so a move out of a root takes effect at once.
   */
  async resolveAuthorizedRoot(
    page: NotionPageSnapshot,
    access: NotionAccessScope,
    signal: AbortSignal,
    parents?: Map<string, Promise<NotionParentReference>>,
  ): Promise<NotionGovernedRoot | undefined> {
    if (signal.aborted) throw cancellation();
    const authorizedAccess = this.snapshotAccess(access);
    if (page.inTrash) return undefined;

    return this.walkToRoot(
      { kind: 'page', id: page.id },
      page.parent,
      authorizedAccess,
      signal,
      parents,
    );
  }

  /**
   * The granted root above any Notion object, such as the original block of
   * a synced block (security review SR-1), walking its parents.
   */
  async resolveAuthorizedRootOfObject(
    object: NotionObjectReference,
    access: NotionAccessScope,
    signal: AbortSignal,
  ): Promise<NotionGovernedRoot | undefined> {
    if (signal.aborted) throw cancellation();
    return this.walkToRoot(
      object,
      undefined,
      this.snapshotAccess(access),
      signal,
    );
  }

  private async walkToRoot(
    start: NotionObjectReference,
    startParent: NotionParentReference | undefined,
    authorizedAccess: NotionAccessScope,
    signal: AbortSignal,
    parents?: Map<string, Promise<NotionParentReference>>,
  ): Promise<NotionGovernedRoot | undefined> {
    const visited = new Set<string>();
    let current: NotionObjectReference = start;
    let parent: NotionParentReference | undefined = startParent;

    for (let depth = 0; depth < maxAncestryDepth; depth += 1) {
      const key = rootKey(current);
      if (visited.has(key)) throw new NotionClientFailure('unavailable');
      visited.add(key);

      const configuredRoot = this.#rootsByObject.get(key);
      if (configuredRoot !== undefined) {
        return authorizedAccess.rootRefs.includes(configuredRoot.rootRef) &&
          authorizedAccess.brainScopes.includes(configuredRoot.policy.scope)
          ? configuredRoot
          : undefined;
      }

      parent ??= await this.parentOf(current, signal, parents);
      if (parent.kind === 'terminal') return undefined;
      current = parent;
      parent = undefined;
    }

    throw new NotionClientFailure('unavailable');
  }

  private parentOf(
    object: NotionObjectReference,
    signal: AbortSignal,
    parents: Map<string, Promise<NotionParentReference>> | undefined,
  ): Promise<NotionParentReference> {
    if (parents === undefined)
      return this.#client.retrieveParent(object, signal);
    const key = rootKey(object);
    let found = parents.get(key);
    if (found === undefined) {
      found = this.#client.retrieveParent(object, signal);
      // A failed lookup is not remembered.
      found.catch(() => parents.delete(key));
      parents.set(key, found);
    }
    return found;
  }
}
