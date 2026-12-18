import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Owner ruling 2026-12-13: a merge whose dev QA passes is approved for that
// weekend's window, so Promote refuses a release whose readiness record has
// no dev QA pass on the exact gateway digest. Only when: now (the emergency
// path) may waive it.

const repository = join(import.meta.dirname, '..', '..');
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const gateway = digest('a');
const readinessPath = 'docs/evidence/2026-12-18-production-readiness.md';

let work: string;

const git = (...args: string[]) => {
  const result = spawnSync('git', args, { cwd: work, encoding: 'utf8' });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout;
};

function setUp(readiness: string) {
  mkdirSync(join(work, 'scripts', 'deploy'), { recursive: true });
  mkdirSync(join(work, 'deploy', 'promotion'), { recursive: true });
  mkdirSync(join(work, 'docs', 'evidence'), { recursive: true });
  copyFileSync(
    join(repository, 'scripts', 'deploy', 'check-promotion-evidence.sh'),
    join(work, 'scripts', 'deploy', 'check-promotion-evidence.sh'),
  );
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'Test');
  writeFileSync(join(work, 'README'), 'fixture\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
  const source = git('rev-parse', 'HEAD').trim();
  writeFileSync(
    join(work, 'deploy', 'promotion', 'production.json'),
    JSON.stringify({
      sourceCommit: source,
      ciRunId: 42,
      images: {
        'family-brain-gateway': gateway,
        'sim-g-postgres': digest('b'),
        'nginx-unprivileged': digest('c'),
        certbot: digest('d'),
      },
      manualReadiness: readinessPath,
    }),
  );
  writeFileSync(join(work, readinessPath), readiness);
  git('add', '-A');
  git('commit', '-q', '-m', 'record');

  const bin = join(work, 'bin');
  mkdirSync(bin);
  writeFileSync(
    join(bin, 'gh'),
    `#!/bin/sh\necho '${JSON.stringify({
      conclusion: 'success',
      headSha: source,
      headBranch: 'main',
      event: 'push',
      workflowName: 'CI',
    })}'\n`,
  );
  chmodSync(join(bin, 'gh'), 0o755);
}

function gate(when: string) {
  return spawnSync(
    'bash',
    [join(work, 'scripts', 'deploy', 'check-promotion-evidence.sh')],
    {
      cwd: work,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(work, 'bin')}:${process.env['PATH'] ?? ''}`,
        GITHUB_REPOSITORY: 'example/sim-g',
        RUNNER_TEMP: work,
        SIM_G_WHEN: when,
      },
    },
  );
}

const header = `# Readiness\n\nGateway digest: \`${gateway}\`\n\n`;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sim-g-dev-qa-gate-'));
});
afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

describe('the dev QA guard on Promote', () => {
  it.each(['window', 'now'])(
    'accepts %s with a dev QA pass on the gateway digest',
    (when) => {
      setUp(`${header}Dev QA: passed 2026-12-18 by Tester on ${gateway}\n`);
      const result = gate(when);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`family-brain-gateway=${gateway}`);
    },
  );

  it.each(['window', 'now'])('refuses %s with no dev QA line', (when) => {
    setUp(header);
    const result = gate(when);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('no dev QA pass');
  });

  it('refuses a dev QA pass on another gateway digest', () => {
    setUp(`${header}Dev QA: passed 2026-12-18 by Tester on ${digest('e')}\n`);
    expect(gate('window').status).not.toBe(0);
  });

  it('refuses a dev QA line that is not a pass', () => {
    setUp(`${header}Dev QA: failed 2026-12-18 by Tester on ${gateway}\n`);
    expect(gate('window').status).not.toBe(0);
  });

  it('lets only when: now waive dev QA', () => {
    setUp(`${header}Dev QA: waived (outage fix, owner OK 2026-12-18)\n`);
    const now = gate('now');
    expect(now.status, now.stderr).toBe(0);
    expect(now.stderr).toContain('dev QA waived');
    expect(gate('window').status).not.toBe(0);
  });

  it('needs no dev QA to hold a release', () => {
    setUp(header);
    const result = gate('hold');
    expect(result.status, result.stderr).toBe(0);
  });
});
