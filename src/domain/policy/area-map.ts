import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import type { EnvironmentConfig } from '../../config/environment.js';
import { DomainError } from '../errors.js';
import {
  areaOwnerKey,
  personalAreaPattern,
  sharedAreaNames,
} from './container-policy.js';
import type { ExecutablePolicy } from './policy-loader.js';

/**
 * The committed, non-secret structure of each environment's area map
 * (security review SR-14): which areas have roots, and their keys. Provider
 * IDs stay in the VM configuration; this file is reviewed in the repository
 * and the VM configuration must match it exactly.
 */
const rootSchema = z.strictObject({
  area: z.union([
    z.enum(sharedAreaNames),
    z.string().regex(personalAreaPattern),
  ]),
  key: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,62}$/u)
    .optional(),
});
const environmentSchema = z.strictObject({
  notion: z.array(rootSchema).max(32),
  drive: z.array(rootSchema).max(32),
});
const areaMapSchema = z.strictObject({
  schemaVersion: z.literal(1),
  environments: z.strictObject({
    development: environmentSchema.optional(),
    test: environmentSchema.optional(),
    production: environmentSchema.optional(),
  }),
});

export type AreaMap = z.infer<typeof areaMapSchema>;

function drift(reason: string): never {
  throw new DomainError('policy_drift', false, { kind: 'area_map', reason });
}

export function loadAreaMap(content: string): AreaMap {
  let document: unknown;
  try {
    document = parseYaml(content) as unknown;
  } catch {
    throw new DomainError('invalid_request', false, {
      reason: 'invalid_area_map',
    });
  }
  const parsed = areaMapSchema.safeParse(document);
  if (!parsed.success) {
    throw new DomainError('invalid_request', false, {
      reason: 'invalid_area_map',
    });
  }
  return parsed.data;
}

function signature(
  roots: readonly {
    readonly container?: string;
    readonly area?: string;
    readonly key?: string | undefined;
  }[],
): string {
  return roots
    .map((root) => `${root.area ?? root.container ?? ''}/${root.key ?? ''}`)
    .sort()
    .join('\n');
}

/**
 * Checks the VM configuration against the policy and the committed area map.
 * Every personal area must name a principal the policy lists. When the map
 * has a section for the configuration's environment, the configured roots
 * (area and key per provider) must match it exactly; without one, the result
 * says so and the area report records it.
 */
export function verifyAreaMap(
  policy: ExecutablePolicy,
  areaMap: AreaMap,
  config: EnvironmentConfig,
): { readonly committed: boolean } {
  const { notion, drive } = config.providers;
  const owners: readonly string[] = policy.personalAreaOwners;
  for (const root of [...notion.roots, ...drive.roots]) {
    const owner = areaOwnerKey(root.container);
    if (owner !== undefined && !owners.includes(owner)) {
      drift('area_map_unknown_personal_owner');
    }
  }
  const expected = areaMap.environments[config.environment];
  if (expected === undefined) return { committed: false };
  if (
    signature(expected.notion) !== signature(notion.roots) ||
    signature(expected.drive) !== signature(drive.roots)
  ) {
    drift('area_map_root_mismatch');
  }
  return { committed: true };
}
