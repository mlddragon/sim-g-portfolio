import type { PrincipalId } from './identifiers.js';

export const principalRoles = [
  'owner_operator',
  'parent_steward',
  'family_participant',
] as const;

export type PrincipalRole = (typeof principalRoles)[number];
export type PrincipalStatus = 'active' | 'disabled';

/** Claims proven by an external identity provider, before local authorization. */
export interface VerifiedExternalIdentity {
  readonly issuer: string;
  readonly externalSubject: string;
  /**
   * Present only when the credential itself carries it (a Google ID token).
   * A gateway access token has none: grants never store an email (14b, 6).
   * Nothing authorizes on it.
   */
  readonly email?: string;
  readonly clientId?: string;
  readonly authenticatedAt: Date;
  /**
   * When the person last actively authenticated to Google (`auth_time`),
   * only when the ID token carries a valid one. A safety review requires a
   * recent one (security review SR-7).
   */
  readonly authTime?: Date;
  /**
   * The gateway client grant a gateway access token belongs to. A safety
   * review is bound to exactly one grant (security review SR-8).
   */
  readonly grantId?: string;
}

/** Verified claims after an immutable server-side principal binding is applied. */
export interface AuthenticatedIdentity extends VerifiedExternalIdentity {
  readonly principalId: PrincipalId;
}

export interface BrainPrincipal {
  readonly id: PrincipalId;
  readonly key: string;
  readonly displayName: string;
  readonly role: PrincipalRole;
  readonly status: PrincipalStatus;
}

export interface AuthenticatedPrincipal {
  readonly principal: BrainPrincipal;
  readonly identity: AuthenticatedIdentity;
}
