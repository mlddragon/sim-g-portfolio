import {
  createHash,
  randomBytes as cryptoRandomBytes,
  timingSafeEqual,
} from 'node:crypto';

import type { RegisteredKnowledgeSurface } from '../domain/authorization/authorization-engine.js';
import { DomainError } from '../domain/errors.js';
import type { PrincipalId } from '../domain/identifiers.js';
import type { RequestContext } from '../domain/request-context.js';
import type { GoogleCodeExchange } from '../ports/google-code-exchange.js';
import type {
  OAuthAuditEvent,
  OAuthAuditRecorder,
} from '../ports/oauth-audit.js';
import type {
  ActiveSafetyReview,
  SafetyReviewOptions,
  SafetyReviewRefusal,
  SafetyReviewStore,
  SignedInSafetyReviewer,
} from '../ports/safety-review-store.js';
import {
  AuthenticationService,
  type PrincipalBindingStore,
} from './authentication-service.js';
import type {
  OAuthParameters,
  SignInVerifier,
} from './oauth-authorization-service.js';

/** Google's `state` for a safety review sign-in starts with this. */
export const safetyReviewStatePrefix = 'r.';

const googleAuthorizationEndpoint =
  'https://accounts.google.com/o/oauth2/v2/auth';
/** SR-7: Google must have authenticated the person within this. */
const maxAgeSeconds = 300;
/** Clock skew allowed on top of `max_age`. */
const authTimeLeewaySeconds = 60;
/** The sign-in, and the form after it, stay usable this long. */
const signInLifetimeSeconds = 900;
/** SR-22 (engineering ruling 2026-11-22). */
const cooldownMs = 30 * 60_000;
const dailyCap = 3;
const maximumRangeDays = 366;
const dayMs = 86_400_000;
const opaqueValue = /^[\x21-\x7E]{1,512}$/u;
const isoDay = /^\d{4}-\d{2}-\d{2}$/u;

export interface SafetyReviewBrowserConfig {
  readonly issuer: string;
  /** Carried on the `auth.confirm.*` audit events of this flow. */
  readonly clientId: string;
  readonly google: { readonly clientId: string; readonly hostedDomain: string };
  /** The registered surfaces; a child's personal roots are the categories. */
  readonly surfaces: readonly RegisteredKnowledgeSurface[];
}

export interface SafetyReviewBrowserDependencies {
  readonly store: SafetyReviewStore;
  readonly googleCodes: GoogleCodeExchange;
  readonly signIn: SignInVerifier;
  readonly bindings: PrincipalBindingStore;
  readonly audit: OAuthAuditRecorder;
  readonly randomBytes?: (size: number) => Buffer;
}

export type SafetyReviewPageError =
  | 'link_expired'
  | 'invalid_request'
  | 'signin_cancelled'
  | 'signin_failed'
  | 'signin_not_fresh'
  | 'not_a_parent'
  | 'no_minors'
  | 'no_grant'
  | 'refused'
  | 'unavailable';

export interface SafetyReviewRootOption {
  readonly rootRef: string;
  readonly label: string;
}

export interface SafetyReviewFormValues {
  readonly child: string;
  readonly roots: readonly string[];
  readonly from: string;
  readonly to: string;
  readonly grant: string;
  readonly reason: string;
  readonly childName: string;
}

export type SafetyReviewPage =
  | {
      readonly kind: 'error';
      readonly reason: SafetyReviewPageError;
      readonly refusal?: SafetyReviewRefusal;
    }
  | { readonly kind: 'intro'; readonly host: string }
  | {
      readonly kind: 'form';
      readonly host: string;
      readonly displayName: string;
      readonly children: readonly {
        readonly principalId: PrincipalId;
        readonly displayName: string;
        readonly roots: readonly SafetyReviewRootOption[];
      }[];
      readonly grants: readonly {
        readonly grantId: string;
        readonly label: string;
      }[];
      readonly today: string;
      readonly csrfToken: string;
      readonly problem?: string;
    }
  | {
      readonly kind: 'confirm';
      readonly host: string;
      readonly displayName: string;
      readonly childDisplayName: string;
      readonly roots: readonly string[];
      readonly from: string;
      readonly to: string;
      readonly grantLabel: string;
      readonly values: SafetyReviewFormValues;
      readonly csrfToken: string;
    }
  | {
      readonly kind: 'active';
      readonly host: string;
      readonly childDisplayName: string;
      readonly roots: readonly string[];
      readonly from: string;
      readonly to: string;
      readonly expiresAt: Date;
      readonly csrfToken: string;
    }
  | { readonly kind: 'stopped' };

export type SafetyReviewCookie =
  { readonly value: string; readonly maxAgeSeconds: number } | 'clear';

export type SafetyReviewResponse =
  | {
      readonly kind: 'redirect';
      readonly location: string;
      readonly cookie?: SafetyReviewCookie;
    }
  | {
      readonly kind: 'page';
      readonly status: 200 | 400 | 403 | 409 | 503;
      readonly page: SafetyReviewPage;
      readonly cookie?: SafetyReviewCookie;
    };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sameValue(left: string, right: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(left, 'utf8').digest(),
    createHash('sha256').update(right, 'utf8').digest(),
  );
}

function single(parameters: OAuthParameters, name: string): string | undefined {
  const values = parameters.get(name);
  return values?.length === 1 ? values[0] : undefined;
}

function errorPage(
  status: 400 | 403 | 409 | 503,
  reason: SafetyReviewPageError,
  extra: {
    readonly refusal?: SafetyReviewRefusal;
    readonly cookie?: SafetyReviewCookie;
  } = {},
): SafetyReviewResponse {
  return {
    kind: 'page',
    status,
    page: {
      kind: 'error',
      reason,
      ...(extra.refusal === undefined ? {} : { refusal: extra.refusal }),
    },
    ...(extra.cookie === undefined ? {} : { cookie: extra.cookie }),
  };
}

function shown(page: SafetyReviewPage): SafetyReviewResponse {
  return { kind: 'page', status: 200, page };
}

/** `notion.personal:participant/school` → `school (Notion)`. */
function rootLabel(surface: RegisteredKnowledgeSurface): string {
  const provider =
    surface.provider === 'notion'
      ? 'Notion'
      : surface.provider === 'drive'
        ? 'Google Drive'
        : 'GitHub';
  const slash = surface.containerKey.lastIndexOf('/');
  const key =
    slash > surface.containerKey.indexOf(':') && slash >= 0
      ? surface.containerKey.slice(slash + 1)
      : undefined;
  return `${key ?? 'Whole section'} (${provider})`;
}

function validDay(value: string): boolean {
  if (!isoDay.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function validReason(reason: string): boolean {
  if (reason.trim() !== reason || reason.length < 20 || reason.length > 1_000)
    return false;
  for (const character of reason) {
    const point = character.codePointAt(0) ?? 0;
    if ((point < 32 && point !== 10 && point !== 13) || point === 127)
      return false;
  }
  return reason.isWellFormed();
}

/**
 * A parent's safety review, started and stopped only in the browser
 * (amendment 2026-11-21, 3.3 and 4.6; security review SR-7, SR-8, SR-22).
 * The parent signs in to Google again (`prompt=login`, `max_age`, and a
 * checked `auth_time`), fills a form, reads a warning and confirms. No MCP
 * tool or AI client can reach any of it.
 */
export class SafetyReviewBrowserService {
  private readonly randomBytes: (size: number) => Buffer;
  private readonly callbackUri: string;
  private readonly host: string;

  constructor(
    private readonly config: SafetyReviewBrowserConfig,
    private readonly dependencies: SafetyReviewBrowserDependencies,
  ) {
    if (
      !config.issuer.startsWith('https://') ||
      config.clientId.length === 0 ||
      config.google.clientId.length === 0 ||
      config.google.hostedDomain.length === 0
    ) {
      throw new TypeError('invalid_safety_review_browser_config');
    }
    this.randomBytes = dependencies.randomBytes ?? cryptoRandomBytes;
    this.callbackUri = `${config.issuer}/oauth/google/callback`;
    this.host = new URL(config.issuer).host;
  }

  private secret(): string {
    return this.randomBytes(32).toString('base64url');
  }

  private csrfToken(cookie: string, signInId: string): string {
    return createHash('sha256')
      .update(`fbg-safety-review-csrf\0${cookie}\0${signInId}`, 'utf8')
      .digest('base64url');
  }

  private audit(
    context: RequestContext,
    event: Omit<OAuthAuditEvent, 'requestId' | 'clientId' | 'timestamp'>,
  ): Promise<void> {
    return this.dependencies.audit.record({
      ...event,
      requestId: context.requestId,
      clientId: this.config.clientId,
      timestamp: context.receivedAt,
    });
  }

  private rootsOf(childKey: string): SafetyReviewRootOption[] {
    return this.config.surfaces
      .filter(
        (surface) =>
          surface.scope === 'personal' &&
          surface.ownerPrincipalKey === childKey,
      )
      .map((surface) => ({
        rootRef: surface.containerKey,
        label: rootLabel(surface),
      }));
  }

  /** `GET /safety-review/start`: bind this browser and send it to Google. */
  async start(context: RequestContext): Promise<SafetyReviewResponse> {
    const cookie = this.secret();
    const id = `srs_${this.randomBytes(16).toString('base64url')}`;
    const state = `${safetyReviewStatePrefix}${this.secret()}`;
    const nonce = this.secret();
    const verifier = this.secret() + this.secret();
    try {
      const begun = await this.dependencies.store.beginSignIn({
        id,
        browserBindingHash: sha256Hex(cookie),
        googleStateHash: sha256Hex(state),
        googleNonceHash: sha256Hex(nonce),
        googleCodeVerifier: verifier,
        now: context.receivedAt,
        lifetimeSeconds: signInLifetimeSeconds,
      });
      if (!begun) return errorPage(503, 'unavailable');
      await this.audit(context, {
        eventType: 'auth.confirm.started',
        confirmationId: id,
        reasonCode: 'safety_review_signin',
      });
    } catch {
      return errorPage(503, 'unavailable');
    }
    const query = new URLSearchParams({
      client_id: this.config.google.clientId,
      redirect_uri: this.callbackUri,
      response_type: 'code',
      scope: 'openid email',
      state,
      nonce,
      code_challenge: createHash('sha256')
        .update(verifier, 'ascii')
        .digest('base64url'),
      code_challenge_method: 'S256',
      hd: this.config.google.hostedDomain,
      // SR-7: a real re-authentication, not an account choice.
      prompt: 'login',
      max_age: String(maxAgeSeconds),
    });
    return {
      kind: 'redirect',
      location: `${googleAuthorizationEndpoint}?${query.toString()}`,
      cookie: { value: cookie, maxAgeSeconds: signInLifetimeSeconds },
    };
  }

  /** The Google callback for a safety review sign-in (`state` starts with `r.`). */
  async googleCallback(
    parameters: OAuthParameters,
    cookie: string | undefined,
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<SafetyReviewResponse> {
    const state = single(parameters, 'state');
    if (
      cookie === undefined ||
      state === undefined ||
      !opaqueValue.test(state)
    ) {
      return errorPage(400, 'link_expired');
    }
    const { store } = this.dependencies;
    const now = context.receivedAt;
    const binding = sha256Hex(cookie);
    let pending: Awaited<ReturnType<SafetyReviewStore['findPendingSignIn']>>;
    try {
      pending = await store.findPendingSignIn(sha256Hex(state), binding, now);
    } catch {
      return errorPage(503, 'unavailable');
    }
    if (pending === null) return errorPage(400, 'link_expired');

    const refuse = async (
      status: 400 | 403 | 503,
      reason: SafetyReviewPageError,
      reasonCode: string,
      principalId?: PrincipalId,
    ): Promise<SafetyReviewResponse> => {
      try {
        await store.failSignIn(pending.id, now);
        await this.audit(context, {
          eventType: 'auth.confirm.refused',
          confirmationId: pending.id,
          reasonCode,
          ...(principalId === undefined ? {} : { principalId }),
        });
      } catch {
        return errorPage(503, 'unavailable', { cookie: 'clear' });
      }
      return errorPage(status, reason, { cookie: 'clear' });
    };

    if (parameters.has('error')) {
      return refuse(403, 'signin_cancelled', 'safety_review_signin_cancelled');
    }
    const code = single(parameters, 'code');
    for (const values of parameters.values()) {
      if (values.length > 1) {
        return refuse(400, 'invalid_request', 'safety_review_invalid_callback');
      }
    }
    if (code === undefined || !opaqueValue.test(code)) {
      return refuse(400, 'invalid_request', 'safety_review_invalid_callback');
    }

    let authenticated: Awaited<
      ReturnType<AuthenticationService['authenticate']>
    >;
    try {
      const idToken = await this.dependencies.googleCodes.exchangeCode(
        {
          code,
          codeVerifier: pending.googleCodeVerifier,
          redirectUri: this.callbackUri,
        },
        signal,
      );
      const nonceHash = pending.googleNonceHash;
      const signIn = this.dependencies.signIn;
      authenticated = await new AuthenticationService(
        { verify: (token, ctx) => signIn.verifySignIn(token, ctx, nonceHash) },
        this.dependencies.bindings,
      ).authenticate(idToken, context);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'unauthenticated') {
        return refuse(403, 'signin_failed', 'safety_review_signin_failed');
      }
      return refuse(503, 'unavailable', 'safety_review_signin_unavailable');
    }
    const { principal, identity } = authenticated;
    // SR-7: Google authenticated the person just now, or nothing starts.
    const authTime = identity.authTime;
    if (
      authTime === undefined ||
      now.getTime() - authTime.getTime() >
        (maxAgeSeconds + authTimeLeewaySeconds) * 1_000
    ) {
      return refuse(
        403,
        'signin_not_fresh',
        'safety_review_signin_not_fresh',
        principal.id,
      );
    }
    if (principal.role === 'family_participant') {
      return refuse(
        403,
        'not_a_parent',
        'safety_review_not_parent',
        principal.id,
      );
    }
    try {
      const recorded = await store.recordSignIn({
        id: pending.id,
        browserBindingHash: binding,
        principalId: principal.id,
        authTime,
        csrfTokenHash: sha256Hex(this.csrfToken(cookie, pending.id)),
        now,
      });
      if (!recorded) return errorPage(400, 'link_expired', { cookie: 'clear' });
    } catch {
      return errorPage(503, 'unavailable');
    }
    return {
      kind: 'redirect',
      location: `${this.config.issuer}/safety-review`,
    };
  }

  private async signedIn(
    cookie: string | undefined,
    now: Date,
  ): Promise<SignedInSafetyReviewer | null> {
    if (cookie === undefined) return null;
    return this.dependencies.store.findSignedIn(sha256Hex(cookie), now);
  }

  private activePage(
    review: ActiveSafetyReview,
    childDisplayName: string,
    csrfToken: string,
  ): SafetyReviewPage {
    const labels = new Map(
      this.rootsOf(review.childKey).map((root) => [root.rootRef, root.label]),
    );
    return {
      kind: 'active',
      host: this.host,
      childDisplayName,
      roots: review.rootRefs.map((ref) => labels.get(ref) ?? ref),
      from: review.rangeStart.toISOString().slice(0, 10),
      to: new Date(review.rangeEnd.getTime() - dayMs)
        .toISOString()
        .slice(0, 10),
      expiresAt: review.expiresAt,
      csrfToken,
    };
  }

  private formPage(
    reviewer: SignedInSafetyReviewer,
    options: SafetyReviewOptions,
    csrfToken: string,
    now: Date,
  ): Extract<SafetyReviewPage, { readonly kind: 'form' }> {
    return {
      kind: 'form',
      host: this.host,
      displayName: reviewer.displayName,
      children: options.minors.map((minor) => ({
        principalId: minor.principalId,
        displayName: minor.displayName,
        roots: this.rootsOf(minor.key),
      })),
      grants: options.grants.map((grant) => ({
        grantId: grant.grantId,
        label: `${grant.clientId}, connected ${grant.createdAt
          .toISOString()
          .slice(0, 10)}`,
      })),
      today: now.toISOString().slice(0, 10),
      csrfToken,
    };
  }

  private async childName(
    reviewer: SignedInSafetyReviewer,
    review: ActiveSafetyReview,
    now: Date,
  ): Promise<string> {
    const options = await this.dependencies.store.listReviewOptions(
      reviewer.principalId,
      now,
    );
    return (
      options.minors.find(
        (minor) => minor.principalId === review.childPrincipalId,
      )?.displayName ?? review.childKey
    );
  }

  /** `GET /safety-review`: the live review, the form, or the sign-in link. */
  async page(
    cookie: string | undefined,
    context: RequestContext,
  ): Promise<SafetyReviewResponse> {
    const now = context.receivedAt;
    try {
      const reviewer = await this.signedIn(cookie, now);
      if (reviewer === null || cookie === undefined) {
        return shown({ kind: 'intro', host: this.host });
      }
      const csrf = this.csrfToken(cookie, reviewer.id);
      const active = await this.dependencies.store.findActiveReviewForParent(
        reviewer.principalId,
        now,
      );
      if (active !== null) {
        return shown(
          this.activePage(
            active,
            await this.childName(reviewer, active, now),
            csrf,
          ),
        );
      }
      // A new review always needs a new fresh sign-in.
      if (reviewer.consumed) {
        return shown({ kind: 'intro', host: this.host });
      }
      const options = await this.dependencies.store.listReviewOptions(
        reviewer.principalId,
        now,
      );
      if (options.minors.length === 0) return errorPage(409, 'no_minors');
      if (options.grants.length === 0) return errorPage(409, 'no_grant');
      return shown(this.formPage(reviewer, options, csrf, now));
    } catch {
      return errorPage(503, 'unavailable');
    }
  }

  /** `POST /safety-review`: step `review` shows the warning, `start` starts. */
  async submit(
    form: OAuthParameters,
    cookie: string | undefined,
    context: RequestContext,
  ): Promise<SafetyReviewResponse> {
    const now = context.receivedAt;
    let reviewer: SignedInSafetyReviewer | null;
    try {
      reviewer = await this.signedIn(cookie, now);
    } catch {
      return errorPage(503, 'unavailable');
    }
    if (reviewer === null || cookie === undefined || reviewer.consumed) {
      return errorPage(400, 'link_expired');
    }
    const csrf = single(form, 'csrf_token');
    const expected = this.csrfToken(cookie, reviewer.id);
    if (
      csrf === undefined ||
      !opaqueValue.test(csrf) ||
      !sameValue(csrf, expected)
    ) {
      return errorPage(403, 'invalid_request');
    }
    const step = single(form, 'step');
    if (step !== 'review' && step !== 'start') {
      return errorPage(400, 'invalid_request');
    }
    // SR-7: the sign-in that starts a review is still recent.
    if (
      now.getTime() - reviewer.authTime.getTime() >
      signInLifetimeSeconds * 1_000
    ) {
      return errorPage(403, 'signin_not_fresh');
    }
    let options: SafetyReviewOptions;
    try {
      options = await this.dependencies.store.listReviewOptions(
        reviewer.principalId,
        now,
      );
    } catch {
      return errorPage(503, 'unavailable');
    }

    const values = {
      child: single(form, 'child'),
      roots: form.get('root') ?? [],
      from: single(form, 'from'),
      to: single(form, 'to'),
      grant: single(form, 'grant'),
      reason: single(form, 'reason'),
      childName: single(form, 'child_name'),
    };
    const problem = (text: string): SafetyReviewResponse => ({
      kind: 'page',
      status: 400,
      page: {
        ...this.formPage(reviewer, options, expected, now),
        problem: text,
      },
    });
    const child = options.minors.find(
      (minor) => minor.principalId === values.child,
    );
    if (child === undefined) return problem('Choose a child.');
    const allowedRoots = new Set(
      this.rootsOf(child.key).map((root) => root.rootRef),
    );
    const roots = [...new Set(values.roots)];
    if (
      roots.length === 0 ||
      roots.length !== values.roots.length ||
      roots.length > 20 ||
      roots.some((root) => !allowedRoots.has(root))
    ) {
      return problem('Choose at least one part of the section.');
    }
    const today = now.toISOString().slice(0, 10);
    const { from, to } = values;
    if (
      from === undefined ||
      to === undefined ||
      !validDay(from) ||
      !validDay(to) ||
      from > to ||
      to > today ||
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
        dayMs >=
        maximumRangeDays
    ) {
      return problem(
        'Choose a date range of up to a year, ending today or earlier.',
      );
    }
    const grant = options.grants.find(
      (entry) => entry.grantId === values.grant,
    );
    if (grant === undefined) return problem('Choose one connected AI tool.');
    const reason = values.reason;
    if (reason === undefined || !validReason(reason)) {
      return problem('Write the specific reason, 20 to 1,000 characters.');
    }
    if (
      values.childName?.trim().toLocaleLowerCase() !==
      child.displayName.toLocaleLowerCase()
    ) {
      return problem("Type the child's name to confirm.");
    }
    const labels = new Map(
      this.rootsOf(child.key).map((root) => [root.rootRef, root.label]),
    );
    const grantLabel = `${grant.clientId}, connected ${grant.createdAt
      .toISOString()
      .slice(0, 10)}`;

    if (step === 'review') {
      return shown({
        kind: 'confirm',
        host: this.host,
        displayName: reviewer.displayName,
        childDisplayName: child.displayName,
        roots: roots.map((root) => labels.get(root) ?? root),
        from,
        to,
        grantLabel,
        values: {
          child: child.principalId,
          roots,
          from,
          to,
          grant: grant.grantId,
          reason,
          childName: values.childName,
        },
        csrfToken: expected,
      });
    }
    if (single(form, 'acknowledge') !== 'yes') {
      return problem('Confirm that you have read the warning.');
    }

    let outcome: Awaited<ReturnType<SafetyReviewStore['startReview']>>;
    try {
      outcome = await this.dependencies.store.startReview({
        id: `srv_${this.randomBytes(16).toString('base64url')}`,
        signInId: reviewer.id,
        parentPrincipalId: reviewer.principalId,
        childPrincipalId: child.principalId,
        grantId: grant.grantId,
        rootRefs: roots,
        rangeStart: from,
        rangeEnd: to,
        reason,
        requestId: context.requestId,
        clientId: this.config.clientId,
        now,
        cooldownMs,
        dailyCap,
      });
    } catch {
      return errorPage(503, 'unavailable');
    }
    if (outcome.kind === 'refused') {
      return errorPage(409, 'refused', { refusal: outcome.reason });
    }
    return shown(this.activePage(outcome.review, child.displayName, expected));
  }

  /** `POST /safety-review/stop`: ends the parent's live review now. */
  async stop(
    form: OAuthParameters,
    cookie: string | undefined,
    context: RequestContext,
  ): Promise<SafetyReviewResponse> {
    const now = context.receivedAt;
    let reviewer: SignedInSafetyReviewer | null;
    try {
      reviewer = await this.signedIn(cookie, now);
    } catch {
      return errorPage(503, 'unavailable');
    }
    if (reviewer === null || cookie === undefined) {
      return errorPage(400, 'link_expired');
    }
    const csrf = single(form, 'csrf_token');
    if (
      csrf === undefined ||
      !opaqueValue.test(csrf) ||
      !sameValue(csrf, this.csrfToken(cookie, reviewer.id))
    ) {
      return errorPage(403, 'invalid_request');
    }
    try {
      await this.dependencies.store.stopReview({
        parentPrincipalId: reviewer.principalId,
        requestId: context.requestId,
        clientId: this.config.clientId,
        now,
      });
    } catch {
      return errorPage(503, 'unavailable');
    }
    return {
      kind: 'page',
      status: 200,
      page: { kind: 'stopped' },
      cookie: 'clear',
    };
  }
}
