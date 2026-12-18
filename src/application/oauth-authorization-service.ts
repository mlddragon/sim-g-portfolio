import {
  createHash,
  randomBytes as cryptoRandomBytes,
  timingSafeEqual,
} from 'node:crypto';

import { DomainError } from '../domain/errors.js';
import type { VerifiedExternalIdentity } from '../domain/principal.js';
import type { RequestContext } from '../domain/request-context.js';
import type { Clock } from '../ports/clock.js';
import type { GoogleCodeExchange } from '../ports/google-code-exchange.js';
import type {
  OAuthAuditEvent,
  OAuthAuditRecorder,
} from '../ports/oauth-audit.js';
import {
  defaultOAuthSweepRetention,
  type OAuthStateStore,
} from '../ports/oauth-state-store.js';
import {
  AuthenticationService,
  type PrincipalBindingStore,
} from './authentication-service.js';

/** Query or form parameters, every value kept so repeats can be refused. */
export type OAuthParameters = ReadonlyMap<string, readonly string[]>;

export interface OAuthServiceConfig {
  readonly issuer: string;
  readonly resource: string;
  readonly client: {
    readonly clientId: string;
    readonly redirectUri: string;
    /** SHA-256 of the ChatGPT client secret, lower-case hex. */
    readonly clientSecretHash: string;
  };
  readonly google: {
    /** The Google OAuth web client, `identity.audience`. */
    readonly clientId: string;
    readonly hostedDomain: string;
  };
  readonly lifetimes: {
    readonly accessTokenSeconds: number;
    readonly refreshIdleSeconds: number;
    readonly grantMaxSeconds: number;
  };
}

export interface SignInVerifier {
  verifySignIn(
    token: string,
    requestContext: RequestContext,
    expectedNonceHash: string,
  ): Promise<VerifiedExternalIdentity>;
}

export interface OAuthServiceDependencies {
  readonly store: OAuthStateStore;
  readonly googleCodes: GoogleCodeExchange;
  readonly signIn: SignInVerifier;
  readonly bindings: PrincipalBindingStore;
  readonly audit: OAuthAuditRecorder;
  readonly clock: Clock;
  readonly randomBytes?: (size: number) => Buffer;
}

export type OAuthPageError =
  | 'invalid_client'
  | 'invalid_redirect'
  | 'invalid_request'
  | 'request_expired'
  | 'signin_cancelled'
  | 'signin_failed'
  | 'unavailable';

export type OAuthPage =
  | { readonly kind: 'error'; readonly reason: OAuthPageError }
  | {
      readonly kind: 'consent';
      readonly displayName: string;
      readonly csrfToken: string;
      readonly replacesConnectionFrom?: Date;
    };

export type OAuthCookie =
  { readonly value: string; readonly maxAgeSeconds: number } | 'clear';

export type BrowserResponse =
  | {
      readonly kind: 'redirect';
      readonly location: string;
      readonly cookie?: OAuthCookie;
    }
  | {
      readonly kind: 'page';
      readonly status: 200 | 400 | 403 | 503;
      readonly page: OAuthPage;
      readonly cookie?: OAuthCookie;
    };

export interface TokenEndpointResponse {
  readonly status: 200 | 400 | 401 | 503;
  readonly body: Readonly<Record<string, string | number>>;
  /** A failed Basic credential is answered with a Basic challenge. */
  readonly basicChallenge?: boolean;
}

const requestLifetimeMs = 600_000;
const codeLifetimeMs = 60_000;
const predecessorWindowMs = 60_000;
const sweepIntervalMs = 3_600_000;
const requestLimits = { perAddress: 3, total: 200 } as const;
const scope = 'family_brain';
const googleAuthorizationEndpoint =
  'https://accounts.google.com/o/oauth2/v2/auth';

const printableState = /^[\x20-\x7E]{1,512}$/u;
const s256Challenge = /^[A-Za-z0-9_-]{43}$/u;
const pkceVerifier = /^[A-Za-z0-9._~-]{43,128}$/u;
const opaqueValue = /^[\x21-\x7E]{1,512}$/u;
const sha256HexPattern = /^[0-9a-f]{64}$/u;

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Base64Url(value: string): string {
  return createHash('sha256').update(value, 'ascii').digest('base64url');
}

function sameHash(value: string, expectedHex: string): boolean {
  if (!sha256HexPattern.test(expectedHex)) return false;
  return timingSafeEqual(
    createHash('sha256').update(value, 'utf8').digest(),
    Buffer.from(expectedHex, 'hex'),
  );
}

function sameValue(left: string, right: string): boolean {
  const a = createHash('sha256').update(left, 'utf8').digest();
  const b = createHash('sha256').update(right, 'utf8').digest();
  return timingSafeEqual(a, b);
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

function withQuery(base: string, query: Record<string, string>): string {
  return `${base}?${new URLSearchParams(query).toString()}`;
}

function page(
  status: 200 | 400 | 403 | 503,
  reason: OAuthPageError,
  cookie?: OAuthCookie,
): BrowserResponse {
  return {
    kind: 'page',
    status,
    page: { kind: 'error', reason },
    ...(cookie === undefined ? {} : { cookie }),
  };
}

function tokenError(
  status: 400 | 401 | 503,
  error: string,
  basicChallenge = false,
): TokenEndpointResponse {
  return {
    status,
    body: { error },
    ...(basicChallenge ? { basicChallenge } : {}),
  };
}

type ClientAuthentication =
  | { readonly ok: true }
  | { readonly ok: false; readonly response: TokenEndpointResponse };

/**
 * The ChatGPT connector's authorization server (14b design, 5.2 to 5.4), free
 * of HTTP framework types: each method takes parsed parameters and the
 * browser-binding cookie, and returns what to send. Nothing is stored and
 * nothing is audited until the client and its exact redirect URI are valid.
 */
export class OAuthAuthorizationService {
  private readonly randomBytes: (size: number) => Buffer;
  private readonly callbackUri: string;
  private lastSweepAt: number | undefined;

  constructor(
    private readonly config: OAuthServiceConfig,
    private readonly dependencies: OAuthServiceDependencies,
  ) {
    if (
      config.resource !== `${config.issuer}/mcp` ||
      !sha256HexPattern.test(config.client.clientSecretHash) ||
      config.client.clientId.length === 0 ||
      config.google.clientId.length === 0 ||
      config.google.hostedDomain.length === 0
    ) {
      throw new TypeError('invalid_oauth_service_config');
    }
    this.randomBytes = dependencies.randomBytes ?? cryptoRandomBytes;
    this.callbackUri = `${config.issuer}/oauth/google/callback`;
  }

  /** A 256-bit random value, base64url (43 characters). */
  private secret(): string {
    return this.randomBytes(32).toString('base64url');
  }

  private id(prefix: string): string {
    return `${prefix}_${this.randomBytes(16).toString('base64url')}`;
  }

  /**
   * The consent CSRF token, derived from the 256-bit browser-binding secret
   * and the request: the store keeps only hashes, and the consent page is
   * rendered on a later request than sign-in.
   */
  private csrfToken(cookie: string, requestId: string): string {
    return createHash('sha256')
      .update(`fbg-consent-csrf\0${cookie}\0${requestId}`, 'utf8')
      .digest('base64url');
  }

  private audit(
    context: RequestContext,
    event: Omit<OAuthAuditEvent, 'requestId' | 'clientId' | 'timestamp'>,
  ): Promise<void> {
    return this.dependencies.audit.record({
      ...event,
      requestId: context.requestId,
      clientId: this.config.client.clientId,
      timestamp: context.receivedAt,
    });
  }

  async authorize(
    parameters: OAuthParameters,
    clientAddress: string,
    context: RequestContext,
  ): Promise<BrowserResponse> {
    const { client } = this.config;
    if (single(parameters, 'client_id') !== client.clientId) {
      return page(400, 'invalid_client');
    }
    if (single(parameters, 'redirect_uri') !== client.redirectUri) {
      return page(400, 'invalid_redirect');
    }
    const state = single(parameters, 'state');
    const usableState =
      state !== undefined && printableState.test(state) ? state : undefined;
    const back = (error: string): BrowserResponse => ({
      kind: 'redirect',
      location: withQuery(client.redirectUri, {
        error,
        ...(usableState === undefined ? {} : { state: usableState }),
      }),
    });

    if (hasRepeats(parameters)) return back('invalid_request');
    const responseType = single(parameters, 'response_type');
    if (responseType === undefined) return back('invalid_request');
    if (responseType !== 'code') return back('unsupported_response_type');
    if (usableState === undefined) return back('invalid_request');
    const challenge = single(parameters, 'code_challenge');
    if (
      single(parameters, 'code_challenge_method') !== 'S256' ||
      challenge === undefined ||
      !s256Challenge.test(challenge)
    ) {
      return back('invalid_request');
    }
    if (single(parameters, 'resource') !== this.config.resource) {
      return back('invalid_target');
    }
    const requestedScope = single(parameters, 'scope');
    if (requestedScope !== undefined && requestedScope !== scope) {
      return back('invalid_scope');
    }

    const cookie = this.secret();
    const googleState = this.secret();
    const nonce = this.secret();
    const googleVerifier = this.secret();
    const now = context.receivedAt;
    try {
      await this.dependencies.store.createAuthorizationRequest(
        {
          id: this.id('oar'),
          clientId: client.clientId,
          redirectUri: client.redirectUri,
          chatgptState: usableState,
          codeChallenge: challenge,
          resource: this.config.resource,
          scope,
          browserBindingHash: sha256Hex(cookie),
          clientAddressHash: sha256Hex(`fbg-client-address\0${clientAddress}`),
          googleStateHash: sha256Hex(googleState),
          googleNonceHash: sha256Hex(nonce),
          googleCodeVerifier: googleVerifier,
          createdAt: now,
          expiresAt: new Date(now.getTime() + requestLifetimeMs),
        },
        requestLimits,
      );
      await this.audit(context, {
        eventType: 'auth.oauth.authorization_started',
      });
    } catch {
      return back('temporarily_unavailable');
    }

    return {
      kind: 'redirect',
      location: withQuery(googleAuthorizationEndpoint, {
        client_id: this.config.google.clientId,
        redirect_uri: this.callbackUri,
        response_type: 'code',
        scope: 'openid email',
        state: googleState,
        nonce,
        code_challenge: sha256Base64Url(googleVerifier),
        code_challenge_method: 'S256',
        hd: this.config.google.hostedDomain,
        prompt: 'select_account',
      }),
      cookie: { value: cookie, maxAgeSeconds: requestLifetimeMs / 1_000 },
    };
  }

  async googleCallback(
    parameters: OAuthParameters,
    cookie: string | undefined,
    context: RequestContext,
    signal: AbortSignal,
  ): Promise<BrowserResponse> {
    const state = single(parameters, 'state');
    if (
      cookie === undefined ||
      state === undefined ||
      !opaqueValue.test(state)
    ) {
      return page(400, 'request_expired');
    }
    const { store } = this.dependencies;
    const now = context.receivedAt;
    const browserBindingHash = sha256Hex(cookie);
    let pending: Awaited<ReturnType<OAuthStateStore['findPendingSignIn']>>;
    try {
      pending = await store.findPendingSignIn(
        sha256Hex(state),
        browserBindingHash,
        now,
      );
    } catch {
      return page(503, 'unavailable');
    }
    if (pending === null) return page(400, 'request_expired');

    const fail = async (
      status: 400 | 403 | 503,
      reason: OAuthPageError,
      reasonCode: string,
    ): Promise<BrowserResponse> => {
      try {
        await store.markAuthorizationRequestFailed(pending.id, now);
        await this.audit(context, {
          eventType: 'auth.oauth.signin_failed',
          reasonCode,
        });
      } catch {
        return page(503, 'unavailable', 'clear');
      }
      return page(status, reason, 'clear');
    };

    if (parameters.has('error')) {
      return fail(403, 'signin_cancelled', 'google_signin_cancelled');
    }
    const code = single(parameters, 'code');
    if (
      hasRepeats(parameters) ||
      code === undefined ||
      !opaqueValue.test(code)
    ) {
      return fail(400, 'invalid_request', 'invalid_callback');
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
      // The unchanged AuthenticationService maps the verified identity to an
      // enabled binding and an active principal (Engineering Design 4.2).
      authenticated = await new AuthenticationService(
        { verify: (token, ctx) => signIn.verifySignIn(token, ctx, nonceHash) },
        this.dependencies.bindings,
      ).authenticate(idToken, context);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'unauthenticated') {
        const reason = error.details['reason'];
        return fail(
          403,
          'signin_failed',
          typeof reason === 'string' ? reason : 'identity_verification_failed',
        );
      }
      return fail(503, 'unavailable', 'signin_unavailable');
    }

    try {
      const recorded = await store.recordSignIn({
        id: pending.id,
        browserBindingHash,
        principalId: authenticated.principal.id,
        googleIssuer: authenticated.identity.issuer,
        googleSubject: authenticated.identity.externalSubject,
        googleAuthenticatedAt: authenticated.identity.authenticatedAt,
        csrfTokenHash: sha256Hex(this.csrfToken(cookie, pending.id)),
        now,
      });
      if (!recorded) return page(400, 'request_expired', 'clear');
    } catch {
      return page(503, 'unavailable');
    }
    // A clean URL, so Google's code leaves the address bar and history.
    return {
      kind: 'redirect',
      location: `${this.config.issuer}/oauth/consent`,
    };
  }

  async consentPage(
    cookie: string | undefined,
    context: RequestContext,
  ): Promise<BrowserResponse> {
    if (cookie === undefined) return page(400, 'request_expired');
    let request: Awaited<ReturnType<OAuthStateStore['findConsentRequest']>>;
    try {
      request = await this.dependencies.store.findConsentRequest(
        sha256Hex(cookie),
        context.receivedAt,
      );
    } catch {
      return page(503, 'unavailable');
    }
    if (request === null || request.clientId !== this.config.client.clientId) {
      return page(400, 'request_expired');
    }
    return {
      kind: 'page',
      status: 200,
      page: {
        kind: 'consent',
        displayName: request.principalDisplayName,
        csrfToken: this.csrfToken(cookie, request.id),
        ...(request.replacesGrantCreatedAt === undefined
          ? {}
          : { replacesConnectionFrom: request.replacesGrantCreatedAt }),
      },
    };
  }

  async consent(
    form: OAuthParameters,
    cookie: string | undefined,
    context: RequestContext,
  ): Promise<BrowserResponse> {
    if (cookie === undefined) return page(400, 'request_expired');
    const decision = single(form, 'decision');
    const csrf = single(form, 'csrf_token');
    if (
      hasRepeats(form) ||
      (decision !== 'allow' && decision !== 'cancel') ||
      csrf === undefined ||
      !opaqueValue.test(csrf)
    ) {
      return page(400, 'invalid_request');
    }
    const { store } = this.dependencies;
    const now = context.receivedAt;
    const browserBindingHash = sha256Hex(cookie);
    try {
      const request = await store.findConsentRequest(browserBindingHash, now);
      if (request === null) return page(400, 'request_expired', 'clear');
      if (!sameValue(csrf, this.csrfToken(cookie, request.id))) {
        return page(403, 'invalid_request');
      }
      const code = this.secret();
      const completed = await store.completeConsent({
        id: request.id,
        browserBindingHash,
        csrfTokenHash: sha256Hex(csrf),
        outcome:
          decision === 'allow'
            ? {
                decision: 'granted',
                codeHash: sha256Hex(code),
                codeExpiresAt: new Date(now.getTime() + codeLifetimeMs),
              }
            : { decision: 'cancelled' },
        now,
      });
      if (completed === null) return page(400, 'request_expired', 'clear');
      await this.audit(context, {
        eventType:
          completed.decision === 'granted'
            ? 'auth.oauth.consent_granted'
            : 'auth.oauth.consent_cancelled',
        principalId: request.principalId,
      });
      return {
        kind: 'redirect',
        location: withQuery(
          completed.redirectUri,
          completed.decision === 'granted'
            ? { code, state: completed.chatgptState }
            : { error: 'access_denied', state: completed.chatgptState },
        ),
        cookie: 'clear',
      };
    } catch {
      return page(503, 'unavailable');
    }
  }

  private authenticateClient(
    form: OAuthParameters,
    authorization: string | undefined,
  ): ClientAuthentication {
    const { client } = this.config;
    const formSecret = single(form, 'client_secret');
    const formId = single(form, 'client_id');
    let id: string | undefined;
    let secret: string | undefined;
    const basic = authorization !== undefined;
    if (basic) {
      if (form.has('client_secret')) {
        return { ok: false, response: tokenError(400, 'invalid_request') };
      }
      const credentials = parseBasic(authorization);
      if (credentials !== undefined) {
        ({ id, secret } = credentials);
        if (form.has('client_id') && formId !== id) {
          return { ok: false, response: tokenError(400, 'invalid_request') };
        }
      }
    } else {
      id = formId;
      secret = formSecret;
    }
    if (
      id === undefined ||
      secret === undefined ||
      !sameValue(id, client.clientId) ||
      !sameHash(secret, client.clientSecretHash)
    ) {
      return {
        ok: false,
        response: tokenError(401, 'invalid_client', basic),
      };
    }
    return { ok: true };
  }

  async token(
    form: OAuthParameters,
    authorization: string | undefined,
    context: RequestContext,
  ): Promise<TokenEndpointResponse> {
    const authenticated = this.authenticateClient(form, authorization);
    if (!authenticated.ok) return authenticated.response;
    if (hasRepeats(form)) return tokenError(400, 'invalid_request');
    const grantType = single(form, 'grant_type');
    let response: TokenEndpointResponse;
    try {
      if (grantType === 'authorization_code') {
        response = await this.exchangeCode(form, context);
      } else if (grantType === 'refresh_token') {
        response = await this.refresh(form, context);
      } else {
        return tokenError(
          400,
          grantType === undefined
            ? 'invalid_request'
            : 'unsupported_grant_type',
        );
      }
    } catch {
      return tokenError(503, 'temporarily_unavailable');
    }
    if (response.status === 200) this.maybeSweep(context.receivedAt);
    return response;
  }

  private issued(
    accessToken: string,
    refreshToken: string,
  ): TokenEndpointResponse {
    return {
      status: 200,
      body: {
        access_token: accessToken,
        token_type: 'Bearer',
        expires_in: this.config.lifetimes.accessTokenSeconds,
        refresh_token: refreshToken,
        scope,
      },
    };
  }

  private async exchangeCode(
    form: OAuthParameters,
    context: RequestContext,
  ): Promise<TokenEndpointResponse> {
    const code = single(form, 'code');
    const verifier = single(form, 'code_verifier');
    const redirectUri = single(form, 'redirect_uri');
    if (
      code === undefined ||
      !opaqueValue.test(code) ||
      verifier === undefined ||
      !pkceVerifier.test(verifier) ||
      redirectUri === undefined
    ) {
      return tokenError(400, 'invalid_request');
    }
    if (single(form, 'resource') !== this.config.resource) {
      return tokenError(400, 'invalid_target');
    }
    if (redirectUri !== this.config.client.redirectUri) {
      return tokenError(400, 'invalid_grant');
    }

    const now = context.receivedAt;
    const { lifetimes } = this.config;
    const accessToken = this.secret();
    const refreshToken = this.secret();
    const outcome = await this.dependencies.store.redeemAuthorizationCode({
      codeHash: sha256Hex(code),
      clientId: this.config.client.clientId,
      redirectUri,
      resource: this.config.resource,
      verifierChallenge: sha256Base64Url(verifier),
      issue: {
        grantId: this.id('ogr'),
        grantAbsoluteExpiresAt: new Date(
          now.getTime() + lifetimes.grantMaxSeconds * 1_000,
        ),
        refreshTokenHash: sha256Hex(refreshToken),
        refreshIdleExpiresAt: new Date(
          now.getTime() + lifetimes.refreshIdleSeconds * 1_000,
        ),
        accessTokenHash: sha256Hex(accessToken),
        accessExpiresAt: new Date(
          now.getTime() + lifetimes.accessTokenSeconds * 1_000,
        ),
      },
      now,
    });
    if (outcome.status === 'invalid') return tokenError(400, 'invalid_grant');
    if (outcome.status === 'reused') {
      await this.audit(context, {
        eventType: 'auth.oauth.code_reuse_detected',
        reasonCode: 'code_reuse',
        ...(outcome.revokedGrantId === undefined
          ? {}
          : { grantId: outcome.revokedGrantId }),
      });
      return tokenError(400, 'invalid_grant');
    }
    await this.audit(context, {
      eventType: 'auth.oauth.token_issued',
      principalId: outcome.principalId,
      grantId: outcome.grantId,
      ...(outcome.replacedGrantIds.length === 0
        ? {}
        : { replacedGrantIds: outcome.replacedGrantIds }),
    });
    return this.issued(accessToken, refreshToken);
  }

  private async refresh(
    form: OAuthParameters,
    context: RequestContext,
  ): Promise<TokenEndpointResponse> {
    const refreshToken = single(form, 'refresh_token');
    if (refreshToken === undefined || !opaqueValue.test(refreshToken)) {
      return tokenError(400, 'invalid_request');
    }
    const resource = single(form, 'resource');
    if (resource !== undefined && resource !== this.config.resource) {
      return tokenError(400, 'invalid_target');
    }
    const requestedScope = single(form, 'scope');
    if (requestedScope !== undefined && requestedScope !== scope) {
      return tokenError(400, 'invalid_scope');
    }

    const now = context.receivedAt;
    const { lifetimes } = this.config;
    const nextAccess = this.secret();
    const nextRefresh = this.secret();
    const outcome = await this.dependencies.store.rotateRefreshToken({
      refreshTokenHash: sha256Hex(refreshToken),
      clientId: this.config.client.clientId,
      ...(resource === undefined ? {} : { resource }),
      predecessorWindowMs,
      next: {
        refreshTokenHash: sha256Hex(nextRefresh),
        refreshIdleExpiresAt: new Date(
          now.getTime() + lifetimes.refreshIdleSeconds * 1_000,
        ),
        accessTokenHash: sha256Hex(nextAccess),
        accessExpiresAt: new Date(
          now.getTime() + lifetimes.accessTokenSeconds * 1_000,
        ),
      },
      now,
    });
    if (outcome.status === 'reused_revoked') {
      await this.audit(context, {
        eventType: 'auth.oauth.refresh_reuse_detected',
        reasonCode: 'refresh_reuse',
        grantId: outcome.revokedGrantId,
      });
      return tokenError(400, 'invalid_grant');
    }
    if (outcome.status !== 'rotated') return tokenError(400, 'invalid_grant');
    await this.audit(context, {
      eventType: 'auth.oauth.token_refreshed',
      principalId: outcome.principalId,
      grantId: outcome.grantId,
    });
    return this.issued(nextAccess, nextRefresh);
  }

  /**
   * O9: the sweep runs after a successful token exchange, at most hourly, in
   * the background. Its failure never fails a request; the next run completes
   * it.
   */
  private maybeSweep(now: Date): void {
    const at = now.getTime();
    if (
      this.lastSweepAt !== undefined &&
      at - this.lastSweepAt < sweepIntervalMs
    ) {
      return;
    }
    this.lastSweepAt = at;
    this.dependencies.store
      .sweepExpired(now, defaultOAuthSweepRetention)
      .catch(() => undefined);
  }
}

/** RFC 6749 2.3.1: Basic with form-urlencoded ID and secret. */
function parseBasic(
  authorization: string,
): { readonly id: string; readonly secret: string } | undefined {
  const match = /^Basic ([A-Za-z0-9+/]+={0,2})$/u.exec(authorization);
  if (match?.[1] === undefined || authorization.length > 2_048)
    return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 1) return undefined;
  try {
    const decode = (value: string) =>
      decodeURIComponent(value.replace(/\+/gu, ' '));
    return {
      id: decode(decoded.slice(0, colon)),
      secret: decode(decoded.slice(colon + 1)),
    };
  } catch {
    return undefined;
  }
}
