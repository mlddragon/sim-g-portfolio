import { describe, expect, it } from 'vitest';

import { oauthMetadataDocuments } from '../../../src/api/oauth-metadata.js';
import { apiHarness as harness } from '../../support/api-harness.js';

// Fictional values only (14b design, section 5.1).
const issuer = 'https://brain-dev.example.invalid';
const resource = `${issuer}/mcp`;
const metadata = oauthMetadataDocuments({ issuer, resource });

const protectedResource = {
  resource,
  authorization_servers: [issuer],
  scopes_supported: ['family_brain'],
  bearer_methods_supported: ['header'],
};

const authorizationServer = {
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
  scopes_supported: ['family_brain'],
};

const paths = {
  protectedResource: '/.well-known/oauth-protected-resource',
  protectedResourceForMcp: '/.well-known/oauth-protected-resource/mcp',
  authorizationServer: '/.well-known/oauth-authorization-server',
} as const;

describe('OAuth metadata documents (14e step 1)', () => {
  it('builds exactly the documented protected resource and server metadata', () => {
    expect(metadata).toEqual({ protectedResource, authorizationServer });
  });

  it('never advertises registration, CIMD, issuer identification or OpenID', () => {
    const server = metadata.authorizationServer as Record<string, unknown>;

    for (const absent of [
      'registration_endpoint',
      'client_id_metadata_document_supported',
      'authorization_response_iss_parameter_supported',
      'userinfo_endpoint',
      'jwks_uri',
      'revocation_endpoint',
    ]) {
      expect(server).not.toHaveProperty(absent);
    }
    expect(JSON.stringify(metadata)).not.toMatch(/openid|email|profile|plain/u);
  });

  it('refuses a resource that is not the issuer plus /mcp', () => {
    expect(() =>
      oauthMetadataDocuments({ issuer, resource: `${issuer}/other` }),
    ).toThrow('invalid_oauth_metadata');
    expect(() =>
      oauthMetadataDocuments({ issuer: `${issuer}/`, resource }),
    ).toThrow('invalid_oauth_metadata');
  });

  it('returns frozen documents that callers cannot alter', () => {
    expect(Object.isFrozen(metadata.protectedResource)).toBe(true);
    expect(Object.isFrozen(metadata.authorizationServer)).toBe(true);
    expect(
      Object.isFrozen(
        (metadata.authorizationServer as { scopes_supported: unknown })
          .scopes_supported,
      ),
    ).toBe(true);
  });
});

describe('OAuth metadata routes', () => {
  it('are absent unless the connector metadata is configured', async () => {
    const { app } = await harness();

    for (const url of Object.values(paths)) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
      expect(response.json()).toMatchObject({
        error: { code: 'not_found' },
      });
    }
  });

  it('serve the documents without authentication, as JSON, uncached', async () => {
    const { app, authentications } = await harness(
      {},
      { oauthMetadata: metadata },
    );

    const cases = [
      [paths.protectedResource, protectedResource],
      [paths.protectedResourceForMcp, protectedResource],
      [paths.authorizationServer, authorizationServer],
    ] as const;
    for (const [url, body] of cases) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(200);
      expect(response.headers['content-type']).toMatch(/^application\/json/u);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
      expect(response.json()).toEqual(body);
    }
    expect(authentications).toEqual([]);
  });

  it('accept only GET, and no other path under the prefix', async () => {
    const { app } = await harness({}, { oauthMetadata: metadata });

    for (const method of ['POST', 'PUT', 'DELETE'] as const) {
      const response = await app.inject({
        method,
        url: paths.authorizationServer,
      });
      expect(response.statusCode).toBe(404);
    }
    for (const url of [
      '/.well-known/oauth-protected-resource/other',
      '/.well-known/openid-configuration',
      '/.well-known/oauth-authorization-server/mcp',
      '/.well-known/OAUTH-AUTHORIZATION-SERVER',
    ]) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.statusCode).toBe(404);
    }
  });

  it('share the per-address rate limit with every unauthenticated route', async () => {
    const { app } = await harness(
      {},
      { oauthMetadata: metadata, rateLimits: { perIpPerMinute: 1 } },
    );

    const first = await app.inject({
      method: 'GET',
      url: paths.protectedResource,
    });
    const second = await app.inject({
      method: 'GET',
      url: paths.authorizationServer,
    });

    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(429);
  });
});
