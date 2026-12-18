import { createHash, timingSafeEqual } from 'node:crypto';

import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type JWTVerifyGetKey,
} from 'jose';

import { DomainError } from '../../domain/errors.js';
import type { VerifiedExternalIdentity } from '../../domain/principal.js';
import type { RequestContext } from '../../domain/request-context.js';
import type { IdentityProvider } from '../../ports/identity-provider.js';

const canonicalGoogleIssuer = 'https://accounts.google.com';
const legacyGoogleIssuer = 'accounts.google.com';
const googleJwksUrl = new URL('https://www.googleapis.com/oauth2/v3/certs');
const maximumTokenLength = 16_384;
/**
 * How far a token's `iat` may be ahead of the request's arrival. On the
 * ChatGPT sign-in callback Google mints the ID token during the code exchange,
 * after the request arrived, so a fresh token's `iat` is routinely a second
 * later than the arrival time (and Google's clock may run slightly ahead).
 */
const issuedAtSkewSeconds = 60;

export interface GoogleOidcIdentityProviderOptions {
  readonly issuer: string;
  readonly audience: string;
  readonly hostedDomain: string;
  readonly keyResolver?: JWTVerifyGetKey;
}

interface GoogleIdTokenClaims {
  readonly iss?: unknown;
  readonly sub?: unknown;
  readonly aud?: unknown;
  readonly azp?: unknown;
  readonly exp?: unknown;
  readonly iat?: unknown;
  readonly email?: unknown;
  readonly email_verified?: unknown;
  readonly hd?: unknown;
  readonly nonce?: unknown;
  readonly auth_time?: unknown;
}

const sha256Hex = /^[0-9a-f]{64}$/u;

function nonceMatches(nonce: unknown, expectedHash: string): boolean {
  if (!isNonEmptyString(nonce) || !sha256Hex.test(expectedHash)) return false;
  const actual = createHash('sha256').update(nonce, 'utf8').digest();
  return timingSafeEqual(actual, Buffer.from(expectedHash, 'hex'));
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function unauthenticated(): DomainError {
  return new DomainError('unauthenticated', false, {
    reason: 'identity_verification_failed',
  });
}

/** Strictly verifies Google Workspace ID tokens without performing local role mapping. */
export class GoogleOidcIdentityProvider implements IdentityProvider {
  private readonly audience: string;
  private readonly hostedDomain: string;
  private readonly keyResolver: JWTVerifyGetKey;

  constructor(options: GoogleOidcIdentityProviderOptions) {
    if (
      options.issuer !== canonicalGoogleIssuer ||
      options.audience.length === 0 ||
      options.hostedDomain.length === 0
    ) {
      throw new TypeError('invalid_google_oidc_configuration');
    }

    this.audience = options.audience;
    this.hostedDomain = options.hostedDomain;
    this.keyResolver =
      options.keyResolver ??
      createRemoteJWKSet(googleJwksUrl, {
        timeoutDuration: 5_000,
        cooldownDuration: 30_000,
        cacheMaxAge: 600_000,
      });
  }

  async verify(
    token: string,
    requestContext: RequestContext,
  ): Promise<VerifiedExternalIdentity> {
    return this.verifyToken(token, requestContext, undefined);
  }

  /**
   * The ChatGPT connector's sign-in path (14b design, 5.3 step 5): every check
   * of `verify`, plus a `nonce` claim whose SHA-256 equals the stored hash.
   */
  async verifySignIn(
    token: string,
    requestContext: RequestContext,
    expectedNonceHash: string,
  ): Promise<VerifiedExternalIdentity> {
    return this.verifyToken(token, requestContext, expectedNonceHash);
  }

  private async verifyToken(
    token: string,
    requestContext: RequestContext,
    expectedNonceHash: string | undefined,
  ): Promise<VerifiedExternalIdentity> {
    if (token.length === 0 || token.length > maximumTokenLength) {
      throw unauthenticated();
    }

    try {
      const verified = await jwtVerify<GoogleIdTokenClaims>(
        token,
        this.keyResolver,
        {
          algorithms: ['RS256'],
          issuer: [canonicalGoogleIssuer, legacyGoogleIssuer],
          audience: this.audience,
          typ: 'JWT',
          currentDate: requestContext.receivedAt,
          requiredClaims: [
            'sub',
            'exp',
            'iat',
            'email',
            'email_verified',
            'hd',
          ],
        },
      );
      const claims = verified.payload;
      const authenticatedAtEpoch = Math.floor(
        requestContext.receivedAt.getTime() / 1_000,
      );

      if (
        !isNonEmptyString(claims.sub) ||
        !isNonEmptyString(claims.email) ||
        claims.email_verified !== true ||
        claims.hd !== this.hostedDomain ||
        claims.aud !== this.audience ||
        (claims.azp !== undefined && claims.azp !== this.audience) ||
        typeof claims.exp !== 'number' ||
        !Number.isFinite(claims.exp) ||
        typeof claims.iat !== 'number' ||
        !Number.isFinite(claims.iat) ||
        claims.iat > authenticatedAtEpoch + issuedAtSkewSeconds ||
        claims.exp <= claims.iat ||
        (expectedNonceHash !== undefined &&
          !nonceMatches(claims.nonce, expectedNonceHash))
      ) {
        throw unauthenticated();
      }

      // A whole number of seconds, not after this request (SR-7).
      const authTime =
        typeof claims.auth_time === 'number' &&
        Number.isSafeInteger(claims.auth_time) &&
        claims.auth_time > 0 &&
        claims.auth_time <= authenticatedAtEpoch
          ? new Date(claims.auth_time * 1_000)
          : undefined;
      return {
        issuer: canonicalGoogleIssuer,
        externalSubject: claims.sub,
        email: claims.email,
        clientId: this.audience,
        authenticatedAt: new Date(requestContext.receivedAt.getTime()),
        ...(authTime === undefined ? {} : { authTime }),
      };
    } catch (error: unknown) {
      if (error instanceof DomainError) {
        throw error;
      }
      if (error instanceof errors.JWKSTimeout) {
        throw new DomainError('provider_unavailable', true, {
          provider: 'google_oidc',
          reason: 'jwks_timeout',
        });
      }
      throw unauthenticated();
    }
  }
}
