# Offsite backup copy (design, 2026-12-04)

**Status:** proposed, not approved, nothing applied. The Terraform in
`infra/google/modules/offsite` and `infra/google/environments/offsite` is
checked offline only (`pnpm infra:check`, mocked provider). Creating the
offsite project and applying either root needs the owner's separate
approval.

## Problem

Both backup buckets (`<project>-sim-g-backups`, 35 days, and
`<project>-sim-g-recent-backups`, 3 days) live in the production project and
in the VM's region. One event can take production and every backup at once:

| Event                                                                                                                      | Today                                                                                                                    |
| -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| A regional outage, or a regional storage incident                                                                          | The VM and both buckets are unavailable together.                                                                        |
| The production project is deleted, suspended (billing, abuse) or has its IAM broken                                        | Backups go with it.                                                                                                      |
| A production identity with bucket admin is misused (the operator account, a mistaken `terraform` run, a future role grant) | It can remove the retention policy (it is not locked) and then delete.                                                   |
| The VM is compromised                                                                                                      | The runtime can only create objects, so old backups are safe; it can add forged ones (restore validation handles those). |

The VM's own identity is already create-only, so the gap is not the VM: it
is that one project, one region and one set of admin rights hold
everything.

## Decision (proposed)

Copy **production's daily backups** once a day into a bucket in a
**separate Google Cloud project**, in a **different US region**, with a
retention policy that the owner may lock.

- **Mechanism:** a scheduled Storage Transfer Service job, owned by the
  offsite project, daily at 11:00 UTC (after the 09:15-09:30 UTC daily
  backup). It looks back three days, so a missed run is caught up, and
  skips what it already copied (`overwrite_when = NEVER`). It never deletes
  on either side.
- **Identities:** Google's per-project Storage Transfer agent of the
  offsite project. In production it gets `objectViewer` and
  `legacyBucketReader` on the daily bucket only (list and read). In the
  offsite project it gets `objectCreator` and `legacyBucketReader` on the
  copy only (no delete). Nothing in the production project can write to,
  administer or delete the copy; the production VM and deployer hold
  nothing there.
- **Same ciphertext, same key.** The copy is the same `age` ciphertext. The
  private key stays in Apple Passwords (backup runbook, D7); nothing about
  key custody changes.
- **Creation time kept.** A copy's own `timeCreated` is when it was copied.
  The job preserves the source creation time as the object's `customTime`
  (`TIME_CREATED_PRESERVE_AS_CUSTOM_TIME`), and a restore from the copy
  chooses by `customTime` (below).
- **Retention:** `retention_days`, an owner input, at least 35. Proposed:
  90, so the copy reaches further back than production's 35 days, which
  helps when a compromise is found late. `lock_retention` is a separate
  owner decision (below).
- **Alerting:** a log-match alert in the offsite project emails the owner
  when any listing or copy fails (at most hourly). A job that stops
  running logs nothing, so the quarterly restore drill checks that the
  newest copy is under two days old
  ([production restore drill](../runbooks/production-restore-drill.md)).
- **Terraform never destroys it:** `deletion_policy = "PREVENT"`, in its own
  root and its own state bucket, guarded by the project label
  `family_brain_environment=offsite`.

### Why only the daily tier

The daily bucket is what a disaster restore needs: one encrypted object a
day, at least 35 days back. Copying the 15-minute tier would add about 96
objects a day for a 3-day window that a project-level disaster is unlikely
to leave usable anyway. The trade-off: **if production's project or region
is lost together with its buckets, the recovery point is the last daily
backup (up to about 26 hours), not 15 minutes.** If the owner wants the
recent tier copied too, the same job shape works with a second job and a
3-day retention bucket.

### Options considered

| Option                                                            | Why not chosen                                                                                                                                                                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The VM uploads a second copy itself                               | Changes the backup script and gives the VM's identity a grant outside its project; a compromised VM could fill the copy with forgeries. The transfer agent needs no VM change.                   |
| Event-driven cross-bucket replication (Storage Transfer, Pub/Sub) | Copies within minutes, but needs Pub/Sub, bucket-update rights on the production bucket for notifications, and more moving parts, for a daily object that is not urgent.                         |
| Dual-region or multi-region bucket                                | Covers a regional outage only; same project, same admins.                                                                                                                                        |
| A provider outside Google (another cloud, or a home disk)         | The strongest separation (it survives the loss of Operator's Google account), but needs new credentials, a new vendor and a custody decision. Recorded as a possible later step, not this slice. |

## What this covers, and what it does not

- **Covers:** a regional outage; deletion, suspension or broken IAM of the
  production project; a mistaken production `terraform destroy`; misuse of
  any production-project identity, including a compromised VM or deployer.
- **Covers only with a locked retention policy:** a compromised owner
  Google account. Without the lock, the same account that owns production
  can remove the copy's retention policy and delete it. With the lock,
  nobody can delete an object until it ages out.
- **Does not cover:** loss of the `age` private key (D7 covers that with
  the sealed paper copy); a forged backup that passes validation (restore
  validation reduces, not removes, that risk); a Google-wide or
  account-wide failure (only an outside provider would).

## Owner decisions before apply

1. **Create the offsite project** (no VM, no service accounts, nothing
   else), label it `family_brain_environment=offsite`, attach the billing
   account, and create a versioned state bucket in it.
2. **Region:** a US region other than production's. Proposed: `us-east1`
   if production runs in `us-central1`.
3. **`retention_days`:** proposed 90.
4. **`lock_retention`:** proposed **false for the first apply**, then
   `true` once the first restore drill from the copy has passed. Locking is
   **irreversible**: the retention period can then never be shortened, and
   the bucket cannot be deleted until every object has aged out. Locking
   also makes Cloud Storage place a lien on the project, which blocks its
   deletion until a project owner removes the lien.
5. **A project lien until then** (proposed): `gcloud resource-manager liens
create` on the offsite project, so it cannot be deleted by accident
   while the policy is unlocked. Removable by the owner.

## Apply order (owner, separately approved)

1. Apply `infra/google/environments/offsite` (inputs: the project, region,
   `source_region`, `source_bucket` = production's `backup_bucket` output,
   `retention_days`, `lock_retention`, `alert_email`). Record its
   `offsite_transfer_agent` output.
2. Apply the production root with
   `offsite_transfer_agent_email = <that output>`. The plan must add exactly
   two bucket IAM members on the daily bucket and nothing else.
3. Next day after 11:00 UTC, list the copy (below): the last three days of
   daily objects must be there, each with a `customTime`.
4. Run the restore drill against one copied object.

The first run copies the last three days only. Older production objects
stay where they are and age out normally.

## Operating it

- **List the copy, newest first by the backup's own creation time**, from
  the owner's workstation:

  ```sh
  gcloud storage objects list "gs://<offsite-project>-sim-g-offsite-backups/**" \
    --format='value(custom_time,name,size)' | sort -r | head
  ```

- **Restore from the copy:** follow the production restore procedure
  ([backup and restore](../runbooks/backup-and-restore.md), steps 3 and 4)
  with the offsite bucket, and take `--created-at` from the object's
  `customTime`, never its `timeCreated` or name. A copy without a
  `customTime` is not a candidate.
- **A failed-copy alert:** see the alert email; the next run usually heals
  it. Two failures in a row: check the production grant (step 2 above) and
  that the job is enabled (`gcloud transfer jobs list`, offsite project).

## Cost

Storage is a few megabytes per daily object at household size, so 90
copies are well under 1 GB: a few cents a month at Standard storage. A
transfer between Cloud Storage buckets carries no Storage Transfer charge
of its own; cross-region network and operation charges apply and are a
fraction of a cent at this size. Confirm against the Cloud Storage and
Storage Transfer Service pricing pages at apply. It stays within the
under-USD-10 target.

## Sources

- [Cloud Storage: retention policies and Bucket Lock](https://docs.cloud.google.com/storage/docs/bucket-lock)
- [Storage Transfer Service: cross-bucket replication](https://docs.cloud.google.com/storage-transfer/docs/cross-bucket-replication)
- [Storage Transfer Service: Cloud Logging](https://docs.cloud.google.com/storage-transfer/docs/transfer-logs)
- [Cloud Monitoring: metric-absence policies (23.5-hour maximum)](https://docs.cloud.google.com/monitoring/alerts/metric-absence)
