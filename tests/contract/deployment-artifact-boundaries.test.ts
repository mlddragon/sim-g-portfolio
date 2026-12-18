import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { containerInvocations } from './shell.js';

// Target-independent deployment artifact boundaries. The Cloud Run/Cloud SQL
// Terraform checks were retired with that topology (2026-10-24 e2-micro
// hosting decision) and are preserved on archive/f13-cloud-run-cloud-sql.
const repository = join(import.meta.dirname, '..', '..');

describe('deployment state and variable files', () => {
  it('can commit no Terraform variable values, plans or state', () => {
    const listed = spawnSync(
      'git',
      ['ls-files', '--cached', '--others', '--exclude-standard'],
      { cwd: repository, encoding: 'utf8' },
    );
    expect(listed.status).toBe(0);
    const candidates = listed.stdout.split('\n').filter(Boolean);
    expect(candidates.length).toBeGreaterThan(0);
    for (const path of candidates) {
      expect(path).not.toMatch(/\.tfvars(\.json)?$|\.tfstate|\.tfplan$/u);
    }
    const ignored = spawnSync(
      'git',
      ['check-ignore', '--no-index', '--stdin'],
      {
        cwd: repository,
        input:
          'infra/google/dev.tfplan\ninfra/google/x.tfvars\ninfra/google/x.tfvars.json\ninfra/google/terraform.tfstate\n',
        encoding: 'utf8',
      },
    );
    expect(ignored.stdout.trim().split('\n')).toHaveLength(4);
  });
});

describe('container image boundaries', () => {
  const dockerfile = existsSync(join(repository, 'Dockerfile'))
    ? readFileSync(join(repository, 'Dockerfile'), 'utf8')
    : '';
  const ignore = existsSync(join(repository, '.dockerignore'))
    ? readFileSync(join(repository, '.dockerignore'), 'utf8')
    : '';

  it('pins every base image by digest and runs as a non-root user', () => {
    const stages = new Set<string>();
    const bases: string[] = [];
    let parsed = 0;
    for (const match of dockerfile.matchAll(
      /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?\s*$/gimu,
    )) {
      parsed += 1;
      const from = match[1] ?? '';
      // A FROM naming an earlier stage reuses it; anything else is pulled.
      if (!stages.has(from)) bases.push(from);
      if (match[2] !== undefined) stages.add(match[2]);
    }
    // Every FROM line was understood, so none can slip past the digest check.
    expect(parsed).toBe([...dockerfile.matchAll(/^FROM\s/gimu)].length);
    expect(bases.length).toBeGreaterThan(0);
    expect(stages.has('runtime')).toBe(true);
    for (const image of bases) {
      expect(image).toMatch(/@sha256:[0-9a-f]{64}$/u);
    }
    const users = [...dockerfile.matchAll(/^USER\s+(\S+)/gmu)].map(
      (match) => match[1] ?? '',
    );
    expect(users.at(-1)).toMatch(/^[1-9][0-9]*(:[1-9][0-9]*)?$/u);
    expect(dockerfile).toMatch(/^ENV\s+NODE_ENV=production/mu);
    expect(dockerfile).toMatch(/^EXPOSE\s+8080$/mu);
    expect(dockerfile).toMatch(/^CMD\s+\["node",\s*"dist\/cli\.js"\]$/mu);
    expect(dockerfile).toMatch(/--frozen-lockfile/u);
    expect(dockerfile).not.toMatch(/^ADD\s/mu);
  });

  it('keeps local credentials, state and data out of the build context', () => {
    const entries = ignore.split('\n').map((line) => line.trim());
    for (const required of [
      '.git',
      '.env',
      '.env.*',
      'node_modules',
      'dist',
      'coverage',
      '**/.terraform',
      '**/*.tfstate*',
      '**/*.tfvars',
      '**/*.tfvars.json',
      '**/*.log',
      '**/*.key',
      '**/*.pem',
      'secrets',
      '.pnpm-store',
    ]) {
      expect(entries, required).toContain(required);
    }
  });
});

describe('continuous integration for the image', () => {
  const workflow = readFileSync(
    join(repository, '.github', 'workflows', 'ci.yml'),
    'utf8',
  );

  it('runs the container checks and dependency audit with pinned tools', () => {
    expect(workflow).toContain('pnpm audit --prod --audit-level=high');
    expect(workflow).toContain('bash scripts/check-container.sh');
    expect(workflow).toContain('bash scripts/check-backup-roundtrip.sh');
    for (const match of workflow.matchAll(/uses:\s*(\S+)/gu)) {
      expect(match[1]).toMatch(/@[0-9a-f]{40}$/u);
    }
    const script = readFileSync(
      join(repository, 'scripts', 'check-container.sh'),
      'utf8',
    );
    expect(script).toMatch(/aquasec\/trivy:[0-9.]+@sha256:[0-9a-f]{64}/u);
  });

  it('runs in full on every push to main; only prose-only pull requests skip it', () => {
    // Deploy and the promotion evidence gate both need a successful push run
    // of the exact commit, so the push trigger takes no path filter.
    const triggers = workflow.slice(
      workflow.indexOf('\non:\n'),
      workflow.indexOf('\npermissions:'),
    );
    expect(triggers).toMatch(
      /^ {2}push:\n {4}branches: \[main\]\n {2}pull_request:/mu,
    );
    expect(triggers.match(/paths/gu)).toHaveLength(1);
    const ignored = [...triggers.matchAll(/^ {6}- '([^']+)'$/gmu)].map(
      (match) => match[1],
    );
    expect(ignored).toEqual([
      'docs/**',
      '*.md',
      '.github/ISSUE_TEMPLATE/**',
      '.github/pull_request_template.md',
      'deploy/promotion/production.json',
    ]);
    // Those pull requests still get their secrets and formatting checked.
    const scan = readFileSync(
      join(repository, '.github', 'workflows', 'secret-scan.yml'),
      'utf8',
    );
    expect(scan).not.toMatch(/paths/u);
    expect(scan).toContain('gitleaks/gitleaks-action@');
    expect(scan).toContain('run: pnpm format:check');
    // Gitleaks writes results.sarif into the checkout, which prettier flags.
    expect(scan.indexOf('run: pnpm format:check')).toBeLessThan(
      scan.indexOf('gitleaks/gitleaks-action@'),
    );
  });

  it('cannot silently skip or soften the container gate', () => {
    // No CI step or job may be allowed to fail. The conditions (owner rulings
    // 2026-12-08 and 2026-12-17): a pull request skips the container job when
    // it changes none of its inputs, and a push that Deploy will not build
    // (only prose since the last deployed commit, by Deploy's own scope
    // script, on a first attempt) runs Verify alone. Deploy refuses to build
    // a commit whose CI skipped the container job.
    expect(workflow).not.toMatch(/continue-on-error/u);
    expect([...workflow.matchAll(/^\s+if:.*$/gmu)].map((m) => m[0])).toEqual([
      "    if: needs.verify.outputs.full == 'true'",
      "    if: needs.verify.outputs.full == 'true'",
      "    if: needs.verify.outputs.container == 'true'",
    ]);
    const container = workflow.slice(workflow.indexOf('\n  container:\n'));
    expect(container).toMatch(/^ {4}needs: verify\n/mu);
    // A push runs every job unless Deploy's scope says it will not build it.
    expect(workflow).toMatch(
      /if \[\[ "\$\{GITHUB_EVENT_NAME\}" != pull_request \]\]; then\n {12}if \[\[ "\$\{GITHUB_RUN_ATTEMPT\}" == 1 \]\] &&\n {14}\[\[ "\$\(bash scripts\/deploy\/deploy-scope\.sh\)" == deploy=false \]\]; then\n/u,
    );
    expect(workflow).toContain('DEPLOY_SHA: ${{ github.sha }}');
    const deploy = readFileSync(
      join(repository, '.github', 'workflows', 'deploy.yml.example'),
      'utf8',
    );
    const refuse = deploy.indexOf(
      '- name: Refuse a build whose CI skipped the full checks',
    );
    expect(refuse).toBeGreaterThan(
      deploy.indexOf('bash scripts/deploy/deploy-scope.sh'),
    );
    expect(refuse).toBeLessThan(deploy.indexOf('google-github-actions/auth@'));
    expect(deploy.slice(refuse, refuse + 1200)).toContain(
      'select(.name == "Container image")',
    );
    expect(deploy.slice(refuse, refuse + 1200)).toContain(
      'if [[ "${container}" != success ]]; then',
    );
    for (const input of [
      'Dockerfile',
      'pnpm-lock\\.yaml',
      'migrations/',
      'deploy/vm/',
      'infra/',
      'scripts/check-container\\.sh',
      'scripts/check-backup-roundtrip\\.sh',
      'scripts/check-backup-rpo\\.sh',
      'scripts/check-edge\\.sh',
      '\\.github/workflows/ci\\.yml',
    ]) {
      expect(workflow, input).toContain(input);
    }
    const script = readFileSync(
      join(repository, 'scripts', 'check-container.sh'),
      'utf8',
    );
    expect(script).toMatch(/^set -euo pipefail$/mu);
    for (const flag of [
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt=no-new-privileges',
      '--network=none',
    ]) {
      expect(script, flag).toContain(flag);
    }
    expect(script).toMatch(/--exit-code 1/u);
    const scans = [...script.matchAll(/^scan (image|config|fs)\b.*$/gmu)];
    // The images (gateway, the VM's PostgreSQL derivative and development's
    // front door; the ingress images in their loop), the configuration and
    // the lockfile.
    expect(scans.map((match) => match[1])).toEqual([
      'image',
      'image',
      'image',
      'config',
      'fs',
    ]);
    for (const [line] of scans) {
      expect(line).toContain('--severity HIGH,CRITICAL');
    }
  });
});

describe('VM database and backup boundaries', () => {
  const read = (...path: string[]) =>
    readFileSync(join(repository, ...path), 'utf8');
  const meaningful = (text: string) =>
    text
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));

  it('allows PostgreSQL connections over the local socket only', () => {
    const rules = meaningful(read('deploy', 'vm', 'postgres', 'pg_hba.conf'));
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).toMatch(/^local\s/u);
    expect(rules).toContainEqual(
      expect.stringMatching(
        /^local\s+family_brain_gateway\s+gateway_runtime\s+scram-sha-256$/u,
      ),
    );
    for (const rule of rules)
      expect(rule).not.toMatch(/\b(trust|password|md5)\b/u);
  });

  it('builds the ingress image with nginx security fixes from nginx.org', () => {
    const image = read('deploy', 'vm', 'edge', 'nginx.Dockerfile');
    expect(image).toMatch(
      /^FROM nginxinc\/nginx-unprivileged:\S+@sha256:[0-9a-f]{64}$/mu,
    );
    // nginx and its modules come from nginx.org's signed Alpine repository,
    // whose key the upstream image ships. Alpine's own mirrors do not carry
    // them, so the upgrade reads both (CI image scan 2026-11-20: nginx
    // 1.30.6 had fixed CRITICAL findings before the upstream image moved).
    expect(image).toMatch(/apk upgrade --no-cache/u);
    expect(image).toMatch(
      /--repository "https:\/\/nginx\.org\/packages\/alpine\/v\$\(cut -d\. -f1,2 \/etc\/alpine-release\)\/main"/u,
    );
    // apk keeps an installed release that already satisfies the pin unless
    // told to upgrade. The same 1.30 line as the upstream base, never a new
    // major line.
    expect(image).toMatch(/apk add --no-cache --upgrade/u);
    expect(image).toMatch(/'nginx~1\.30'/u);
    expect(image).toMatch(/^USER 101$/mu);
  });

  it('maps only the two job users to job roles', () => {
    const maps = meaningful(read('deploy', 'vm', 'postgres', 'pg_ident.conf'));
    expect(maps.map((line) => line.split(/\s+/u))).toEqual([
      ['sim_g_jobs', 'sim_g_migrator', 'gateway_migrator'],
      ['sim_g_jobs', 'sim_g_backup', 'gateway_backup'],
    ]);
    const image = read('deploy', 'vm', 'postgres', 'Dockerfile');
    expect(image).toMatch(/^FROM \S+@sha256:[0-9a-f]{64}$/mu);
    expect(image).toMatch(/apk add --no-cache age=[0-9][^\s]*/u);
    // Alpine security updates at build time, like the ingress image (the
    // upstream image lagged a krb5 fix, CI image scan 2026-11-12).
    expect(image).toMatch(/apk upgrade --no-cache/u);
    expect(image).toMatch(/-u 9001 -G sim_g_backup sim_g_backup/u);
    expect(image).toMatch(/-u 9002 -G sim_g_migrator sim_g_migrator/u);
    // The server starts as postgres; no privilege-drop helper ships.
    expect(image).toMatch(/rm -f \/usr\/local\/bin\/gosu/u);
    // A no-role default user, and safe defaults that need no run-time flags.
    expect(image).toMatch(/^USER 65534:65534$/mu);
    expect(image).toMatch(/--auth-local=peer --auth-host=reject/u);
    expect(image).toMatch(/"listen_addresses="/u);
    expect(image).toMatch(/"hba_file=\/etc\/sim-g\/pg_hba\.conf"/u);
  });

  it('bootstraps least-privilege roles with no password in the file', () => {
    const sql = read('deploy', 'vm', 'postgres', 'bootstrap-roles.sql');
    // No password literal; the only PASSWORD clause discards initdb's.
    expect(sql).not.toMatch(/PASSWORD\s+'/u);
    for (const role of [
      'gateway_migrator',
      'gateway_runtime',
      'gateway_backup',
    ]) {
      expect(sql).toMatch(
        new RegExp(
          `CREATE ROLE ${role} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;`,
          'u',
        ),
      );
    }
    expect(sql).toMatch(/GRANT pg_read_all_data TO gateway_backup;/u);
    expect(sql).not.toMatch(/GRANT [^;]*CREATE[^;]*TO [^;]*gateway_runtime/u);
    expect(sql).not.toMatch(/ALTER DEFAULT PRIVILEGES/u);
    expect(sql).toMatch(
      /REVOKE ALL ON DATABASE family_brain_gateway FROM PUBLIC;/u,
    );
    expect(sql).toMatch(/ALTER ROLE postgres PASSWORD NULL;/u);
    const grants = read('deploy', 'vm', 'postgres', 'grant-runtime.sql');
    expect(grants).toMatch(
      /GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO gateway_runtime;/u,
    );
    expect(grants).toMatch(
      /REVOKE ALL ON TABLE gateway_schema_migrations FROM gateway_runtime;/u,
    );
    // O9: DELETE on the five connector OAuth tables only, so expired sign-in
    // and token rows can be swept; never TRUNCATE, never anything else.
    const oauthDeletes =
      /^DO \$oauth_sweep\$[\s\S]*?^END \$oauth_sweep\$;$/mu.exec(grants)?.[0];
    expect(oauthDeletes).toBeDefined();
    expect(
      [...(oauthDeletes ?? '').matchAll(/'(\w+)'/gu)]
        .map((match) => match[1])
        .sort(),
    ).toEqual([
      'oauth_access_tokens',
      'oauth_authorization_codes',
      'oauth_authorization_requests',
      'oauth_grants',
      'oauth_refresh_tokens',
    ]);
    expect(oauthDeletes).toContain(
      "format('GRANT DELETE ON TABLE public.%I TO gateway_runtime', name)",
    );
    // The safety-review sweep (SR-7, #178) removes sign-in rows a day after
    // they expire, fail or are used: DELETE on that one table, nothing else.
    const signinDeletes =
      /^DO \$safety_review_sweep\$[\s\S]*?^END \$safety_review_sweep\$;$/mu.exec(
        grants,
      )?.[0];
    expect(signinDeletes).toBeDefined();
    expect(
      [...(signinDeletes ?? '').matchAll(/'([\w.]+)'/gu)].map(
        (match) => match[1],
      ),
    ).toEqual(['public.safety_review_signins']);
    expect(signinDeletes).toContain(
      'GRANT DELETE ON TABLE public.safety_review_signins TO gateway_runtime',
    );
    const statements = grants.replace(/--[^\n]*/gu, '');
    expect(statements).not.toMatch(/TRUNCATE/u);
    expect(
      grants.replace(oauthDeletes ?? '', '').replace(signinDeletes ?? '', ''),
    ).not.toMatch(/\bDELETE\b[^\n]*gateway_runtime/u);
  });

  it('keeps backups encrypted, offline-keyed, isolated and never overwritten', () => {
    const backup = read('deploy', 'vm', 'backup', 'sim-g-backup.sh');
    const restore = read('deploy', 'vm', 'backup', 'sim-g-restore-check.sh');
    for (const script of [backup, restore]) {
      expect(script).toMatch(/^set -euo pipefail$/mu);
      expect(script).toMatch(/^umask 077$/mu);
      expect(script).not.toMatch(/^\s*set -x/mu);
      expect(script).toContain('--network none');
      expect(script).toMatch(/\(\^sha256:\|@sha256:\)\[0-9a-f\]\{64\}/u);
    }
    expect(backup).toContain('ifGenerationMatch=0');
    expect(backup).toContain('age --encrypt');
    expect(backup).toMatch(/\^age1\[0-9a-z\]\{58\}\$/u);
    expect(backup).toContain('--user 9001:9001');
    // The token goes only into the Authorization header, never to output.
    expect(backup).not.toMatch(/(echo)[^\n]*\$\{token\}/u);
    expect(backup).not.toMatch(/-H "Authorization/u);
    expect(backup).toContain('--config -');
    expect(backup).toContain('fail backup_endpoint_refused');
    expect(backup).toContain('age-encryption.org/v1');
    expect(backup).toMatch(/^unset token$/mu);
    expect(restore).toContain('target=/run/age-identity,readonly');
    expect(restore).toContain('--user 70:70');
  });

  it('never lets a dump or a restore stream reach container logs', () => {
    // Docker's log driver records a container's stdout even when it is piped:
    // a plaintext dump, its ciphertext or restored rows would land on the
    // boot disk and, through the logging agent, in Cloud Logging.
    for (const [script, count] of [
      ['sim-g-backup.sh', 2],
      ['sim-g-restore-check.sh', 4],
    ] as const) {
      const invocations = containerInvocations(
        read('deploy', 'vm', 'backup', script),
      );
      expect(invocations, script).toHaveLength(count);
      for (const invocation of invocations) {
        expect(invocation.match(/--log-driver[= ]\S+/gu), script).toEqual([
          '--log-driver none',
        ]);
      }
    }
  });

  it('validates a restore in isolation, as the migrator, never as the superuser', () => {
    const restore = read('deploy', 'vm', 'backup', 'sim-g-restore-check.sh');
    // The dump's SQL runs only as gateway_migrator (peer, uid 9002).
    const restores = [...restore.matchAll(/pg_restore -h[^\n]*\n[^\n]*/gu)];
    expect(restores).toHaveLength(1);
    expect(restores[0]?.[0]).toContain('-U gateway_migrator');
    expect(restores[0]?.[0]).toContain(
      '--no-owner --no-privileges --exit-on-error',
    );
    expect(restore).not.toMatch(/pg_restore[^\n]*-U postgres/u);
    expect(restore).not.toMatch(/POSTGRES_HOST_AUTH_METHOD|trust/u);
    expect(restore).toContain('--user 9002:9002');
    expect(restore).toContain('--tmpfs /var/lib/postgresql/data');
    // The authoritative catalog inspection and the quarantine contract.
    for (const catalog of [
      'pg_proc',
      'pg_trigger',
      'pg_rewrite',
      'pg_policy',
      'pg_extension',
      'pg_event_trigger',
      'pg_db_role_setting',
    ]) {
      expect(restore, catalog).toContain(catalog);
    }
    // Its own superuser sessions cannot be steered by the restored
    // database: shared catalogs first, then a pinned search_path.
    expect(restore).toContain('pgoptions="-c search_path=pg_catalog,pg_temp');
    expect(restore).toMatch(/pg_db_role_setting\)[^\n]*'setting'/u);
    expect(restore.match(/docker exec "\$1" psql/gu) ?? []).toEqual([]);
    expect(restore).toContain('--log-driver none');
    expect(restore).toContain('cat >/dev/null');
    expect(restore).toMatch(/^ {2}exit 3$/mu);
    expect(restore).toContain('"quarantine":%s');
    // It prints digests and counts, never table contents.
    expect(restore).not.toMatch(
      /SELECT \* FROM (principals|identity_bindings)/u,
    );
  });
});

describe('the development deploy workflow', () => {
  const workflow = readFileSync(
    join(repository, '.github', 'workflows', 'deploy.yml.example'),
    'utf8',
  );
  const script = readFileSync(
    join(repository, 'scripts', 'deploy', 'push-images.sh'),
    'utf8',
  );

  it('runs from main, by hand or after CI passed on a push to main, for the exact commit', () => {
    // A manual dispatch, or CI completing (owner ruling 2026-11-04); federation
    // accepts only these two events, and production only the first.
    expect(workflow).toMatch(
      /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}wake:\n(?: {8}.+\n)+ {2}workflow_run:\n {4}workflows: \[CI\]\n {4}types: \[completed\]\n {4}branches: \[main\]\n\n/mu,
    );
    // Its one input is a boolean that only starts development.
    expect(workflow).toMatch(/^ {8}type: boolean\n {8}default: false$/mu);
    expect(workflow.match(/^ {6}\w+:$/gmu)).toEqual(['      wake:']);
    expect(workflow).not.toMatch(/pull_request|push:|schedule:/u);
    // An automatic run needs CI's own success on a push to main in this
    // repository, never a pull request or a fork's branch named main.
    for (const guard of [
      "github.event_name == 'workflow_dispatch'",
      "github.event.workflow_run.conclusion == 'success'",
      "github.event.workflow_run.event == 'push'",
      "github.event.workflow_run.head_branch == 'main'",
      'github.event.workflow_run.head_repository.full_name == github.repository',
    ]) {
      expect(workflow, guard).toContain(guard);
    }
    // The commit is CI's, not whatever main points to when the run starts.
    expect(workflow).toContain(
      'DEPLOY_SHA: ${{ github.event.workflow_run.head_sha || github.sha }}',
    );
    expect(workflow).toContain('ref: ${{ env.DEPLOY_SHA }}');
    expect(workflow).toContain("if: github.ref != 'refs/heads/main'");
    expect(workflow).toContain('--workflow ci.yml');
    expect(workflow).toContain(
      '--commit "${DEPLOY_SHA}" --branch main --event push',
    );
    expect(workflow).toContain('if [[ "${conclusion}" != success ]]; then');
    // A commit main has moved past is skipped; the newer commit deploys.
    expect(workflow).toContain('if [[ "${tip}" != "${DEPLOY_SHA}" ]]; then');
    expect(workflow).not.toContain('GITHUB_SHA');
    expect(workflow).toMatch(/^ {4}environment: development$/mu);
    expect(workflow).not.toMatch(/production/u);
  });

  it('starts development on a building run or a wake, and on nothing else (2026-12-13)', () => {
    // Development runs on demand: Deploy starts it as a building run begins,
    // or alone when a run started by hand sets "wake". A wake builds nothing
    // and needs no CI result, but is still refused off main.
    const start = workflow.indexOf('bash scripts/deploy/start-development.sh');
    expect(start).toBeGreaterThan(
      workflow.indexOf('google-github-actions/auth@'),
    );
    expect(start).toBeLessThan(workflow.indexOf('push-images.sh'));
    expect(workflow.slice(start - 500, start)).toContain(
      "if: steps.current.outputs.deploy == 'true' || inputs.wake",
    );
    expect(workflow).toContain(
      'SIM_G_DEVELOPMENT_INSTANCE: ${{ vars.SIM_G_DEVELOPMENT_INSTANCE }}',
    );
    expect(workflow).toContain('SIM_G_WAKE: ${{ inputs.wake || false }}');
    // Only the CI gate and the scope check step aside for a wake.
    expect(workflow.match(/if: \$\{\{ !inputs\.wake \}\}/gu)).toHaveLength(2);
    const ci = workflow.indexOf('- name: Require passing CI');
    expect(workflow.slice(ci, ci + 120)).toContain('if: ${{ !inputs.wake }}');
    expect(
      workflow.indexOf("if: github.ref != 'refs/heads/main'"),
    ).toBeLessThan(ci);
    // The build and its artifact never run for a wake.
    const build = workflow.indexOf('- name: Build, push and point');
    expect(workflow.slice(build, build + 120)).toContain(
      "if: steps.current.outputs.deploy == 'true'\n",
    );
  });

  it('uses short-lived federation, minimal permissions and pinned actions', () => {
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n/mu);
    expect(workflow.match(/id-token: write/gu)).toHaveLength(1);
    expect(workflow).not.toMatch(/contents: write|packages: write/u);
    for (const match of workflow.matchAll(/uses:\s*(\S+)/gu)) {
      expect(match[1]).toMatch(/@[0-9a-f]{40}$/u);
    }
    expect(workflow).toContain('token_format: access_token');
    expect(workflow).toContain('create_credentials_file: false');
    expect(workflow).toContain('persist-credentials: false');
    // No key, password or JSON credential anywhere.
    expect(workflow).not.toMatch(/credentials_json|secrets\./u);
  });

  it('pushes by digest to its own project and writes only the pointer', () => {
    expect(script).toContain('[[ "${bucket}" == "${project}-sim-g-deploy" ]]');
    expect(script).toContain('name=family-brain-gateway%2Fgateway.digest');
    expect(script).toContain('[[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]]');
    // The release names all four images, written before the gateway-only
    // pointer that hosts without a release watcher still follow.
    expect(script).toContain('name=family-brain-gateway%2Frelease');
    expect(script.indexOf('family-brain-gateway%2Frelease')).toBeLessThan(
      script.indexOf('family-brain-gateway%2Fgateway.digest'),
    );
    expect(script).toContain(
      'family-brain-gateway=%s\\nsim-g-postgres=%s\\nnginx-unprivileged=%s\\ncertbot=%s\\n',
    );
    // The token never appears on a command line.
    expect(script).toContain('--password-stdin');
    expect(script).toContain(
      '--config <(printf \'header = "Authorization: Bearer %s"\\n\'',
    );
    expect(script).not.toMatch(/gcloud auth|--password[= ][^s]/u);
    expect(script).toContain('--platform linux/amd64');
  });
});

describe('the production promotion workflow', () => {
  const workflow = readFileSync(
    join(repository, '.github', 'workflows', 'promote.yml.example'),
    'utf8',
  );
  const promote = readFileSync(
    join(repository, 'scripts', 'deploy', 'promote-images.sh'),
    'utf8',
  );
  const evidence = readFileSync(
    join(repository, 'scripts', 'deploy', 'check-promotion-evidence.sh'),
    'utf8',
  );

  it('runs only by hand, from main, in the production environment', () => {
    expect(workflow).toMatch(/^on:\n {2}workflow_dispatch:\n {4}inputs:\n/mu);
    // The only input: when the VM may deploy it, from a fixed list.
    expect(workflow).toMatch(
      /^ {8}type: choice\n {8}options: \[now, window, hold\]\n {8}default: window\n/mu,
    );
    expect(workflow).toContain('SIM_G_WHEN: ${{ inputs.when }}');
    expect(workflow).not.toMatch(/run:[^\n]*\$\{\{ inputs/u);
    expect(workflow).not.toMatch(/workflow_run|pull_request|push:|schedule:/u);
    expect(workflow).toMatch(/^ {4}environment: production$/mu);
    expect(workflow).not.toMatch(/development/u);
    expect(workflow).toContain("if: github.ref != 'refs/heads/main'");
    expect(workflow).toMatch(/^permissions:\n {2}contents: read\n/mu);
    expect(workflow.match(/id-token: write/gu)).toHaveLength(1);
    for (const match of workflow.matchAll(/uses:\s*(\S+)/gu)) {
      expect(match[1]).toMatch(/@[0-9a-f]{40}$/u);
    }
    // No key, password or JSON credential. The one secret is the gateway
    // configuration (references and handles, no secret values; owner,
    // 2026-12-10), passed to the copy step through env, never into run.
    expect(workflow).not.toMatch(/credentials_json/u);
    expect(workflow.match(/secrets\./gu)).toHaveLength(1);
    expect(workflow).toContain(
      '          SIM_G_GATEWAY_CONFIG: ${{ secrets.SIM_G_GATEWAY_CONFIG }}\n',
    );
    expect(workflow).not.toMatch(/run:[^\n]*\$\{\{ secrets/u);
    // The evidence gate runs before federation, and promotion after it.
    const gate = workflow.indexOf('check-promotion-evidence.sh');
    const auth = workflow.indexOf('google-github-actions/auth@');
    const copy = workflow.indexOf('promote-images.sh');
    expect(gate).toBeGreaterThan(0);
    expect(auth).toBeGreaterThan(gate);
    expect(copy).toBeGreaterThan(auth);
  });

  it('requires passing CI for the source commit and a manual-readiness record', () => {
    expect(evidence).toContain('deploy/promotion/production.json');
    expect(evidence).toContain(
      '--json conclusion,headSha,headBranch,event,workflowName',
    );
    for (const condition of [
      'conclusion == "success"',
      'headSha == source',
      'headBranch == "main"',
      'event == "push"',
      'workflowName == "CI"',
    ]) {
      expect(evidence, condition).toContain(condition);
    }
    expect(evidence).toContain('manualReadiness');
    expect(evidence).toMatch(/\^sha256:\[0-9a-f\]\{64\}\$/u);
  });

  it('copies the exact digests, never rebuilding, and writes only the pointer', () => {
    expect(promote).not.toMatch(/docker (?:build|push)\b/u);
    expect(promote).toContain('imagetools create --prefer-index=false');
    expect(promote).toContain(
      '[[ "${source_project}" != "${project}" ]] || fail',
    );
    expect(promote).toContain('[[ "${bucket}" == "${project}-sim-g-deploy" ]]');
    expect(promote).toContain('name=family-brain-gateway%2Fgateway.digest');
    expect(promote).toContain('name=family-brain-gateway%2Frelease');
    // The timing first, naming the release as the VM's watcher hashes it.
    expect(promote).toContain('name=family-brain-gateway%2Frelease.window');
    expect(promote.indexOf('%2Frelease.window')).toBeLessThan(
      promote.indexOf('name=family-brain-gateway%2Frelease")"'),
    );
    expect(promote).toContain(
      'release_id="release:sha256:$(printf \'%s\' "${release}" | sha256sum',
    );
    expect(promote).toContain('[[ "${when}" =~ ^(window|now|hold)$ ]]');
    // The configuration, when shipped, is stored under its hash before the
    // release that names it, and checked to be a production document.
    expect(promote).toContain(
      'name=family-brain-gateway%2Fconfig%2F${config_hash#sha256:}.json',
    );
    expect(promote.indexOf('%2Fconfig%2F')).toBeLessThan(
      promote.indexOf('%2Frelease.window'),
    );
    expect(promote).toContain('.environment == "production"');
    expect(promote).toContain('config_line="gateway-config=${config_hash}"');
    expect(promote.indexOf('family-brain-gateway%2Frelease')).toBeLessThan(
      promote.indexOf('family-brain-gateway%2Fgateway.digest'),
    );
    expect(promote).toContain(
      'family-brain-gateway=%s\\nsim-g-postgres=%s\\nnginx-unprivileged=%s\\ncertbot=%s\\n',
    );
    expect(promote).toContain('--password-stdin');
    expect(promote).not.toMatch(/gcloud auth|--password[= ][^s]/u);
  });
});
