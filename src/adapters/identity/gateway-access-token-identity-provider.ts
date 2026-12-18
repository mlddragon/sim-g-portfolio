import { createHash } from 'node:crypto';

import { DomainError } from '../../domain/errors.js';
import type { VerifiedExternalIdentity } from '../../domain/principal.js';
import type { RequestContext } from '../../domain/request-context.js';
import type { IdentityProvider } from '../../ports/identity-provider.js';
import type { OAuthStateStore } from '../../ports/oauth-state-store.js';

/** The client ID MCP requests carry in audit and rate limiting (14b, 5.4 and 6). */
export const chatgptAuditClientId = 'chatgpt';

// What the token endpoint issues: 256 random bits, base64url, no padding.
const accessTokenPattern = /^[A-Za-z0-9_-]{43}$/u;

export interface GatewayAccessTokenIdentityProviderOptions {
  readonly store: Pick<OAuthStateStore, 'resolveAccessToken'>;
  /** This deployment's MCP resource; a token for any other is refused. */
  readonly resource: string;
  /** The configured ChatGPT client; a grant for any other is refused. */
  readonly clientId: string;
}

function invalidToken(): DomainError {
  return new DomainError('unauthenticated', false, {
    reason: 'gateway_token_invalid',
  });
}

/**
 * Resolves a gateway-issued access token to the Google issuer and subject its
 * grant was minted for, after a verified Google sign-in (14b design, 5.4).
 * The unchanged `AuthenticationService` then maps that to the principal on
 * every request, so a disabled binding cuts the token off at once.
 */
export class GatewayAccessTokenIdentityProvider implements IdentityProvider {
  private readonly store: Pick<OAuthStateStore, 'resolveAccessToken'>;
  private readonly resource: string;
  private readonly clientId: string;

  constructor(options: GatewayAccessTokenIdentityProviderOptions) {
    if (options.resource.length === 0 || options.clientId.length === 0) {
      throw new TypeError('invalid_gateway_token_provider');
    }
    this.store = options.store;
    this.resource = options.resource;
    this.clientId = options.clientId;
  }

  async verify(
    token: string,
    requestContext: RequestContext,
  ): Promise<VerifiedExternalIdentity> {
    if (!accessTokenPattern.test(token)) throw invalidToken();
    const hash = createHash('sha256').update(token, 'utf8').digest('hex');

    let resolved: Awaited<ReturnType<OAuthStateStore['resolveAccessToken']>>;
    try {
      resolved = await this.store.resolveAccessToken(
        hash,
        this.resource,
        requestContext.receivedAt,
      );
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError('provider_unavailable', true, {
        reason: 'oauth_state_unavailable',
      });
    }

    if (resolved === null || resolved.clientId !== this.clientId) {
      throw invalidToken();
    }
    return {
      issuer: resolved.googleIssuer,
      externalSubject: resolved.googleSubject,
      clientId: chatgptAuditClientId,
      authenticatedAt: new Date(resolved.googleAuthenticatedAt.getTime()),
      grantId: resolved.grantId,
    };
  }
}
