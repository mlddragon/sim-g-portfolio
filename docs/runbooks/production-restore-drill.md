# Production restore drill (owner, quarterly)

**Status:** first run passed 2026-12-11 (owner-run, 23:54-23:58 UTC). The
daily object was held for review (exit 2, as on every first drill, with no
earlier summary to compare) and the recent object was accepted (exit 0, no
security-table changes). R6 rehearsed the full procedure in development on
2026-11-05 with fictional data and the dev key. This drill is the production
half: it proves, with real production backups and the real production key,
that a backup can be fetched, decrypted, restored and validated **without
touching the production database**. On the e2-micro the gateway is held for
the few minutes it runs (see the resource limits below).

It uses the isolated validator (`sim-g-restore-check.sh`), which restores
into two throwaway PostgreSQL containers with no network and tmpfs storage.
The production server, its data disk and the gateway are never stopped,
restored into or migrated. The steps it shares with a real restore are the
ones in [backup and restore](backup-and-restore.md) (steps 3 to 5), so a
drill that passes means those steps work on the day they are needed.

## When

- **Quarterly**, and after any change to the backup or restore scripts, the
  PostgreSQL image, the migrations (a dropped or renamed table), or key
  custody.
- **Before onboarding Steward or Participant**, together with the automated
  reconciliation release requirement (PLAN Task 14, step 6).
- **After the offsite copy is first applied**, using one copied object
  ([offsite backup copy](../engineering/2026-12-04-offsite-backup-copy.md)).

Each drill needs the owner's go-ahead for that session. It is owner-run: the
private key is supplied only by Operator, over his own IAP SSH session.

## Rules

- **Inside the prod boundary.** Ciphertext may cross the owner's
  workstation; plaintext never leaves the VM, and prod data never enters
  dev.
- **The key is on tmpfs only** (`/run/owner/identity`, 0600), for minutes,
  and deleted at the end or on any abort.
- **Off-peak** (for example 02:00-05:00 US Eastern), away from the daily
  backup window (09:15-09:30 UTC) and with no Promote or deploy planned.
  The drill restores nothing into production, but the gateway is held (see
  below), so pick a time the family is not using SIM-G and say so first.
- **Nothing is recorded but metadata**: the summary line (verdict,
  `created_at`, `sha256`, counts, digests), timings and memory. Never table
  contents.

## Resource limits on the e2-micro

The validator starts two PostgreSQL containers (256 MiB memory cap and a
512 MiB tmpfs each) next to production's PostgreSQL on a 1 GB VM. With the
gateway running there is not enough room (2026-12-11: about 450 MiB
available), so **hold the gateway** for the drill: stop the gateway unit and
the deploy-watcher and recovery timers so nothing restarts it, and keep
production PostgreSQL and its backups running (backup runbook, step 2.2).
Before starting, and every minute while it runs, from a second SSH window:

```sh
free -m; docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'
```

- **Start only if** `available` memory is at least 500 MiB with the gateway
  held. The first drill started at 537 MiB and its lowest reading was
  375 MiB; each object took under 30 seconds.
- **Abort** (Ctrl-C the validator, then check step 6 that no
  `sim-g-restore-` container is left; remove any with `docker rm -f`) if
  `available` falls under 100 MiB or production PostgreSQL restarts. Record
  it, bring the gateway back, and plan the next try with a temporarily larger
  machine type, which is the owner's decision.
- **Bring the gateway back** right after step 6: start the gateway and the
  timers, then check public health and the smoke test. The first drill's
  outage was about 4.5 minutes.

## 1. Prepare (workstation)

1. Note the deployed commit and the image digests the VM runs (the deploy
   pointer and `host.env`), and the summary from the previous drill, if
   any, from the owner's restore record (kept in the private operator
   toolkit, never in the repository).
2. Confirm both staleness checks are quiet: no `backup_stale` or
   `no recent backup completed` email in the last day.

## 2. Choose the objects

Drill **two** objects: the newest **daily** object and the newest
**recent** object. List each bucket newest first by creation time, never
by name:

```sh
gcloud storage objects list "gs://<project>-sim-g-backups/**" \
  --sort-by=~creation_time --format='value(creation_time,name,size)' | head -3
gcloud storage objects list "gs://<project>-sim-g-recent-backups/**" \
  --sort-by=~creation_time --format='value(creation_time,name,size)' | head -3
date -u -d '<creation_time>' +%s   # --created-at, Unix seconds
```

- The newest daily object must be **under 26 hours** old and the newest
  recent one **under 35 minutes**. Otherwise stop: that is a backup problem
  to fix first ([backup and restore](backup-and-restore.md)).
- **Offsite copy** (once applied): also list the copy, and its newest
  object's `customTime` must be under two days old. A copy older than that
  means the transfer job has stopped, which no alert catches.

  ```sh
  gcloud storage objects list "gs://<offsite-project>-sim-g-offsite-backups/**" \
    --format='value(custom_time,name,size)' | sort -r | head -3
  ```

## 3. Stream the ciphertext to the VM

Exactly as the restore procedure's step 4, with no credential on the VM:

```sh
gcloud storage cat "gs://<project>-sim-g-backups/family-brain-gateway/<object>" |
  gcloud compute ssh <vm> --tunnel-through-iap -- \
  'sudo sh -c "umask 077; mkdir -p /mnt/disks/data/backup-staging/drill; cat > /mnt/disks/data/backup-staging/drill/daily.age"'
gcloud storage cat "gs://<project>-sim-g-backups/family-brain-gateway/<object>" | shasum -a 256
```

Repeat for the recent object (`recent.age`). On the VM, `sha256sum` of each
file must equal the workstation's line.

## 4. Supply the key

On the VM, as root, from Apple Passwords (`SIM-G production backup key
(age)`), typed or pasted into a hidden prompt so it never lands in shell
history:

```sh
install -d -m 0700 /run/owner
( umask 077; IFS= read -rs key; printf '%s\n' "${key}" >/run/owner/identity; unset key )
```

## 5. Validate each object

Bring `deploy/vm/backup/sim-g-restore-check.sh` from the deployed commit and
run it through the settings wrapper, which exports the running image
digests:

```sh
start=$(date +%s)
bash /etc/sim-g/bin/sim-g-host-env.sh sim-g-restore-check.sh \
  /mnt/disks/data/backup-staging/drill/daily.age /run/owner/identity \
  --created-at <Unix seconds> [--previous <last drill's daily summary>] \
  >/run/owner/daily.summary.json; echo "exit $? in $(( $(date +%s) - start )) s"
```

Then the recent object the same way, with the daily summary as
`--previous` only if the daily object is older (it usually is).

| Exit | Drill result                                                                                                                                                                                                                                                              |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | **Pass.**                                                                                                                                                                                                                                                                 |
| 2    | **Pass after review.** The first drill has no `--previous`, so it is always held (`"changed":null`). Otherwise `changed` names the security tables that differ; each must match a change the owner made (an onboarding binding, a policy activation). If not, treat as 3. |
| 3    | **Fail, possible compromise.** Quarantine the object in the restore record, follow the [compromised VM runbook](compromised-vm.md) from its first step, and do not delete anything.                                                                                       |
| 1    | **Fail.** `restore_decrypt_failed` means the key or the file is wrong: re-check the key copy (D7 "faithful storage" check) before anything else. A tool failure: note the reason, fix, rerun.                                                                             |

## 6. Clean up

```sh
shred -u /run/owner/identity 2>/dev/null || rm -f /run/owner/identity
rm -rf /mnt/disks/data/backup-staging/drill
docker ps -a --format '{{.Names}}' | grep '^sim-g-restore-' || echo "no validator containers left"
docker volume ls --format '{{.Name}}' | grep '^sim-g-restore-' || echo "no validator volumes left"
```

Copy the summary lines to the workstation's restore record (they hold no
content), then `rm -f /run/owner/*.summary.json`.

## 7. Record

In the owner's restore record, one entry per drill:

- date, deployed commit, PostgreSQL and gateway digests;
- for each object: bucket, name, `creation_time`, `sha256`, exit code,
  verdict, validation time in seconds, lowest `available` memory seen;
- the offsite copy's newest `customTime`, once applied;
- anything that failed and what changed.

The accepted summaries become `--previous` for the next drill, and for a
real restore (backup runbook, step 5). In `STATUS.md`, record only that the
drill ran, its verdicts and timings, never counts or digests.

## What a pass proves, and what it does not

- **Proves:** the objects are where the runbook says, listing by creation
  time works, the ciphertext streams without a VM credential, the production
  key decrypts real production backups, a real backup restores as the
  migrator and passes every validator check, and how long that takes on the
  e2-micro under load.
- **Does not prove:** the steps that change production (bootstrap on a new
  disk, restore into `sim-g-postgres`, `--production-check`, the runtime
  password rotation, the ChatGPT revocation and reopening). R6 rehearsed
  those in development. A production rehearsal of them needs a maintenance
  window or a throwaway production-boundary VM, a separate owner decision.
