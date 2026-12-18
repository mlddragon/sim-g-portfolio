import type { PrincipalId } from '../domain/identifiers.js';

/**
 * Operational state for the ChatGPT connector's OAuth server (14b design,
 * sections 5.3 to 5.5). Every secret-like value arrives already hashed
 * (SHA-256, lower-case hex) except the Google PKCE verifier, which the
 * callback needs and which is cleared as soon as sign-in completes. The
 * caller supplies every timestamp from its clock, so expiry is decided
 * against one `now`.
 *
 * Only `sweepExpired` deletes rows (owner decision O9): the runtime role may
 * DELETE on these five tables and no others. Every lookup checks expiry, so a
 * row waiting for the sweep is already inert.
 */

export type OAuthScope = 'family_brain';

export interface NewAuthorizationRequest {
  readonly id: string;
  readonly clientId: string;
  readonly redirectUri: string;
  /** ChatGPT's own `state`, returned to it unchanged. */
  readonly chatgptState: string;
  /** The S256 challenge from ChatGPT: 43 base64url characters. */
  readonly codeChallenge: string;
  readonly resource: string;
  readonly scope: OAuthScope;
  readonly browserBindingHash: string;
  readonly clientAddressHash: string;
  readonly googleStateHash: string;
  readonly googleNonceHash: string;
  readonly googleCodeVerifier: string;
  readonly createdAt: Date;
  readonly expiresAt: Date;
}

export interface AuthorizationRequestLimits {
  /** Live requests not yet signed in, per client address. */
  readonly perAddress: number;
  /** Live requests not yet signed in, in all. */
  readonly total: number;
}

export interface PendingSignIn {
  readonly id: string;
  readonly googleCodeVerifier: string;
  readonly googleNonceHash: string;
}

export interface RecordSignIn {
  readonly id: string;
  readonly browserBindingHash: string;
  readonly principalId: PrincipalId;
  readonly googleIssuer: string;
  readonly googleSubject: string;
  readonly googleAuthenticatedAt: Date;
  readonly csrfTokenHash: string;
  readonly now: Date;
}

export interface ConsentRequest {
  readonly id: string;
  readonly principalId: PrincipalId;
  readonly principalDisplayName: string;
  readonly clientId: string;
  /** When the connection this consent would replace was made, if any. */
  readonly replacesGrantCreatedAt?: Date;
}

export type ConsentDecision =
  | {
      readonly decision: 'granted';
      readonly codeHash: string;
      readonly codeExpiresAt: Date;
    }
  | { readonly decision: 'cancelled' };

export interface CompleteConsent {
  readonly id: string;
  readonly browserBindingHash: string;
  readonly csrfTokenHash: string;
  readonly outcome: ConsentDecision;
  readonly now: Date;
}

export interface CompletedConsent {
  readonly decision: ConsentDecision['decision'];
  readonly redirectUri: string;
  readonly chatgptState: string;
}

export interface NewGrantTokens {
  readonly grantId: string;
  readonly grantAbsoluteExpiresAt: Date;
  readonly refreshTokenHash: string;
  readonly refreshIdleExpiresAt: Date;
  readonly accessTokenHash: string;
  readonly accessExpiresAt: Date;
}

export interface RedeemAuthorizationCode {
  readonly codeHash: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly resource: string;
  /** BASE64URL(SHA-256(code_verifier)), computed by the caller. */
  readonly verifierChallenge: string;
  readonly issue: NewGrantTokens;
  readonly now: Date;
}

export interface IssuedGrant {
  readonly status: 'issued';
  readonly grantId: string;
  readonly principalId: PrincipalId;
  readonly scope: OAuthScope;
  /** Earlier grants for the same principal and client, now revoked. */
  readonly replacedGrantIds: readonly string[];
}

export type RedeemOutcome =
  | IssuedGrant
  | { readonly status: 'invalid' }
  | { readonly status: 'reused'; readonly revokedGrantId?: string };

export interface RotateRefreshToken {
  readonly refreshTokenHash: string;
  readonly clientId: string;
  /** Absent means the grant's own resource. */
  readonly resource?: string;
  /** How long a lost-response retry of the predecessor is tolerated. */
  readonly predecessorWindowMs: number;
  readonly next: {
    readonly refreshTokenHash: string;
    readonly refreshIdleExpiresAt: Date;
    readonly accessTokenHash: string;
    readonly accessExpiresAt: Date;
  };
  readonly now: Date;
}

export type RotateOutcome =
  | {
      readonly status: 'rotated';
      readonly grantId: string;
      readonly principalId: PrincipalId;
      readonly scope: OAuthScope;
    }
  | { readonly status: 'invalid' }
  /** The predecessor, inside the window, newer token unused: no revocation. */
  | { readonly status: 'retry_rejected' }
  | { readonly status: 'reused_revoked'; readonly revokedGrantId: string };

export interface ResolvedAccessToken {
  readonly grantId: string;
  readonly principalId: PrincipalId;
  readonly clientId: string;
  readonly scope: OAuthScope;
  readonly googleIssuer: string;
  readonly googleSubject: string;
  readonly googleAuthenticatedAt: Date;
}

export type GrantRevocationReason = 'operator' | 'restore';

export type GrantSelector =
  | { readonly grantId: string }
  | { readonly principalId: PrincipalId }
  | { readonly all: true };

export interface GrantSummary {
  readonly grantId: string;
  readonly principalKey: string;
  readonly clientId: string;
  readonly createdAt: Date;
  readonly lastUsedAt?: Date;
  readonly absoluteExpiresAt: Date;
  readonly revokedAt?: Date;
  readonly revokeReason?: string;
}

export interface OAuthSweepRetention {
  /** How long a code is kept past its expiry, so a replay still revokes. */
  readonly codeReuseMs: number;
  /** How long an ended grant is kept for audit (design: 90 days). */
  readonly endedGrantMs: number;
}

export const defaultOAuthSweepRetention: OAuthSweepRetention = Object.freeze({
  codeReuseMs: 86_400_000,
  endedGrantMs: 90 * 86_400_000,
});

/** Rows removed by one sweep, per table. */
export interface OAuthSweepResult {
  readonly requests: number;
  readonly codes: number;
  readonly accessTokens: number;
  readonly refreshTokens: number;
  readonly grants: number;
}

export interface OAuthStateStore {
  /** Stores a validated request, first evicting the oldest over the limits. */
  createAuthorizationRequest(
    request: NewAuthorizationRequest,
    limits: AuthorizationRequestLimits,
  ): Promise<{ readonly evicted: number }>;
  /** A live, not yet signed-in request matching Google's state and the cookie. */
  findPendingSignIn(
    googleStateHash: string,
    browserBindingHash: string,
    now: Date,
  ): Promise<PendingSignIn | null>;
  /** Records the verified person once and clears the PKCE verifier. */
  recordSignIn(signIn: RecordSignIn): Promise<boolean>;
  /** Ends a request whose sign-in failed; clears the verifier. */
  markAuthorizationRequestFailed(id: string, now: Date): Promise<void>;
  /** The signed-in, unconsumed request this browser is consenting to. */
  findConsentRequest(
    browserBindingHash: string,
    now: Date,
  ): Promise<ConsentRequest | null>;
  /** Consumes the request once; on grant, stores the single-use code. */
  completeConsent(consent: CompleteConsent): Promise<CompletedConsent | null>;
  redeemAuthorizationCode(
    redeem: RedeemAuthorizationCode,
  ): Promise<RedeemOutcome>;
  rotateRefreshToken(rotate: RotateRefreshToken): Promise<RotateOutcome>;
  resolveAccessToken(
    accessTokenHash: string,
    resource: string,
    now: Date,
  ): Promise<ResolvedAccessToken | null>;
  revokeGrants(
    selector: GrantSelector,
    reason: GrantRevocationReason,
    now: Date,
  ): Promise<number>;
  listGrants(): Promise<readonly GrantSummary[]>;
  /**
   * Deletes rows nothing can use any more, in one transaction: expired access
   * tokens; every token of an ended (revoked or expired) grant; codes past the
   * reuse window; ended, expired or evicted requests without a code; and
   * grants ended longer ago than the audit period. Rotated refresh tokens of
   * a live grant stay, so their replay is still detected.
   */
  sweepExpired(
    now: Date,
    retention: OAuthSweepRetention,
  ): Promise<OAuthSweepResult>;
}
