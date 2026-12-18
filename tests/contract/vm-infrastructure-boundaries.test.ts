import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { telemetryMetricNames } from '../../src/ports/telemetry-sink.js';

const repository = join(import.meta.dirname, '..', '..');
const infrastructure = join(repository, 'infra', 'google');

function files(directory: string): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '.terraform' ? [] : files(path);
    }
    return [path];
  });
}

/**
 * Removes `#`, `//` and `/* *\/` comments outside strings, so prose never
 * hides or fakes a match. (The configuration uses no heredocs.)
 */
function withoutComments(text: string): string {
  let output = '';
  let index = 0;
  let inString = false;
  while (index < text.length) {
    const character = text[index] ?? '';
    const next = text[index + 1] ?? '';
    if (inString) {
      output += character;
      if (character === '\\') {
        output += next;
        index += 2;
        continue;
      }
      if (character === '"') inString = false;
      index += 1;
      continue;
    }
    if (character === '"') {
      inString = true;
      output += character;
      index += 1;
    } else if (character === '#' || (character === '/' && next === '/')) {
      while (index < text.length && text[index] !== '\n') index += 1;
    } else if (character === '/' && next === '*') {
      const end = text.indexOf('*/', index + 2);
      index = end === -1 ? text.length : end + 2;
    } else {
      output += character;
      index += 1;
    }
  }
  return output;
}

/** The body of the block whose opening brace ends at `start`. */
function bodyFrom(text: string, start: number): string {
  let depth = 1;
  let index = start;
  while (depth > 0 && index < text.length) {
    if (text[index] === '{') depth += 1;
    if (text[index] === '}') depth -= 1;
    index += 1;
  }
  return text.slice(start, index - 1);
}

interface Block {
  readonly type: string;
  readonly name: string;
  readonly body: string;
}

function resources(text: string): Block[] {
  const header = /^\s*resource\s+"([^"]+)"\s+"([^"]+)"\s*\{/gmu;
  return [...text.matchAll(header)].map((match) => ({
    type: match[1] ?? '',
    name: match[2] ?? '',
    body: bodyFrom(text, match.index + match[0].length),
  }));
}

/** Nested blocks such as `allow { ... }` inside a resource body. */
function nested(body: string, name: string): string[] {
  const header = new RegExp(`(^|\\n)\\s*${name}\\s*\\{`, 'gu');
  return [...body.matchAll(header)].map((match) =>
    bodyFrom(body, match.index + match[0].length),
  );
}

const paths = files(infrastructure);
const sources = paths
  .filter((path) => path.endsWith('.tf'))
  .map((path) => withoutComments(readFileSync(path, 'utf8')));
const all = sources.join('\n');
const blocks = resources(all);
const ofType = (type: string) => blocks.filter((block) => block.type === type);
const one = (type: string) => {
  const found = ofType(type);
  expect(found, type).toHaveLength(1);
  return found[0]?.body ?? '';
};
const iapRange = '35.235.240.0/20';
/** The bodies of IAM members that grant `role`. */
const iamGrants = (role: string) =>
  blocks
    .filter(({ type }) => type.endsWith('_iam_member'))
    .map(({ body }) => body)
    .filter((body) => body.includes(`"${role}"`));

describe('e2-micro VM infrastructure boundaries', () => {
  it('accepts only the reviewed scanner exception: the public IPv4', () => {
    const ignores = paths
      .filter((path) => path.endsWith('.tf'))
      .flatMap((path) =>
        [...readFileSync(path, 'utf8').matchAll(/trivy:ignore:(\S+)/gu)].map(
          (match) =>
            `${path.slice(infrastructure.length + 1)} ${match[1] ?? ''}`,
        ),
      );
    expect(ignores).toEqual(['modules/vm/compute.tf AVD-GCP-0031']);
  });

  it('reads every resource: no JSON configuration, no unparsed header', () => {
    expect(sources.length).toBeGreaterThan(0);
    expect(paths.filter((path) => path.endsWith('.tf.json'))).toEqual([]);
    expect(blocks.length).toBe([...all.matchAll(/^\s*resource\b/gmu)].length);
  });

  it('defines exactly one e2-micro VM and nothing of the retired target', () => {
    const instance = one('google_compute_instance');
    expect(instance).not.toMatch(/^\s*(count|for_each)\s*=/mu);
    expect(instance).toMatch(/machine_type\s*=\s*"e2-micro"/u);
    for (const match of all.matchAll(/machine_type\s*=\s*([^\n]+)/gu)) {
      expect(match[1]?.trim()).toBe('"e2-micro"');
    }
    for (const forbidden of [
      'google_compute_instance_from_template',
      'google_compute_instance_from_machine_image',
      'google_compute_instance_template',
      'google_compute_region_instance_template',
      'google_compute_instance_group_manager',
      'google_compute_region_instance_group_manager',
      'google_sql_database_instance',
      'google_cloud_run_service',
      'google_compute_router_nat',
      'google_compute_forwarding_rule',
      'google_compute_global_forwarding_rule',
    ]) {
      expect(ofType(forbidden), forbidden).toEqual([]);
    }
    // The only Cloud Run service is development's front door (owner
    // decision 2026-12-13): it wakes development, never hosts the gateway.
    expect(
      ofType('google_cloud_run_v2_service').map(({ name }) => name),
    ).toEqual(['front_door']);
    for (const match of all.matchAll(/\btype\s*=\s*"(pd-[a-z-]+)"/gu)) {
      expect(match[1]).toBe('pd-standard');
    }
  });

  it('keeps the VM shielded and free of metadata secrets', () => {
    const body = one('google_compute_instance');
    expect(body).toMatch(/preemptible\s*=\s*false/u);
    expect(body).toMatch(/provisioning_model\s*=\s*"STANDARD"/u);
    for (const flag of [
      'enable_secure_boot',
      'enable_vtpm',
      'enable_integrity_monitoring',
    ]) {
      expect(body, flag).toMatch(new RegExp(`${flag}\\s*=\\s*true`, 'u'));
    }
    expect(body).toMatch(/enable-oslogin\s*=\s*"TRUE"/u);
    expect(body).toMatch(/block-project-ssh-keys\s*=\s*"TRUE"/u);
    expect(body).toMatch(/serial-port-enable\s*=\s*"FALSE"/u);
    // cloud-init user-data arrives in a later slice; secrets never do.
    expect(body).not.toMatch(/startup.script|password|token|secret/iu);
    expect(ofType('google_compute_project_metadata')).toEqual([]);
    expect(ofType('google_compute_project_metadata_item')).toEqual([]);
  });

  it('protects production from destruction and lets development be torn down', () => {
    expect(all).toMatch(
      /production\s*=\s*var\.environment\s*==\s*"production"/u,
    );
    expect(all).toMatch(
      /protection\s*=\s*local\.production\s*\?\s*"PREVENT"\s*:\s*"DELETE"/u,
    );
    expect(one('google_compute_instance')).toMatch(
      /deletion_protection\s*=\s*local\.production\b/u,
    );
    expect(one('google_compute_disk')).toMatch(
      /deletion_policy\s*=\s*local\.protection\b/u,
    );
    for (const { name, body } of ofType(
      'google_logging_project_bucket_config',
    )) {
      expect(body, name).toMatch(/deletion_policy\s*=\s*local\.protection\b/u);
    }
    for (const { name, body } of ofType('google_storage_bucket')) {
      // The offsite copy only ever holds production backups (2026-12-04).
      expect(body, name).toMatch(
        name === 'offsite'
          ? /deletion_policy\s*=\s*"PREVENT"/u
          : /deletion_policy\s*=\s*local\.protection\b/u,
      );
      expect(body, name).not.toMatch(/force_destroy\s*=\s*true/u);
    }
    const address = one('google_compute_address');
    expect(address).toMatch(/count\s*=\s*local\.production\s*\?\s*1\s*:\s*0/u);
    expect(address).toMatch(/deletion_policy\s*=\s*"PREVENT"/u);
  });

  it('takes every project from the environment-guarded data source', () => {
    expect(all).toMatch(
      /project\s*=\s*data\.google_project\.this\.project_id/u,
    );
    for (const { type, name, body } of blocks) {
      for (const match of body.matchAll(/^\s*project\s*=\s*([^\n]+)/gmu)) {
        expect(match[1]?.trim(), `${type}.${name}`).toBe('local.project');
      }
    }
  });

  it('opens only HTTPS (and optional HTTP) publicly, and SSH only from IAP', () => {
    const firewalls = ofType('google_compute_firewall');
    expect(firewalls.length).toBeGreaterThan(0);
    for (const { name, body } of firewalls) {
      expect(body, name).not.toMatch(/direction\s*=\s*"EGRESS"/u);
      expect(body, name).not.toMatch(/\bdeny\s*\{/u);
      const ranges = /source_ranges\s*=\s*\[([^\]]*)\]/u.exec(body)?.[1];
      expect(ranges, `${name} has literal source ranges`).toBeDefined();
      const listed = (ranges ?? '').split(',').map((value) => value.trim());
      for (const value of listed) {
        expect(value, name).toMatch(/^"[0-9./]+"$/u);
      }
      const allows = nested(body, 'allow');
      expect(allows.length, name).toBeGreaterThan(0);
      const iapOnly = listed.length === 1 && listed[0] === `"${iapRange}"`;
      const port = iapOnly ? '22' : name === 'http' ? '80' : '443';
      expect(iapOnly || ['https', 'http'].includes(name), name).toBe(true);
      for (const allow of allows) {
        expect(allow, name).toMatch(/protocol\s*=\s*"tcp"/u);
        expect(allow, name).toMatch(
          new RegExp(`ports\\s*=\\s*\\["${port}"\\]`, 'u'),
        );
      }
    }
  });

  it('grants no keys, no primitive or public IAM, and only per-resource members', () => {
    expect(ofType('google_service_account_key')).toEqual([]);
    expect(ofType('google_project_default_service_accounts')).toEqual([]);
    expect(all).not.toMatch(/roles\/(owner|editor|viewer)"/u);
    expect(all).not.toMatch(/allUsers|allAuthenticatedUsers/u);
    expect(ofType('google_secret_manager_secret_version')).toEqual([]);
    expect(all).not.toMatch(/data\s+"google_secret_manager_secret_version/u);
    // Additive members only: never a policy or binding that replaces others.
    const iam = blocks.filter(({ type }) =>
      /_iam_(member|binding|policy|audit_config)$/u.test(type),
    );
    expect(iam.filter(({ type }) => !type.endsWith('_iam_member'))).toEqual([]);
    expect([...new Set(iam.map(({ type }) => type))].sort()).toEqual([
      'google_artifact_registry_repository_iam_member',
      'google_compute_instance_iam_member',
      'google_dns_managed_zone_iam_member',
      'google_iap_tunnel_instance_iam_member',
      'google_project_iam_member',
      'google_secret_manager_secret_iam_member',
      'google_service_account_iam_member',
      'google_storage_bucket_iam_member',
    ]);
    for (const match of all.matchAll(
      /module\s+"[^"]+"\s*\{[^}]*?source\s*=\s*"([^"]+)"/gu,
    )) {
      expect(match[1]).toMatch(/^\.\.?\//u);
    }
  });

  it('gives development, never production, its own DNS zone (2026-12-12)', () => {
    // Owner decision 2026-12-12: development's address is ephemeral, so the
    // VM writes its own A record at boot into a zone that holds only the
    // development name. The runtime may manage that one zone and no other.
    const zone = one('google_dns_managed_zone');
    expect(zone).toMatch(/count\s*=\s*local\.production\s*\?\s*0\s*:\s*1/u);
    expect(zone).toMatch(/dns_name\s*=\s*"\$\{var\.domain\}\."/u);
    expect(zone).toMatch(/visibility\s*=\s*"public"/u);
    const grant = one('google_dns_managed_zone_iam_member');
    expect(grant).toMatch(/count\s*=\s*local\.production\s*\?\s*0\s*:\s*1/u);
    expect(grant).toMatch(
      /managed_zone\s*=\s*google_dns_managed_zone\.development\[0\]\.name/u,
    );
    expect(grant).toMatch(/role\s*=\s*"roles\/dns\.admin"/u);
    expect(grant).toMatch(
      /member\s*=\s*"serviceAccount:\$\{google_service_account\.runtime\.email\}"/u,
    );
    // Terraform never writes the A record (the VM owns it). Its one record
    // is development's CAA, moved from the registrar when the name was
    // delegated (owner choice 2026-12-12): only Let's Encrypt may issue.
    const caa = one('google_dns_record_set');
    expect(caa).toMatch(/count\s*=\s*local\.production\s*\?\s*0\s*:\s*1/u);
    expect(caa).toMatch(
      /managed_zone\s*=\s*google_dns_managed_zone\.development\[0\]\.name/u,
    );
    expect(caa).toMatch(/type\s*=\s*"CAA"/u);
    expect(caa).toMatch(/rrdatas\s*=\s*\["0 issue \\"letsencrypt\.org\\""\]/u);
  });

  it("holds exactly one project-level role: the runtime's log writer", () => {
    // Owner decision 2026-10-27: the one approved exception (VM design
    // section 5); Google grants logging.logWriter only at project level.
    const project = one('google_project_iam_member');
    expect(project).toMatch(/role\s*=\s*"roles\/logging\.logWriter"/u);
    expect(project).toMatch(
      /member\s*=\s*"serviceAccount:\$\{google_service_account\.runtime\.email\}"/u,
    );
  });

  it('gives the deployer no way to act as the runtime or change the VM', () => {
    const deployer = blocks.filter(({ body }) =>
      /google_service_account\.deployer\.email/u.test(body),
    );
    expect(deployer.length).toBeGreaterThan(0);
    for (const { type, name, body } of deployer) {
      expect(body, `${type}.${name}`).not.toMatch(
        /roles\/(iam\.serviceAccountUser|iam\.serviceAccountTokenCreator|compute\.|iap\.)/u,
      );
      // The one exception, below: starting development's VM.
      if (name === 'deployer_starts_development') continue;
      expect(type, name).toMatch(
        /^google_(artifact_registry_repository|storage_bucket)_iam_member$/u,
      );
    }
    // Only the named human operator may act as the runtime (OS Login on an
    // instance with a service account needs it), and only it may log in.
    for (const role of [
      'roles/iam.serviceAccountUser',
      'roles/compute.osAdminLogin',
      'roles/iap.tunnelResourceAccessor',
    ]) {
      const grants = iamGrants(role);
      expect(grants.length, role).toBe(1);
      expect(grants[0], role).toMatch(
        /member\s*=\s*"user:\$\{var\.operator_email\}"/u,
      );
    }
  });

  it("lets the deployer start development's VM, and nothing more, never production's (2026-12-13)", () => {
    // Owner decision 2026-12-13: development runs on demand, so Deploy starts
    // it after pointing it at a new build, or by hand to wake it. A custom
    // role reads the VM's status and starts it; it cannot stop, change,
    // reset, log in to or act as anything on it.
    const role = one('google_project_iam_custom_role');
    expect(role).toMatch(/count\s*=\s*local\.production\s*\?\s*0\s*:\s*1/u);
    expect(role).toMatch(
      /permissions\s*=\s*\["compute\.instances\.get",\s*"compute\.instances\.start"\]/u,
    );
    const starts = ofType('google_compute_instance_iam_member').filter(
      ({ name }) => name === 'deployer_starts_development',
    );
    expect(starts).toHaveLength(1);
    const grant = starts[0]?.body ?? '';
    expect(grant).toMatch(/count\s*=\s*local\.production\s*\?\s*0\s*:\s*1/u);
    expect(grant).toMatch(
      /instance_name\s*=\s*google_compute_instance\.gateway\.name/u,
    );
    expect(grant).toContain(
      'role          = "projects/${local.project}/roles/${google_project_iam_custom_role.development_starter[0].role_id}"',
    );
    expect(grant).toMatch(
      /member\s*=\s*"serviceAccount:\$\{google_service_account\.deployer\.email\}"/u,
    );
    // The front door's is the only other grant of the starter role.
    expect(
      blocks
        .filter(
          ({ type, body }) =>
            type.endsWith('_iam_member') &&
            body.includes('development_starter'),
        )
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['deployer_starts_development', 'front_door_starts_development']);
  });

  it('runs the development front door as its own starter, with no secret (2026-12-13)', () => {
    const service = one('google_cloud_run_v2_service');
    expect(service).toMatch(/count\s*=\s*local\.front_door\s*\?\s*1\s*:\s*0/u);
    expect(all).toMatch(
      /front_door\s*=\s*!local\.production\s*&&\s*var\.front_door_image\s*!=\s*null/u,
    );
    expect(service).toMatch(
      /service_account\s*=\s*google_service_account\.front_door\[0\]\.email/u,
    );
    expect(service).toMatch(/image\s*=\s*var\.front_door_image/u);
    expect(service).toMatch(/min_instance_count\s*=\s*0/u);
    expect(service).toMatch(/max_instance_count\s*=\s*1/u);
    expect(service).toMatch(/cpu_idle\s*=\s*true/u);
    // Settings only: the VM path and its address. No secret, volume or VPC.
    expect(
      [...service.matchAll(/name\s*=\s*"([A-Z_]+)"/gu)].map(
        (match) => match[1],
      ),
    ).toEqual(['SIM_G_DEVELOPMENT_INSTANCE', 'SIM_G_UPSTREAM']);
    for (const forbidden of [
      'value_source',
      'secret',
      'volumes',
      'vpc_access',
    ]) {
      expect(service, forbidden).not.toContain(forbidden);
    }
    const grant =
      ofType('google_compute_instance_iam_member').find(
        ({ name }) => name === 'front_door_starts_development',
      )?.body ?? '';
    expect(grant).toMatch(/count\s*=\s*local\.front_door\s*\?\s*1\s*:\s*0/u);
    expect(grant).toMatch(
      /instance_name\s*=\s*google_compute_instance\.gateway\.name/u,
    );
    expect(grant).toMatch(
      /member\s*=\s*"serviceAccount:\$\{google_service_account\.front_door\[0\]\.email\}"/u,
    );
    // Its identity holds nothing else.
    expect(
      blocks.filter(
        ({ type, body }) =>
          type.endsWith('_iam_member') &&
          body.includes('google_service_account.front_door'),
      ),
    ).toHaveLength(1);
  });

  it('federates only the exact repository, branch, environment and workflow', () => {
    const provider = one('google_iam_workload_identity_pool_provider');
    for (const clause of [
      'assertion.repository_id == \\"${var.github_repository_id}\\"',
      'assertion.repository == \\"${var.github_repository}\\"',
      'assertion.ref == \\"refs/heads/main\\"',
      'assertion.environment == \\"${local.github_environment}\\"',
      'assertion.job_workflow_ref == \\"${var.github_repository}/.github/workflows/${local.github_workflow}@refs/heads/main\\"',
    ]) {
      expect(provider, clause).toContain(clause);
    }
    // Development deploys from deploy.yml; production only promotes, from
    // promote.yml, so neither environment's token works in the other's flow.
    expect(all).toContain(
      'github_workflow      = local.production ? "promote.yml" : "deploy.yml"',
    );
    // Development also deploys after CI passes on main; production only by hand.
    expect(all).toContain(
      'github_deploy_events = local.production ? ["workflow_dispatch"] : ["workflow_dispatch", "workflow_run"]',
    );
    expect(all).toContain(
      'github_event_clause  = "(${join(" || ", [for event in local.github_deploy_events : "assertion.event_name == \\"${event}\\""])})"',
    );
    expect(provider).toContain('local.github_event_clause,');
    expect(provider).toContain(
      'issuer_uri = "https://token.actions.githubusercontent.com"',
    );
    const federated = iamGrants('roles/iam.workloadIdentityUser');
    expect(federated).toHaveLength(1);
    expect(federated[0]).toMatch(/google_service_account\.deployer\.name/u);
  });

  it('ties the GitHub environment to the Terraform environment', () => {
    // Never a free input: a prod root set to "development" would let the
    // development workflow and its reviewers push to production.
    expect(all).not.toMatch(/variable\s+"github_environment"/u);
    expect(all).toMatch(
      /github_environment\s*=\s*local\.production\s*\?\s*"production"\s*:\s*"development"/u,
    );
    const federated = iamGrants('roles/iam.workloadIdentityUser');
    expect(federated[0]).toContain(
      '/attribute.environment/${local.github_environment}"',
    );
    // The federated principal set holds that one grant and nothing else.
    const viaPrincipalSet = blocks.filter(
      ({ type, body }) =>
        type.endsWith('_iam_member') && body.includes('principalSet://'),
    );
    expect(viaPrincipalSet).toHaveLength(1);
    // Secrets are readable by the runtime only.
    for (const body of iamGrants('roles/secretmanager.secretAccessor')) {
      expect(body).toMatch(
        /member\s*=\s*"serviceAccount:\$\{google_service_account\.runtime\.email\}"/u,
      );
    }
  });

  it('requires OS Login with two-step verification', () => {
    const instance = one('google_compute_instance');
    expect(instance).toMatch(/enable-oslogin\s*=\s*"TRUE"/u);
    expect(instance).toMatch(/enable-oslogin-2fa\s*=\s*"TRUE"/u);
  });

  it('recreates the instance-level grants with the instance (COS replacement)', () => {
    // Deleting an instance deletes its IAM policy; the name is unchanged, so
    // without a trigger Terraform would keep believing the grants exist.
    const grants = [
      ...ofType('google_compute_instance_iam_member'),
      ...ofType('google_iap_tunnel_instance_iam_member'),
    ];
    expect(grants.length).toBeGreaterThanOrEqual(3);
    for (const { type, name, body } of grants) {
      expect(nested(body, 'lifecycle')[0] ?? '', `${type}.${name}`).toMatch(
        /replace_triggered_by\s*=\s*\[\s*google_compute_instance\.gateway\.id\s*\]/u,
      );
    }
  });

  it('names the recent backup bucket exactly as the VM derives it', () => {
    const recent = ofType('google_storage_bucket').find(
      ({ name }) => name === 'recent_backups',
    );
    expect(recent?.body).toMatch(
      /name\s*=\s*"\$\{var\.project_id\}-sim-g-recent-backups"/u,
    );
    expect(
      readFileSync(
        join(repository, 'deploy', 'vm', 'host', 'bin', 'sim-g-host-env.sh'),
        'utf8',
      ),
    ).toMatch(
      /^export SIM_G_RECENT_BACKUP_BUCKET="\$\{project\}-sim-g-recent-backups"$/mu,
    );
  });

  it('keeps buckets private and the audit trail explicit', () => {
    for (const { name, body } of ofType('google_storage_bucket')) {
      expect(body, name).toMatch(/uniform_bucket_level_access\s*=\s*true/u);
      expect(body, name).toMatch(/public_access_prevention\s*=\s*"enforced"/u);
    }
    const logBuckets = new Map(
      ofType('google_logging_project_bucket_config').map(({ name, body }) => [
        name,
        body,
      ]),
    );
    expect([...logBuckets.keys()].sort()).toEqual(['audit', 'safety_review']);
    expect(logBuckets.get('audit')).toMatch(
      /retention_days\s*=\s*var\.audit_retention_days/u,
    );
    // Parental safety review events (SR-10): their own bucket, retention an
    // owner input, locked in production only.
    expect(logBuckets.get('safety_review')).toMatch(
      /retention_days\s*=\s*var\.safety_review_retention_days/u,
    );
    expect(logBuckets.get('safety_review')).toMatch(
      /locked\s*=\s*local\.production\b/u,
    );
    const sinks = new Map(
      ofType('google_logging_project_sink').map(({ name, body }) => [
        name,
        body,
      ]),
    );
    expect([...sinks.keys()].sort()).toEqual(['audit', 'safety_review']);
    expect(sinks.get('audit')).toMatch(/family_brain_audit/u);
    expect(sinks.get('safety_review')).toMatch(
      /filter\s*=\s*local\.safety_review_filter\b/u,
    );
    expect(all).toContain(
      'jsonPayload.eventType=~\\"^safety_review\\\\\\\\.\\"',
    );
    for (const body of sinks.values()) {
      expect(body).not.toMatch(/disabled\s*=\s*true/u);
    }
    for (const metric of telemetryMetricNames) {
      expect(all, metric).toContain(`"${metric}"`);
    }
  });

  it('keeps audit lines out of _Default, so no copy outlives the audit retention', () => {
    const exclusion = one('google_logging_project_exclusion');
    expect(exclusion).toMatch(/family_brain_audit/u);
    expect(exclusion).not.toMatch(/disabled\s*=\s*true/u);
  });

  it('pages on disk usage above 80 % (VM design section 11)', () => {
    expect(all).toContain('"disk_usage_high"');
  });

  it('emails the owner when reconciliation finds records to decide (2026-11-10)', () => {
    expect(all).toContain('"reconciliation_needed"');
  });

  it('tells the owner in every alert email what it means and what to do (2026-11-17)', () => {
    const policies = ofType('google_monitoring_alert_policy');
    expect(policies.map(({ name }) => name).sort()).toEqual([
      'copy_failed',
      'health',
      'ops_event',
      'recent_backup_missing',
      'safety_review_logging_changed',
      'safety_review_started',
    ]);
    // The offsite copy's one alert lives in its own module (2026-12-04).
    const moduleOf = (policy: string) =>
      join(
        infrastructure,
        'modules',
        policy === 'copy_failed' ? 'offsite' : 'vm',
      );
    const opsEvents = [
      ...(/ops_events\s*=\s*\[([^\]]*)\]/u.exec(all)?.[1] ?? '').matchAll(
        /"([a-z_]+)"/gu,
      ),
    ].map((match) => match[1] ?? '');
    expect(opsEvents.length).toBeGreaterThan(0);

    for (const { name, body } of policies) {
      const documentation = nested(body, 'documentation');
      expect(documentation, name).toHaveLength(1);
      const block = documentation[0] ?? '';
      expect(block, name).toMatch(/mime_type\s*=\s*"text\/markdown"/u);
      // A static subject: Cloud Monitoring documentation variables cannot
      // read labels added to log-based metrics, so no event name here.
      const subject = /subject\s*=\s*"([^"]+)"/u.exec(block)?.[1] ?? '';
      expect(subject, name).toMatch(
        name === 'copy_failed'
          ? /^SIM-G offsite: /u
          : /^SIM-G \$\{var\.environment\}: /u,
      );
      expect(subject, name).not.toContain('$${');
      expect(subject.length, name).toBeLessThanOrEqual(200);

      const file =
        /content\s*=\s*file\("\$\{path\.module\}\/([^"]+\.md)"\)/u.exec(
          block,
        )?.[1];
      expect(file, name).toBeDefined();
      const content = readFileSync(join(moduleOf(name), file ?? ''), 'utf8');
      // The API limit is 8,192 characters; email is the only channel.
      expect(content.length, name).toBeLessThanOrEqual(8192);
      expect(content, name).toMatch(/what it means/iu);
      expect(content, name).toMatch(/what to do/iu);
      // No identifiers: no email address, link, host or template variable.
      expect(content, name).not.toMatch(
        /[\w.+-]+@[\w-]+\.\w|https?:|\$\{|\.com\b|\.dev\b|\.app\b/u,
      );
      const runbooks = [
        ...content.matchAll(/`((?:docs|infra)\/[^`]+\.md)`/gu),
      ].map((match) => match[1] ?? '');
      expect(runbooks.length, name).toBeGreaterThan(0);
      for (const runbook of runbooks) {
        expect(existsSync(join(repository, runbook)), runbook).toBe(true);
      }
      if (name === 'ops_event') {
        for (const event of opsEvents) {
          expect(content, event).toContain(`\`${event}\``);
        }
      }
    }
  });

  it("grants each environment's state bucket only to its operator and deployer", () => {
    const grants = ofType('google_storage_bucket_iam_member').filter(
      ({ body }) => /bucket\s*=\s*var\.state_bucket/u.test(body),
    );
    expect(
      grants.map(({ body }) => [
        /role\s*=\s*"([^"]+)"/u.exec(body)?.[1],
        /member\s*=\s*"([^"]+)"/u.exec(body)?.[1],
      ]),
    ).toEqual([
      ['roles/storage.objectAdmin', 'user:${var.operator_email}'],
      [
        'roles/storage.objectViewer',
        'serviceAccount:${google_service_account.deployer.email}',
      ],
    ]);
  });

  it("lets only production's deployer read the development images, when named", () => {
    const grants = ofType(
      'google_artifact_registry_repository_iam_member',
    ).filter(({ name }) => name === 'production_deployer_reads');
    expect(grants).toHaveLength(1);
    const body = grants[0]?.body ?? '';
    expect(body).toMatch(
      /count\s*=\s*!local\.production && var\.production_deployer_email != null \? 1 : 0/u,
    );
    expect(body).toMatch(/role\s*=\s*"roles\/artifactregistry\.reader"/u);
    expect(body).toContain('serviceAccount:${var.production_deployer_email}');
  });
});
