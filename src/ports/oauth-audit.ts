import type { PrincipalId, RequestId } from '../domain/identifiers.js';

/**
 * Audit events of the ChatGPT connector's authorization server (14b design,
 * section 6). They carry identifiers and reason codes only: never a code,
 * token, state, nonce, verifier, secret, cookie or email.
 */
export const oauthAuditEventTypes = [
  'auth.oauth.authorization_started',
  'auth.oauth.signin_failed',
  'auth.oauth.consent_granted',
  'auth.oauth.consent_cancelled',
  'auth.oauth.token_issued',
  'auth.oauth.token_refreshed',
  'auth.oauth.refresh_reuse_detected',
  'auth.oauth.code_reuse_detected',
  'auth.oauth.grant_revoked',
  'auth.confirm.started',
  'auth.confirm.confirmed',
  'auth.confirm.cancelled',
  'auth.confirm.refused',
  'auth.confirm.expired',
] as const;

export type OAuthAuditEventType = (typeof oauthAuditEventTypes)[number];

export interface OAuthAuditEvent {
  readonly eventType: OAuthAuditEventType;
  readonly requestId: RequestId;
  readonly clientId: string;
  readonly principalId?: PrincipalId;
  readonly grantId?: string;
  /** The browser confirmation an `auth.confirm.*` event is about. */
  readonly confirmationId?: string;
  /** Grants a new grant replaced (one live grant per principal and client). */
  readonly replacedGrantIds?: readonly string[];
  readonly reasonCode?: string;
  readonly timestamp: Date;
}

/**
 * Durable recording of connector events. A failed record fails the step that
 * caused it, so no grant or token is issued unaudited.
 */
export interface OAuthAuditRecorder {
  record(event: OAuthAuditEvent): Promise<void>;
}
