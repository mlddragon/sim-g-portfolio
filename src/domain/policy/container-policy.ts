import type { RegisteredKnowledgeSurface } from '../authorization/authorization-engine.js';
import type { CanonicalLocation, RecordPolicyMetadata } from '../records.js';
import type { ExecutablePolicy } from './policy-loader.js';

// The routed containers: the canonical router's write destinations.
type RegisteredContainer =
  'family_shared' | 'parent_and_stewardship' | 'protected';

const registeredContainers: readonly RegisteredContainer[] = [
  'family_shared',
  'parent_and_stewardship',
  'protected',
];
const mutableProviders = ['notion', 'drive'] as const;

/**
 * The record policy of a routing container, from the executable policy only.
 * An unregistered container (such as the generic restricted one) has none, so
 * it can never be configured as a governed root.
 */
export function containerRecordPolicy(
  policy: ExecutablePolicy,
  containerKey: string,
): RecordPolicyMetadata | undefined {
  for (const provider of mutableProviders) {
    for (const container of registeredContainers) {
      if (policy.routing.containers[provider][container] === containerKey) {
        return policy.containerPolicies[container];
      }
    }
  }
  return undefined;
}

/** The registered knowledge surfaces the policy defines, in a stable order. */
export function registeredSurfaces(
  policy: ExecutablePolicy,
): readonly RegisteredKnowledgeSurface[] {
  return mutableProviders.flatMap((provider) =>
    registeredContainers.map((container) => ({
      provider,
      containerKey: policy.routing.containers[provider][container],
      scope: policy.containerPolicies[container].scope,
      protectedClass: policy.containerPolicies[container].protectedClass,
    })),
  );
}

/**
 * The areas a root may be registered in, apart from `personal:<principal>`.
 * `people` is the container of the personal sections and has no readers.
 */
export const sharedAreaNames = [
  'family_shared',
  'parent_and_stewardship',
  'protected',
  'governance',
  'business',
  'people',
] as const;
export type SharedAreaName = (typeof sharedAreaNames)[number];

/** `personal:<principal key>`; the key is lower-case, as principals are seeded. */
export const personalAreaPattern = /^personal:([a-z][a-z0-9_-]{0,63})$/u;

/** The principal who owns a personal area, or undefined for a shared area. */
export function areaOwnerKey(area: string): string | undefined {
  return personalAreaPattern.exec(area)?.[1];
}

function isSharedArea(area: string): area is SharedAreaName {
  return (sharedAreaNames as readonly string[]).includes(area);
}

/**
 * The record policy of an area (amendment 2026-11-21, section 4.1), from the
 * executable policy only. Anything else is unregistered and has none.
 */
export function areaRecordPolicy(
  policy: ExecutablePolicy,
  area: string,
): RecordPolicyMetadata | undefined {
  if (isSharedArea(area)) return policy.containerPolicies[area];
  return areaOwnerKey(area) === undefined
    ? undefined
    : policy.containerPolicies.personal;
}

/**
 * The container key of an area for one provider. The three routed areas keep
 * the canonical router's keys, so existing aliases and write targets are
 * unchanged; read areas are keyed `<provider>.<area>` and are never routed.
 */
export function areaContainerKey(
  policy: ExecutablePolicy,
  provider: (typeof mutableProviders)[number],
  area: string,
): string {
  if (areaRecordPolicy(policy, area) === undefined) {
    throw new TypeError('unregistered_area');
  }
  if ((registeredContainers as readonly string[]).includes(area)) {
    return policy.routing.containers[provider][area as RegisteredContainer];
  }
  return `${provider}.${area}`;
}

/** What the nesting rule needs to know about one configured root. */
export interface NestingRoot {
  readonly area: string;
  readonly legalHold: boolean;
}

/**
 * Whether a root may sit directly inside another (its nearest registered
 * ancestor), by the policy's reviewed nesting table (security review SR-4).
 * A root may sit inside another root of its own area (a personal section only
 * inside the same person's), but never lift a legal hold; personal sections
 * are leaves; anything the table does not list is refused.
 */
export function mayNestDirectlyInside(
  policy: ExecutablePolicy,
  inner: NestingRoot,
  outer: NestingRoot,
): boolean {
  if (areaRecordPolicy(policy, inner.area) === undefined) return false;
  if (areaRecordPolicy(policy, outer.area) === undefined) return false;
  if (outer.legalHold && !inner.legalHold) return false;
  if (inner.area === outer.area) return true;
  if (areaOwnerKey(outer.area) !== undefined) return false;
  const innerKind =
    areaOwnerKey(inner.area) === undefined ? inner.area : 'personal';
  const allowed = policy.areaNesting[
    innerKind as keyof ExecutablePolicy['areaNesting']
  ] as readonly string[];
  return allowed.includes(outer.area);
}

/**
 * A personal section's root reference: `<notion|drive>.personal:<owner>`,
 * plus `/<key>` for an additional root of the same section.
 */
const personalRootRefPattern =
  /^(notion|drive)\.personal:[a-z][a-z0-9_-]{0,63}(?:\/[a-z0-9][a-z0-9-]{0,62})?$/u;

export function isPersonalRootRef(rootRef: string, provider?: string): boolean {
  const match = personalRootRefPattern.exec(rootRef);
  return match !== null && (provider === undefined || match[1] === provider);
}

/**
 * The record location SIM-G may store (security review SR-11 and SR-14). A
 * record's display path ends in its title, so for a personal section only the
 * provider and root reference are kept: no personal title reaches PostgreSQL.
 */
export function storableLocation(
  location: CanonicalLocation,
): CanonicalLocation {
  return isPersonalRootRef(location.containerRef)
    ? { provider: location.provider, containerRef: location.containerRef }
    : location;
}
