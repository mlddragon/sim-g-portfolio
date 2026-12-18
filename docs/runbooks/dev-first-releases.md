# Dev-first releases and dev/prod parity

Owner rulings, 2026-12-10. Nothing reaches production before the same commit
ran on development, and development matches production in everything but its
data. This runbook says what must match, what is meant to differ, how a
release moves, and how to check parity. The weekly automated window is
designed separately (overnight releases); this is the rule it follows.

## The rule

- Development and production run the same code, cloud setup (Terraform
  modules), VM startup setup (cloud-init user-data and the whole host layer)
  and settings shape. Only the data differs.
- Code, Terraform, settings and `host.env` changes run on development first,
  as the same commit, and only then go to production. No direct production
  pushes.
- Between releases, development runs exactly the digests production runs.
  Merges that change only prose (the paths in [What does not redeploy
  development](#what-does-not-redeploy-development)) leave development alone.

## Meant to differ

The parity check skips these.

| Area                                                            | Development                                                    | Production                                                              |
| --------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Data, identities, IDs, secret values, backup key, OAuth clients | its own                                                        | its own                                                                 |
| Running time                                                    | on demand: see [Development on demand](#development-on-demand) | always on                                                               |
| Start permission                                                | the deployer may read its VM's status and start it             | none: no deploy identity can start or stop it                           |
| Front door                                                      | a Cloud Run service that wakes it for the QA connector         | none: ChatGPT calls the VM's own name                                   |
| Connector access tokens                                         | 4 hours, so ChatGPT's background renewals wake it rarely       | 15 minutes                                                              |
| Health and recent-backup alerts                                 | exist, switched off (it sleeps when idle)                      | on                                                                      |
| Protection                                                      | none                                                           | PREVENT lifecycle, deletion protection, locked safety-review log bucket |
| Address                                                         | ephemeral IP; registers its own name at boot                   | static IP in the registrar's DNS                                        |
| Alert recipients                                                | the owner's two addresses                                      | both parents                                                            |
| How images arrive                                               | built on each merge that changes more than prose               | copied by Promote, never rebuilt                                        |
| Offsite backup copy                                             | none                                                           | daily copy (once approved)                                              |
| Roots                                                           | a few fictional test roots                                     | the family's roots                                                      |

## Must match

- COS image (both `cos-129-19506-625-45` on 2026-12-10) and the e2-micro
  machine type.
- The host layer: every unit, timer and script under `deploy/vm/host/`, as
  delivered by the Terraform user-data.
- Settings limits, timeouts and feature switches (`requireChatgptConnector`
  and per-root fields follow production's shape).
- Alerts, backups, backup checks and 365-day log retention exist on
  development too.

## Development on demand

Owner decision 2026-12-13. Development runs only while someone uses it, for
about USD 1 to 2 a month instead of about USD 10 always on.

- **Stops itself** once nobody has used it for 30 minutes
  (`sim-g-idle-minutes`), after 10 minutes when nobody has used it since it
  booted (`sim-g-idle-unused-minutes`, owner decision 2026-12-15), and after
  12 hours of uptime whatever the traffic (`sim-g-session-limit-hours`). The
  idle clock starts at boot and again when a deploy restarts the gateway.
  Use is a tool call, a sign-in, confirmation or safety-review page, or an
  operations API call. Liveness checks, unknown routes, 401 answers, OAuth
  discovery, sign-in renewals, MCP handshakes and tool lists are not, so
  uptime checks, the release smoke checks, scanners and ChatGPT's own
  background traffic never keep it awake. ChatGPT renews the QA connector's
  sign-in each time its access token runs out, even when nobody uses it,
  and each renewal wakes development through the front door; such a wake
  ends after 10 minutes instead of 30. With 15-minute tokens that was about
  every 20 minutes (2026-12-15 to 12-17: 100 wakes in 47 hours, 99 of them
  unused), so development's access tokens last 4 hours (owner decision
  2026-12-17), about 6 renewals a day. Use since boot is
  remembered in `/run` across gateway restarts. A deploy, backup, certificate
  renewal or release step still running after a minute delays the stop to
  the next check (a routine deploy poll, a few seconds every 2 minutes, no
  longer does). The reason line (`session_idle_reached` or
  `session_limit_reached`) is shipped to Cloud Logging before power-off.
  `sim-g-session-limit.sh` checks every 5 minutes; on production none of
  the metadata attributes exists and it does nothing.
- **Starts** when Deploy runs for a merge that builds: it starts the VM
  before building, so the VM boots while the images build and its deploy
  watcher picks up the new build. A start failure after a merge only warns;
  the build still deploys.
- **Wake by hand:** GitHub, Actions, Deploy, Run workflow on `main` with
  **wake** ticked. It builds nothing and needs no CI result, starts the VM
  and says so in the run summary. SIM-G answers about 3 minutes later
  (boot, then DNS with a 60-second TTL). Claude can dispatch it too.
- **Keep it up longer:** the operator writes an RFC 3339 UTC time, after the
  owner approves, to `/mnt/disks/data/sim-g/session-until` (root-owned, not
  writable by others); both limits wait until then.
- **Permission:** the deployer holds the custom role
  `simGDevelopmentStarter` (`compute.instances.get`,
  `compute.instances.start`) on development's VM only
  (`infra/google/modules/vm/on-demand.tf`).

One-time setup, after the development apply that adds it:

1. `terraform output -json gateway` in the development root lists
   `development_instance` (`projects/<project>/zones/<zone>/instances/<name>`).
2. Set it as the variable `SIM_G_DEVELOPMENT_INSTANCE` in the GitHub
   `development` environment. Until it is set, Deploy builds as before and
   warns that it did not start development; a wake fails.

### The front door: ChatGPT wakes development

Owner decisions 2026-12-13. ChatGPT's QA connector calls a small Cloud Run
service, the front door (`src/front-door`, `infra/google/modules/vm/front-door.tf`),
instead of development's own name:

- **While development runs**, every request passes through unchanged, to
  the VM's current address with TLS checked against development's own name
  (no wait for DNS after a wake).
- **While it sleeps**, a sign-in renewal, an MCP call carrying a token, or a
  sign-in, confirmation or safety-review page starts it, and gets a 503
  with `Retry-After` saying it is starting and to try again in about 3
  minutes. Anything else (scanners, uptime checks) is told it is asleep and
  starts nothing. It asks for a start at most once a minute and six times
  an hour.
- **The first call after a nap fails once, by design** (owner choice
  2026-12-13). ChatGPT's first request after a nap is an MCP call carrying
  a token or, once the token has run out, a sign-in renewal, which only
  development can answer. The front door never holds, answers or
  replays a renewal: refresh tokens rotate, and a renewal ChatGPT gave up on
  would end its sign-in. Tested on QA3 on 2026-12-13: a failed renewal
  keeps the sign-in, and the next call after the wake renews it without a
  reconnect. Testers (Tester included) retry once after about 3 minutes.
- **What it is not:** it never answers for development (no token, tool list
  or tool result of its own), holds no secret, and logs only the route
  class, outcome and timing, never a path, query, header or body.

One-time setup, in order:

1. The merge that adds it builds the image; Deploy's run summary shows
   `front_door_image = "<registry>/sim-g-front-door@sha256:..."`. Later
   merges rebuild it only when the front door itself changes.
2. Add that line to the development Terraform inputs and apply (the owner's
   typed go). `terraform output -json gateway` then lists `front_door_url`
   (`https://sim-g-front-door-<number>.<region>.run.app`).
3. Development's connector issuer becomes the front door: in development's
   gateway settings set `chatgptConnector.issuer` to `front_door_url` and
   `resource` to `<front_door_url>/mcp` (development only; production keeps
   its own name). Sign-in links and ChatGPT's renewals then go through the
   front door.
4. Add `<front_door_url>/oauth/google/callback` to the authorized redirect
   URIs of development's Google web client (Google Cloud console, Google
   Auth Platform, Clients, the development client). Google says a change
   takes 5 minutes to a few hours.
5. Create the admin plugin "SIM-G QA4" at `<front_door_url>/mcp` with
   development's ChatGPT client (plugin addresses cannot be edited, so QA3
   is retired), connect, and run one search.

Done 2026-12-14: front door at `https://sim-g-front-door-ldhpmm5zvq-uc.a.run.app`,
QA4 connected, and a cold start passed (a renewal woke development; ChatGPT's
own retry about 3 minutes later succeeded with the same sign-in). Lessons:

- **One ChatGPT callback per plugin.** Each admin plugin gets its own
  redirect address (`https://chatgpt.com/connector/oauth/<id>`, shown on the
  plugin's OAuth configuration screen), and development accepts exactly one
  (`chatgptConnector.chatgptClient.redirectUri`). A new or recreated plugin
  needs that setting changed and the gateway restarted, or every sign-in
  fails; ChatGPT shows that as "invalid server URL".
- **The right Google client.** The callback goes on the client whose ID is
  development's `identity.audience`, in the development project; the
  Google Cloud console opens the last project and account used, so check
  both. Google checks the redirect before it offers an account, so a
  mismatch fails at once with whatever account the browser holds.
- **No `/healthz` through the front door.** Cloud Run reserves paths ending
  in `z` on `run.app` addresses and answers them itself (404), so health
  checks go to development's own name.
- **Development's SSH needs a code.** OS Login's 2-step check on
  development offers codes (security key, authenticator, text), not a phone
  prompt, so the operator opens the SSH connection in a terminal:
  `gcloud compute ssh family-brain-gateway --zone us-central1-a --project <development project> --tunnel-through-iap -- -o ControlMaster=yes -o ControlPath=$HOME/.ssh/sim-g-dev.sock -o ControlPersist=2h -fN`.

## Development's own DNS name

Owner decision 2026-12-12. Development's IP changes on every boot, and a
name that points nowhere keeps ChatGPT from reaching or managing the
development app. A reserved address would cost about USD 7 a month while
development is stopped, so instead:

- Terraform gives development, never production, a Cloud DNS zone holding
  only development's own name (`google_dns_managed_zone.development`,
  about USD 0.20 a month), and lets the runtime manage that one zone.
- The VM learns the zone from the `sim-g-dns-zone` metadata attribute and,
  at every boot, `sim-g-dns-register.service` sets the zone's A record to
  its current address (TTL 60), before the certificate needs the name. On
  production the attribute is absent and the script does nothing.
- The registrar (Squarespace) delegates only development's name to that
  zone with NS records; production's record and everything else stay there.

One-time setup, after the first development apply:

1. `terraform output -json gateway` in the development root lists
   `dns_name_servers` (four Google name servers).
2. In Squarespace, on the domain's DNS settings, add a custom record of
   type NS for development's name (the label below the domain) to each of
   the four servers, with DNSSEC off for that name. Remove any A record
   Squarespace still holds for the same name.
3. Boot development and check `dns_record_updated` (or
   `dns_record_current`) in its log, then that the name resolves to the
   VM's address. Delegation can take up to 48 hours to spread.

Development still has to be running for ChatGPT to enable or manage its
app: while it is stopped the name points at a released address.

## Release steps

1. Work during the week; merge when ready. Each code merge builds new images
   and points development at them (development is usually stopped; it picks
   them up when it boots).
2. Write the promotion record from that Deploy run
   (`scripts/deploy/write-promotion-record.sh`) and merge it. The record is
   prose to Deploy, so development stays on the candidate.
3. No separate production OK (owner ruling 2026-12-13): the owner's OK to
   merge, plus a passing development QA round on the candidate, approves it
   for that weekend's window. **Merge freeze** starts when development boots
   for QA and lasts until production is done.
4. Wake development (it also starts on the candidate's merge); run
   `scripts/deploy/check-release-parity.sh`: it should
   say development is **ahead** (the candidate) or **in sync**. Apply any
   pending Terraform on development and check `terraform plan` is clean for
   it. Soak, then Tester (later Duet) runs her QA round on development.
5. QA passes: add `Dev QA: passed <YYYY-MM-DD> by <tester> on <gateway
digest>` to the readiness record (Promote refuses without it), and
   production goes (Promote, plus any Terraform apply already run on
   development). QA fails: fix and wait for the next window. In an
   unattended window any Tester failure means wait, unless the owner approved
   going anyway before bed.
6. After production: `check-release-parity.sh` says **in sync**; Tester's
   post-check runs on production.

## What does not redeploy development

`scripts/deploy/deploy-scope.sh` compares the commit Deploy is about to build
with the last commit it deployed (the newest live `sim-g-release` artifact).
If every changed file is in CI's own pull-request skip list, Deploy stops
before signing in to the cloud:

- `docs/**`
- `*.md` at the top level
- `.github/ISSUE_TEMPLATE/**`, `.github/pull_request_template.md`
- `deploy/promotion/production.json`

Anything else, a failed or diverged compare, no live artifact, or a run
started by hand builds and repoints development. A contract test keeps the
list equal to `ci.yml`'s.

## Checking parity

| What           | How                                                                                                          | Expected between releases |
| -------------- | ------------------------------------------------------------------------------------------------------------ | ------------------------- |
| Image digests  | `scripts/deploy/check-release-parity.sh` (on the Mac; artifact downloads are blocked in the cloud container) | `in sync` (exit 0)        |
| Terraform      | `terraform plan -detailed-exitcode` in each environment root, with that environment's private inputs         | exit 0 on both            |
| Host layer     | both VMs booted from the same user-data commit (the plan above shows a pending user-data change)             | no user-data diff         |
| Settings shape | compare the two private settings files key by key, skipping the meant-to-differ table                        | same keys and limits      |
| COS image      | `gcloud compute instances describe` in each project                                                          | same image                |

## Known gaps

- **Gateway-only records.** `--gateway-only` keeps production's older
  PostgreSQL, nginx and certbot digests, while development runs the ones its
  last build made, so the parity check reports those three as differing even
  when their inputs did not change. Builds are not reproducible, so a rebuild
  always gives new digests. Fix options: promote all four images every
  release (needs the host digest switch the overnight design adds), or have
  `push-images.sh` reuse the previous digest of an image whose inputs did not
  change.
- **Terraform drift and settings shape** are checked by hand from the
  private operator toolkit; the settings files hold IDs and stay out of the
  repository.
