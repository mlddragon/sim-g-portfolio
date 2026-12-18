import { createHash } from 'node:crypto';

import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type CryptoKey,
} from 'jose';

import { GoogleOidcIdentityProvider } from '../../src/adapters/identity/google-oidc-identity-provider.js';
import type { OAuthServiceConfig } from '../../src/application/oauth-authorization-service.js';
import type { GoogleCodeExchangeRequest } from '../../src/ports/google-code-exchange.js';
import type { OAuthAuditEvent } from '../../src/ports/oauth-audit.js';
import type {
  OAuthStateStore,
  OAuthSweepResult,
} from '../../src/ports/oauth-state-store.js';

// Fictional values only (14b design).
export const oauthIssuer = 'https://brain-dev.example.invalid';
export const oauthResource = `${oauthIssuer}/mcp`;
export const chatgptClientId = 'fbg-chatgpt-synthetic-0001';
export const chatgptClientSecret = 'synthetic-chatgpt-client-secret-0123456789';
export const chatgptRedirectUri =
  'https://chatgpt.com/connector/oauth/synthetic-callback-0001';
export const googleClientId = 'synthetic-gateway-client.example.invalid';
export const hostedDomain = 'example.invalid';
export const googleCallback = `${oauthIssuer}/oauth/google/callback`;
export const chatgptVerifier =
  'synthetic-chatgpt-verifier-0123456789abcdefghijk';

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function s256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

export const oauthConfig: OAuthServiceConfig = {
  issuer: oauthIssuer,
  resource: oauthResource,
  client: {
    clientId: chatgptClientId,
    redirectUri: chatgptRedirectUri,
    clientSecretHash: sha256Hex(chatgptClientSecret),
  },
  google: { clientId: googleClientId, hostedDomain },
  lifetimes: {
    accessTokenSeconds: 900,
    refreshIdleSeconds: 1_209_600,
    grantMaxSeconds: 2_592_000,
  },
};

/** ChatGPT's authorize query, with any parameter replaced or removed. */
export function authorizeQuery(
  overrides: Record<string, string | readonly string[] | null> = {},
): string {
  const base: Record<string, string | readonly string[] | null> = {
    response_type: 'code',
    client_id: chatgptClientId,
    redirect_uri: chatgptRedirectUri,
    state: 'chatgpt-state-synthetic-0001',
    code_challenge: s256(chatgptVerifier),
    code_challenge_method: 'S256',
    resource: oauthResource,
    scope: 'family_brain',
    ...overrides,
  };
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(base)) {
    if (value === null) continue;
    for (const one of typeof value === 'string' ? [value] : value) {
      query.append(name, one);
    }
  }
  return query.toString();
}

export function form(
  values: Record<string, string | readonly string[] | null>,
): string {
  const body = new URLSearchParams();
  for (const [name, value] of Object.entries(values)) {
    if (value === null) continue;
    for (const one of typeof value === 'string' ? [value] : value) {
      body.append(name, one);
    }
  }
  return body.toString();
}

export const formHeaders = {
  'content-type': 'application/x-www-form-urlencoded',
} as const;

export function basicAuth(id: string, secret: string): string {
  const encode = (value: string) =>
    encodeURIComponent(value).replace(/%20/gu, '+');
  return `Basic ${Buffer.from(`${encode(id)}:${encode(secret)}`).toString('base64')}`;
}

export class RecordingAudit {
  readonly events: OAuthAuditEvent[] = [];
  fail = false;

  record(event: OAuthAuditEvent): Promise<void> {
    if (this.fail) return Promise.reject(new Error('synthetic audit outage'));
    this.events.push(event);
    return Promise.resolve();
  }
}

type StoreMethod = keyof OAuthStateStore;

/** Records every call; each method answers from `responses` or a safe default. */
export function recordingStore(
  responses: Partial<{
    [Method in StoreMethod]: OAuthStateStore[Method];
  }> = {},
): OAuthStateStore & {
  readonly calls: { method: StoreMethod; args: unknown[] }[];
} {
  const calls: { method: StoreMethod; args: unknown[] }[] = [];
  const emptySweep: OAuthSweepResult = {
    requests: 0,
    codes: 0,
    accessTokens: 0,
    refreshTokens: 0,
    grants: 0,
  };
  const defaults: OAuthStateStore = {
    createAuthorizationRequest: () => Promise.resolve({ evicted: 0 }),
    findPendingSignIn: () => Promise.resolve(null),
    recordSignIn: () => Promise.resolve(false),
    markAuthorizationRequestFailed: () => Promise.resolve(),
    findConsentRequest: () => Promise.resolve(null),
    completeConsent: () => Promise.resolve(null),
    redeemAuthorizationCode: () => Promise.resolve({ status: 'invalid' }),
    rotateRefreshToken: () => Promise.resolve({ status: 'invalid' }),
    resolveAccessToken: () => Promise.resolve(null),
    revokeGrants: () => Promise.resolve(0),
    listGrants: () => Promise.resolve([]),
    sweepExpired: () => Promise.resolve(emptySweep),
  };
  const store = { calls } as unknown as OAuthStateStore & {
    calls: typeof calls;
  };
  for (const method of Object.keys(defaults) as StoreMethod[]) {
    type Untyped = Record<
      StoreMethod,
      (...args: unknown[]) => Promise<unknown>
    >;
    const implementation =
      (responses as Partial<Untyped>)[method] ??
      (defaults as unknown as Untyped)[method];
    Object.assign(store, {
      [method]: (...args: unknown[]) => {
        calls.push({ method, args });
        return implementation(...args);
      },
    });
  }
  return store;
}

/**
 * A fake Google: a local signing key behind the real verifier, and a token
 * endpoint that answers the next exchange with an ID token for `next`.
 */
export interface FakeGoogle {
  readonly verifier: GoogleOidcIdentityProvider;
  readonly exchanges: GoogleCodeExchangeRequest[];
  readonly codeExchange: {
    exchangeCode(request: GoogleCodeExchangeRequest): Promise<string>;
  };
  /** Who the next exchanged code belongs to, and with which nonce. */
  next: {
    subject: string;
    email: string;
    nonce: string | undefined;
    hostedDomain?: string;
    /** Seconds before now Google last authenticated them (`auth_time`). */
    authAgeSeconds?: number;
  } | null;
}

export async function fakeGoogle(now: () => Date): Promise<FakeGoogle> {
  const pair = await generateKeyPair('RS256', { extractable: true });
  const signingKey: CryptoKey = pair.privateKey;
  const publicJwk = await exportJWK(pair.publicKey);
  publicJwk.kid = 'synthetic-google-key-oauth';
  publicJwk.alg = 'RS256';
  const verifier = new GoogleOidcIdentityProvider({
    issuer: 'https://accounts.google.com',
    audience: googleClientId,
    hostedDomain,
    keyResolver: createLocalJWKSet({ keys: [publicJwk] }),
  });
  const google: FakeGoogle = {
    verifier,
    exchanges: [],
    next: null,
    codeExchange: {
      async exchangeCode(request) {
        google.exchanges.push(request);
        const who = google.next;
        if (who === null) throw new Error('synthetic: no Google user queued');
        const at = Math.floor(now().getTime() / 1_000);
        const claims: Record<string, unknown> = {
          email: who.email,
          email_verified: true,
          hd: who.hostedDomain ?? hostedDomain,
          azp: googleClientId,
        };
        if (who.nonce !== undefined) claims['nonce'] = who.nonce;
        if (who.authAgeSeconds !== undefined) {
          claims['auth_time'] = at - who.authAgeSeconds;
        }
        return new SignJWT(claims)
          .setProtectedHeader({
            alg: 'RS256',
            kid: 'synthetic-google-key-oauth',
            typ: 'JWT',
          })
          .setIssuer('https://accounts.google.com')
          .setAudience(googleClientId)
          .setSubject(who.subject)
          .setIssuedAt(at - 5)
          .setExpirationTime(at + 300)
          .sign(signingKey);
      },
    },
  };
  return google;
}
