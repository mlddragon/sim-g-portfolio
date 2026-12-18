import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { GatewayAccessTokenIdentityProvider } from '../../../src/adapters/identity/gateway-access-token-identity-provider.js';
import { AuthenticationService } from '../../../src/application/authentication-service.js';
import { DomainError } from '../../../src/domain/errors.js';
import { principalId, requestId } from '../../../src/domain/identifiers.js';
import type { RequestContext } from '../../../src/domain/request-context.js';
import type { ResolvedAccessToken } from '../../../src/ports/oauth-state-store.js';
import type { PrincipalIdentityBinding } from '../../../src/ports/operational-state-store.js';

// Fictional values only (14b design, 5.4).
const resource = 'https://brain-dev.example.invalid/mcp';
const chatgptClientId = 'fbg-chatgpt-synthetic-0001';
// Built, not written out, so it is obviously fictional (and not a scanner hit).
const accessToken = 'synthetic'.padEnd(43, '0');
const googleShaped = ['eyJhbGciOiJSUzI1NiJ9', 'synthetic', 'signature'].join(
  '.',
);
const receivedAt = new Date('2045-05-06T07:05:00.000Z');
const signedInAt = new Date('2045-05-06T07:00:00.000Z');

const context: RequestContext = {
  requestId: requestId('req_synthetic_gateway_token_001'),
  receivedAt,
  clientId: 'untrusted-request-client',
};

const resolved: ResolvedAccessToken = {
  grantId: 'ogr_synthetic_grant_0001',
  principalId: principalId('prn_operator'),
  clientId: chatgptClientId,
  scope: 'family_brain',
  googleIssuer: 'https://accounts.google.com',
  googleSubject: 'synthetic-subject-operator',
  googleAuthenticatedAt: signedInAt,
};

function provider(
  resolve: (
    hash: string,
    resource: string,
    now: Date,
  ) => Promise<ResolvedAccessToken | null>,
) {
  const calls: { hash: string; resource: string; now: Date }[] = [];
  return {
    calls,
    provider: new GatewayAccessTokenIdentityProvider({
      store: {
        resolveAccessToken: (hash, forResource, now) => {
          calls.push({ hash, resource: forResource, now });
          return resolve(hash, forResource, now);
        },
      },
      resource,
      clientId: chatgptClientId,
    }),
  };
}

const sha256Hex = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

describe('GatewayAccessTokenIdentityProvider (14b design, 5.4)', () => {
  it("resolves a token to its grant's Google issuer and subject, as client chatgpt", async () => {
    const { calls, provider: tokens } = provider(() =>
      Promise.resolve(resolved),
    );

    await expect(tokens.verify(accessToken, context)).resolves.toEqual({
      issuer: 'https://accounts.google.com',
      externalSubject: 'synthetic-subject-operator',
      clientId: 'chatgpt',
      authenticatedAt: signedInAt,
      // The grant a safety review binds to (security review SR-8).
      grantId: resolved.grantId,
    });
    expect(calls).toEqual([
      { hash: sha256Hex(accessToken), resource, now: receivedAt },
    ]);
  });

  it.each([
    ['an empty value', ''],
    ['42 characters', accessToken.slice(0, 42)],
    ['44 characters', `${accessToken}A`],
    ['standard base64 characters', `${accessToken.slice(0, 42)}+`],
    ['padding', `${accessToken.slice(0, 42)}=`],
    ['a Google ID token', googleShaped],
    ['surrounding whitespace', ` ${accessToken.slice(0, 42)}`],
  ])('refuses %s without consulting the store', async (_label, candidate) => {
    const { calls, provider: tokens } = provider(() =>
      Promise.resolve(resolved),
    );
    await expect(tokens.verify(candidate, context)).rejects.toMatchObject({
      code: 'unauthenticated',
      retryable: false,
      details: { reason: 'gateway_token_invalid' },
    });
    expect(calls).toEqual([]);
  });

  it('refuses a token the store does not resolve (unknown, expired, revoked or for another resource)', async () => {
    const { provider: tokens } = provider(() => Promise.resolve(null));
    await expect(tokens.verify(accessToken, context)).rejects.toMatchObject({
      code: 'unauthenticated',
      retryable: false,
      details: { reason: 'gateway_token_invalid' },
    });
  });

  it('refuses a grant issued to another client', async () => {
    const { provider: tokens } = provider(() =>
      Promise.resolve({ ...resolved, clientId: 'fbg-other-client-0001' }),
    );
    await expect(tokens.verify(accessToken, context)).rejects.toMatchObject({
      code: 'unauthenticated',
      details: { reason: 'gateway_token_invalid' },
    });
  });

  it('reports an unreachable store as a retryable outage, not a bad token', async () => {
    const { provider: tokens } = provider(() =>
      Promise.reject(new Error('synthetic database outage')),
    );
    await expect(tokens.verify(accessToken, context)).rejects.toMatchObject({
      code: 'provider_unavailable',
      retryable: true,
      details: { reason: 'oauth_state_unavailable' },
    });
  });

  it('passes a domain error from the store through unchanged', async () => {
    const original = new DomainError('provider_unavailable', true, {
      reason: 'synthetic_reason',
    });
    const { provider: tokens } = provider(() => Promise.reject(original));
    await expect(tokens.verify(accessToken, context)).rejects.toBe(original);
  });

  it('never puts the token or its hash in an error', async () => {
    for (const resolve of [
      () => Promise.resolve(null),
      () => Promise.reject(new Error(`synthetic outage ${accessToken}`)),
    ]) {
      const { provider: tokens } = provider(resolve);
      const error = await tokens
        .verify(accessToken, context)
        .catch((caught: unknown) => caught);
      const text = JSON.stringify(error) + String(error);
      expect(text).not.toContain(accessToken);
      expect(text).not.toContain(sha256Hex(accessToken));
    }
  });

  it('refuses an empty resource or client ID at construction', () => {
    const store = { resolveAccessToken: () => Promise.resolve(null) };
    expect(
      () =>
        new GatewayAccessTokenIdentityProvider({
          store,
          resource: '',
          clientId: chatgptClientId,
        }),
    ).toThrow('invalid_gateway_token_provider');
    expect(
      () =>
        new GatewayAccessTokenIdentityProvider({
          store,
          resource,
          clientId: '',
        }),
    ).toThrow('invalid_gateway_token_provider');
  });

  describe('through the unchanged AuthenticationService', () => {
    const operator = {
      id: principalId('prn_operator'),
      key: 'operator',
      displayName: 'Operator',
      role: 'owner_operator',
      status: 'active',
    } as const;

    function bindings(binding: PrincipalIdentityBinding | null) {
      return {
        findPrincipalByExternalIdentity: () => Promise.resolve(binding),
      };
    }

    const operatorBinding: PrincipalIdentityBinding = {
      principal: operator,
      issuer: 'https://accounts.google.com',
      externalSubject: 'synthetic-subject-operator',
      email: 'operator@example.invalid',
      enabled: true,
    };

    it('maps the grant to the bound principal', async () => {
      const authentication = new AuthenticationService(
        provider(() => Promise.resolve(resolved)).provider,
        bindings(operatorBinding),
      );
      await expect(
        authentication.authenticate(accessToken, context),
      ).resolves.toEqual({
        principal: operator,
        identity: {
          issuer: 'https://accounts.google.com',
          externalSubject: 'synthetic-subject-operator',
          clientId: 'chatgpt',
          authenticatedAt: signedInAt,
          grantId: resolved.grantId,
          principalId: operator.id,
        },
      });
    });

    it('refuses the token once the binding is disabled', async () => {
      const authentication = new AuthenticationService(
        provider(() => Promise.resolve(resolved)).provider,
        bindings({ ...operatorBinding, enabled: false }),
      );
      await expect(
        authentication.authenticate(accessToken, context),
      ).rejects.toMatchObject({
        code: 'unauthenticated',
        details: { reason: 'identity_not_authorized' },
      });
    });
  });
});
