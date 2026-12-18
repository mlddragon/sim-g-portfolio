# Production promotion

Production runs only images that development validated, copied by digest,
never rebuilt (VM design section 10). The `Promote` workflow
(`.github/workflows/promote.yml.example`) does it, by hand, from `main`, in the
`production` GitHub environment. Production's workload identity federation
accepts only that workflow, and development's only `deploy.yml`.

Releases go dev-first (owner ruling 2026-12-10): the candidate runs on
development and passes QA before Promote, under a merge freeze, and
development otherwise runs exactly production's digests. See
[Dev-first releases and dev/prod parity](dev-first-releases.md).

## One-time setup (owner)

1. **The `production` GitHub environment:** add yourself as a required
   reviewer, allow deployments from `main` only, and set its five variables.
   **On GitHub Free (this repository, private) neither protection rule is
   available** (Pro would add only the branch rule). Owner ruling
   (2026-11-17): stay on Free; only the owner dispatches `Promote`, and
   Claude never dispatches it, approves it or pushes to `main`. The owner's
   merge of the promotion record plus the owner's own dispatch stand in for
   the reviewer approval; federation still requires this repository,
   `main`, the `production` environment, `promote.yml@main` and a manual
   dispatch. The variables:
   - `GCP_WORKLOAD_IDENTITY_PROVIDER` and `GCP_DEPLOYER_SERVICE_ACCOUNT`, from
     the production Terraform outputs;
   - `SIM_G_REGISTRY` and `SIM_G_DEPLOY_BUCKET`, production's;
   - `SIM_G_SOURCE_REGISTRY`, development's repository
     (`<region>-docker.pkg.dev/<dev project>/sim-g`).
2. **The gateway configuration secret (overnight releases, part 3):** once
   production's host layer reads the release's configuration line (the
   apply and reboot that install the weekly release window), add the
   environment secret `SIM_G_GATEWAY_CONFIG` holding production's
   `gateway.json` exactly as it should be served. It holds only references
   and handles, never secret values, but its Notion and Drive IDs stay off
   the repository. From then on every Promote ships it with the release
   (see step 4). Change the configuration by editing the secret and
   promoting; never edit `gateway.json` on the VM, or the next release
   replaces it. **Do not set it earlier:** an older watcher refuses a
   release that names a configuration (it deploys nothing).
3. **Let production's deployer read the dev images:** set
   `production_deployer_email` (production's `fbg-deployer@…` account) in the
   development root, and apply development. It grants
   `roles/artifactregistry.reader` on the dev repository and nothing else.

## Each promotion

1. **Validate in development.** The dev deploy prints the four `SIM_G_*_IMAGE`
   lines for its commit in its Summary, and publishes the same digests, the
   commit and CI's run id as the run's `sim-g-release` artifact (kept 90
   days). Run the manual checks against that deployment.
2. **Write the manual-readiness record**,
   `docs/evidence/<date>-production-readiness.md`: the gateway digest, who
   checked, when, and the result of each manual row that applies
   (`ACCEPTANCE-MATRIX.md`, M01 to M12). It must contain the gateway digest,
   and a line `Dev QA: passed <YYYY-MM-DD> by <tester> on <gateway digest>`
   for a development QA pass on that digest; Promote refuses without it,
   except `when: now` with `Dev QA: waived (<reason>)` (emergencies, the
   owner's typed OK).
   From the promotion that enables parental safety reviews (Phase 3) on, and
   after any alerting change, it also records a passing
   `pnpm safety-review:readiness` and the notification drill
   ([safety review runbook](safety-review.md), SR-9).
3. **Write the promotion record**, `deploy/promotion/production.json`, and
   merge both through a pull request:

   ```json
   {
     "sourceCommit": "<the 40-character commit the dev deploy built>",
     "ciRunId": 123456789,
     "images": {
       "family-brain-gateway": "sha256:…",
       "sim-g-postgres": "sha256:…",
       "nginx-unprivileged": "sha256:…",
       "certbot": "sha256:…"
     },
     "manualReadiness": "docs/evidence/<date>-production-readiness.md"
   }
   ```

   `ciRunId` is CI's successful run for a push of `sourceCommit` to `main`
   (it runs verify, acceptance, integration and the container checks).

   Write it from the Deploy run rather than by hand. It needs only GitHub
   read access (`gh` signed in, or `GH_TOKEN`), no Google sign-in:

   ```sh
   scripts/deploy/write-promotion-record.sh <deploy-run-id> \
     docs/evidence/<date>-production-readiness.md
   ```

   It checks that the run is a successful `Deploy` on `main`, that its
   `sim-g-release` artifact names the run's own commit and four well-formed
   digests, and that the CI run succeeded for a push of that commit to
   `main`, then writes the record and prints the gateway digest for the
   readiness record. It writes nothing if any check fails. Deploy runs from
   before the artifact existed (before 2026-12-08), or that skipped because
   `main` had moved on, have no artifact: use a newer run, or read the
   digests from that run's Summary.

   For an image-only release (only the gateway changed), add
   `--gateway-only`: the record takes the run's gateway digest and keeps the
   PostgreSQL, nginx and certbot digests of the record on `main`, so the
   watcher installs it alone with no `host.env` switch. The script refuses
   unless the run's commit descends from that record's commit and nothing
   under `deploy/vm/postgres/` or `deploy/vm/edge/` changed in between.
   Promote does not copy again an image production already holds, so the
   kept digests do not need to still exist in development.

4. **Dispatch `Promote`** from `main` (the owner only), and approve it as the
   reviewer where a reviewer is configured. Choose `when`: `window` (the default) stages
   the release for the Saturday 1:00 AM window, `now` deploys it within
   minutes (emergencies), `hold` cancels a staged release
   ([weekly production releases](overnight-releases.md)). The job:
   1. refuses anything but `main`;
   2. checks the record: four well-formed digests, CI run `ciRunId` succeeded
      for a push of `sourceCommit` on `main`, and the readiness record names
      the gateway digest;
   3. federates as production's deployer;
   4. copies each image from the dev repository by digest
      (`docker buildx imagetools create --prefer-index=false`, a carbon copy),
      checks the digest arrived; with `SIM_G_GATEWAY_CONFIG` set, it checks
      the document is a production configuration and uploads it as
      `family-brain-gateway/config/<sha256>.json`; then it writes the
      timing, the production release pointer (all four digests, and
      `gateway-config=sha256:<hash>` when shipped) and the gateway-only
      pointer. The step summary names the configuration's hash.
5. **The VM's watcher** pulls every changed image, checks them (no
   PostgreSQL major-version change, certbot runs, nginx accepts the
   configuration), migrates and applies the new PostgreSQL image's grants
   after a fresh backup, then restarts PostgreSQL with the gateway, the
   gateway, and the ingress in that order, restoring every previous image if
   anything fails ([VM host layer](vm-host.md)). Copy the printed
   `SIM_G_*_IMAGE` lines into the production restore record.

   **Until the release-aware host layer is on the production VM** (a reviewed
   Terraform apply and a reboot or COS image replacement; see below), the
   watcher there follows the gateway pointer alone. A promotion that changes
   the PostgreSQL, nginx or certbot digest then still needs the supervised
   `host.env` switch: a fresh daily backup, switch the `SIM_G_*_IMAGE` lines,
   restart the affected units, and re-run `sim-g-migrate.service` for new
   grants.

## Installing the release-aware watcher (owner, once per environment)

The watcher ships in the host layer (`user-data`), not in an image. After the
change is merged:

1. **Development:** a reviewed `terraform apply` of the development root
   updates the VM's metadata; reboot the VM (or replace it with the next COS
   image). The next dev deploy then rolls out all four images: check the
   watcher's `deploy_completed` line names the changed `components`, and
   that `host.env` names the four digests the deploy printed.
2. **Production:** the same apply in the production root, then a reboot in
   the Sunday 03:00 America/New_York window, or as part of the next COS image
   replacement ([COS image replacement](cos-image-replacement.md)). The first
   promotion after that needs no manual `host.env` switch.

## Rollback

Promote the previous record again (revert the record's pull request, then
dispatch `Promote`). The previous images are already in production's
repository, which never removes images automatically; copying them is a
no-op and the pointers move back, so the watcher returns all four images.
Migrations are forward-only and the runtime grants additive, so the previous
images stay compatible. A PostgreSQL major-version change is never rolled out
or back automatically.
