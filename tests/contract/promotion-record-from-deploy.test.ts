import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// The promotion record is built from what the Deploy run published through
// GitHub (a workflow artifact), so writing it needs only GitHub read access:
// no Google sign-in and no new cloud credential. These tests run the real
// script against a fake `gh` that serves synthetic API answers.

const repository = join(import.meta.dirname, '..', '..');
const script = join(
  repository,
  'scripts',
  'deploy',
  'write-promotion-record.sh',
);

const source = 'a'.repeat(40);
const deployRun = '48100000001';
const ciRun = '48100000000';
const digest = (c: string): string => `sha256:${c.repeat(64)}`;
const images = {
  'family-brain-gateway': digest('1'),
  'sim-g-postgres': digest('2'),
  'nginx-unprivileged': digest('3'),
  certbot: digest('4'),
};

// What production runs now: the record on main.
const oldSource = 'e'.repeat(40);
const production = {
  sourceCommit: oldSource,
  ciRunId: 47000000000,
  images: {
    'family-brain-gateway': digest('5'),
    'sim-g-postgres': digest('6'),
    'nginx-unprivileged': digest('7'),
    certbot: digest('8'),
  },
  manualReadiness: 'docs/evidence/2026-12-06-production-readiness.md',
};

interface Fixture {
  current?: Record<string, unknown>;
  compare?: Record<string, unknown>;
  run?: Record<string, unknown>;
  artifacts?: Record<string, unknown>;
  release?: Record<string, unknown>;
  ci?: Record<string, unknown>;
}

let work: string;

beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), 'sim-g-record-'));
  // A copy of the script in a scratch checkout, so the real record is untouched.
  mkdirSync(join(work, 'checkout', 'scripts', 'deploy'), { recursive: true });
  mkdirSync(join(work, 'checkout', 'deploy', 'promotion'), { recursive: true });
  cpSync(
    script,
    join(work, 'checkout', 'scripts', 'deploy', 'write-promotion-record.sh'),
  );
  mkdirSync(join(work, 'bin'));
  mkdirSync(join(work, 'api'));
});

afterEach(() => {
  rmSync(work, { recursive: true, force: true });
});

function serve(fixture: Fixture): void {
  const run = {
    id: Number(deployRun),
    name: 'Deploy',
    path: '.github/workflows/deploy.yml.example',
    head_branch: 'main',
    head_sha: source,
    status: 'completed',
    conclusion: 'success',
    ...fixture.run,
  };
  const artifacts = fixture.artifacts ?? {
    total_count: 1,
    artifacts: [{ id: 77, name: 'sim-g-release', expired: false }],
  };
  const release = fixture.release ?? {
    sourceCommit: source,
    ciRunId: Number(ciRun),
    deployRunId: Number(deployRun),
    images,
  };
  const ci = {
    id: Number(ciRun),
    name: 'CI',
    path: '.github/workflows/ci.yml',
    head_branch: 'main',
    head_sha: source,
    event: 'push',
    status: 'completed',
    conclusion: 'success',
    ...fixture.ci,
  };
  const api = join(work, 'api');
  writeFileSync(
    join(api, 'current.json'),
    JSON.stringify(fixture.current ?? production),
  );
  writeFileSync(
    join(api, 'compare.json'),
    JSON.stringify(
      fixture.compare ?? {
        status: 'ahead',
        files: [{ filename: 'src/app.ts' }, { filename: 'STATUS.md' }],
      },
    ),
  );
  writeFileSync(join(api, 'run.json'), JSON.stringify(run));
  writeFileSync(join(api, 'artifacts.json'), JSON.stringify(artifacts));
  writeFileSync(join(api, 'ci.json'), JSON.stringify(ci));
  writeFileSync(join(api, 'release.json'), JSON.stringify(release));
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
  // Only `gh api <path>` is served; anything else (gcloud, porcelain) fails.
  const gh = `#!/usr/bin/env bash
set -euo pipefail
echo "$*" >>"${api}/calls.log"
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
  "repos/example-owner/sim-g/contents/deploy/promotion/production.json?ref=main") cat "${api}/current.json" ;;
  "repos/example-owner/sim-g/compare/${oldSource}...${source}?per_page=100") cat "${api}/compare.json" ;;
  repos/example-owner/sim-g/actions/runs/${deployRun}) cat "${api}/run.json" ;;
  repos/example-owner/sim-g/actions/runs/${deployRun}/artifacts) cat "${api}/artifacts.json" ;;
  repos/example-owner/sim-g/actions/artifacts/77/zip) cat "${api}/release.zip" ;;
  repos/example-owner/sim-g/actions/runs/${ciRun}) cat "${api}/ci.json" ;;
  *) echo "HTTP 404: \${path}" >&2; exit 1 ;;
esac
`;
  writeFileSync(join(work, 'bin', 'gh'), gh);
  chmodSync(join(work, 'bin', 'gh'), 0o755);
}

function write(
  readiness = 'docs/evidence/2026-12-08-production-readiness.md',
  flags: string[] = [],
) {
  return spawnSync(
    'bash',
    [
      join(work, 'checkout', 'scripts', 'deploy', 'write-promotion-record.sh'),
      ...flags,
      deployRun,
      readiness,
    ],
    {
      encoding: 'utf8',
      env: {
        PATH: `${join(work, 'bin')}:/usr/bin:/bin`,
        HOME: work,
        GITHUB_REPOSITORY: 'example-owner/sim-g',
      },
    },
  );
}

const record = (): unknown =>
  JSON.parse(
    readFileSync(
      join(work, 'checkout', 'deploy', 'promotion', 'production.json'),
      'utf8',
    ),
  );

describe('writing the promotion record from a Deploy run', () => {
  it('writes the record from the run artifact using only gh api', () => {
    serve({});
    const result = write();
    expect(result.status, result.stderr).toBe(0);
    expect(record()).toEqual({
      sourceCommit: source,
      ciRunId: Number(ciRun),
      images,
      manualReadiness: 'docs/evidence/2026-12-08-production-readiness.md',
    });
    // It names the gateway digest for the readiness record.
    expect(result.stdout).toContain(images['family-brain-gateway']);
    const calls = readFileSync(join(work, 'api', 'calls.log'), 'utf8');
    expect(
      calls
        .split('\n')
        .filter(Boolean)
        .every((c) => c.startsWith('api ')),
    ).toBe(true);
  });

  it('keeps the record format the Promote gate checks', () => {
    serve({});
    expect(write().status).toBe(0);
    const gate = readFileSync(
      join(repository, 'scripts', 'deploy', 'check-promotion-evidence.sh'),
      'utf8',
    );
    expect(gate).toContain(
      '{"sourceCommit", "ciRunId", "images", "manualReadiness"}',
    );
    expect(Object.keys(record() as object).sort()).toEqual([
      'ciRunId',
      'images',
      'manualReadiness',
      'sourceCommit',
    ]);
  });

  it.each<[string, Fixture]>([
    [
      'a run of another workflow',
      {
        run: { name: 'Promote', path: '.github/workflows/promote.yml.example' },
      },
    ],
    ['a run off main', { run: { head_branch: 'feature' } }],
    ['a run that did not succeed', { run: { conclusion: 'failure' } }],
    [
      'a run with no release artifact',
      { artifacts: { total_count: 0, artifacts: [] } },
    ],
    [
      'an expired artifact',
      {
        artifacts: {
          total_count: 1,
          artifacts: [{ id: 77, name: 'sim-g-release', expired: true }],
        },
      },
    ],
    [
      'an artifact for another commit',
      {
        release: {
          sourceCommit: 'b'.repeat(40),
          ciRunId: Number(ciRun),
          deployRunId: Number(deployRun),
          images,
        },
      },
    ],
    [
      'an artifact for another run',
      {
        release: {
          sourceCommit: source,
          ciRunId: Number(ciRun),
          deployRunId: 1,
          images,
        },
      },
    ],
    [
      'a malformed digest',
      {
        release: {
          sourceCommit: source,
          ciRunId: Number(ciRun),
          deployRunId: Number(deployRun),
          images: { ...images, certbot: 'sha256:xyz' },
        },
      },
    ],
    [
      'a missing image',
      {
        release: {
          sourceCommit: source,
          ciRunId: Number(ciRun),
          deployRunId: Number(deployRun),
          images: { 'family-brain-gateway': digest('1') },
        },
      },
    ],
    ['a CI run that failed', { ci: { conclusion: 'failure' } }],
    ['a CI run of another commit', { ci: { head_sha: 'c'.repeat(40) } }],
    ['a CI run from a pull request', { ci: { event: 'pull_request' } }],
    ['a CI run of another workflow', { ci: { name: 'Deploy' } }],
  ])('refuses %s and leaves the record alone', (_, fixture) => {
    serve(fixture);
    const existing = '{"untouched": true}\n';
    writeFileSync(
      join(work, 'checkout', 'deploy', 'promotion', 'production.json'),
      existing,
    );
    const result = write();
    expect(result.status).not.toBe(0);
    expect(
      readFileSync(
        join(work, 'checkout', 'deploy', 'promotion', 'production.json'),
        'utf8',
      ),
    ).toBe(existing);
  });

  it('refuses a readiness path outside docs/evidence', () => {
    serve({});
    expect(write('../secrets.md').status).not.toBe(0);
  });

  it('never calls gcloud or reads a cloud credential', () => {
    const text = readFileSync(script, 'utf8');
    expect(text).not.toMatch(
      /gcloud|gsutil|GOOGLE_APPLICATION_CREDENTIALS|storage\.googleapis/u,
    );
    expect(text).not.toMatch(/\bgh (?:run|pr|release)\b/u);
  });
});

describe('a gateway-only promotion record', () => {
  const gatewayOnly = (): ReturnType<typeof write> =>
    write('docs/evidence/2026-12-08-production-readiness.md', [
      '--gateway-only',
    ]);

  it("takes the new gateway and keeps production's other three digests", () => {
    serve({});
    const result = gatewayOnly();
    expect(result.status, result.stderr).toBe(0);
    expect(record()).toEqual({
      sourceCommit: source,
      ciRunId: Number(ciRun),
      images: {
        'family-brain-gateway': images['family-brain-gateway'],
        'sim-g-postgres': production.images['sim-g-postgres'],
        'nginx-unprivileged': production.images['nginx-unprivileged'],
        certbot: production.images.certbot,
      },
      manualReadiness: 'docs/evidence/2026-12-08-production-readiness.md',
    });
    expect(result.stdout).toContain('gateway only');
  });

  it.each<[string, Fixture]>([
    [
      'a change to the PostgreSQL image since production',
      {
        compare: {
          status: 'ahead',
          files: [{ filename: 'deploy/vm/postgres/Dockerfile' }],
        },
      },
    ],
    [
      'a change to the ingress images since production',
      {
        compare: {
          status: 'ahead',
          files: [{ filename: 'deploy/vm/edge/nginx.conf' }],
        },
      },
    ],
    [
      'a source commit that does not descend from production',
      { compare: { status: 'diverged', files: [] } },
    ],
    [
      'a comparison too large to read whole',
      {
        compare: {
          status: 'ahead',
          files: Array.from({ length: 300 }, (_, i) => ({
            filename: `src/f${String(i)}.ts`,
          })),
        },
      },
    ],
    [
      'a malformed production record',
      {
        current: {
          ...production,
          images: { 'family-brain-gateway': digest('5') },
        },
      },
    ],
  ])('refuses %s', (_, fixture) => {
    serve(fixture);
    const existing = '{"untouched": true}\n';
    writeFileSync(
      join(work, 'checkout', 'deploy', 'promotion', 'production.json'),
      existing,
    );
    const result = gatewayOnly();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(
      /does not fit this release|on main is malformed/u,
    );
    expect(
      readFileSync(
        join(work, 'checkout', 'deploy', 'promotion', 'production.json'),
        'utf8',
      ),
    ).toBe(existing);
  });

  it('rejects an unknown flag', () => {
    serve({});
    expect(write('docs/evidence/x.md', ['--everything']).status).not.toBe(0);
  });
});

describe('the Deploy run publishes its digests through GitHub', () => {
  const workflow = readFileSync(
    join(repository, '.github', 'workflows', 'deploy.yml.example'),
    'utf8',
  );
  const push = readFileSync(
    join(repository, 'scripts', 'deploy', 'push-images.sh'),
    'utf8',
  );

  it('uploads the release file as the sim-g-release artifact after a deploy', () => {
    expect(workflow).toMatch(
      /uses: actions\/upload-artifact@[0-9a-f]{40} # v\d+\.\d+\.\d+/u,
    );
    expect(workflow).toContain('name: sim-g-release');
    expect(workflow).toContain('if-no-files-found: error');
    expect(workflow).toContain(
      'SIM_G_RELEASE_FILE: ${{ runner.temp }}/sim-g-release.json',
    );
    // CI's run id comes from the gate that already checked it.
    expect(workflow).toContain(
      'SIM_G_CI_RUN_ID: ${{ steps.ci.outputs.run_id }}',
    );
    // Uploaded only when this run deployed, and after the push.
    const upload = workflow.indexOf('actions/upload-artifact@');
    expect(upload).toBeGreaterThan(workflow.indexOf('push-images.sh'));
    expect(workflow.slice(upload - 200, upload)).toContain(
      "if: steps.current.outputs.deploy == 'true'",
    );
  });

  it('writes the four digests, the commit and both run ids, and no token', () => {
    expect(push).toContain('SIM_G_RELEASE_FILE');
    expect(push).toContain('SIM_G_CI_RUN_ID');
    for (const key of ['sourceCommit', 'ciRunId', 'deployRunId', 'images']) {
      expect(push, key).toContain(`"${key}"`);
    }
    // The release file is written after both pointers, and holds no token.
    const written = push.indexOf('# The release file:');
    expect(written).toBeGreaterThan(
      push.indexOf('family-brain-gateway%2Fgateway.digest'),
    );
    expect(push.slice(written)).not.toMatch(
      /SIM_G_ACCESS_TOKEN|\$\{registry\}/u,
    );
  });
});

describe('Promote with a gateway-only record', () => {
  const promote = readFileSync(
    join(repository, 'scripts', 'deploy', 'promote-images.sh'),
    'utf8',
  );

  it('does not copy again an image production already holds', () => {
    // Development prunes old versions; the kept digests are already in production.
    const check = promote.indexOf(
      'if docker buildx imagetools inspect "${registry}/${name}@${digest}" >/dev/null 2>&1; then',
    );
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(
      promote.indexOf('imagetools create --prefer-index=false'),
    );
    // The digest that arrives is still checked for every copied image.
    expect(promote).toContain('fail "${name} did not arrive with its digest"');
  });
});
