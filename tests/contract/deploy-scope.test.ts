import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Development runs what production runs between releases (owner ruling
// 2026-12-10: only the data differs). Every build gives new digests, so a
// merge that changes only prose (docs, Markdown, a promotion record) must not
// rebuild and repoint development, or development drifts away from the
// digests just promoted. These tests run the real scope script against a
// fake `gh` that serves synthetic API answers.

const repository = join(import.meta.dirname, '..', '..');
const script = join(repository, 'scripts', 'deploy', 'deploy-scope.sh');

const deploySha = 'b'.repeat(40);
const deployedSha = 'a'.repeat(40);
const deployedRun = 48200000001;
const deployedRunText = String(deployedRun);

interface Fixture {
  artifacts?: unknown;
  run?: Record<string, unknown>;
  compare?: unknown;
  failCompare?: boolean;
}

let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sim-g-scope-'));
  mkdirSync(join(work, 'bin'));
  mkdirSync(join(work, 'api'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

const artifact = (overrides: Record<string, unknown> = {}) => ({
  id: 91,
  name: 'sim-g-release',
  expired: false,
  created_at: '2026-12-09T22:00:00Z',
  workflow_run: {
    id: deployedRun,
    head_branch: 'main',
    head_sha: deployedSha,
    repository_id: 7,
    head_repository_id: 7,
  },
  ...overrides,
});

function serve(fixture: Fixture): void {
  const api = join(work, 'api');
  writeFileSync(
    join(api, 'artifacts.json'),
    JSON.stringify(
      fixture.artifacts ?? { total_count: 1, artifacts: [artifact()] },
    ),
  );
  writeFileSync(
    join(api, 'run.json'),
    JSON.stringify({
      id: deployedRun,
      name: 'Deploy',
      path: '.github/workflows/deploy.yml.example',
      head_branch: 'main',
      head_sha: deployedSha,
      status: 'completed',
      conclusion: 'success',
      ...fixture.run,
    }),
  );
  writeFileSync(
    join(api, 'compare.json'),
    JSON.stringify(
      fixture.compare ?? {
        status: 'ahead',
        files: [{ filename: 'docs/runbooks/x.md' }, { filename: 'STATUS.md' }],
      },
    ),
  );
  const compareCase = fixture.failCompare
    ? ''
    : `  "repos/example-owner/sim-g/compare/${deployedSha}...${deploySha}?per_page=100") cat "${api}/compare.json" ;;\n`;
  const gh = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"${api}/calls.log"
[[ "$1" == api ]] || { echo "unexpected gh $1" >&2; exit 9; }
shift
path=""
while (($#)); do
  case "$1" in
    -*) echo "unexpected flag $1" >&2; exit 9 ;;
    *) path="$1"; shift ;;
  esac
done
case "\${path}" in
  "repos/example-owner/sim-g/actions/artifacts?name=sim-g-release&per_page=30") cat "${api}/artifacts.json" ;;
  repos/example-owner/sim-g/actions/runs/*) cat "${api}/run.json" ;;
${compareCase}  *) echo "HTTP 404: \${path}" >&2; exit 1 ;;
esac
`;
  writeFileSync(join(work, 'bin', 'gh'), gh);
  chmodSync(join(work, 'bin', 'gh'), 0o755);
}

function scope(event = 'workflow_run', sha = deploySha) {
  const result = spawnSync('bash', [script], {
    encoding: 'utf8',
    env: {
      PATH: `${join(work, 'bin')}:/usr/bin:/bin`,
      HOME: work,
      GITHUB_REPOSITORY: 'example-owner/sim-g',
      GITHUB_EVENT_NAME: event,
      DEPLOY_SHA: sha,
    },
  });
  return { ...result, decision: result.stdout.trim() };
}

const files = (...names: string[]) => ({
  status: 'ahead',
  files: names.map((filename) => ({ filename })),
});

describe('the development deploy scope', () => {
  it('skips a merge that changes only prose since the last deploy', () => {
    serve({});
    const result = scope();
    expect(result.status, result.stderr).toBe(0);
    expect(result.decision).toBe('deploy=false');
    expect(result.stderr).toContain(deployedSha);
  });

  it('skips a promotion record, alone or with its readiness evidence', () => {
    serve({
      compare: files(
        'deploy/promotion/production.json',
        'docs/evidence/2026-12-10-x-production-readiness.md',
      ),
    });
    expect(scope().decision).toBe('deploy=false');
  });

  it('skips a commit that is already deployed', () => {
    serve({ compare: { status: 'identical', files: [] } });
    expect(scope().decision).toBe('deploy=false');
  });

  it('deploys when anything outside prose changed', () => {
    for (const changed of [
      'src/app.ts',
      'deploy/vm/edge/nginx.conf',
      'deploy/promotion/other.json',
      'scripts/notes.md.sh',
      '.github/workflows/deploy.yml.example',
      'config/README.txt',
    ]) {
      serve({ compare: files('docs/a.md', changed) });
      expect(scope().decision, changed).toBe('deploy=true');
    }
  });

  it('treats Markdown as prose only at the top level, like CI', () => {
    serve({ compare: files('README.md', 'CHANGELOG.md') });
    expect(scope().decision).toBe('deploy=false');
    serve({ compare: files('src/notes.md') });
    expect(scope().decision).toBe('deploy=true');
  });

  it('always deploys a run started by hand', () => {
    serve({});
    expect(scope('workflow_dispatch').decision).toBe('deploy=true');
  });

  it('deploys whenever the last deploy cannot be trusted or compared', () => {
    const cases: Fixture[] = [
      { artifacts: { total_count: 0, artifacts: [] } },
      { artifacts: { artifacts: [artifact({ expired: true })] } },
      {
        artifacts: {
          artifacts: [
            artifact({
              workflow_run: {
                id: deployedRun,
                head_branch: 'main',
                head_sha: deployedSha,
                repository_id: 7,
                head_repository_id: 8,
              },
            }),
          ],
        },
      },
      { run: { path: '.github/workflows/ci.yml' } },
      { run: { conclusion: 'failure' } },
      { run: { head_sha: 'c'.repeat(40) } },
      { compare: { status: 'diverged', files: [] } },
      { compare: { status: 'behind', files: [] } },
      {
        compare: files(
          ...Array.from({ length: 300 }, (_, i) => `docs/f${String(i)}.md`),
        ),
      },
      { compare: { status: 'ahead', files: [] } },
      { failCompare: true },
    ];
    for (const fixture of cases) {
      serve(fixture);
      const result = scope();
      expect(result.status, JSON.stringify(fixture)).toBe(0);
      expect(result.decision, JSON.stringify(fixture)).toBe('deploy=true');
    }
  });

  it('uses the newest live release artifact', () => {
    serve({
      artifacts: {
        artifacts: [
          artifact({
            id: 1,
            created_at: '2026-12-01T00:00:00Z',
            workflow_run: {
              id: deployedRun,
              head_branch: 'main',
              head_sha: 'd'.repeat(40),
              repository_id: 7,
              head_repository_id: 7,
            },
          }),
          artifact({ id: 2, created_at: '2026-12-09T23:00:00Z' }),
        ],
      },
    });
    const result = scope();
    expect(result.decision).toBe('deploy=false');
    expect(result.stderr).toContain(deployedSha);
  });

  it('refuses malformed input rather than guessing', () => {
    serve({});
    expect(scope('workflow_run', 'not-a-sha').status).not.toBe(0);
  });
});

describe('the deploy scope matches CI and stays in the Deploy workflow', () => {
  const ci = readFileSync(
    join(repository, '.github', 'workflows', 'ci.yml'),
    'utf8',
  );
  const deploy = readFileSync(
    join(repository, '.github', 'workflows', 'deploy.yml.example'),
    'utf8',
  );
  const text = readFileSync(script, 'utf8');

  it('names the same prose paths that let a pull request skip CI', () => {
    const triggers = ci.slice(
      ci.indexOf('\non:\n'),
      ci.indexOf('\npermissions:'),
    );
    const ignored = [...triggers.matchAll(/^ {6}- '([^']+)'$/gmu)].map(
      (match) => match[1],
    );
    const listed = [...text.matchAll(/^ {2}'([^']+)'$/gmu)].map(
      (match) => match[1],
    );
    expect(listed).toEqual(ignored);
  });

  it('runs only for the commit main points to, and gates every later step', () => {
    const step = deploy.indexOf('bash scripts/deploy/deploy-scope.sh');
    expect(step).toBeGreaterThan(
      deploy.indexOf('if [[ "${tip}" != "${DEPLOY_SHA}" ]]; then'),
    );
    expect(step).toBeLessThan(deploy.indexOf('google-github-actions/auth@'));
    expect(deploy).toContain(
      'bash scripts/deploy/deploy-scope.sh >>"${GITHUB_OUTPUT}"',
    );
    // Signing in and starting development also run for a wake (2026-12-13);
    // the full-checks guard (2026-12-17), building and publishing run only
    // when the scope says deploy.
    expect(
      deploy.match(/if: steps\.current\.outputs\.deploy == 'true'$/gmu),
    ).toHaveLength(3);
    expect(
      deploy.match(
        /if: steps\.current\.outputs\.deploy == 'true' \|\| inputs\.wake$/gmu,
      ),
    ).toHaveLength(2);
    // GitHub reads alone: the scope needs no cloud credential.
    expect(text).not.toMatch(/gcloud|SIM_G_ACCESS_TOKEN|docker/u);
  });
});

// The release parity check: development's last deployed digests against the
// promotion record on main, through GitHub alone.
describe('the release parity check', () => {
  const parity = join(
    repository,
    'scripts',
    'deploy',
    'check-release-parity.sh',
  );
  const digest = (c: string): string => `sha256:${c.repeat(64)}`;
  const images = {
    'family-brain-gateway': digest('1'),
    'sim-g-postgres': digest('2'),
    'nginx-unprivileged': digest('3'),
    certbot: digest('4'),
  };
  const prodSha = 'e'.repeat(40);

  function serveParity(opts: {
    devImages?: Record<string, string>;
    record?: Record<string, unknown>;
    compareStatus?: string;
    artifacts?: unknown;
  }): void {
    const api = join(work, 'api');
    writeFileSync(
      join(api, 'artifacts.json'),
      JSON.stringify(opts.artifacts ?? { artifacts: [artifact({ id: 91 })] }),
    );
    writeFileSync(
      join(api, 'run.json'),
      JSON.stringify({
        id: deployedRun,
        name: 'Deploy',
        path: '.github/workflows/deploy.yml.example',
        head_branch: 'main',
        head_sha: deployedSha,
        status: 'completed',
        conclusion: 'success',
      }),
    );
    writeFileSync(
      join(api, 'release.json'),
      JSON.stringify({
        sourceCommit: deployedSha,
        ciRunId: 48200000000,
        deployRunId: deployedRun,
        images: opts.devImages ?? images,
      }),
    );
    const zip = spawnSync(
      'python3',
      [
        '-I',
        '-c',
        'import sys, zipfile\nwith zipfile.ZipFile(sys.argv[1], "w") as z: z.write(sys.argv[2], "sim-g-release.json")',
        join(api, 'release.zip'),
        join(api, 'release.json'),
      ],
      { encoding: 'utf8' },
    );
    expect(zip.status, zip.stderr).toBe(0);
    writeFileSync(
      join(api, 'record.json'),
      JSON.stringify(
        opts.record ?? {
          sourceCommit: deployedSha,
          ciRunId: 48200000000,
          images,
          manualReadiness: 'docs/evidence/2026-12-10-production-readiness.md',
        },
      ),
    );
    writeFileSync(
      join(api, 'compare.json'),
      JSON.stringify({ status: opts.compareStatus ?? 'ahead' }),
    );
    const gh = `#!/usr/bin/env bash
set -euo pipefail
[[ "$1" == api ]] || { echo "unexpected gh $1" >&2; exit 9; }
shift
path=""
while (($#)); do
  case "$1" in
    -H) shift 2 ;;
    -*) echo "unexpected flag $1" >&2; exit 9 ;;
    *) path="$1"; shift ;;
  esac
done
case "\${path}" in
  "repos/example-owner/sim-g/actions/artifacts?name=sim-g-release&per_page=30") cat "${api}/artifacts.json" ;;
  repos/example-owner/sim-g/actions/runs/${deployedRunText}) cat "${api}/run.json" ;;
  repos/example-owner/sim-g/actions/artifacts/91/zip) cat "${api}/release.zip" ;;
  "repos/example-owner/sim-g/contents/deploy/promotion/production.json?ref=main") cat "${api}/record.json" ;;
  repos/example-owner/sim-g/compare/*) cat "${api}/compare.json" ;;
  *) echo "HTTP 404: \${path}" >&2; exit 1 ;;
esac
`;
    writeFileSync(join(work, 'bin', 'gh'), gh);
    chmodSync(join(work, 'bin', 'gh'), 0o755);
  }

  const check = () =>
    spawnSync('bash', [parity], {
      encoding: 'utf8',
      env: {
        PATH: `${join(work, 'bin')}:/usr/bin:/bin`,
        HOME: work,
        GITHUB_REPOSITORY: 'example-owner/sim-g',
      },
    });

  it('reports in sync when development runs the promoted digests', () => {
    serveParity({});
    const result = check();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('in sync');
    expect(result.stdout).not.toContain('DIFFERS');
  });

  it('names each differing image and says development is ahead during a release', () => {
    serveParity({
      devImages: { ...images, 'family-brain-gateway': digest('9') },
      record: {
        sourceCommit: prodSha,
        ciRunId: 1,
        images,
        manualReadiness: 'docs/evidence/x.md',
      },
    });
    const result = check();
    expect(result.status).toBe(2);
    expect(result.stdout).toContain(
      `family-brain-gateway: DIFFERS development ${digest('9')} production ${digest('1')}`,
    );
    expect(result.stdout).toContain('sim-g-postgres: same');
    expect(result.stdout).toContain('development is ahead');
  });

  it('calls a rebuild of the same commit out of step', () => {
    serveParity({
      devImages: { ...images, certbot: digest('8') },
      compareStatus: 'identical',
    });
    const result = check();
    expect(result.status).toBe(2);
    expect(result.stdout).toContain('out of step: same commit');
  });

  it('fails rather than guesses without a live release artifact', () => {
    serveParity({ artifacts: { artifacts: [artifact({ expired: true })] } });
    expect(check().status).toBe(1);
  });

  it('reads GitHub alone, never a cloud credential', () => {
    const text = readFileSync(parity, 'utf8');
    expect(text).not.toMatch(/gcloud|SIM_G_ACCESS_TOKEN|docker /u);
  });
});
