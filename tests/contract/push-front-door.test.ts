import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { code } from './shell.js';

// The development front door (owner decision 2026-12-13) is built by
// development's deploy, outside the release, and only when its inputs
// changed. These tests run the real script against a fake `docker` that
// records each call and plays a registry holding the tags listed in a file.

const repository = join(import.meta.dirname, '..', '..');
const script = join(repository, 'scripts', 'deploy', 'push-front-door.sh');
const registry = 'us-central1-docker.pkg.dev/synthetic-gateway-dev/sim-g';
const digest = `sha256:${'a'.repeat(64)}`;

let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sim-g-front-door-'));
  mkdirSync(join(work, 'bin'));
  writeFileSync(join(work, 'registry'), '');
  const docker = join(work, 'bin', 'docker');
  writeFileSync(
    docker,
    `#!/usr/bin/env bash
fake="${work}"
printf '%s\\n' "$*" >>"\${fake}/calls.log"
case "$1 $2" in
  "manifest inspect") grep -qxF "$3" "\${fake}/registry" ;;
  "image inspect") printf '%s@${digest}\\n' "\${@: -1}" | sed 's/:front-door-[0-9a-f]*@/@/' ;;
  *) exit 0 ;;
esac
`,
  );
  chmodSync(docker, 0o755);
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function push(environment: Record<string, string> = {}) {
  return spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${join(work, 'bin')}:${process.env['PATH'] ?? ''}`,
      SIM_G_REGISTRY: registry,
      ...environment,
    },
  });
}

function calls(): string[] {
  const log = join(work, 'calls.log');
  return existsSync(log)
    ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean)
    : [];
}

/** The tag the script derives from the inputs, recomputed independently. */
function expectedTag(): string {
  const inputs = [
    'Dockerfile',
    'tsconfig.json',
    'tsconfig.build.json',
    'src/front-door/front-door.ts',
    'src/front-door/main.ts',
  ];
  const listing = inputs
    .map(
      (input) =>
        `${createHash('sha256')
          .update(readFileSync(join(repository, input)))
          .digest('hex')}  ${input}\n`,
    )
    .join('');
  return `front-door-${createHash('sha256').update(listing).digest('hex').slice(0, 12)}`;
}

describe('the development front door image', () => {
  it('builds its own target and pushes it when the registry lacks its tag', () => {
    const result = push();

    expect(result.status, result.stderr).toBe(0);
    const remote = `${registry}/sim-g-front-door:${expectedTag()}`;
    expect(calls()).toEqual([
      `manifest inspect ${remote}`,
      'build --quiet --platform linux/amd64 --target front-door --tag sim-g-deploy-front-door .',
      `tag sim-g-deploy-front-door ${remote}`,
      `push --quiet ${remote}`,
      `image inspect --format {{range .RepoDigests}}{{println .}}{{end}} ${remote}`,
    ]);
    expect(result.stdout).toBe(
      `Front door (development only, built and pushed):\n\`\`\`\nfront_door_image = "${registry}/sim-g-front-door@${digest}"\n\`\`\`\n`,
    );
  });

  it('reuses the image when its inputs have not changed', () => {
    writeFileSync(
      join(work, 'registry'),
      `${registry}/sim-g-front-door:${expectedTag()}\n`,
    );

    const result = push();

    expect(result.status, result.stderr).toBe(0);
    expect(calls().some((call) => call.startsWith('build'))).toBe(false);
    expect(calls().some((call) => call.startsWith('push'))).toBe(false);
    expect(result.stdout).toContain('unchanged; reused');
    expect(result.stdout).toContain(
      `front_door_image = "${registry}/sim-g-front-door@${digest}"`,
    );
  });

  it('refuses another registry and touches nothing', () => {
    for (const bad of [
      '',
      'us-central1-docker.pkg.dev/synthetic-gateway-dev/other',
      'docker.io/synthetic/sim-g',
    ]) {
      const result = push({ SIM_G_REGISTRY: bad });
      expect(result.status, bad).toBe(1);
      expect(result.stderr).toContain('SIM_G_REGISTRY must be');
    }
    expect(calls()).toEqual([]);
  });

  it('stays out of the release: the deploy tolerates its failure after the pointers', () => {
    const images = readFileSync(
      join(repository, 'scripts', 'deploy', 'push-images.sh'),
      'utf8',
    );
    const own = code(readFileSync(script, 'utf8'));
    expect(own).not.toMatch(/storage\.googleapis|release|gateway\.digest/u);
    expect(own).not.toMatch(/SIM_G_ACCESS_TOKEN|curl/u);
    const hook = images.indexOf('bash scripts/deploy/push-front-door.sh');
    expect(hook).toBeGreaterThan(
      images.indexOf('family-brain-gateway%2Frelease'),
    );
    expect(hook).toBeGreaterThan(images.indexOf('json.dump(release'));
    expect(images).toContain(
      'if ! bash scripts/deploy/push-front-door.sh; then',
    );
  });

  it('keeps the gateway the default build: the front door is an earlier stage', () => {
    const dockerfile = readFileSync(join(repository, 'Dockerfile'), 'utf8');
    const stages = [
      ...dockerfile.matchAll(/^FROM\s+\S+\s+AS\s+(\S+)\s*$/gmu),
    ].map((match) => match[1]);
    expect(stages.at(-1)).toBe('runtime');
    expect(stages).toContain('front-door');
    const stage = dockerfile.slice(
      dockerfile.indexOf('AS front-door'),
      dockerfile.indexOf('AS runtime'),
    );
    expect(stage).toMatch(/^USER\s+1000:1000$/mu);
    expect(stage).toMatch(/^CMD\s+\["node",\s*"main\.js"\]$/mu);
    // Only the two compiled files: no dependencies, policy or migrations.
    expect(
      [...stage.matchAll(/^COPY\s.*$/gmu)].map((match) => match[0]),
    ).toEqual([
      'COPY --from=build /app/dist/front-door/front-door.js /app/dist/front-door/main.js ./',
    ]);
  });

  it('imports only Node built-ins, so it runs on any host with Node', () => {
    for (const file of ['front-door.ts', 'main.ts']) {
      const source = readFileSync(
        join(repository, 'src', 'front-door', file),
        'utf8',
      );
      for (const match of source.matchAll(/from\s+'([^']+)'/gu)) {
        expect(match[1], file).toMatch(/^(node:[a-z/_]+|\.\/front-door\.js)$/u);
      }
    }
  });
});
