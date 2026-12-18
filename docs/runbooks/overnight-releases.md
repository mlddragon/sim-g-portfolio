# Weekly production releases (Saturday 1:00 AM)

Owner decisions (2026-12-10): production changes once a week, in a window at
Saturday 1:00 AM America/New_York (Friday night). Owner ruling 2026-12-13:
there is no Friday go/no-go. A merge the owner OKs goes to development, and
once its development QA passes it is approved for that weekend's window; any
number of merges can go, or none ([dev-first releases](dev-first-releases.md)).
Promote refuses a release whose readiness record has no
`Dev QA: passed <YYYY-MM-DD> by <tester> on <gateway digest>` line for the
exact gateway digest; only `when: now` (the emergency path, with the owner's
typed OK) may carry `Dev QA: waived (<reason>)` instead.
The window runs unattended: a 10-minute outage limit, automatic rollback,
and nothing wakes the owner. He reads the outcome in the morning (the alert
email and Claude's note). Emergency fixes may still go out at once, with
his typed OK.

Production's host layer has included the release window since the
2026-12-10 Terraform apply and reboot, so Promote's `when` input defaults to
`window`. Choosing `now` is the emergency path and needs the owner's typed OK.

## Staging a release (daytime)

1. The usual promotion record PR ([production promotion](production-promotion.md)),
   merged after the owner's OK.
2. Dispatch **Promote** with `when: window`. It copies the digests and writes
   two objects to production's deploy bucket, in this order:
   - `family-brain-gateway/release.window`: `window <release id>`;
   - `family-brain-gateway/release`: the four digests.

   The step summary names the release id. Production keeps serving the
   running images: a timer run of the watcher never deploys a window release.

3. A newer record staged later replaces it (releases are cumulative).

To cancel before 00:30 Saturday, dispatch Promote again with `when: hold`
(same record): the watcher then never deploys it. The next staged record
replaces the hold.

## What the window does

| Time (America/New_York) | Unit                            | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sat 00:30               | `sim-g-release-preflight`       | Nothing users see changes. Requires a daily backup newer than 26 hours. The watcher pulls the staged images and checks them (PostgreSQL major, certbot, nginx). The new gateway image runs the root probe (`node dist/probe-cli.js`: startup up to the providers, no database, no port, no writes) against the served configuration. A pass records the release and its root count.                                                                          |
| Sat 01:00               | `sim-g-release-switch`          | Records the running images, then the watcher deploys (fresh backup, migrations, restarts, its own health rollback). Smoke checks run until they pass: the gateway healthy on the expected image; through nginx on the host, `/healthz` 200, OAuth metadata 200, anonymous `/mcp` 401; after a gateway restart, a `brain_area_report` with no refused, unresolved, unavailable or suspended roots and the probe's root count; last, the canary reads (below). |
| by 01:10                |                                 | Smoke not passing 10 minutes after the switch began: the previous images come back (`SIM_G_DEPLOY_STAGE=rollback`), the release is rejected, and the smoke checks must pass again within 15 minutes.                                                                                                                                                                                                                                                         |
| 01:15 to 02:15          | `sim-g-release-watch`           | Only after `release_completed`. The smoke checks, canary included, every 5 minutes; two failures in a row roll back (`watch_<check>`). A switch still running at 01:15 delays it.                                                                                                                                                                                                                                                                            |
| 01:30 to 01:50          | Tester (ChatGPT scheduled task) | Read-only test round on production; her report reaches the owner's phone. After 01:50 the watch grades the tool calls the gateway logged in those minutes: more than one in five failing on SIM-G's side (5xx, `internal_error`, `provider_unavailable`, `outcome_unknown`, `policy_drift`), and at least two, rolls back (`tester_errors`). No calls is reported as `absent`, not a failure.                                                                |

All three timers are `Persistent=false`: a window missed while the VM was down is
skipped, never run later in the day. Daylight-saving changes fall on Sundays
at 2:00 AM, so the window never lands on one.

## Outcomes (alert email, one per window)

| Line                      | Meaning                                                         | Next step                                                                |
| ------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `release_completed`       | Live; `outage_seconds` is the measured outage                   | Refresh the ChatGPT connector if the tools changed; read Tester's report |
| `release_watch_passed`    | The watch hour passed; `tester` is passed, absent or not graded | If `absent`, check Tester's scheduled task                               |
| `release_rolled_back`     | Previous version serving; the reason names the failed check     | Fix, stage a new record next week (or `now` if urgent)                   |
| `release_rollback_failed` | The rollback did not pass smoke; maintenance is on              | See below                                                                |
| `release_aborted`         | Nothing changed (backup, probe, image check, pull)              | Fix the cause; the release is still staged unless rejected               |
| `release_skipped`         | Maintenance on, release held or already rejected                | None, or remove maintenance                                              |
| `release_idle`            | Nothing staged, or nothing released to watch (no email)         | None                                                                     |

## Guard rails

- **Migrations must be additive for the window.** A rollback restarts the
  previous gateway on the migrated database, so a window release may only
  add (tables, nullable columns or columns with a default, indexes, wider
  checks). CI's contract test refuses a migration that drops, renames,
  changes a type, sets NOT NULL, truncates, or adds a NOT NULL column without
  a default, unless it carries a line `-- release: attended (<why>)`.
  Promote then refuses `when: window` for a release that adds such a
  migration: it goes out with `when: now` while the owner watches, with a
  fresh backup as the way back.
- **A restarting gateway answers 503.** While nginx cannot reach the gateway
  (the switch's restart), clients get `503` with `Retry-After: 30` in the
  gateway's JSON error shape instead of a bare 502, so ChatGPT and Tester
  retry rather than fail.

## The configuration ships with the release

With the production environment secret `SIM_G_GATEWAY_CONFIG` set
([production promotion](production-promotion.md), one-time setup), Promote
uploads the configuration under its SHA-256 and the release names it. The
configuration is then part of the release: a configuration change alone is
a new release, staged and switched in the window like any other.

- **Preflight:** the watcher downloads the document, checks it matches its
  hash (a mismatch rejects the release) and stores it under
  `config/releases/`; the root probe reads that copy, so a configuration the
  new gateway cannot serve aborts the window before the switch.
- **Switch:** the served `gateway.json` is replaced atomically with the
  images and the gateway restarts; the previous document is recorded in
  `release-window/before` and kept in the store.
- **Rollback** (the switch's, the watch hour's or the watcher's own): the
  previous document comes back with the previous images.

## The canary

One made-up Notion page and one made-up Drive Google Doc, each under a
configured root, whose title and body both carry a marker (12 to 64
lowercase letters, digits and dashes, such as `sim-g-canary-` plus random
characters). They are named in the served configuration (the
`SIM_G_GATEWAY_CONFIG` secret once that ships it), which keeps their IDs off
the public repository:

```json
"canary": {
  "marker": "sim-g-canary-<random>",
  "notion": { "container": "family_shared", "pageId": "<page id>" },
  "drive": { "container": "family_shared", "fileId": "<file id>" }
}
```

`container` (and `key`, for a keyed root) must name a configured root of that
provider; the configuration is refused otherwise. The gateway never reads
this section. `node dist/canary-cli.js`, a one-shot container of the serving
gateway image, searches for the marker and reads each record through the
same provider adapters ChatGPT's calls use, limited to that root. It uses
no principal, makes no MCP call and writes nothing; it prints whether each
search and read passed and how long it took, never a title, body or ID.
Without the section it prints `canary_skipped` and the other checks still
run. Keep the canary records unchanged; editing the marker out fails the
next release.

## Failed rollback

The window touched `/run/sim-g/maintenance`, so recovery, the watcher and
new gateway starts are paused. Over the owner's IAP SSH session:

1. `cat /mnt/disks/data/sim-g/release-window/before` lists the images that
   were running before the window; compare with `host.env`.
2. Read the journal: `journalctl -u sim-g-release-switch -u sim-g-release-watch -u sim-g-deploy-watch --since today`.
3. Put the `before` images back in `host.env` if they are not, remove the
   marker (`rm /run/sim-g/maintenance`) and start the units
   (`systemctl start sim-g.target`).
4. Revert the promotion record PR so `main` matches production.

## Emergency path

A fix the family needs now still goes through a PR, CI on `main` and the
development check (the 2-hour soak is waived). With the owner's typed OK,
dispatch Promote with `when: now`: the watcher deploys it within about
2 minutes, with its usual backup, migrations and health rollback. Watch it
live and have Tester run a round. To roll back at once, promote the previous
record with `when: now`.

## Rehearsing on development

Development never stages: its Deploy writes no timing, so every dev release
is `now`. To rehearse the window, the owner writes
`window <release id>` to the development bucket's
`family-brain-gateway/release.window` (the id is `release:sha256:` plus the
SHA-256 of the release object without its final newline), then starts
`sim-g-release-preflight.service`, `sim-g-release-switch.service` and
`sim-g-release-watch.service` by hand on the development VM. Started by
hand, the watch keeps its America/New_York clock times: after 02:15 it runs
one smoke and canary pass, grades that morning's 01:30 to 01:50 calls
(usually none, so `absent`) and ends. Delete the object afterwards.
