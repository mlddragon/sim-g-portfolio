# Provider reconciliation and record adoption

**Owner:** Operator Example
**Date:** 2026-11-10
**Status:** Proposed. Engineering Design amendment for Task 14 step 6 (the
post-restore reconciliation) and the adopt step (Task 14 plan 2.2, D2).
Written at the owner's request of 2026-11-10; implementation in the same
pull request waits for the owner's approval of this design before merge.

## 1. Why

The gateway changes a Notion page or a Drive file only when the record
carries the gateway's integrity markers and its current body still hashes to
the stored content hash (Notion page properties; Drive `appProperties`).
PostgreSQL holds operational state only, never Brain content, so the markers
live on the provider record itself. Three situations leave provider state
that the gateway's markers do not match:

- **Unmanaged records:** a page or file in a governed root that the gateway
  did not create (everything that existed before the gateway, and anything
  added by hand or by another tool). It has no markers, so it is read-only
  through the gateway. Seen live in 14f: `drive_record_not_mutable`.
- **Drifted records:** a gateway record edited outside the gateway (for
  example by ChatGPT's own Notion connector). Its body no longer hashes to
  its stored hash, so it is read-only through the gateway.
- **The post-restore lost window:** after a database restore, providers
  may hold records and versions written by operations the restored
  database no longer knows (backup and restore runbook, step 9).

Until now, all three were found only when an operation failed, with a bare
`failed` that told nobody why, and the restore runbook reconciled the lost
window by hand.

**Owner rulings (2026-11-10):**

- SIM-G finds these itself, with a lightweight scan, periodically and at
  startup, at a cost that fits the e2-micro budget (no every-five-minutes
  polling).
- SIM-G tells the owner when it finds something.
- The owner explicitly decides each finding, for now.
- When an operation runs into such a record, SIM-G records it and alerts
  the owner instead of failing silently.
- Later, others may approve findings on their own records and receive their
  own alerts. Keep that possible and note it, including in the code.

## 2. Principles

1. **Detect automatically, decide explicitly.** Nothing is adopted,
   re-baselined or overwritten without a recorded owner decision.
2. **No content in PostgreSQL.** A finding stores provider identifiers, the
   observed provider version, the observed content hash, the root and the
   kind. Never titles, bodies or excerpts.
3. **No silent overwrite.** Adoption accepts the provider's current body as
   the new baseline. It never writes content. A record that changed after
   the finding was made is not adopted; the finding is superseded and the
   next scan re-detects it.
4. **Never replay.** As in the restore runbook, missing evidence never
   authorizes re-running a mutation. Reconciliation only re-baselines
   integrity markers or records a decision.
5. **Reads never block.** Findings do not affect `search_brain` or
   `fetch_record`.
6. **Audited and logged.** Each decision (adopt, dismiss, superseded at
   decision time) is an audit event under the owner's principal
   (identifiers, versions, hashes, outcomes only). A scan has no principal,
   so its outcome is an operational log line (`reconciliation_needed`,
   `reconciliation_scan_failed`), not an audit event.
7. **Bounded cost.** Incremental scans read only records edited since the
   last scan.

## 3. Finding kinds

| Kind                | Meaning                                                                                        | Decisions         |
| ------------------- | ---------------------------------------------------------------------------------------------- | ----------------- |
| `unmanaged`         | In a governed, writable root; no gateway markers.                                              | Adopt or dismiss  |
| `drifted`           | Gateway markers present; the body no longer hashes to the stored hash.                         | Accept or dismiss |
| `unknown_operation` | Markers name a gateway operation the database does not know (the lost window after a restore). | Accept or dismiss |

Adopt and accept are the same action: re-baseline the record's integrity
markers to its current body. Dismiss leaves the record read-only through the
gateway; if it changes again, a new finding opens.

**Out of scope:** restoring a previous body (the gateway keeps no content);
records under page roots (Notion pages under a page root cannot carry the
marker properties; only data-source roots accept writes); non-text Drive
files (the gateway does not edit them); GitHub (read-only).

## 4. Detection

### 4.1 The scheduled scan

- **Where:** in the gateway process, not a host timer, so it uses the
  gateway's provider credentials and scope guards and needs no new
  identity.
- **When:** a full scan two minutes after startup, then an incremental
  scan every 6 hours (configurable, 1 to 24 hours), and a full scan once a
  day. One scan at a time; a scan that overruns its budget stops and
  resumes from its watermark next time.
- **What:** each governed writable root (Notion data-source roots; Drive
  folder roots). Incremental scans ask the provider for records edited
  since the root's watermark less a 10-minute overlap (Notion
  `last_edited_time`; Drive `modifiedTime`), then read and hash only those.
  A full scan walks the root.
- **Cost:** per incremental scan, one list query per root plus one content
  read per changed record. With six roots and four scans a day that is
  about 24 list calls a day plus the changed records, far inside Notion's
  and Drive's free quotas, with negligible CPU and memory on the e2-micro.
- **Classification:** a gateway write also changes `last_edited_time`, so
  gateway-made changes are seen too; they hash correctly and are skipped.
- **After a restore:** markers naming operations unknown to the database
  become `unknown_operation` findings on every scan, so the first scan
  after a restore (two minutes after the gateway reopens) surfaces the
  lost window's records the gateway can read. The service also accepts a
  `restore` mode that labels findings as such; an operator trigger for it
  is a later slice. The manual rules in runbook step 9 still apply to
  operation rows.

### 4.2 Detection during an operation

When `update_record`, `append_to_record` or `delete_record` reaches a
target that is unmanaged or drifted, the gateway records a finding
(detected by `operation`), alerts the owner (section 5) and answers the
caller with `state: failed`, `reason: record_needs_reconciliation`,
`ownerNotified: true`, so ChatGPT can say why and that the owner was told.
The operation itself is not retried or queued.

**Elevation preflight (fix round item 2):** a mutation that needs elevation
first checks that its target is writable (managed, markers intact, root
writable). A target that is not writable is answered as above, without
issuing a confirmation link the owner could never usefully confirm.

## 5. Telling the owner

- **Alert:** when a scan or an operation creates new open findings, the
  gateway logs one `reconciliation_needed` line (severity `WARNING`) with
  counts by kind and no identifiers. Terraform adds it to the operational
  events, so the existing alert emails the owner. At most one line per scan
  or operation, and a daily reminder while findings older than 24 hours
  stay open.
- **In ChatGPT:** `list_approvals` (owner only) lists open findings next to
  approval requests, with `kind: reconciliation`, the finding kind, the
  provider, the record's `brainRecordId` and canonical location, and when
  it was found. The owner can `fetch_record` it to read it first.
- **Future (noted in code):** route the alert and the decision to the
  record's creator or another parent instead of the owner. The decision
  check is a single policy function so that change stays local.

## 6. Deciding

- **Who:** the owner (`owner_operator`) only, for now.
- **How:** `resolve_approval` with the finding's ID. Approve means adopt or
  accept; decline means dismiss. Approving needs the owner's browser
  confirmation, as approvals already do (a new confirmation kind,
  `reconciliation`), so a prompt-injected model cannot adopt anything.
  An operator command to list and decide findings on the VM is a later
  slice.
- **Adoption:** the provider re-reads the record. If its version or body
  hash differs from the finding, nothing is written and the finding is
  superseded. Otherwise it writes the markers for the current body (Notion:
  content hash, content type and an `adopt:<finding>` operation marker;
  Drive: the managed, root, operation and content hash properties) and
  verifies them. The record keeps its root and classification; it gains no
  creator (so Participant's correction window never applies to it). Later
  changes to an adopted Protected record still need elevation.
- **Dismissal:** recorded with the owner and time; nothing is written to
  the provider.

## 7. Data

Migration `000009_reconciliation.sql`:

- `reconciliation_findings`: `id` (`rcf_` + 22), `provider`,
  `provider_record_id`, `root_ref`, `kind`, `status` (`open`, `adopted`,
  `dismissed`, `superseded`), `detected_by` (`scan`, `operation`,
  `restore`), `observed_provider_version`, `observed_content_hash`
  (nullable), `first_detected_at`, `last_detected_at`,
  `decided_by_principal_id`, `decided_at`. One open finding per provider
  record.
- `reconciliation_scan_state`: one row per root: `root_ref`, `provider`,
  `watermark`, `last_full_scan_at`, `last_scan_at`, `last_outcome`.
- The runtime role gets SELECT, INSERT and UPDATE on both, no DELETE.
- `browser_confirmations.kind` gains `reconciliation` with a finding
  reference (`reconciliation_finding_id`), in the same migration.

## 8. Security review points

- Adoption makes a record writable through the gateway; it never widens a
  principal's scope, and every later write is still authorized and audited.
- The decision is owner-only and browser-confirmed.
- A finding exposes no content; titles appear only through
  `fetch_record`, which applies the caller's normal read policy.
  **Amended 2026-11-18 (owner request, section 11):** the owner's
  `list_approvals` readout and the adoption confirmation page now show the
  record's title, provider link and edit metadata. They are owner-only, and
  the owner may read every governed root; the body still comes only from
  `fetch_record`, and nothing in the readout is logged or audited.
- The scan uses the gateway's existing provider credentials and root
  guards; it cannot reach outside registered roots.

## 9. As built (2026-11-12)

- **Ports:** `ReconciliationStore` (PostgreSQL, migration 000009),
  `ReconcilingKnowledgeProvider` (scan, adopt) and `WritabilityInspector`
  (`acceptsCreate`, `inspectRecord`) on the Notion and Drive providers.
- **Service:** `ReconciliationService` (scan, alert, `recordOperationFinding`,
  `decide`), with `mayDecideReconciliation` as the single owner-only check.
- **Runtime:** `ReconciliationLoop` (two minutes after start, every 6
  hours); Terraform adds `reconciliation_needed` to the paging events.
- **During operations:** a write that meets an unmanaged or drifted record
  records a finding and answers `reason: record_needs_reconciliation`,
  `ownerNotified`. Before a write is held for elevation, the target is
  inspected; an unwritable target fails at once (`record_not_writable`,
  `container_not_writable`, or a finding), and no confirmation is issued.
- **Failed writes** carry a fixed `reason` (fix round item 1).
- **Decisions:** `list_approvals` lists `reconciliationFindings` for the
  owner; `resolve_approval` with a finding ID adopts (browser confirmation)
  or dismisses.
- **Drive:** a non-text file fails with `drive_mime_type_not_mutable`, so
  only adoptable text files become findings.
- **Later slices:** the operator command, a restore-mode trigger, and
  delegating decisions and alerts beyond the owner.

## 10. Rollout

1. Merge with the fix round; deploy to development as an in-place update
   over the current state (the watcher's fresh backup, then migration
   000009), keeping the ChatGPT grant and the plugin.
2. Live test: edit a gateway note through ChatGPT's own Notion connector;
   wait for or trigger a scan; see the alert; adopt through ChatGPT; edit
   it through SIM-G again. Repeat with a hand-seeded Drive file.
3. Then production with Task 14 step 3.

## 11. Finding readout (owner request, 2026-11-18)

**Why.** On production first use the owner listed a finding and was asked to
approve or decline it from a table holding only its kind, provider, root and
time: no record, no link, nothing about what changed. The owner asked for "a
readout in ChatGPT that tells me what it is we found, what the difference
is", and at least a link to the record, so that a decision is never a blind
click.

**What the owner now sees, per finding (`list_approvals`, at most 20 per
call, `moreReconciliationFindings` when there are more):**

- the record: title, provider link (https Notion or Google only), when it
  was created and last edited and, where the provider says, by whom
  (display names only, never addresses);
- a `brainRecordId` that `fetch_record` resolves (the finding's record gets
  an alias, as search does), so ChatGPT can show the current text;
- for a managed record, SIM-G's last write: Notion markers name the
  operation, so its kind and time; Drive markers keep only a hash of the
  operation, so its kind;
- plain sentences: `whatSimGFound`, `whatChanged`, `ifApproved`,
  `ifDeclined`, and `beforeDeciding` (fetch and show the text first);
- a missing record (gone or trashed) or a provider that cannot answer is
  said plainly; one slow provider cannot stall the list (5 seconds each).

**What it cannot show.** A before-and-after diff. SIM-G keeps a fingerprint
of what it wrote, never a copy (PRD: PostgreSQL holds operational state, not
a mirror of Brain content). Keeping prior copies would be a separate owner
decision on privacy and storage.

**Confirmation page.** The adoption page shows the same record, link,
`whatChanged` and `ifApproved`; without a readout it falls back to the
previous wording.

**Ports.** `ReconcilingKnowledgeProvider.describeForReconciliation`
(metadata only, never the body); `ReconciliationService.describeOpenFindings`
(owner only) and `describeFinding` (for the owner-bound confirmation). Notion
adds the read-only `users.retrieve` to its narrow SDK surface for display
names; without the integration's user-information capability names are left
out. Drive asks for `webViewLink` and `lastModifyingUser(displayName)`.
