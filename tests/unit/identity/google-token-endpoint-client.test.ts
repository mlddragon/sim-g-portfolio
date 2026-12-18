import { describe, expect, it } from 'vitest';

import { GoogleTokenEndpointClient } from '../../../src/adapters/identity/google-token-endpoint-client.js';

// Fictional values only.
const clientId = 'synthetic-gateway-client.example.invalid';
const clientSecret = 'synthetic-google-client-secret-value';
const request = {
  code: 'synthetic-google-code-value',
  codeVerifier: 'synthetic-google-verifier-0123456789abcdefghijklm',
  redirectUri: 'https://brain-dev.example.invalid/oauth/google/callback',
};
const idToken = 'eyJhbGciOiJSUzI1NiJ9.synthetic-payload.synthetic-signature';

interface Seen {
  url: string;
  init: RequestInit;
}

function client(respond: (seen: Seen) => Promise<Response> | Response) {
  const calls: Seen[] = [];
  const fetchImpl = (input: string, init?: RequestInit) => {
    const seen = { url: input, init: init ?? {} };
    calls.push(seen);
    return Promise.resolve(respond(seen));
  };
  return {
    calls,
    exchange: new GoogleTokenEndpointClient({
      clientId,
      clientSecret,
      fetch: fetchImpl as unknown as typeof fetch,
    }),
  };
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

describe('GoogleTokenEndpointClient', () => {
  it('posts the code, verifier and client credentials as a form, and returns only the ID token', async () => {
    const { calls, exchange } = client(() =>
      json({
        id_token: idToken,
        access_token: 'synthetic-google-access',
        refresh_token: 'synthetic-google-refresh',
        token_type: 'Bearer',
      }),
    );

    await expect(
      exchange.exchangeCode(request, new AbortController().signal),
    ).resolves.toBe(idToken);

    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.url).toBe('https://oauth2.googleapis.com/token');
    expect(call?.init.method).toBe('POST');
    expect(call?.init.redirect).toBe('error');
    expect(new Headers(call?.init.headers).get('content-type')).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(
      Object.fromEntries(new URLSearchParams(call?.init.body as string)),
    ).toEqual({
      grant_type: 'authorization_code',
      code: request.code,
      code_verifier: request.codeVerifier,
      redirect_uri: request.redirectUri,
      client_id: clientId,
      client_secret: clientSecret,
    });
  });

  it('treats a refused code as an authentication failure', async () => {
    const { exchange } = client(() => json({ error: 'invalid_grant' }, 400));
    await expect(
      exchange.exchangeCode(request, new AbortController().signal),
    ).rejects.toMatchObject({
      code: 'unauthenticated',
      retryable: false,
      details: { reason: 'google_code_rejected' },
    });
  });

  it.each([
    ['a server error', () => json({ error: 'server_error' }, 500)],
    ['a response without an ID token', () => json({ access_token: 'x' })],
    ['a non-string ID token', () => json({ id_token: 42 })],
    ['an oversized ID token', () => json({ id_token: 'a'.repeat(16_385) })],
    ['a non-JSON body', () => new Response('<html>', { status: 200 })],
    ['a network failure', () => Promise.reject(new TypeError('fetch failed'))],
  ])('reports %s as a retryable outage', async (_label, respond) => {
    const { exchange } = client(respond);
    await expect(
      exchange.exchangeCode(request, new AbortController().signal),
    ).rejects.toMatchObject({
      code: 'provider_unavailable',
      retryable: true,
      details: { reason: 'google_token_unavailable' },
    });
  });

  it('never puts the code, verifier, secret or response in an error', async () => {
    const { exchange } = client(() =>
      json({ error: 'invalid_grant', error_description: idToken }, 400),
    );
    const error = await exchange
      .exchangeCode(request, new AbortController().signal)
      .catch((caught: unknown) => caught);
    const text = JSON.stringify(error) + String(error);
    for (const secret of [
      request.code,
      request.codeVerifier,
      clientSecret,
      idToken,
    ]) {
      expect(text).not.toContain(secret);
    }
  });

  it('passes the caller signal through, bounded by its own timeout', async () => {
    const { calls, exchange } = client(() => json({ id_token: idToken }));
    await exchange.exchangeCode(request, new AbortController().signal);
    expect(calls[0]?.init.signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses empty credentials at construction', () => {
    expect(
      () => new GoogleTokenEndpointClient({ clientId: '', clientSecret }),
    ).toThrow('invalid_google_token_client');
    expect(
      () => new GoogleTokenEndpointClient({ clientId, clientSecret: '' }),
    ).toThrow('invalid_google_token_client');
  });
});
