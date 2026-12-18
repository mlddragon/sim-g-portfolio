import { DomainError } from '../../domain/errors.js';
import type {
  GoogleCodeExchange,
  GoogleCodeExchangeRequest,
} from '../../ports/google-code-exchange.js';

const googleTokenEndpoint = 'https://oauth2.googleapis.com/token';
const maximumIdTokenLength = 16_384;
const maximumResponseBytes = 64 * 1024;
const defaultTimeoutMs = 5_000;

export interface GoogleTokenEndpointClientOptions {
  /** The environment's Google OAuth web client (`identity.audience`). */
  readonly clientId: string;
  readonly clientSecret: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

function unavailable(): DomainError {
  return new DomainError('provider_unavailable', true, {
    provider: 'google_oidc',
    reason: 'google_token_unavailable',
  });
}

/**
 * Exchanges a Google authorization code for its ID token (14b design, 5.3
 * step 4). Only the ID token leaves this class: Google's access and refresh
 * tokens are dropped with the response. Errors carry fixed reasons only,
 * never the code, verifier, secret or response body.
 */
export class GoogleTokenEndpointClient implements GoogleCodeExchange {
  private readonly clientId: string;
  private readonly clientSecret: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: GoogleTokenEndpointClientOptions) {
    if (options.clientId.length === 0 || options.clientSecret.length === 0) {
      throw new TypeError('invalid_google_token_client');
    }
    this.clientId = options.clientId;
    this.clientSecret = options.clientSecret;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
  }

  async exchangeCode(
    request: GoogleCodeExchangeRequest,
    signal: AbortSignal,
  ): Promise<string> {
    let response: Response;
    try {
      response = await this.fetchImpl(googleTokenEndpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code: request.code,
          code_verifier: request.codeVerifier,
          redirect_uri: request.redirectUri,
          client_id: this.clientId,
          client_secret: this.clientSecret,
        }).toString(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
      });
    } catch {
      throw unavailable();
    }

    let body: unknown;
    try {
      const text = await response.text();
      if (text.length > maximumResponseBytes) throw unavailable();
      body = JSON.parse(text);
    } catch {
      throw unavailable();
    }

    if (response.status === 400 && isRecord(body)) {
      if (body['error'] === 'invalid_grant') {
        throw new DomainError('unauthenticated', false, {
          reason: 'google_code_rejected',
        });
      }
    }
    if (response.status !== 200 || !isRecord(body)) throw unavailable();
    const idToken = body['id_token'];
    if (
      typeof idToken !== 'string' ||
      idToken.length === 0 ||
      idToken.length > maximumIdTokenLength
    ) {
      throw unavailable();
    }
    return idToken;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
