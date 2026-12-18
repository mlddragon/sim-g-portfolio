import {
  createHash,
  randomBytes as cryptoRandomBytes,
  timingSafeEqual,
} from 'node:crypto';

import { DomainError } from '../domain/errors.js';
import type {
  ApprovalRequestId,
  ElevationChallengeId,
  PrincipalId,
} from '../domain/identifiers.js';
import type { BrainOperationName } from '../domain/operations.js';
import type { BrainPrincipal } from '../domain/principal.js';
import type { RequestContext } from '../domain/request-context.js';
import type { BrowserConfirmationStore } from '../ports/browser-confirmation-store.js';
import type { GoogleCodeExchange } from '../ports/google-code-exchange.js';
import type {
  OAuthAuditEvent,
  OAuthAuditRecorder,
} from '../ports/oauth-audit.js';
import {
  AuthenticationService,
  type PrincipalBindingStore,
} from './authentication-service.js';
import type {
  OAuthParameters,
  SignInVerifier,
} from './oauth-authorization-service.js';
import type { FindingReadout } from './reconciliation-service.js';

/** Google's `state` for a confirm sign-in starts with this; the callback route dispatches on it. */
export const confirmStatePrefix = 'c.';

const mcpChallengeLifetimeSeconds = 600;
const approvalConfirmationLifetimeSeconds = 600;
const googleAuthorizationEndpoint =
  'https://accounts.google.com/o/oauth2/v2/auth';
const confirmationIdPattern = /^bcf_[A-Za-z0-9_-]{22}$/u;
const opaqueValue = /^[\x21-\x7E]{1,512}$/u;

export interface BrowserConfirmationConfig {
  readonly issuer: string;
  /** The ChatGPT client ID, carried on `auth.confirm.*` audit events. */
  readonly clientId: string;
  readonly google: { readonly clientId: string; readonly hostedDomain: string };
}

export interface BrowserConfirmationDependencies {
  readonly store: BrowserConfirmationStore;
  readonly googleCodes: GoogleCodeExchange;
  readonly signIn: SignInVerifier;
  readonly bindings: PrincipalBindingStore;
  readonly audit: OAuthAuditRecorder;
  readonly randomBytes?: (size: number) => Buffer;
  /**
   * Describes the record an owner-bound adoption confirmation names, so the
   * page shows what is being adopted (owner request 2026-11-18).
   */
  readonly describeFinding?: (
    findingId: string,
    signal: AbortSignal,
  ) => Promise<FindingReadout | null>;
}

export type ConfirmPageError =
  | 'invalid_request'
  | 'link_expired'
  | 'signin_cancelled'
  | 'signin_failed'
  | 'wrong_person'
  | 'unavailable';

export type ConfirmPage =
  | { readonly kind: 'error'; readonly reason: ConfirmPageError }
  | {
      readonly kind: 'confirm';
      /** The gateway's host, which the person checks in the address bar. */
      readonly host: string;
      readonly displayName: string;
      readonly request:
        | {
            readonly kind: 'elevation';
            readonly operation: BrainOperationName;
            readonly targetCount: number;
            readonly targetPaths: readonly string[];
          }
        | {
            readonly kind: 'approval';
            readonly action: string;
            readonly safeTargetDescription: string;
            readonly requestedByDisplayName: string;
          }
        | {
            readonly kind: 'reconciliation';
            readonly findingKind: 'unmanaged' | 'drifted' | 'unknown_operation';
            readonly provider: 'notion' | 'drive';
            readonly rootRef: string;
            /** The record being adopted (owner request 2026-11-18), when known. */
            readonly readout?: FindingReadout;
          };
      readonly expiresAt: Date;
      readonly csrfToken: string;
    }
  | {
      readonly kind: 'done';
      readonly decision: 'confirm' | 'cancel';
      /**
       * For an approval or adoption: whether Confirm finished it on the spot
       * (owner decision 2026-12-10). Absent for elevated changes, which the
       * model still completes.
       */
      readonly completed?: boolean;
    };

/** What a Confirm press can finish by itself: no content waits on the model. */
export type CompletableTarget =
  | { readonly kind: 'approval'; readonly approvalRequestId: ApprovalRequestId }
  | { readonly kind: 'reconciliation'; readonly findingId: string };

/**
 * Finishes an approval or adoption when its person presses Confirm (owner
 * decision 2026-12-10), through the same consume-then-resolve path the
 * model's retry uses. True when it finished; false leaves it to the model.
 */
export interface ConfirmationCompleter {
  complete(
    target: CompletableTarget,
    principalId: PrincipalId,
    confirmation: {
      readonly id: string;
      /** The gateway that verified the person, and the ChatGPT client. */
      readonly issuer: string;
      readonly clientId: string;
    },
    context: RequestContext,
  ): Promise<boolean>;
}

export type ConfirmCookie =
  { readonly value: string; readonly maxAgeSeconds: number } | 'clear';

export type ConfirmResponse =
  | {
      readonly kind: 'redirect';
      readonly location: string;
      readonly cookie?: ConfirmCookie;
    }
  | {
      readonly kind: 'page';
      readonly status: 200 | 400 | 403 | 503;
      readonly page: ConfirmPage;
      readonly cookie?: ConfirmCookie;
    };

export interface ConfirmationLink {
  readonly confirmationId: string;
  readonly confirmUrl: string;
  readonly expiresAt: Date;
}

export interface ElevationConfirmationLink {
  readonly confirmationId: string;
  readonly confirmUrl: string;
  readonly expiresAt: Date;
}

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

function hasRepeats(parameters: OAuthParameters): boolean {
  for (const values of parameters.values()) {
    if (values.length > 1) return true;
  }
  return false;
}

function errorPage(
  status: 400 | 403 | 503,
  reason: ConfirmPageError,
  cookie?: ConfirmCookie,
): ConfirmResponse {
  return {
    kind: 'page',
    status,
    page: { kind: 'error', reason },
    ...(cookie === undefined ? {} : { cookie }),
  };
}

/**
 * Browser confirmation of elevated operations reached through MCP (14b
 * design, section 4). The model only ever sees a link; the person opens it,
 * signs in with Google as the challenge's own principal, sees the frozen
 * operation and confirms. The model's retry then proceeds on that proof.
 */
export class BrowserConfirmationService {
  private readonly randomBytes: (size: number) => Buffer;
  private readonly callbackUri: string;
  private completer: ConfirmationCompleter | undefined;

  constructor(
    private readonly config: BrowserConfirmationConfig,
    private readonly dependencies: BrowserConfirmationDependencies,
  ) {
    if (
      !config.issuer.startsWith('https://') ||
      config.clientId.length === 0 ||
      config.google.clientId.length === 0 ||
      config.google.hostedDomain.length === 0
    ) {
      throw new TypeError('invalid_browser_confirmation_config');
    }
    this.randomBytes = dependencies.randomBytes ?? cryptoRandomBytes;
    this.callbackUri = `${config.issuer}/oauth/google/callback`;
  }

  private secret(): string {
    return this.randomBytes(32).toString('base64url');
  }

  /** Best effort: the page still renders, more plainly, without it. */
  private async readout(
    findingId: string,
  ): Promise<{ readonly readout?: FindingReadout }> {
    const describe = this.dependencies.describeFinding;
    if (describe === undefined) return {};
    try {
      const readout = await describe(findingId, AbortSignal.timeout(5_000));
      return readout === null ? {} : { readout };
    } catch {
      return {};
    }
  }

  private csrfToken(cookie: string, confirmationId: string): string {
    return createHash('sha256')
      .update(`fbg-confirm-csrf\0${cookie}\0${confirmationId}`, 'utf8')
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

  /**
   * Called by the MCP transport for an `elevation_required` result: extends
   * the principal's challenge to 10 minutes and returns the confirm link.
   */
  async createForElevation(
    principal: Pick<BrainPrincipal, 'id'>,
    challengeId: ElevationChallengeId,
    now: Date,
  ): Promise<ElevationConfirmationLink> {
    const confirmationId = `bcf_${this.randomBytes(16).toString('base64url')}`;
    const created = await this.dependencies.store.createElevationConfirmation({
      id: confirmationId,
      principalId: principal.id,
      challengeId,
      lifetimeSeconds: mcpChallengeLifetimeSeconds,
      now,
    });
    if (created === null) {
      throw new DomainError('elevation_required', false, {
        reason: 'elevation_operation_mismatch',
      });
    }
    return {
      confirmationId,
      confirmUrl: `${this.config.issuer}/confirm/${confirmationId}`,
      expiresAt: created.expiresAt,
    };
  }

  /**
   * Called by the MCP transport for an approve without a confirmation: a
   * link for the calling parent, bound to the approval. Null when the caller
   * cannot confirm it (not an active parent, the requester, or not pending).
   */
  async createForApproval(
    principal: Pick<BrainPrincipal, 'id'>,
    approvalRequestId: ApprovalRequestId,
    now: Date,
  ): Promise<ConfirmationLink | null> {
    const confirmationId = `bcf_${this.randomBytes(16).toString('base64url')}`;
    const created = await this.dependencies.store.createApprovalConfirmation({
      id: confirmationId,
      principalId: principal.id,
      approvalRequestId,
      lifetimeSeconds: approvalConfirmationLifetimeSeconds,
      now,
    });
    return created === null
      ? null
      : {
          confirmationId,
          confirmUrl: `${this.config.issuer}/confirm/${confirmationId}`,
          expiresAt: created.expiresAt,
        };
  }

  /**
   * Lets Confirm finish approvals and adoptions. Set once at startup, after
   * the operations it calls exist.
   */
  completeWith(completer: ConfirmationCompleter): void {
    if (this.completer !== undefined) {
      throw new TypeError('confirmation_completer_already_set');
    }
    this.completer = completer;
  }

  /** Whether this person's Confirm already finished this approval or finding. */
  confirmedInBrowser(
    principal: Pick<BrainPrincipal, 'id'>,
    target: CompletableTarget,
  ): Promise<boolean> {
    return this.dependencies.store.hasUsedConfirmation({
      principalId: principal.id,
      ...target,
    });
  }

  /** Consumes the caller's browser confirmation of this approval, once. */
  consumeApproval(
    principal: Pick<BrainPrincipal, 'id'>,
    approvalRequestId: ApprovalRequestId,
    now: Date,
  ): Promise<boolean> {
    return this.dependencies.store.consumeApprovalConfirmation({
      principalId: principal.id,
      approvalRequestId,
      now,
    });
  }

  /**
   * Called by the MCP transport when the owner asks to adopt a finding
   * without a confirmation: a link bound to that finding. Null when the
   * finding is not open or the caller is not the active owner.
   */
  async createForReconciliation(
    principal: Pick<BrainPrincipal, 'id'>,
    findingId: string,
    now: Date,
  ): Promise<ConfirmationLink | null> {
    const confirmationId = `bcf_${this.randomBytes(16).toString('base64url')}`;
    const created =
      await this.dependencies.store.createReconciliationConfirmation({
        id: confirmationId,
        principalId: principal.id,
        findingId,
        lifetimeSeconds: approvalConfirmationLifetimeSeconds,
        now,
      });
    return created === null
      ? null
      : {
          confirmationId,
          confirmUrl: `${this.config.issuer}/confirm/${confirmationId}`,
          expiresAt: created.expiresAt,
        };
  }

  /** Consumes the owner's browser confirmation of adopting this finding. */
  consumeReconciliation(
    principal: Pick<BrainPrincipal, 'id'>,
    findingId: string,
    now: Date,
  ): Promise<boolean> {
    return this.dependencies.store.consumeReconciliationConfirmation({
      principalId: principal.id,
      findingId,
      now,
    });
  }

  /** `GET /confirm/<id>`: bind this browser and send it to Google. */
  async start(
    confirmationId: string,
    context: RequestContext,
  ): Promise<ConfirmResponse> {
    if (!confirmationIdPattern.test(confirmationId)) {
      return errorPage(400, 'link_expired');
    }
    const now = context.receivedAt;
    const cookie = this.secret();
    const googleState = `${confirmStatePrefix}${this.secret()}`;
    const nonce = this.secret();
    const verifier = this.secret() + this.secret();
    try {
      const begun = await this.dependencies.store.beginSignIn({
        id: confirmationId,
        browserBindingHash: sha256Hex(cookie),
        googleStateHash: sha256Hex(googleState),
        googleNonceHash: sha256Hex(nonce),
        googleCodeVerifier: verifier,
        now,
      });
      if (!begun) {
        await this.audit(context, {
          eventType: 'auth.confirm.expired',
          confirmationId,
          reasonCode: 'unknown_decided_or_expired',
        });
        return errorPage(400, 'link_expired');
      }
      await this.audit(context, {
        eventType: 'auth.confirm.started',
        confirmationId,
      });
    } catch {
      return errorPage(503, 'unavailable');
    }
    const query = new URLSearchParams({
      client_id: this.config.google.clientId,
      redirect_uri: this.callbackUri,
      response_type: 'code',
      scope: 'openid email',
      state: googleState,
      nonce,
      code_challenge: createHash('sha256')
        .update(verifier, 'ascii')
        .digest('base64url'),
      code_challenge_method: 'S256',
      hd: this.config.google.hostedDomain,
      prompt: 'select_account',
    });
    return {
      kind: 'redirect',
      location: `${googleAuthorizationEndpoint}?${query.toString()}`,
      cookie: { value: cookie, maxAgeSeconds: 600 },
    };
  }

  /** The Google callback for a confirm sign-in (`state` starts with `c.`). */
  async googleCallback(
    parameters: OAuthParameters,
    cookie: string | undefined,
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<ConfirmResponse> {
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
    const browserBindingHash = sha256Hex(cookie);
    let pending: Awaited<
      ReturnType<BrowserConfirmationStore['findPendingSignIn']>
    >;
    try {
      pending = await store.findPendingSignIn(
        sha256Hex(state),
        browserBindingHash,
        now,
      );
    } catch {
      return errorPage(503, 'unavailable');
    }
    if (pending === null) return errorPage(400, 'link_expired');

    const refuse = async (
      status: 400 | 403 | 503,
      reason: ConfirmPageError,
      reasonCode: string,
      principalId?: PrincipalId,
    ): Promise<ConfirmResponse> => {
      try {
        await store.failSignIn(pending.id, now);
        await this.audit(context, {
          eventType: 'auth.confirm.refused',
          confirmationId: pending.id,
          reasonCode,
          ...(principalId === undefined ? {} : { principalId }),
        });
      } catch {
        return errorPage(503, 'unavailable', 'clear');
      }
      return errorPage(status, reason, 'clear');
    };

    if (parameters.has('error')) {
      return refuse(403, 'signin_cancelled', 'google_signin_cancelled');
    }
    const code = single(parameters, 'code');
    if (
      hasRepeats(parameters) ||
      code === undefined ||
      !opaqueValue.test(code)
    ) {
      return refuse(400, 'invalid_request', 'invalid_callback');
    }

    let principalId: PrincipalId;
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
      const authenticated = await new AuthenticationService(
        { verify: (token, ctx) => signIn.verifySignIn(token, ctx, nonceHash) },
        this.dependencies.bindings,
      ).authenticate(idToken, context);
      principalId = authenticated.principal.id;
    } catch (error) {
      if (error instanceof DomainError && error.code === 'unauthenticated') {
        const reason = error.details['reason'];
        return refuse(
          403,
          'signin_failed',
          typeof reason === 'string' ? reason : 'identity_verification_failed',
        );
      }
      return refuse(503, 'unavailable', 'signin_unavailable');
    }
    // Only the challenge's own principal may confirm it.
    if (principalId !== pending.principalId) {
      return refuse(403, 'wrong_person', 'wrong_principal', principalId);
    }

    try {
      const recorded = await store.recordSignIn({
        id: pending.id,
        browserBindingHash,
        csrfTokenHash: sha256Hex(this.csrfToken(cookie, pending.id)),
        now,
      });
      if (!recorded) return errorPage(400, 'link_expired', 'clear');
    } catch {
      return errorPage(503, 'unavailable');
    }
    return { kind: 'redirect', location: `${this.config.issuer}/confirm` };
  }

  /** `GET /confirm`: the frozen operation and the Confirm and Cancel form. */
  async page(
    cookie: string | undefined,
    context: RequestContext,
  ): Promise<ConfirmResponse> {
    if (cookie === undefined) return errorPage(400, 'link_expired');
    let details: Awaited<ReturnType<BrowserConfirmationStore['findSignedIn']>>;
    try {
      details = await this.dependencies.store.findSignedIn(
        sha256Hex(cookie),
        context.receivedAt,
      );
    } catch {
      return errorPage(503, 'unavailable');
    }
    if (details === null) return errorPage(400, 'link_expired');
    return {
      kind: 'page',
      status: 200,
      page: {
        kind: 'confirm',
        host: new URL(this.config.issuer).host,
        displayName: details.principalDisplayName,
        request:
          details.kind === 'elevation'
            ? {
                kind: 'elevation',
                operation: details.operation,
                targetCount: details.targetCount,
                targetPaths: details.targetPaths,
              }
            : details.kind === 'reconciliation'
              ? {
                  kind: 'reconciliation',
                  findingKind: details.findingKind,
                  provider: details.provider,
                  rootRef: details.rootRef,
                  ...(await this.readout(details.findingId)),
                }
              : {
                  kind: 'approval',
                  action: details.action,
                  safeTargetDescription: details.safeTargetDescription,
                  requestedByDisplayName: details.requestedByDisplayName,
                },
        expiresAt: details.expiresAt,
        csrfToken: this.csrfToken(cookie, details.id),
      },
    };
  }

  /** `POST /confirm`: confirm or cancel, once. */
  async decide(
    form: OAuthParameters,
    cookie: string | undefined,
    context: RequestContext,
  ): Promise<ConfirmResponse> {
    if (cookie === undefined) return errorPage(400, 'link_expired');
    const decision = single(form, 'decision');
    const csrf = single(form, 'csrf_token');
    if (
      hasRepeats(form) ||
      (decision !== 'confirm' && decision !== 'cancel') ||
      csrf === undefined ||
      !opaqueValue.test(csrf)
    ) {
      return errorPage(400, 'invalid_request');
    }
    const { store } = this.dependencies;
    const now = context.receivedAt;
    const browserBindingHash = sha256Hex(cookie);
    let decided: Awaited<ReturnType<BrowserConfirmationStore['decide']>>;
    let id: string;
    let target: CompletableTarget | undefined;
    try {
      const details = await store.findSignedIn(browserBindingHash, now);
      if (details === null) return errorPage(400, 'link_expired', 'clear');
      id = details.id;
      target =
        details.kind === 'approval'
          ? { kind: 'approval', approvalRequestId: details.approvalRequestId }
          : details.kind === 'reconciliation'
            ? { kind: 'reconciliation', findingId: details.findingId }
            : undefined;
      if (!sameValue(csrf, this.csrfToken(cookie, id))) {
        return errorPage(403, 'invalid_request');
      }
      decided = await store.decide({
        id,
        browserBindingHash,
        csrfTokenHash: sha256Hex(csrf),
        decision,
        now,
      });
    } catch {
      return errorPage(503, 'unavailable');
    }
    if (decided === null) return errorPage(400, 'link_expired', 'clear');
    try {
      await this.audit(context, {
        eventType:
          decision === 'confirm'
            ? 'auth.confirm.confirmed'
            : 'auth.confirm.cancelled',
        confirmationId: id,
        principalId: decided.principalId,
      });
    } catch {
      // No unaudited confirmation stays usable.
      try {
        await store.withdraw(id, now);
      } catch {
        // The confirmation expires within 10 minutes regardless.
      }
      return errorPage(503, 'unavailable', 'clear');
    }
    let completed: boolean | undefined;
    if (decision === 'confirm' && target !== undefined) {
      completed = false;
      if (this.completer !== undefined) {
        try {
          completed = await this.completer.complete(
            target,
            decided.principalId,
            {
              id,
              issuer: this.config.issuer,
              clientId: this.config.clientId,
            },
            context,
          );
        } catch {
          // Left to the model, as before: its retry reports or finishes it.
          completed = false;
        }
      }
    }
    return {
      kind: 'page',
      status: 200,
      page: {
        kind: 'done',
        decision,
        ...(completed === undefined ? {} : { completed }),
      },
      cookie: 'clear',
    };
  }
}
