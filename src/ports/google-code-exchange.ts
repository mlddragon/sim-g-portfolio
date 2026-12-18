/**
 * Google's token endpoint, used once per ChatGPT sign-in (14b design, 5.3
 * step 4): the authorization code and PKCE verifier are exchanged server to
 * server for Google's ID token. Google's access and refresh tokens are never
 * returned to the caller.
 */
export interface GoogleCodeExchangeRequest {
  readonly code: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

export interface GoogleCodeExchange {
  /** Returns only the ID token, for the existing verifier to check. */
  exchangeCode(
    request: GoogleCodeExchangeRequest,
    signal: AbortSignal,
  ): Promise<string>;
}
