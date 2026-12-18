import { readFile } from 'node:fs/promises';

import { loadAreaMap, verifyAreaMap } from '../src/domain/policy/area-map.js';
import { verifyPolicyBundle } from '../src/domain/policy/governance-validator.js';
import { loadEnvironmentConfig } from '../src/runtime/configuration.js';

const policyDirectory = new URL('../config/policy/', import.meta.url);

async function readPolicyFile(name: string): Promise<string> {
  return readFile(new URL(name, policyDirectory), 'utf8');
}

async function main(): Promise<void> {
  const [
    policyContent,
    governanceLockContent,
    projectRegistryContent,
    projectRegistryLockContent,
  ] = await Promise.all([
    readPolicyFile('family-brain-v1.yaml'),
    readPolicyFile('governance-lock.json'),
    readPolicyFile('project-registry.yaml'),
    readPolicyFile('project-registry-lock.json'),
  ]);

  const bundle = verifyPolicyBundle({
    policyContent,
    governanceLockContent,
    projectRegistryContent,
    projectRegistryLockContent,
  });

  // Security review SR-14: `--config <file>` checks a VM configuration file
  // against the committed area map and the policy's personal-area owners.
  const configIndex = process.argv.indexOf('--config');
  let areaMapNote = '';
  if (configIndex !== -1) {
    const configPath = process.argv[configIndex + 1];
    if (configPath === undefined) throw new TypeError('config_path_required');
    const config = await loadEnvironmentConfig(configPath);
    const result = verifyAreaMap(
      bundle.policy,
      loadAreaMap(await readPolicyFile('area-map.yaml')),
      config,
    );
    areaMapNote = result.committed
      ? `; area map matches ${config.environment}`
      : `; no committed area map for ${config.environment}`;
  } else {
    loadAreaMap(await readPolicyFile('area-map.yaml'));
  }

  process.stdout.write(
    `Policy verification passed (${bundle.policy.version}; ${bundle.projectRegistry.version}${areaMapNote}).\n`,
  );
}

await main();
