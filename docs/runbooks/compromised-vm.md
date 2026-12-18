# Compromised VM (owner)

**Status:** proposed, never exercised. Use it when the production VM may be
under someone else's control. It is owner-run: every step that changes
Google Cloud, a provider or a credential is Operator's, over his own
workstation. An agent may help read logs and draft the record, never hold a
credential.

The order is: **contain, preserve, scope, rotate, rebuild, restore,
reconcile, reopen.** Containment comes before diagnosis. When unsure whether
it is a compromise, contain anyway: every containment step is reversible,
and SIM-G being down for an evening costs little.

## What counts as a sign

Act on any of these:

- `sim-g-restore-check.sh` exits 3 (`"quarantine":true`) on a recent backup;
- an SSH login, OS Login grant or IAP tunnel you did not make (Cloud Audit
  Logs);
- a deploy pointer version, image push or Terraform change that no merged
  pull request or workflow run explains;
- Secret Manager accesses, Cloud Storage writes or Drive token minting by
  the runtime identity at odd times or volumes (Cloud Audit Logs, Data
  Access);
- Notion, Drive or GitHub activity by SIM-G's integrations that SIM-G's
  audit log does not account for, or reconciliation findings nobody can
  explain;
- a Shielded VM integrity-monitoring failure, unexpected processes or
  containers, or outbound traffic the gateway never makes;
- a provider (Google, Notion, GitHub) reports abuse.

## What the VM can reach (blast radius)

The runtime identity `fbg-runtime` and the data disk hold:

| Reach                                                                                                                                            | Exposure if the VM is taken                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------- |
| Six secrets: `database-url`, `notion-token`, `github-app-key`, `chatgpt-client-secret-hash`, `google-oauth-client-secret`, `fetch-reference-key` | Read in plaintext. Each must be rotated (step 4).                                         |
| Token creator on `fbg-drive`                                                                                                                     | Drive tokens for every registered Brain root, read and write as the gateway allows.       |
| The Notion integration token                                                                                                                     | Read and write on every page shared with the integration.                                 |
| The GitHub App key                                                                                                                               | Read-only on the allowlisted repositories.                                                |
| Create-only on both backup buckets                                                                                                               | Can add forged backups; cannot read, replace or delete existing ones.                     |
| Read on the deploy pointer and the image repository                                                                                              | Can see which image runs; cannot change it.                                               |
| `logging.logWriter`                                                                                                                              | Can write misleading log lines; cannot delete or edit the audit log bucket.               |
| The data disk: PostgreSQL operational state, `gateway.json`, the TLS private key                                                                 | Operational state (no Brain content mirror), principals, ChatGPT grants, the certificate. |

**Not on the VM:** the backups' `age` private key (only its public
recipient), the deployer's or the owner's credentials, Terraform state.
The VM cannot write the deploy pointer, so it cannot promote an image.

If the signs point beyond the VM (the deployer, the GitHub repository, the
owner's Google account), this runbook still applies, and the incident is
bigger: also rotate the owner's Google password and sessions, review GitHub
access, and treat every image built since the suspected start as untrusted.

## 0. Open the incident record

In the private operator toolkit (never the repository), start a record with:

- `T0`: when the sign was noticed;
- `Tc`: the earliest time the compromise could have started. If unknown,
  take the earliest unexplained event, minus a margin. **It decides which
  backups may be trusted.**
- every step below, with its time.

Record identifiers only, never content.

## 1. Contain (first 15 minutes)

From the owner's workstation, in this order. Each step is reversible.

1. **Cut the provider credentials at the provider**, which also stops a
   copy of them used from anywhere else:
   - **Notion:** refresh the integration's secret, or remove its page
     access ([Notion token rotation](notion-token-rotation.md), emergency
     revocation, step 1).
   - **GitHub:** suspend the GitHub App's installation (repository or
     account settings, Installed GitHub Apps).
   - **Drive:** handled by the next step (the runtime can no longer mint
     `fbg-drive` tokens). If the signs show Drive misuse, also remove
     `fbg-drive`'s sharing on the Brain roots.
2. **Disable the runtime identity:**

   ```sh
   gcloud iam service-accounts disable fbg-runtime@<project>.iam.gserviceaccount.com --project <project>
   ```

   Google documents that applications then lose access to Google Cloud
   through it: the VM can no longer read secrets, mint Drive tokens or
   write backups. Backups stop too; that is expected, and the backup
   alerts will email. Stopping the VM (step 4) closes whatever a
   short-lived token already in hand could still do.

3. **Preserve the disks** before anything else changes them:

   ```sh
   gcloud compute snapshots create sim-g-incident-boot-$(date -u +%Y%m%dT%H%MZ) \
     --source-disk <boot disk> --source-disk-zone <zone> --project <project>
   gcloud compute snapshots create sim-g-incident-data-$(date -u +%Y%m%dT%H%MZ) \
     --source-disk <data disk> --source-disk-zone <zone> --project <project>
   ```

4. **Stop the VM** (stop, never delete; production has deletion
   protection):

   ```sh
   gcloud compute instances stop <vm> --zone <zone> --project <project>
   ```

   The gateway is now down for everyone. ChatGPT shows errors; nothing
   else depends on it.

5. **Pause promotion:** disable the deploy and promote workflows in GitHub
   (Actions, each workflow, Disable workflow), so nothing deploys onto the
   rebuilt VM before you choose the image.

Do not log in to the VM to look around, and never run `gcloud auth login`
on it. Investigate from the snapshots and the logs, which the VM cannot
alter.

## 2. Scope (the same day)

Read, from the owner's workstation, for the window from `Tc` to now:

- **Cloud Audit Logs** (Admin Activity and Data Access) in the production
  project: who used `fbg-runtime`, `fbg-deployer` and the owner account;
  Secret Manager accesses; IAM and firewall changes; SSH and IAP sessions.
- **The audit log bucket** (SIM-G's own events). The VM can add lines, not
  remove them, so a missing event never proves nothing happened, and an
  unusual event may be planted.
- **The deploy pointer's versions** and the image repository: every digest
  must match a CI run from a merged commit.
- **The backup buckets:** list objects by `creation_time`. Every object
  created at or after `Tc` is suspect.
- **Providers:** Notion's audit log and page histories, Drive activity on
  the Brain roots, the GitHub App's audit entries.

Revise `Tc` if anything earlier turns up.

## 3. Decide the restore point

Choose the newest backup **created before `Tc`**, preferring a daily
object when `Tc` is uncertain, exactly as the restore procedure's step 3
says. Once the offsite copy exists, it is an independent source: choose by
`customTime` there
([offsite backup copy](../engineering/2026-12-04-offsite-backup-copy.md)).
If the data disk's contents are needed for evidence, work from the snapshot
on a separate, network-less machine, never by re-attaching it.

## 4. Rotate everything the VM could read

Rotate all six secrets, even those with no sign of misuse. Add each as a
new Secret Manager version and disable the old version
([Secret Manager](google-secret-manager.md)):

| Secret                       | How                                                                                                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `notion-token`               | [Notion token rotation](notion-token-rotation.md), routine steps 2 to 6.                                                                                          |
| `github-app-key`             | Generate a new private key for the GitHub App, delete the old one, store the new one ([GitHub App setup](github-app-provider-setup.md)); unsuspend last.          |
| `google-oauth-client-secret` | Add a new secret on the Google OAuth web client, store it, then delete the old secret ([Google OIDC setup](google-oidc-setup.md)).                                |
| `chatgpt-client-secret-hash` | Issue a new ChatGPT connector client secret, store its hash, and update the connector in ChatGPT.                                                                 |
| `fetch-reference-key`        | A new random key. This invalidates outstanding fetch references and every stored fingerprint ([configuration](configuration.md)); expect reconciliation findings. |
| `database-url`               | A new runtime password, set during the restore (step 5).                                                                                                          |

Also:

- **The TLS certificate:** its private key was on the data disk. After
  the rebuild, revoke the old certificate with certbot and let the new VM
  issue a fresh one.
- **The `age` backup key does not change:** it was never on the VM.
- **ChatGPT connections** are all revoked by the restore (backup and
  restore, step 12). Everyone reconnects.

## 5. Rebuild and restore

The compromised boot and data disks are never reused. They stay, detached
and labelled, as evidence until the owner decides otherwise.

1. **A reviewed Terraform change** replaces the VM and creates a new, blank
   data disk (the old disk's `PREVENT` policy keeps it from being
   destroyed; it is removed from the configuration, not deleted). The
   owner applies the plan after reading it.
2. **Choose the image:** the last digest built by CI from a merged commit
   before `Tc`, or a fresh build from a reviewed commit. Write it to the
   deploy pointer and `host.env` yourself; re-enable the workflows only
   after reopening.
3. **Re-enable the runtime identity** only once the old VM is stopped and
   the new one is ready to start:

   ```sh
   gcloud iam service-accounts enable fbg-runtime@<project>.iam.gserviceaccount.com --project <project>
   ```

   It has no keys; access tokens last at most an hour, so by now nothing
   taken from the old VM still works.

4. **Restore** with the production restore procedure
   ([backup and restore](backup-and-restore.md), "Production restore after
   a data-disk loss"), from step 2, with `T_loss = Tc`. In step 5, treat
   exit 2 as suspicious unless the owner can name the change; a careful
   forgery can pass validation, so the timeline matters more than the
   verdict. Step 11 sets the new runtime password; step 12 revokes every
   ChatGPT connection.

## 6. Reconcile the providers

The window to check runs from the restored backup's `created_at` to the
moment step 1 cut the credentials, which is wider than a data-disk loss.

- Follow the restore procedure's step 9 rules: nothing is replayed,
  missing evidence never authorizes a mutation.
- For every Notion page and Drive file the integrations changed in the
  window, compare with the provider's own version history and revert what
  SIM-G's genuine audit events do not explain. Notion and Drive keep their
  own histories; use them, not SIM-G.
- GitHub access is read-only: there is nothing to revert, only what may
  have been read.

## 7. Reopen

Only after steps 4 to 6 are complete and recorded:

1. Unsuspend the GitHub App installation with the new key in place.
2. Reopen as the restore procedure's step 13 says, and confirm the next
   daily and recent backups and both staleness checks succeed.
3. Re-enable the deploy and promote workflows.

## 8. Tell people and close

- **The family:** tell Steward (and Participant, once onboarded) what happened,
  what could have been read (Notion pages and Drive files shared with
  SIM-G), and that they need to reconnect ChatGPT.
- **Providers:** report abuse to Google, Notion or GitHub if their
  services were used against you.
- **Record:** the timeline, `Tc`, what was rotated, the restore point and
  the reconciliation decisions, in the incident record; in `STATUS.md`,
  only that an incident happened, its dates and what changed in the
  system. Then decide, with a pull request, what would have caught it
  sooner.
