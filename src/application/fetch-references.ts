import {
  createCipheriv,
  createDecipheriv,
  createHash,
  hkdfSync,
  randomBytes,
} from 'node:crypto';

import type { BrainRecordId, PrincipalId } from '../domain/identifiers.js';
import type { FetchView, VersionToken } from '../domain/record-views.js';
import {
  knowledgeProviderNames,
  type KnowledgeProviderName,
} from '../domain/records.js';

/**
 * Server-minted fetch references (security review SR-3 and SR-5): the
 * version token, `sectionId` and continuation are sealed with AES-256-GCM, an
 * authenticated encryption that carries its own MAC. A client cannot forge,
 * alter or read them: they hide provider block IDs, and each is bound to the
 * principal and Brain record it was minted for, and expires.
 */

/** Who a reference was minted for; it opens for no one else. */
export interface ReferenceBinding {
  readonly principalId: PrincipalId;
  readonly brainRecordId: BrainRecordId;
  /**
   * The safety review a reference was minted through (amendment 4.6, T-21):
   * it opens only inside that same review, and an ordinary reference never
   * opens inside one.
   */
  readonly safetyReviewId?: string;
}

/** What a version token proves about the read it came from. */
export interface VersionClaims {
  readonly provider: KnowledgeProviderName;
  /** Notion `last_edited_time`, Drive head revision, GitHub commit and blob. */
  readonly providerVersion: string;
  /**
   * `contentHash` of the text the view read in full before any cut: the
   * whole body for `full`, the section for `section`, the outline listing for
   * `outline`. Detects same-minute edits Notion's timestamp cannot.
   */
  readonly contentHash: string;
  readonly view: FetchView;
  /** True only for a full view returned whole in one response. */
  readonly complete: boolean;
}

export interface SectionClaims {
  /** A Notion top-level heading block ID, `h<n>`, or `intro`. */
  readonly headingRef: string;
  readonly level: 0 | 1 | 2 | 3;
  readonly providerVersion: string;
}

export type ContinuationClaims =
  | {
      readonly view: 'full' | 'outline';
      readonly providerVersion: string;
      readonly offset: number;
    }
  | ({
      readonly view: 'section';
      readonly offset: number;
    } & SectionClaims);

export type OpenedReference<Claims> =
  | { readonly outcome: 'valid'; readonly claims: Claims }
  /** Sealed for another principal or record. */
  | { readonly outcome: 'mismatch' }
  | { readonly outcome: 'expired' }
  /** Not a reference this server minted, or not of this kind. */
  | { readonly outcome: 'invalid' };

export interface FetchReferenceCodecOptions {
  /** How long a reference stays valid; default two hours. */
  readonly lifetimeMs?: number;
}

const defaultLifetimeMs = 2 * 60 * 60 * 1_000;
const minimumSecretLength = 32;
const maxTokenLength = 512;
const ivLength = 12;
const tagLength = 16;
const providerNames = new Set<string>(knowledgeProviderNames);
const views = new Set<string>(['full', 'outline', 'section']);
const headingRefPattern = /^[A-Za-z0-9-]{1,64}$/u;

type Kind = 'ver' | 'sec' | 'cnt';

/** Base64url SHA-256 of the UTF-8 text. */
export function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('base64url');
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, max = 256): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}

function isLevel(value: unknown): value is 0 | 1 | 2 | 3 {
  return value === 0 || value === 1 || value === 2 || value === 3;
}

function isOffset(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function sectionClaims(
  value: Readonly<Record<string, unknown>>,
): SectionClaims | undefined {
  const headingRef = value['h'];
  const level = value['l'];
  const providerVersion = value['v'];
  return typeof headingRef === 'string' &&
    headingRefPattern.test(headingRef) &&
    isLevel(level) &&
    boundedString(providerVersion)
    ? { headingRef, level, providerVersion }
    : undefined;
}

export class FetchReferenceCodec {
  readonly #key: Buffer;
  readonly #lifetimeMs: number;

  private constructor(key: Buffer, options: FetchReferenceCodecOptions) {
    const lifetimeMs = options.lifetimeMs ?? defaultLifetimeMs;
    if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1) {
      throw new TypeError('invalid_fetch_reference_key');
    }
    this.#key = key;
    this.#lifetimeMs = lifetimeMs;
  }

  /** From the owner-provisioned secret (`fetchReferences.keySecret`). */
  static fromSecret(
    secret: string,
    options: FetchReferenceCodecOptions = {},
  ): FetchReferenceCodec {
    if (
      typeof secret !== 'string' ||
      secret.length < minimumSecretLength ||
      secret.length > 4_096 ||
      secret.trim() !== secret
    ) {
      throw new TypeError('invalid_fetch_reference_key');
    }
    const key = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret, 'utf8'),
        Buffer.from('sim-g', 'utf8'),
        Buffer.from('fetch-references-v1', 'utf8'),
        32,
      ),
    );
    return new FetchReferenceCodec(key, options);
  }

  /**
   * A random per-process key, when no secret is configured: references
   * stop working at restart and clients fetch again.
   */
  static ephemeral(
    options: FetchReferenceCodecOptions = {},
  ): FetchReferenceCodec {
    return new FetchReferenceCodec(randomBytes(32), options);
  }

  mintVersion(
    binding: ReferenceBinding,
    claims: VersionClaims,
    now: Date,
  ): VersionToken {
    return this.seal('ver', binding, now, {
      pv: claims.provider,
      v: claims.providerVersion,
      c: claims.contentHash,
      w: claims.view,
      f: claims.complete,
    }) as VersionToken;
  }

  openVersion(
    token: string,
    binding: ReferenceBinding,
    now: Date,
  ): OpenedReference<VersionClaims & { readonly expiresAt: Date }> {
    return this.open('ver', token, binding, now, (value, expiresAt) => {
      const provider = value['pv'];
      const view = value['w'];
      if (
        typeof provider !== 'string' ||
        !providerNames.has(provider) ||
        !boundedString(value['v']) ||
        !boundedString(value['c'], 64) ||
        typeof view !== 'string' ||
        !views.has(view) ||
        typeof value['f'] !== 'boolean'
      ) {
        return undefined;
      }
      return {
        provider: provider as KnowledgeProviderName,
        providerVersion: value['v'],
        contentHash: value['c'],
        view: view as FetchView,
        complete: value['f'],
        expiresAt,
      };
    });
  }

  mintSection(
    binding: ReferenceBinding,
    claims: SectionClaims,
    now: Date,
  ): string {
    return this.seal('sec', binding, now, {
      h: claims.headingRef,
      l: claims.level,
      v: claims.providerVersion,
    });
  }

  openSection(
    token: string,
    binding: ReferenceBinding,
    now: Date,
  ): OpenedReference<SectionClaims> {
    return this.open('sec', token, binding, now, sectionClaims);
  }

  mintContinuation(
    binding: ReferenceBinding,
    claims: ContinuationClaims,
    now: Date,
  ): string {
    return this.seal('cnt', binding, now, {
      w: claims.view,
      o: claims.offset,
      v: claims.providerVersion,
      ...(claims.view === 'section'
        ? { h: claims.headingRef, l: claims.level }
        : {}),
    });
  }

  openContinuation(
    token: string,
    binding: ReferenceBinding,
    now: Date,
  ): OpenedReference<ContinuationClaims> {
    return this.open('cnt', token, binding, now, (value) => {
      const offset = value['o'];
      if (!isOffset(offset) || !boundedString(value['v'])) return undefined;
      if (value['w'] === 'section') {
        const section = sectionClaims(value);
        return section === undefined
          ? undefined
          : { view: 'section', offset, ...section };
      }
      return value['w'] === 'full' || value['w'] === 'outline'
        ? { view: value['w'], providerVersion: value['v'], offset }
        : undefined;
    });
  }

  private seal(
    kind: Kind,
    binding: ReferenceBinding,
    now: Date,
    payload: Readonly<Record<string, unknown>>,
  ): string {
    const iv = randomBytes(ivLength);
    const cipher = createCipheriv('aes-256-gcm', this.#key, iv);
    cipher.setAAD(Buffer.from(kind, 'utf8'));
    const plaintext = JSON.stringify({
      ...payload,
      p: binding.principalId,
      r: binding.brainRecordId,
      ...(binding.safetyReviewId === undefined
        ? {}
        : { s: binding.safetyReviewId }),
      x: now.getTime() + this.#lifetimeMs,
    });
    const sealed = Buffer.concat([
      iv,
      cipher.update(plaintext, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    const token = `${kind}_${sealed.toString('base64url')}`;
    if (token.length > maxTokenLength) {
      throw new TypeError('fetch_reference_too_long');
    }
    return token;
  }

  private open<Claims>(
    kind: Kind,
    token: string,
    binding: ReferenceBinding,
    now: Date,
    read: (
      value: Readonly<Record<string, unknown>>,
      expiresAt: Date,
    ) => Claims | undefined,
  ): OpenedReference<Claims> {
    const invalid = { outcome: 'invalid' } as const;
    if (
      typeof token !== 'string' ||
      token.length > maxTokenLength ||
      !token.startsWith(`${kind}_`)
    ) {
      return invalid;
    }
    const body = token.slice(kind.length + 1);
    if (!/^[A-Za-z0-9_-]+$/u.test(body)) return invalid;
    const sealed = Buffer.from(body, 'base64url');
    if (sealed.length <= ivLength + tagLength) return invalid;
    let value: unknown;
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.#key,
        sealed.subarray(0, ivLength),
      );
      decipher.setAAD(Buffer.from(kind, 'utf8'));
      decipher.setAuthTag(sealed.subarray(sealed.length - tagLength));
      const plaintext = Buffer.concat([
        decipher.update(sealed.subarray(ivLength, sealed.length - tagLength)),
        decipher.final(),
      ]).toString('utf8');
      value = JSON.parse(plaintext);
    } catch {
      return invalid;
    }
    if (!isRecord(value) || typeof value['x'] !== 'number') return invalid;
    if (
      value['p'] !== binding.principalId ||
      value['r'] !== binding.brainRecordId ||
      value['s'] !== binding.safetyReviewId
    ) {
      return { outcome: 'mismatch' };
    }
    const expiresAt = new Date(value['x']);
    if (now.getTime() >= expiresAt.getTime()) return { outcome: 'expired' };
    const claims = read(value, expiresAt);
    return claims === undefined ? invalid : { outcome: 'valid', claims };
  }
}
