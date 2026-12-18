import type { Pool } from 'pg';

import { OutboxOAuthAuditRecorder } from '../adapters/audit/outbox-oauth-audit-recorder.js';
import { GatewayAccessTokenIdentityProvider } from '../adapters/identity/gateway-access-token-identity-provider.js';
import { GoogleOidcIdentityProvider } from '../adapters/identity/google-oidc-identity-provider.js';
import { GoogleTokenEndpointClient } from '../adapters/identity/google-token-endpoint-client.js';
import { PostgresBrowserConfirmationStore } from '../adapters/state/postgres/postgres-browser-confirmation-store.js';
import { PostgresOAuthStateStore } from '../adapters/state/postgres/postgres-oauth-state-store.js';
import { PostgresSafetyReviewStore } from '../adapters/state/postgres/postgres-safety-review-store.js';
import type { PostgresOperationalStateStore } from '../adapters/state/postgres/postgres-operational-state-store.js';
import {
  oauthMetadataDocuments,
  type OAuthMetadataDocuments,
} from '../api/oauth-metadata.js';
import { AuthenticationService } from '../application/authentication-service.js';
import {
  BrowserConfirmationService,
  type BrowserConfirmationDependencies,
} from '../application/browser-confirmation-service.js';
import {
  OAuthAuthorizationService,
  type SignInVerifier,
} from '../application/oauth-authorization-service.js';
import { SafetyReviewBrowserService } from '../application/safety-review-browser-service.js';
import type { EnvironmentConfig } from '../config/environment.js';
import type { RegisteredKnowledgeSurface } from '../domain/authorization/authorization-engine.js';
import type { SafetyReviewStore } from '../ports/safety-review-store.js';
import type { Clock } from '../ports/clock.js';
import type { GoogleCodeExchange } from '../ports/google-code-exchange.js';
import type { SecretProvider } from '../ports/secret-provider.js';

/** The ChatGPT connector's services, composed once at startup (14b design). */
export interface GatewayConnector {
  readonly oauth: OAuthAuthorizationService;
  readonly confirm: BrowserConfirmationService;
  /** Gateway access tokens only; `/v1` keeps Google ID tokens. */
  readonly mcpAuthentication: AuthenticationService;
  readonly resourceMetadataUrl: string;
  readonly metadata: OAuthMetadataDocuments;
  /** Origins `/mcp` accepts besides none; empty unless configured. */
  readonly allowedOrigins: readonly string[];
  /** A parent's safety review in the browser (amendment 4.6). */
  readonly safetyReview?: SafetyReviewBrowserService;
  /** Safety review state: reads, the readout and the lapse sweep. */
  readonly safetyReviews?: SafetyReviewStore;
}

export interface ConnectorOptions {
  readonly config: EnvironmentConfig;
  readonly secrets: SecretProvider;
  readonly signal: AbortSignal;
  readonly pool: Pool;
  readonly store: PostgresOperationalStateStore;
  readonly clock: Clock;
  /** Shows the record an adoption confirmation names (owner request 2026-11-18). */
  readonly describeFinding?: BrowserConfirmationDependencies['describeFinding'];
  /** Registered surfaces; a child's personal roots are review categories. */
  readonly surfaces?: readonly RegisteredKnowledgeSurface[];
  /** Test seams; production builds the real Google adapters. */
  readonly signIn?: SignInVerifier;
  readonly googleCodes?: GoogleCodeExchange;
}

/**
 * Builds the connector when the configuration has a `chatgptConnector`
 * section, and nothing otherwise. Its two secrets are resolved through the
 * configured secret provider, as every credential is; the Google web client
 * is the existing `identity.audience`, so the verifier is reused unchanged.
 */
export async function createChatgptConnector(
  options: ConnectorOptions,
): Promise<GatewayConnector | undefined> {
  const { config, secrets, signal, pool, store, clock } = options;
  const connector = config.chatgptConnector;
  if (connector === undefined) return undefined;

  const resolve = async (handle: {
    readonly name: string;
    readonly version?: string;
  }): Promise<string> =>
    (
      await secrets.get(
        {
          environment: config.environment,
          name: handle.name,
          ...(handle.version === undefined ? {} : { version: handle.version }),
        },
        signal,
      )
    ).value;
  const clientSecretHash = (
    await resolve(connector.chatgptClient.clientSecretHash)
  ).trim();
  const googleClientSecret = await resolve(connector.googleClientSecret);

  const google = {
    clientId: config.identity.audience,
    hostedDomain: config.identity.hostedDomain,
  };
  const signIn =
    options.signIn ??
    new GoogleOidcIdentityProvider({
      issuer: config.identity.issuer,
      audience: config.identity.audience,
      hostedDomain: config.identity.hostedDomain,
    });
  const googleCodes =
    options.googleCodes ??
    new GoogleTokenEndpointClient({
      clientId: config.identity.audience,
      clientSecret: googleClientSecret,
    });
  const oauthStore = new PostgresOAuthStateStore(pool);
  const audit = new OutboxOAuthAuditRecorder(store);

  const oauth = new OAuthAuthorizationService(
    {
      issuer: connector.issuer,
      resource: connector.resource,
      client: {
        clientId: connector.chatgptClient.clientId,
        redirectUri: connector.chatgptClient.redirectUri,
        clientSecretHash,
      },
      google,
      lifetimes: connector.lifetimes,
    },
    { store: oauthStore, googleCodes, signIn, bindings: store, audit, clock },
  );
  const confirm = new BrowserConfirmationService(
    {
      issuer: connector.issuer,
      clientId: connector.chatgptClient.clientId,
      google,
    },
    {
      store: new PostgresBrowserConfirmationStore(pool),
      googleCodes,
      signIn,
      bindings: store,
      audit,
      ...(options.describeFinding === undefined
        ? {}
        : { describeFinding: options.describeFinding }),
    },
  );
  const safetyReviews = new PostgresSafetyReviewStore(pool);
  const safetyReview = new SafetyReviewBrowserService(
    {
      issuer: connector.issuer,
      clientId: connector.chatgptClient.clientId,
      google,
      surfaces: options.surfaces ?? [],
    },
    { store: safetyReviews, googleCodes, signIn, bindings: store, audit },
  );
  const mcpAuthentication = new AuthenticationService(
    new GatewayAccessTokenIdentityProvider({
      store: oauthStore,
      resource: connector.resource,
      clientId: connector.chatgptClient.clientId,
    }),
    store,
  );
  return {
    oauth,
    confirm,
    mcpAuthentication,
    resourceMetadataUrl: `${connector.issuer}/.well-known/oauth-protected-resource/mcp`,
    metadata: oauthMetadataDocuments({
      issuer: connector.issuer,
      resource: connector.resource,
    }),
    allowedOrigins: connector.mcpAllowedOrigins ?? [],
    safetyReview,
    safetyReviews,
  };
}
