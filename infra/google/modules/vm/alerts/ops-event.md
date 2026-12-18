# What it means

SIM-G wrote an operational event: something on the server needs a person.
This email names the event in its **event** label. If the label is empty,
open the incident from this email and follow its link to the log entry. The
log entry also gives a fixed **reason** code. Events are counted in
5-minute windows, so another email means it happened again.

Find the event below. Nothing in this email is family content.

# What to do

## Records to decide (owner)

- `root_nesting_violation`: a Notion page or Drive folder registered as a
  Brain root now sits somewhere the reviewed nesting table does not allow
  (for example Family Shared dragged into someone's personal section), or
  its place can no longer be seen. SIM-G stopped serving that root and the
  root around it until the gateway restarts. Move the page or folder back,
  or change the area map with a reviewed change, then restart the gateway;
  startup refuses to serve until the layout is allowed. The
  `brain_area_report` line shows which areas are affected. See
  `docs/runbooks/configuration.md`.
- `reconciliation_needed`: a record in a SIM-G root was changed or created
  outside SIM-G, or SIM-G no longer knows a change after a restore. SIM-G
  will not change that record until you decide. In ChatGPT, ask @SIM-G to
  list approvals. For each finding, approve to adopt it (SIM-G then sends a
  browser confirmation link: confirm it as yourself) or decline to dismiss
  it (the record stays read-only through SIM-G). A daily reminder repeats
  while a finding older than a day stays open. See
  `docs/engineering/2026-11-10-reconciliation-design.md`, sections 5 and 6.

## Backups and the database

- `backup_failed`: the daily or pre-migration backup failed. Older backups
  are still there. Read the reason and follow
  `docs/runbooks/backup-and-restore.md`. Do not deploy or migrate until a
  backup succeeds.
- `backup_stale`: no 15-minute backup has succeeded for over 35 minutes, so
  recent changes are not yet copied off the server. Usually the database is
  stopped or restarting. Check for a `postgres_failed` email too, then
  follow `docs/runbooks/backup-and-restore.md`. If the log entry says
  `"tier":"daily"`, no daily backup has succeeded for over 26 hours: the
  35-day copies have stopped growing although 15-minute backups may still
  run. Look for a `backup_failed` email, then follow the same runbook
  (Daily staleness).
- `postgres_failed`: the database did not start or stopped, so SIM-G cannot
  answer. The server retries every 5 minutes. If it keeps failing, follow
  `docs/runbooks/vm-host.md` (Checks).
- `database_idle_client_error`: the database closed an idle connection and
  SIM-G replaced it. Usually harmless after a database restart. Act only if
  it repeats often: `docs/runbooks/configuration.md`.
- `disk_usage_high`: a disk is over 80 % full, or its usage could not be
  read. The log entry names the disk. Free space or plan a larger disk
  before it fills: `docs/runbooks/vm-host.md`.
- `data_disk_failed`: the data disk did not mount, so nothing else starts.
  Follow `docs/runbooks/vm-host.md` (Restore after a data-disk or VM loss).

## The gateway

- `startup_failed`: SIM-G refused to start, for the fixed reason in the log
  entry (usually its configuration or a secret). Nothing is served until it
  is fixed: `docs/runbooks/configuration.md`.
- `gateway_failed`: the server could not run SIM-G, for example because its
  configuration is missing: `docs/runbooks/vm-host.md`.
- `audit_delivery_deferred`: some audit events could not be sent to Cloud
  Logging this time. They stay safe in the database and are retried. Act
  only if it repeats for an hour: `docs/runbooks/audit-delivery.md`.
- `audit_delivery_failed`: a pass sending audit events failed. The events
  stay in the database and are retried. If it continues, follow
  `docs/runbooks/audit-delivery.md`.

## Deploys and migrations

- `deploy_failed`: a new SIM-G version did not go live. The reason says
  which step failed; when the new version was unhealthy, the previous one
  was put back. Check SIM-G answers, then follow
  `docs/runbooks/vm-host.md` (Deploying a new gateway image) and
  `docs/runbooks/production-promotion.md`. Only you dispatch Promote.
- `migrate_failed`: a database migration or its backup failed, and the
  running version is unchanged: `docs/runbooks/database-migrations.md`.

## Weekly releases (Saturday 1:00 AM, America/New_York)

Read these in the morning; none needs action at night. See
`docs/runbooks/overnight-releases.md`.

- `release_completed`: the staged release went live and passed the smoke
  checks, the canary reads included. The entry gives the outage in seconds. If the tool list changed,
  press Refresh on the ChatGPT connector; then check Tester's report.
- `release_watch_passed`: the watch hour (until 2:15 AM) found nothing
  wrong. It says how Tester's 1:30 round went: `passed`, `absent` (she made
  no calls; check her scheduled task) or `not_graded`, with her call and
  failure counts.
- `release_rolled_back`: the release failed its checks, ran past the
  10-minute outage limit, failed two smoke or canary runs in a row during
  the watch hour (`watch_...`), or more than one in five of Tester's calls
  failed on SIM-G's side (`tester_errors`). The previous version is serving
  again. The reason names the failed check. The release is rejected and
  will not be retried; fix it and stage a new one.
- `release_rollback_failed`: the rollback itself did not pass the smoke
  checks. The server is held in maintenance (no restarts or deploys) until
  someone looks. Check SIM-G answers, then follow
  `docs/runbooks/overnight-releases.md` (Failed rollback).
- `release_aborted`: the release did not start: a stale backup, a failed
  root probe or image check, or a failed pull. Nothing changed. The reason
  says which.
- `release_skipped`: the window found the server in maintenance, or the
  staged release cancelled or already rejected. Nothing changed.

## The server itself

- `host_env_failed`: the server's settings file is missing or invalid, so
  its services cannot start.
- `networks_failed`: the server's private container networks could not be
  set up.
- `firewall_failed`: the server's firewall rules could not be set, so no
  container starts (fail-closed).
- `edge_failed`: the web front end could not start, so SIM-G is not
  reachable.
- `certificate_renewal_failed`: the HTTPS certificate could not be obtained
  or renewed. It retries twice a day; act before it expires:
  `docs/runbooks/ingress.md`.
- `log_ship_failed`: the server could not send its own logs to Cloud
  Logging, so other alerts may be missing until it recovers.

For these, the server retries every 5 minutes. If the email repeats, follow
`docs/runbooks/vm-host.md` (Units and Checks).
