# Parental safety review

Either parent, alone, can open a deliberate, audited, 20-minute, read-only
review of a minor child's personal section, for a serious concern about the
child's wellbeing or possibly harmful activity. It is not for routine
checking. Source: the Brain adoption amendment
([sections 3.3, 4.6 and 7](../engineering/2026-11-21-brain-adoption-and-personal-sections.md)),
the security review's SR-7 to SR-10 and SR-22, and Example Command Center PRD
section 7 for intent.

## What a review is

| Property       | Rule                                                                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who            | A parent (owner operator or parent steward). Never a child; never the other parent's or their own section.                                                                 |
| Whose section  | A principal marked as a minor (`principals.minor`, server-side; absent means not reviewable).                                                                              |
| Scope          | The child's registered personal roots chosen on the form (the "categories"), and records **created or last edited** within the chosen dates (SR-8).                        |
| Through        | **One** client grant chosen on the form. The parent's other connected clients get nothing more (T-19).                                                                     |
| Length         | Exactly 20 minutes from the start. Never extended. A new review needs a new fresh sign-in and reason.                                                                      |
| Access         | Search and fetch only. Every write into the child's section is refused (`safety_review_read_only`, T-20).                                                                  |
| Ends           | Stop page, expiry, the grant's revocation (or replacement by a new connect), or sign-out (principal or Google binding disabled).                                           |
| Limits (SR-22) | One active review per parent; 30 minutes' cooldown after a review of the same child by the same parent ends; at most 3 per parent per child per 24 hours.                  |
| Told           | The other parent, at once, in-band (their `list_approvals`) and by email. The child is not told automatically; children learn the policy at onboarding.                    |
| Record         | Session row (with the reason, the only place it is stored), `safety_review.*` audit events, and the record IDs read. Both parents see the session, its reason and the IDs. |

A review starts only when another active parent exists to be told
(`no_other_parent` otherwise; engineering ruling 2026-11-22).

## Starting one (parent)

1. Open `https://<gateway host>/safety-review` in a browser and check the
   address bar. No AI client or MCP tool can start, stop or extend a review
   (SR-7, T-17).
2. **Sign in again.** SIM-G sends Google `prompt=login` and `max_age=300` and
   refuses an ID token whose `auth_time` is missing or more than about six
   minutes old (`signin_not_fresh`). Workspace 2-step verification on both
   parents' accounts is the second factor (owner decision 2026-11-22).
3. Fill the form: the child, the parts of the section, the dates (up to a
   year, ending today or earlier), one connected AI tool, the specific reason
   (20 to 1,000 characters) and the child's name typed out.
4. Read the warning, which says that anything the AI tool reads may stay in
   its chat history and memory after the review. Use a temporary or
   no-memory chat. Tick the acknowledgement and start.
5. Ask the chosen AI tool. Records reached through the review carry
   `reachedThrough: { kind: "safety_review", safetyReviewId, note }`.
6. Stop early with **Stop the review now** on the same page. If the browser
   was closed, open `/safety-review` again and sign in; a live review shows
   its stop button.

A parent's writes elsewhere (for example into Family Shared) are **not**
blocked during a review: owner decision 2026-11-22 (SR-8 item 5), copy-out
risk accepted, because every write receipt states the destination audience.

## What the other parent sees

- **Email** from the `SIM-G <env>: safety review started` alert: the review
  ID, parent and child principal IDs and the end time. Never the reason.
  Log-based alerts send at most one email per 5 minutes, so the in-band
  notice is the guaranteed path (SR-9).
- **`list_approvals`** (both parents, every review of the last 30 days):
  `safetyReviews[]` with `safetyReviewId`, `startedBy`, `child`, the stated
  `reason` (`text`, marked `contentTrust: "untrusted"` with a notice that a
  parent wrote it), `roots`, `dateRange`, `startedAt`, `expiresAt`, `status`, `endedAt`, `endedReason`
  and `recordsRead[]` (Brain record IDs, how read, first read, count). The
  session row, its `safety_review.started` audit row and the notice commit in
  one transaction; the review does not exist until all three do (T-22).

## Audit and logs (SR-10)

- Events: `safety_review.started`, `.ended` (`stopped`, `expired`,
  `grant_revoked`, `signed_out`) and `.record_read`. They carry the session,
  parent, child, grant, roots, dates, times and record IDs. The serializer
  refuses any other field, so the reason or a title can never reach a log or
  an email (T-24).
- They reach the normal audit bucket and the dedicated
  `family-brain-safety-review` bucket, whose retention is **locked** in
  production. Any change to a sink, exclusion or log bucket emails both
  parents and the owner.
- **Honest limit:** Operator, as Google Cloud project owner, can still delete the
  project, edit PostgreSQL or change IAM. The locked bucket and the change
  alert make that visible, not impossible. The reason is stored only in
  `safety_reviews.reason`. Both parents read it there through
  `list_approvals` (owner decision 2026-11-22); a child's list never has it,
  and it never reaches audit events, log lines or the alert email.

## Operator tasks

- **Mark a minor** (owner decision, per child, before their onboarding):

  ```sql
  UPDATE principals SET minor = true WHERE id = 'prn_<child>';
  ```

  A minor must be a `family_participant`. Clearing the flag ends nothing on
  its own; the active review stops resolving at once.

- **End every review now** (incident): revoke the parent's grant with the
  OAuth CLI (`oauth revoke --grant <id>`); the sweep records it as
  `grant_revoked` within a minute and reads stop immediately.
- The sweep (`SafetyReviewSweepLoop`) runs every minute and logs
  `safety_reviews_ended` (counts only) or `safety_review_sweep_failed`.

## Before Phase 3 promotion and after any alerting change

1. **Terraform inputs** (owner, never committed):
   `safety_review_alert_emails` (each parent's own mailbox, not a group) and
   `safety_review_retention_days` (365 to 3,650; locking is irreversible, so
   decide before the first production apply).
2. **Readiness check** (T-23): export the live configuration read-only and
   run the check. It fails if the policy, either channel, the locked bucket
   or the sink is missing or changed.

   ```bash
   gcloud alpha monitoring policies list --format=json > policies.json
   ```

   ```bash
   gcloud beta monitoring channels list --format=json > channels.json
   ```

   ```bash
   gcloud logging buckets describe family-brain-safety-review --location=<region> --format=json > bucket.json
   ```

   ```bash
   gcloud logging sinks describe family-brain-safety-review --format=json > sink.json
   ```

   ```bash
   SAFETY_REVIEW_ALERT_EMAILS=<parent one>,<parent two> SAFETY_REVIEW_RETENTION_DAYS=<days> pnpm safety-review:readiness .
   ```

3. **Notification drill** (SR-9 item 4): with fictional content only, start
   and stop a review of a test minor; confirm both parents got the email, the
   other parent's `list_approvals` shows the review, and the `ended` event
   reached the dedicated bucket.
4. **Workspace 2-step verification** enforced for both parents (Google Admin
   console, owner action).
