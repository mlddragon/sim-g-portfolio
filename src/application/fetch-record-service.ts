import type {
  AuthorizationEngine,
  RegisteredKnowledgeSurface,
} from '../domain/authorization/authorization-engine.js';
import { DomainError } from '../domain/errors.js';
import type { BrainRecordId } from '../domain/identifiers.js';
import type {
  FetchRecordRequest,
  FetchRecordResponse,
  FetchRecordView,
} from '../domain/operations.js';
import {
  markdownOutline,
  markdownSection,
  sliceForView,
  type FetchView,
  type VersionToken,
  type OutlineChildRecord,
  type OutlineEntry,
  type OutlineHeading,
} from '../domain/record-views.js';
import type { AuthenticatedPrincipal } from '../domain/principal.js';
import {
  type BodyUnavailable,
  type BrainRecord,
  type BrainRecordSummary,
  knowledgeProviderNames,
  type KnowledgeProviderName,
} from '../domain/records.js';
import type { RequestContext } from '../domain/request-context.js';
import type { Clock } from '../ports/clock.js';
import type {
  FetchableKnowledgeProvider,
  ProviderAccessScope,
  ProviderViewResult,
  ViewableKnowledgeProvider,
} from '../ports/knowledge-provider.js';
import type {
  BrainRecordAlias,
  OperationalStateStore,
} from '../ports/operational-state-store.js';
import {
  withinReviewRange,
  type ActiveSafetyReview,
  type SafetyReviewReadAccess,
} from '../ports/safety-review-store.js';
import type { TelemetrySink } from '../ports/telemetry-sink.js';
import {
  activeSafetyReview,
  assertActive,
  assertAuthenticated,
  enqueueReadAudit,
  observeDuration,
  observeProviderOutcome,
  observeTelemetry,
  readTimerStart,
  recordSafetyReviewReads,
  runWithDeadline,
  upstreamOf,
  validateProviderTimeout,
} from './brain-read-support.js';
import {
  FetchReferenceCodec,
  contentHash,
  type ContinuationClaims,
  type OpenedReference,
  type ReferenceBinding,
} from './fetch-references.js';

export type BrainFetchAliasStore = Pick<
  OperationalStateStore,
  'findBrainRecordAlias' | 'ensureBrainRecordAlias' | 'enqueueAuditEvent'
>;

export interface FetchRecordServiceOptions {
  readonly providerTimeoutMs: number;
  readonly telemetry?: TelemetrySink;
  readonly clock?: Clock;
  /** Size caps (amendment 4.5): characters of body per full or section view. */
  readonly fullViewMaxChars: number;
  readonly sectionViewMaxChars: number;
  /** Headings plus child records per outline view. */
  readonly outlineMaxEntries: number;
  /**
   * Seals version tokens, section IDs and continuations (security review
   * SR-3, SR-5). Without one, a random per-process key is used.
   */
  readonly references?: FetchReferenceCodec;
  /** Active safety reviews (amendment 4.6); without it, none ever applies. */
  readonly safetyReviews?: SafetyReviewReadAccess;
}

const defaultOptions: FetchRecordServiceOptions = {
  // A full view of a large Notion page takes one children read per nested
  // block; 3 s timed out on real Brain pages (G3 B6 check, 2026-12-06). It
  // stays well under the 25 s request deadline.
  providerTimeoutMs: 12_000,
  fullViewMaxChars: 60_000,
  sectionViewMaxChars: 20_000,
  outlineMaxEntries: 200,
};

const maxHeadingTextLength = 200;
/** Stands in for a provider version when a provider reports none. */
const unversioned = 'unversioned';

/** The view a request resolved to, with where to start and what it expects. */
type ViewPlan =
  | {
      readonly view: 'full' | 'outline';
      readonly offset: number;
      readonly expectedProviderVersion?: string;
    }
  | {
      readonly view: 'section';
      readonly headingRef: string;
      readonly level: 0 | 1 | 2 | 3;
      readonly offset: number;
      readonly expectedProviderVersion: string;
    };

function invalidReference(reason: string): DomainError {
  return new DomainError('invalid_request', false, { reason });
}

function staleVersion(): DomainError {
  return new DomainError('stale_version', false, {
    reason: 'record_changed',
    refetch: 'outline',
  });
}

function sectionNotFound(): DomainError {
  return new DomainError('not_found', false, { reason: 'section_not_found' });
}

/**
 * A reference sealed for someone else or another record is not found, an
 * expired one is stale, and anything this server did not mint is invalid;
 * none of them ever reads (security review SR-3).
 */
function opened<Claims>(
  reference: OpenedReference<Claims>,
  invalidReason: string,
): Claims {
  switch (reference.outcome) {
    case 'valid':
      return reference.claims;
    case 'mismatch':
      throw sectionNotFound();
    case 'expired':
      throw staleVersion();
    case 'invalid':
      throw invalidReference(invalidReason);
  }
}

function planView(
  view: FetchRecordView | undefined,
  references: FetchReferenceCodec,
  binding: ReferenceBinding,
  now: Date,
): ViewPlan {
  if (view === undefined || view.kind === 'full') {
    return { view: 'full', offset: 0 };
  }
  if (view.kind === 'outline') return { view: 'outline', offset: 0 };
  if (view.kind === 'section') {
    const section = opened(
      references.openSection(view.sectionId, binding, now),
      'invalid_section_reference',
    );
    return {
      view: 'section',
      headingRef: section.headingRef,
      level: section.level,
      offset: 0,
      expectedProviderVersion: section.providerVersion,
    };
  }
  const continuation: ContinuationClaims = opened(
    references.openContinuation(view.cursor, binding, now),
    'invalid_continuation',
  );
  return continuation.view === 'section'
    ? {
        view: 'section',
        headingRef: continuation.headingRef,
        level: continuation.level,
        offset: continuation.offset,
        expectedProviderVersion: continuation.providerVersion,
      }
    : {
        view: continuation.view,
        offset: continuation.offset,
        expectedProviderVersion: continuation.providerVersion,
      };
}

/** What every reference minted for one response is bound to. */
interface MintContext {
  readonly binding: ReferenceBinding;
  readonly now: Date;
  readonly provider: KnowledgeProviderName;
  readonly providerVersion: string;
}

/** Who is reading, within which roots, for registering child records. */
interface ChildRecordScope {
  readonly authenticated: AuthenticatedPrincipal;
  readonly access: ProviderAccessScope;
  readonly provider: KnowledgeProviderName;
  /** The personal area's owner, when the record's root is one. */
  readonly areaOwner?: string;
  /** The safety review the record was reached through, if any. */
  readonly review?: ActiveSafetyReview;
  readonly receivedAt: Date;
  readonly signal: AbortSignal;
}

function isViewable(
  provider: FetchableKnowledgeProvider,
): provider is FetchableKnowledgeProvider & ViewableKnowledgeProvider {
  return (
    typeof (provider as Partial<ViewableKnowledgeProvider>).fetchView ===
    'function'
  );
}

class HiddenAuthorizationDenial extends Error {}

function notFound(): DomainError {
  return new DomainError('not_found', false, { reason: 'record_not_found' });
}

function readUnavailable(reason: string): DomainError {
  return new DomainError('provider_unavailable', true, { reason });
}

function projectRecord(
  record: BrainRecord,
  stableId: BrainRecordId,
  area: string | undefined,
  safetyReviewId?: string,
): BrainRecord {
  return {
    brainRecordId: stableId,
    title: record.title,
    excerpt: record.excerpt.slice(0, 160),
    content: record.content,
    contentType: record.contentType,
    canonicalLocation: {
      provider: record.canonicalLocation.provider,
      containerRef: record.canonicalLocation.containerRef,
      ...(record.canonicalLocation.displayPath === undefined
        ? {}
        : { displayPath: record.canonicalLocation.displayPath }),
    },
    provenance: {
      provider: record.provenance.provider,
      providerRecordId: record.provenance.providerRecordId,
      ...(record.provenance.providerVersion === undefined
        ? {}
        : { providerVersion: record.provenance.providerVersion }),
      ...(record.provenance.creatorPrincipalId === undefined
        ? {}
        : { creatorPrincipalId: record.provenance.creatorPrincipalId }),
      createdAt: new Date(record.provenance.createdAt.getTime()),
      updatedAt: new Date(record.provenance.updatedAt.getTime()),
      ...(record.provenance.integrityHash === undefined
        ? {}
        : { integrityHash: record.provenance.integrityHash }),
    },
    policy: {
      scope: record.policy.scope,
      sensitivity: record.policy.sensitivity,
      protectedClass: record.policy.protectedClass,
    },
    ...(area === undefined ? {} : { area }),
    ...(record.relevanceScore === undefined
      ? {}
      : { relevanceScore: record.relevanceScore }),
    ...(record.fileType === undefined ? {} : { fileType: record.fileType }),
    ...(record.readable === undefined ? {} : { readable: record.readable }),
    ...(record.bodyUnavailable === undefined
      ? {}
      : { bodyUnavailable: projectBodyUnavailable(record) }),
    ...(safetyReviewId === undefined ? {} : { safetyReviewId }),
  };
}

/**
 * A body SIM-G cannot read comes back as the record's details, plus the
 * file's own link for a person to open (owner, 2026-12-08: a temporary
 * measure until SIM-G reads the file itself). Never a link for a protected,
 * legal-hold, governance or security record: those stay inside SIM-G.
 */
function projectBodyUnavailable(record: BrainRecord): BodyUnavailable {
  const unavailable = record.bodyUnavailable;
  if (unavailable === undefined) throw readUnavailable('record_body_invalid');
  return {
    reason: unavailable.reason,
    ...(unavailable.link === undefined ||
    record.policy.protectedClass !== 'none'
      ? {}
      : { link: unavailable.link }),
  };
}

/** Resolves an opaque alias, authorizes current state, and fetches one record. */
export class FetchRecordService {
  private readonly providers: ReadonlyMap<
    KnowledgeProviderName,
    FetchableKnowledgeProvider
  >;
  private readonly providerTimeoutMs: number;
  private readonly options: Pick<
    FetchRecordServiceOptions,
    'fullViewMaxChars' | 'sectionViewMaxChars' | 'outlineMaxEntries'
  >;
  private readonly telemetry: TelemetrySink | undefined;
  private readonly clock: Clock | undefined;
  private readonly references: FetchReferenceCodec;
  private readonly safetyReviews: SafetyReviewReadAccess | undefined;

  constructor(
    private readonly authorization: AuthorizationEngine,
    private readonly aliases: BrainFetchAliasStore,
    providers: readonly FetchableKnowledgeProvider[],
    private readonly surfaces: readonly RegisteredKnowledgeSurface[],
    options: Partial<FetchRecordServiceOptions> = {},
  ) {
    const byName = new Map(
      providers.map((provider) => [provider.provider, provider]),
    );
    if (
      providers.length !== knowledgeProviderNames.length ||
      byName.size !== knowledgeProviderNames.length ||
      knowledgeProviderNames.some((provider) => !byName.has(provider))
    ) {
      throw new TypeError('invalid_brain_query_provider_configuration');
    }
    this.providers = byName;
    this.providerTimeoutMs =
      options.providerTimeoutMs ?? defaultOptions.providerTimeoutMs;
    this.telemetry = options.telemetry;
    this.clock = options.clock;
    this.options = {
      fullViewMaxChars:
        options.fullViewMaxChars ?? defaultOptions.fullViewMaxChars,
      sectionViewMaxChars:
        options.sectionViewMaxChars ?? defaultOptions.sectionViewMaxChars,
      outlineMaxEntries:
        options.outlineMaxEntries ?? defaultOptions.outlineMaxEntries,
    };
    this.references = options.references ?? FetchReferenceCodec.ephemeral();
    this.safetyReviews = options.safetyReviews;
    validateProviderTimeout(this.providerTimeoutMs);
    for (const limit of Object.values(this.options)) {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new TypeError('invalid_brain_query_options');
      }
    }
    if (this.telemetry !== undefined && this.clock === undefined) {
      throw new TypeError('invalid_brain_query_options');
    }
  }

  async fetchRecord(
    authenticated: AuthenticatedPrincipal,
    requestContext: RequestContext,
    request: FetchRecordRequest,
    signal: AbortSignal,
  ): Promise<FetchRecordResponse> {
    assertAuthenticated(authenticated);
    const startedAt = readTimerStart(this.clock);
    let response: FetchRecordResponse;
    try {
      response = await this.executeFetch(
        authenticated,
        request,
        requestContext,
        signal,
      );
    } catch (error) {
      const cancelledRead =
        error instanceof DOMException && error.name === 'AbortError';
      const denied =
        error instanceof HiddenAuthorizationDenial ||
        (error instanceof DomainError && error.code === 'unauthorized');
      await enqueueReadAudit(this.aliases, {
        eventType: denied
          ? 'brain.read.denied'
          : cancelledRead
            ? 'brain.read.cancelled'
            : 'brain.read.failed',
        requestId: requestContext.requestId,
        principalId: authenticated.principal.id,
        ...(requestContext.clientId === undefined
          ? {}
          : { clientId: requestContext.clientId }),
        operation: 'fetch_record',
        brainRecordId: request.brainRecordId,
        outcome: denied ? 'DENIED' : cancelledRead ? 'CANCELLED' : 'FAILED',
        reasonCode: denied
          ? 'record_access_denied'
          : error instanceof DomainError
            ? `read_${error.code}`
            : cancelledRead
              ? 'read_cancelled'
              : 'read_failed',
        timestamp: requestContext.receivedAt,
      });
      observeTelemetry(this.telemetry, {
        kind: 'counter',
        name: 'request.total',
        value: 1,
        tags: {
          operation: 'fetch_record',
          outcome: denied ? 'denied' : cancelledRead ? 'cancelled' : 'failed',
        },
      });
      observeTelemetry(this.telemetry, {
        kind: 'counter',
        name: 'error.total',
        value: 1,
        tags: {
          operation: 'fetch_record',
          code: denied
            ? 'unauthorized'
            : error instanceof DomainError
              ? error.code
              : 'read_failed',
        },
      });
      if (
        error instanceof DomainError &&
        error.details['reason'] === 'provider_fetch_timeout'
      ) {
        observeTelemetry(this.telemetry, {
          kind: 'counter',
          name: 'provider.timeout',
          value: 1,
        });
      }
      observeDuration(
        this.telemetry,
        this.clock,
        'request.duration',
        startedAt,
        {
          operation: 'fetch_record',
          outcome: denied ? 'denied' : cancelledRead ? 'cancelled' : 'failed',
        },
      );
      if (error instanceof HiddenAuthorizationDenial) throw notFound();
      throw error;
    }

    const record = response.record;
    await enqueueReadAudit(this.aliases, {
      eventType: 'brain.read.completed',
      requestId: requestContext.requestId,
      principalId: authenticated.principal.id,
      ...(requestContext.clientId === undefined
        ? {}
        : { clientId: requestContext.clientId }),
      operation: 'fetch_record',
      provider: record.provenance.provider,
      brainRecordId: record.brainRecordId,
      providerRecordId: record.provenance.providerRecordId,
      ...(record.provenance.providerVersion === undefined
        ? {}
        : { providerVersion: record.provenance.providerVersion }),
      ...(record.provenance.integrityHash === undefined
        ? {}
        : { integrityHash: record.provenance.integrityHash }),
      outcome: 'COMPLETED',
      reasonCode: 'fetch_complete',
      timestamp: requestContext.receivedAt,
    });
    observeTelemetry(this.telemetry, {
      kind: 'counter',
      name: 'request.total',
      value: 1,
      tags: { operation: 'fetch_record', outcome: 'complete' },
    });
    observeDuration(this.telemetry, this.clock, 'request.duration', startedAt, {
      operation: 'fetch_record',
      outcome: 'complete',
    });
    return response;
  }

  private async executeFetch(
    authenticated: AuthenticatedPrincipal,
    request: FetchRecordRequest,
    requestContext: RequestContext,
    signal: AbortSignal,
  ): Promise<FetchRecordResponse> {
    assertActive(signal);
    const review = await activeSafetyReview(
      this.safetyReviews,
      authenticated,
      requestContext.receivedAt,
    );
    const response = await this.readRecord(
      authenticated,
      request,
      requestContext.receivedAt,
      signal,
      review,
    );
    if (review !== undefined && response.record.safetyReviewId === review.id) {
      // Recorded with the session before anything is returned (SR-10).
      await recordSafetyReviewReads(this.safetyReviews, {
        review,
        requestId: requestContext.requestId,
        ...(requestContext.clientId === undefined
          ? {}
          : { clientId: requestContext.clientId }),
        reads: [
          {
            brainRecordId: response.record.brainRecordId,
            operation: 'fetch_record',
          },
        ],
        now: requestContext.receivedAt,
      });
      assertActive(signal);
    }
    return response;
  }

  private async readRecord(
    authenticated: AuthenticatedPrincipal,
    request: FetchRecordRequest,
    receivedAt: Date,
    signal: AbortSignal,
    review: ActiveSafetyReview | undefined,
  ): Promise<FetchRecordResponse> {
    assertActive(signal);
    let alias: BrainRecordAlias | null;
    try {
      alias = await this.aliases.findBrainRecordAlias(request.brainRecordId);
    } catch {
      throw readUnavailable('record_reference_store_unavailable');
    }
    assertActive(signal);
    if (alias === null) throw notFound();
    if (
      alias.brainRecordId !== request.brainRecordId ||
      alias.canonicalLocation.provider !== alias.provider
    ) {
      throw readUnavailable('record_reference_invalid');
    }

    const authorized = this.authorization
      .authorizedSearchSurfaces(
        authenticated.principal,
        this.surfaces,
        review === undefined
          ? undefined
          : { childKey: review.childKey, rootRefs: review.rootRefs },
      )
      .filter(
        (surface) =>
          surface.provider === alias.provider &&
          surface.containerKey === alias.canonicalLocation.containerRef,
      );
    // Each root is its own surface, so the alias names exactly one; its
    // configured area decides access (amendment 2026-11-21, section 4.2).
    const [surface] = authorized;
    if (surface === undefined || authorized.length !== 1) {
      throw new HiddenAuthorizationDenial();
    }
    // Reached through the caller's safety review (amendment 4.6, SR-8).
    const reviewed =
      review !== undefined &&
      surface.scope === 'personal' &&
      surface.ownerPrincipalKey === review.childKey &&
      surface.ownerPrincipalKey !== authenticated.principal.key
        ? review
        : undefined;
    const access: ProviderAccessScope = {
      brainScopes: [surface.scope],
      rootRefs: [alias.canonicalLocation.containerRef],
    };
    const provider = this.providers.get(alias.provider);
    if (provider === undefined)
      throw readUnavailable('provider_not_configured');

    // References open only for this principal and record (SR-3), before
    // any provider call.
    const binding: ReferenceBinding = {
      principalId: authenticated.principal.id,
      brainRecordId: alias.brainRecordId,
      ...(reviewed === undefined ? {} : { safetyReviewId: reviewed.id }),
    };
    const plan = planView(request.view, this.references, binding, receivedAt);
    const native = isViewable(provider) ? provider : undefined;

    const providerStartedAt = readTimerStart(this.clock);
    let outcome;
    try {
      outcome = await runWithDeadline(
        async (
          providerSignal,
        ): Promise<
          | { readonly full: BrainRecord }
          | { readonly native: ProviderViewResult }
        > =>
          native === undefined
            ? {
                full: await provider.fetch(
                  { providerRecordId: alias.providerRecordId, access },
                  providerSignal,
                ),
              }
            : {
                native: await native.fetchView(
                  {
                    providerRecordId: alias.providerRecordId,
                    access,
                    view:
                      plan.view === 'section'
                        ? {
                            kind: 'section',
                            headingRef: plan.headingRef,
                            expectedProviderVersion:
                              plan.expectedProviderVersion,
                          }
                        : { kind: plan.view },
                  },
                  providerSignal,
                ),
              },
        signal,
        this.providerTimeoutMs,
      );
    } finally {
      observeDuration(
        this.telemetry,
        this.clock,
        'provider.duration',
        providerStartedAt,
        { provider: alias.provider, operation: 'fetch_record' },
      );
    }
    if (outcome.kind === 'timed_out') {
      observeProviderOutcome(this.telemetry, {
        provider: alias.provider,
        operation: 'fetch_record',
        outcome: 'timed_out',
      });
      throw readUnavailable('provider_fetch_timeout');
    }
    if (outcome.kind === 'failed') {
      // A record the provider says is gone is an answer, not an outage
      // (Tester's round, 2026-12-08): counting it as unavailable overstated
      // provider failures.
      const notFound =
        outcome.error instanceof DomainError &&
        outcome.error.code === 'not_found';
      observeProviderOutcome(this.telemetry, {
        provider: alias.provider,
        operation: 'fetch_record',
        outcome: notFound ? 'not_found' : 'unavailable',
        upstream: notFound ? undefined : upstreamOf(outcome.error),
      });
      assertActive(signal);
      if (outcome.error instanceof DomainError) throw outcome.error;
      throw readUnavailable('provider_fetch_failed');
    }
    const result: ProviderViewResult | undefined =
      'native' in outcome.value ? outcome.value.native : undefined;
    const record =
      'native' in outcome.value
        ? outcome.value.native.record
        : outcome.value.full;
    assertActive(signal);
    if (
      record.provenance.provider !== alias.provider ||
      record.canonicalLocation.provider !== alias.provider ||
      record.provenance.providerRecordId !== alias.providerRecordId ||
      record.canonicalLocation.containerRef !==
        alias.canonicalLocation.containerRef ||
      record.policy.scope !== surface.scope
    ) {
      throw readUnavailable('provider_record_reference_mismatch');
    }
    // A record without a readable body carries no body at all.
    if (record.bodyUnavailable !== undefined && record.content !== '') {
      throw readUnavailable('provider_record_body_mismatch');
    }
    const decision = this.authorization.evaluate({
      principal: authenticated.principal,
      operation: 'fetch_record',
      scope: record.policy.scope,
      ...(surface.ownerPrincipalKey === undefined
        ? {}
        : { areaOwner: surface.ownerPrincipalKey }),
      ...(reviewed === undefined
        ? {}
        : { safetyReview: { childKey: reviewed.childKey } }),
      target: {
        scope: record.policy.scope,
        createdAt: record.provenance.createdAt,
        protectedClass: record.policy.protectedClass,
        ...(record.provenance.creatorPrincipalId === undefined
          ? {}
          : { creatorPrincipalId: record.provenance.creatorPrincipalId }),
        ...(record.provenance.providerVersion === undefined
          ? {}
          : { providerVersion: record.provenance.providerVersion }),
      },
    });
    if (decision.kind !== 'ALLOW') {
      throw new HiddenAuthorizationDenial();
    }
    // A review reaches only records created or last edited in its range;
    // anything else is not found, before any content is returned (SR-8).
    if (
      reviewed !== undefined &&
      !withinReviewRange(reviewed, record.provenance)
    ) {
      throw new HiddenAuthorizationDenial();
    }

    // Only after authorization: a stale reference says nothing to a caller
    // who may not read the record.
    const providerVersion = record.provenance.providerVersion ?? unversioned;
    if (
      result?.kind === 'stale' ||
      (plan.expectedProviderVersion !== undefined &&
        plan.expectedProviderVersion !== providerVersion)
    ) {
      throw staleVersion();
    }
    const scope: ChildRecordScope = {
      authenticated,
      access,
      provider: alias.provider,
      ...(surface.ownerPrincipalKey === undefined
        ? {}
        : { areaOwner: surface.ownerPrincipalKey }),
      ...(reviewed === undefined ? {} : { review: reviewed }),
      receivedAt,
      signal,
    };
    const mint: MintContext = {
      binding,
      now: receivedAt,
      provider: alias.provider,
      providerVersion,
    };

    if (plan.view === 'outline') {
      const entries =
        result?.kind === 'outline'
          ? result.entries
          : markdownOutline(record.content);
      const children = result?.kind === 'outline' ? result.childRecords : [];
      return {
        ...(await this.outlineView(
          entries,
          children,
          plan.offset,
          mint,
          scope,
        )),
        record: projectRecord(
          { ...record, content: '' },
          alias.brainRecordId,
          surface.area,
          reviewed?.id,
        ),
      };
    }

    if (plan.view === 'section') {
      let content: string;
      let entry: OutlineEntry;
      let children: readonly BrainRecordSummary[] = [];
      if (result?.kind === 'section') {
        if (result.entry.headingRef !== plan.headingRef) {
          throw readUnavailable('provider_record_reference_mismatch');
        }
        content = result.record.content;
        entry = result.entry;
        children = result.childRecords;
      } else {
        const found = markdownOutline(record.content).find(
          (candidate) => candidate.headingRef === plan.headingRef,
        );
        const text = markdownSection(record.content, plan.headingRef);
        if (found === undefined || text === undefined) throw sectionNotFound();
        content = text;
        entry = found;
      }
      // Still a heading at the level it was listed with (SR-3).
      if (entry.level !== plan.level) throw staleVersion();
      const slice = sliceForView(
        content,
        plan.offset,
        this.options.sectionViewMaxChars,
      );
      return {
        version: this.version(mint, 'section', contentHash(content), false),
        record: projectRecord(
          { ...record, content: slice.text },
          alias.brainRecordId,
          surface.area,
          reviewed?.id,
        ),
        view: 'section',
        section: this.heading(entry, mint),
        childRecords: await this.childRecords(children, scope),
        ...this.truncation(slice.nextOffset, mint, {
          view: 'section',
          headingRef: plan.headingRef,
          level: plan.level,
        }),
      };
    }

    const slice = sliceForView(
      record.content,
      plan.offset,
      this.options.fullViewMaxChars,
    );
    const children = result?.kind === 'full' ? result.childRecords : [];
    return {
      // The token names the raw body writes compare against, not the
      // presented one: a row's fields or the empty-body marker made every
      // edit after a full read fail stale_version (Tester dev QA, 2026-12-14).
      version: this.version(
        mint,
        'full',
        contentHash(
          result?.kind === 'full' && result.writeBody !== undefined
            ? result.writeBody
            : record.content,
        ),
        plan.offset === 0 && slice.nextOffset === undefined,
      ),
      record: projectRecord(
        { ...record, content: slice.text },
        alias.brainRecordId,
        surface.area,
        reviewed?.id,
      ),
      view: 'full',
      ...(result?.kind === 'full'
        ? { childRecords: await this.childRecords(children, scope) }
        : {}),
      ...this.truncation(slice.nextOffset, mint, { view: 'full' }),
    };
  }

  /** The sealed version token (SR-5): what was read, and whether whole. */
  private version(
    mint: MintContext,
    view: FetchView,
    hash: string,
    complete: boolean,
  ): VersionToken {
    return this.references.mintVersion(
      mint.binding,
      {
        provider: mint.provider,
        providerVersion: mint.providerVersion,
        contentHash: hash,
        view,
        complete,
      },
      mint.now,
    );
  }

  private heading(entry: OutlineEntry, mint: MintContext): OutlineHeading {
    return {
      sectionId: this.references.mintSection(
        mint.binding,
        {
          headingRef: entry.headingRef,
          level: entry.level,
          providerVersion: mint.providerVersion,
        },
        mint.now,
      ),
      text: entry.text.slice(0, maxHeadingTextLength),
      level: entry.level,
      approxChars: entry.approxChars,
      hasNestedContent: entry.hasNestedContent ?? false,
    };
  }

  private truncation(
    nextOffset: number | undefined,
    mint: MintContext,
    reference:
      | { readonly view: 'full' | 'outline' }
      | {
          readonly view: 'section';
          readonly headingRef: string;
          readonly level: 0 | 1 | 2 | 3;
        },
  ): { readonly truncated: boolean; readonly continuation?: string } {
    if (nextOffset === undefined) return { truncated: false };
    return {
      truncated: true,
      continuation: this.references.mintContinuation(
        mint.binding,
        {
          ...reference,
          providerVersion: mint.providerVersion,
          offset: nextOffset,
        },
        mint.now,
      ),
    };
  }

  private async outlineView(
    entries: readonly OutlineEntry[],
    children: readonly BrainRecordSummary[],
    offset: number,
    mint: MintContext,
    scope: ChildRecordScope,
  ): Promise<{
    readonly view: FetchView;
    readonly version: VersionToken;
    readonly outline: { readonly headings: readonly OutlineHeading[] };
    readonly childRecords: readonly OutlineChildRecord[];
    readonly truncated: boolean;
    readonly continuation?: string;
  }> {
    // One list, headings first, cut at the cap and resumed by offset.
    const total = entries.length + children.length;
    const end = Math.min(total, offset + this.options.outlineMaxEntries);
    const pageEntries = entries.slice(offset, end);
    const pageChildren = children.slice(
      Math.max(0, offset - entries.length),
      Math.max(0, end - entries.length),
    );
    const listing = JSON.stringify([
      entries.map((entry) => [
        entry.headingRef,
        entry.text,
        entry.level,
        entry.approxChars,
      ]),
      children.map((child) => child.provenance.providerRecordId),
    ]);
    return {
      view: 'outline',
      version: this.version(mint, 'outline', contentHash(listing), false),
      outline: {
        headings: pageEntries.map((entry) => this.heading(entry, mint)),
      },
      childRecords: await this.childRecords(pageChildren, scope),
      ...this.truncation(end < total ? end : undefined, mint, {
        view: 'outline',
      }),
    };
  }

  /**
   * Registers each child page the provider reported, inside the caller's
   * granted roots, as its own fetchable record. Anything else is dropped;
   * a child's content is never read here.
   */
  private async childRecords(
    children: readonly BrainRecordSummary[],
    scope: ChildRecordScope,
  ): Promise<OutlineChildRecord[]> {
    const {
      authenticated,
      access,
      provider,
      areaOwner,
      review,
      receivedAt,
      signal,
    } = scope;
    const references: OutlineChildRecord[] = [];
    for (const child of children) {
      assertActive(signal);
      if (
        child.provenance.provider !== provider ||
        child.canonicalLocation.provider !== provider ||
        !access.brainScopes.includes(child.policy.scope) ||
        !access.rootRefs.includes(child.canonicalLocation.containerRef) ||
        (review !== undefined &&
          !withinReviewRange(review, child.provenance)) ||
        this.authorization.evaluate({
          principal: authenticated.principal,
          operation: 'search_brain',
          scope: child.policy.scope,
          ...(areaOwner === undefined ? {} : { areaOwner }),
          ...(review === undefined
            ? {}
            : { safetyReview: { childKey: review.childKey } }),
        }).kind !== 'ALLOW'
      ) {
        continue;
      }
      let alias: BrainRecordAlias;
      try {
        alias = await this.aliases.ensureBrainRecordAlias({
          brainRecordId: child.brainRecordId,
          provider,
          providerRecordId: child.provenance.providerRecordId,
          canonicalLocation: child.canonicalLocation,
          createdAt: receivedAt,
          updatedAt: receivedAt,
        });
      } catch {
        throw readUnavailable('record_reference_store_unavailable');
      }
      if (
        alias.provider !== provider ||
        alias.providerRecordId !== child.provenance.providerRecordId ||
        alias.canonicalLocation.containerRef !==
          child.canonicalLocation.containerRef
      ) {
        continue;
      }
      references.push({
        brainRecordId: alias.brainRecordId,
        title: child.title.slice(0, maxHeadingTextLength),
      });
    }
    return references;
  }
}
