import { spawnSync } from 'node:child_process';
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

// Development runs on demand (owner decision 2026-12-13): it powers itself
// off when idle, and Deploy starts it on each building merge or when woken
// by hand. These tests run the real start script against a fake `curl` that
// plays the Compute API: each status read returns the next listed status
// (the last one repeats).

const repository = join(import.meta.dirname, '..', '..');
const script = join(repository, 'scripts', 'deploy', 'start-development.sh');
const instance =
  'projects/synthetic-gateway-dev/zones/us-central1-a/instances/family-brain-gateway';
const token = 'synthetic-access-token';

let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sim-g-start-'));
  mkdirSync(join(work, 'bin'));
  const curl = join(work, 'bin', 'curl');
  writeFileSync(
    curl,
    `#!/usr/bin/env bash
fake="${work}"
cat >>"\${fake}/config.log"
printf '%s\\n' "$*" >>"\${fake}/argv.log"
method=GET out="" url=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --request) method="$2"; shift ;;
    --output) out="$2"; shift ;;
    --write-out | --max-time | --retry | --retry-delay | --config) shift ;;
    *) url="$1" ;;
  esac
  shift
done
printf '%s %s\\n' "\${method}" "\${url}" >>"\${fake}/calls.log"
if [[ "\${method}" == POST ]]; then
  printf '{"kind":"compute#operation"}' >"\${out}"
  printf '%s' "\${FAKE_START_HTTP:-200}"
  exit 0
fi
if [[ -n "\${FAKE_READ_HTTP:-}" ]]; then printf '{}' >"\${out}"; printf '%s' "\${FAKE_READ_HTTP}"; exit 0; fi
mapfile -t statuses <"\${fake}/statuses"
printf '{"name":"family-brain-gateway","status":"%s"}' "\${statuses[0]}" >"\${out}"
if [[ \${#statuses[@]} -gt 1 ]]; then printf '%s\\n' "\${statuses[@]:1}" >"\${fake}/statuses"; fi
printf 200
`,
  );
  chmodSync(curl, 0o755);
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function start(
  statuses: string[],
  environment: Record<string, string | undefined> = {},
) {
  writeFileSync(join(work, 'statuses'), `${statuses.join('\n')}\n`);
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${join(work, 'bin')}:${process.env['PATH'] ?? ''}`,
      SIM_G_ACCESS_TOKEN: token,
      SIM_G_DEVELOPMENT_INSTANCE: instance,
      SIM_G_START_POLL_SECONDS: '0',
      SIM_G_WAKE: 'true',
      ...environment,
    },
  });
  const log = (name: string) =>
    existsSync(join(work, name)) ? readFileSync(join(work, name), 'utf8') : '';
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    calls: log('calls.log').trim().split('\n').filter(Boolean),
    argv: log('argv.log'),
    config: log('config.log'),
  };
}

const read = `GET https://compute.googleapis.com/compute/v1/${instance}`;
const startCall = `POST https://compute.googleapis.com/compute/v1/${instance}/start`;

describe('starting development on demand', () => {
  it('starts a stopped VM and waits until it runs', () => {
    const run = start(['TERMINATED', 'TERMINATED', 'STAGING', 'RUNNING']);
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([read, startCall, read, read, read]);
    expect(run.stdout).toMatch(
      /^Started development \(`family-brain-gateway`\) at \d\d:\d\d UTC; SIM-G answers in about 3 minutes\.$/mu,
    );
  });

  it('leaves a running VM alone', () => {
    const run = start(['RUNNING']);
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([read]);
    expect(run.stdout).toContain('is already running');
  });

  it('leaves a VM that is already starting alone', () => {
    const run = start(['STAGING']);
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([read]);
    expect(run.stdout).toContain('is already starting');
  });

  it('lets an idle stop finish, then starts it', () => {
    const run = start(['STOPPING', 'STOPPING', 'TERMINATED', 'RUNNING']);
    expect(run.status).toBe(0);
    expect(run.calls).toEqual([read, read, read, startCall, read]);
  });

  it('sends the token only in the configuration on stdin', () => {
    const run = start(['RUNNING']);
    expect(run.config).toContain(`header = "Authorization: Bearer ${token}"`);
    expect(run.argv).not.toContain(token);
    expect(run.argv).toContain('--config -');
  });

  it('fails a wake when the start is refused', () => {
    const run = start(['TERMINATED'], { FAKE_START_HTTP: '403' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('starting returned HTTP 403');
  });

  it('fails when the status cannot be read', () => {
    const run = start(['RUNNING'], { FAKE_READ_HTTP: '403' });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('reading the status returned HTTP 403');
    expect(run.calls).toEqual([read]);
  });

  it('fails when the VM never reaches RUNNING', () => {
    const run = start(['TERMINATED', 'STAGING'], {
      SIM_G_START_WAIT_SECONDS: '0',
    });
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('did not reach RUNNING (it is STAGING)');
  });

  it('refuses a suspended VM instead of guessing', () => {
    const run = start(['SUSPENDED']);
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain('development is SUSPENDED');
    expect(run.calls).toEqual([read]);
  });

  it('only warns after a merge when the status cannot be read', () => {
    const deploy = start(['RUNNING'], {
      SIM_G_WAKE: 'false',
      FAKE_READ_HTTP: '403',
    });
    expect(deploy.status).toBe(0);
    expect(deploy.stdout.trim()).toBe(
      'Development was not started: reading the status returned HTTP 403.',
    );
  });

  it('only warns after a merge, so the build still deploys', () => {
    const deploy = start(['TERMINATED'], {
      SIM_G_WAKE: 'false',
      FAKE_START_HTTP: '403',
    });
    expect(deploy.status).toBe(0);
    expect(deploy.stdout).toContain(
      'Development was not started: starting returned HTTP 403.',
    );
    expect(deploy.stderr).toContain('::warning::');
  });

  it('skips with a warning before the variable is set, but a wake fails', () => {
    const deploy = start(['TERMINATED'], {
      SIM_G_DEVELOPMENT_INSTANCE: '',
      SIM_G_WAKE: 'false',
    });
    expect(deploy.status).toBe(0);
    expect(deploy.stdout).toContain('SIM_G_DEVELOPMENT_INSTANCE is not set');
    expect(deploy.calls).toEqual([]);
    const wake = start(['TERMINATED'], { SIM_G_DEVELOPMENT_INSTANCE: '' });
    expect(wake.status).not.toBe(0);
    expect(wake.calls).toEqual([]);
  });

  it('refuses a malformed instance path', () => {
    for (const bad of [
      'family-brain-gateway',
      'projects/synthetic-gateway-dev/zones/us-central1-a/instances/x/start',
      `${instance}?alt=json`,
    ]) {
      const run = start(['TERMINATED'], { SIM_G_DEVELOPMENT_INSTANCE: bad });
      expect(run.status, bad).not.toBe(0);
      expect(run.calls, bad).toEqual([]);
    }
  });
});
