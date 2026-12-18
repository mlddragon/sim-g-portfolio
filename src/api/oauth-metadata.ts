/**
 * The two discovery documents ChatGPT reads before linking (14b design,
 * section 5.1): RFC 9728 protected resource metadata for the MCP endpoint and
 * RFC 8414 authorization server metadata for the gateway's own issuer.
 *
 * Deliberately absent: a registration endpoint (no Dynamic Client
 * Registration), CIMD support, RFC 9207 issuer identification (it would move
 * ChatGPT to its shared redirect, 5.2), OpenID scopes and endpoints, a JWKS
 * (access tokens are opaque) and a revocation endpoint (5.7).
 */

export interface OAuthMetadataSource {
  /** The gateway's canonical HTTPS origin, with no path or trailing slash. */
  readonly issuer: string;
  /** Exactly `${issuer}/mcp`. */
  readonly resource: string;
}

export interface OAuthMetadataDocuments {
  readonly protectedResource: Readonly<Record<string, unknown>>;
  readonly authorizationServer: Readonly<Record<string, unknown>>;
}

const scope = 'family_brain';

function canonicalOrigin(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return url.protocol === 'https:' && url.origin === value;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const nested of Object.values(value)) deepFreeze(nested);
    Object.freeze(value);
  }
  return value;
}

export function oauthMetadataDocuments(
  source: OAuthMetadataSource,
): OAuthMetadataDocuments {
  const { issuer, resource } = source;
  if (!canonicalOrigin(issuer) || resource !== `${issuer}/mcp`) {
    throw new TypeError('invalid_oauth_metadata');
  }
  return deepFreeze({
    protectedResource: {
      resource,
      authorization_servers: [issuer],
      scopes_supported: [scope],
      bearer_methods_supported: ['header'],
    },
    authorizationServer: {
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: [
        'client_secret_post',
        'client_secret_basic',
      ],
      scopes_supported: [scope],
    },
  });
}
