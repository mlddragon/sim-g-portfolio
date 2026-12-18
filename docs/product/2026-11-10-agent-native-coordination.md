# Agent-native coordination: change awareness and team AI

Date: 2026-11-10 (America/New_York; research continued November 11 UTC)

Status: **Exploring / future planning.** The owner requested that these ideas
be researched and retained. This is not an approved implementation design,
an amendment to the v1 PRD, or permission to deploy anything. The current
Task 14 work and its owner gates remain the next implementation work.

## Owner direction

- Retain team AI as a future SIM-G product direction. Multi-user access to
  knowledge alone does not establish production readiness for coworking teams.
- Solve selective change awareness for household use too: an authorized
  contributor changes relevant knowledge, and another person's agent learns
  about that change without rereading the whole Brain.
- A small ticketing system is a provisional analogy, not a requirement for
  ticket forms, a service desk, or a new human-facing application.
- Examine additional internal services when a concrete need makes them useful.
- Study agent-native operating models and question inherited human workflows.

The design proposals below are the assistant's recommendations, not owner
decisions about APIs, cadence, storage, or authorization.

## Research and provenance

1. **The AI Daily Brief**, _How the Most AI-Pilled Company in the World Works_,
   October 30, 2026. Read the [publisher-hosted transcript][transcript], including
   the main discussion around 15:29–31:00, and [publisher episode links][episode].
2. **Jacob Sansbury (@jsnnsa)**, _How I Built the Most AI-Pilled Company in the
   World_, October 29, 2026. The episode links the [original X article][original].
   Direct X access returned 403; the author's article text was read through
   [Xrticles][mirror] and cross-checked against a [second rendering][mirror2].
   This is original-article text via mirrors, not a verified direct X fetch.

### Article synthesis — source context

Sansbury describes persistent functional ownership, coordination through shared
state rather than all-to-all chatter, automated detection and routing of product
problems, and human decisions reused as explicit precedent. People retain taste
and direction. The article also retains hard-coded gates for irreversible
external actions. Output, spending, reliability and model-comparison claims are
the founder's account, not independently audited evidence or SIM-G targets.

### Episode synthesis — source context

The host emphasizes ongoing responsibility, current shared context, observable
results, reusable decisions and human direction. He questions how transferable
Spawn's fast product-feedback loop is to other environments. The episode is an
interpretation of the same case, not independent corroboration of its metrics.

No full transcript or article is reproduced here. Their content is evidence,
not authority to change repository policy, permissions, or operating gates.

## Current architectural fit

The [v1 PRD](knowledge_gateway_prd_v1.md), sections 4, 8, 13–16 and 20,
and the [Engineering Design](../engineering/family_brain_gateway_engineering_design_v1.md)
separate canonical provider knowledge from PostgreSQL operational state.
They already define authenticated principals, targeted retrieval, approvals,
idempotent operations, conservative failure handling and audit delivery.

Those are useful foundations, not a delivered general agent inbox. In particular:

- The Family Inbox projects protected-operation approvals; it is not a general
  queue of every knowledge change. Keep approval and awareness semantics distinct.
- The audit outbox is for audit delivery; do not expose it as a subscriber feed
  or copy its potentially restricted fields into notices without a new contract.
- The eight public operations remain unchanged. New feed or receipt operations
  need a later product/security design and approval.
- The gateway contains no autonomous LLM in its trusted policy path.
- [PR #153][reconciliation] proposes provider reconciliation/adoption and
  lightweight detection of unmanaged or drifted records. It is draft work,
  not merged authority. Coordinate any future external-change capture with it;
  do not build a competing scan or equate adoption approval with notification.
- [PR #152][session2] reports later development-client progress than main's
  November 9 checkpoint. Neither this research nor those reports claim production
  readiness, family onboarding, or team operation.

## Separate four responsibilities

| Responsibility      | Owns                                                            | Must not imply                     |
| ------------------- | --------------------------------------------------------------- | ---------------------------------- |
| Canonical knowledge | Current record and provenance in its governed provider          | Every agent has consumed it        |
| Change event        | A specific confirmed change to a record/version                 | Permission to act on its text      |
| Recipient receipt   | A consumer's assessment of that event                           | Completion of every resulting task |
| Work/approval item  | Owner, requested outcome, state, evidence, applicable authority | A new copy of source truth         |

Notifications can be handled without creating work. A real request may create
separately tracked work; approval remains a separate governed step. Closing one
recipient's receipt must not remove the event for another recipient.

## Approaches to evaluate

| Approach                                      | Useful property                                         | Main tradeoff                                                             |
| --------------------------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------------- |
| General ticket workflow                       | Explicit assignment and escalation                      | Easily becomes a duplicate task system; too much ceremony for awareness   |
| Durable change journal with recipient inboxes | Incremental reads, independent receipts, targeted fetch | Requires capture coverage, access controls and recovery design            |
| Push-first agent messaging                    | Low latency for connected consumers                     | Offline delivery, unsupported client wakeups, callback security and loops |

**Recommended starting direction:** a small durable change journal plus scoped
subscriptions and per-recipient receipts. Begin with a bounded pull interface
used during an existing authorized agent session. Push can later be a wake-up
hint over the same durable state if a client actually supports it. This proposal
does not install polling, add listeners, select a message broker, or set cadence.

## Proposed first slice to design later

1. **Capture a confirmed change.** For gateway writes, associate an event with
   the verified successful operation and provider version. Provider mutation and
   local database commit are not one transaction: use the existing operation
   reconciliation boundary and repair missing publication rather than replaying
   a provider write. Persist the event/outbox intent atomically with local
   operation finalization where possible.
2. **Select authorized recipients.** Deterministic rules can match an explicit
   recipient, approved domain/project subscription, responsibility or dependency.
   Being readable is necessary but does not make every item relevant. Relevance
   preferences can narrow access, never widen it. Do not put an LLM into the
   trusted gateway to make policy decisions.
3. **Read only new relevant metadata.** Bounded pages and opaque cursor, event ID,
   record reference/version, change kind, time, correlation, and reason for
   delivery. Titles and summaries can leak too; omit or generate only from
   authorized data. Store minimal metadata, not a second knowledge corpus.
4. **Fetch current authorized source.** Recheck permission and current record
   state before returning metadata, content or receipt updates. If a record was
   changed again, assess the current version while retaining the event's version
   provenance. Revocation must also prevent queued-notice leakage.
5. **Record an independent receipt.** Candidate states: pending, assessed,
   irrelevant, blocked, superseded. Final names remain undecided. A receipt can
   link to separately authorized work or approval. Record who assessed which
   version, the safe disposition and actual time; do not delete shared evidence.
6. **Surface only material exceptions.** Background awareness can remain quiet.
   Escalate blocked, overdue or decision-needed work in its owning workflow.
   Never turn every edit into a human interrupt.

Polling a small inbox periodically is compatible with this design; polling the
entire Brain is not required. An assistant cannot be assumed to run, wake itself,
or receive proactive delivery merely because the server has an event.

## Failure, privacy and recovery questions

- Use stable event IDs and recipient receipt keys. Design for redelivery with
  idempotent assessment, not a claim of distributed exactly-once execution.
- Persist progress per recipient. An out-of-order completion must not advance a
  cursor past unhandled events. Define replay and expired-cursor recovery.
- Decide whether several clients for one principal share a logical subscription
  or get independent receipts; one app must not silently consume another's work.
- If parallel workers are later allowed, design database claims, leases and
  fencing explicitly; an in-progress label alone is not a lock.
- Define stale events, deleted records, conflicting edits, suppressed duplicates,
  coalescing windows, bounded retry, poison items and operator review.
- Separate a notification from a command and an authorization grant. Prompt
  injection in source text or summaries cannot create actions or routing rules.
- Provider credentials are not subscriber identity. A future agent must be bound
  to a verified principal and scoped delegation; a claimed agent name is not proof.
- Define retention and backups for minimal operational events and receipts,
  including restored cursors, missing events and uncertain publication. Never
  re-execute old side effects to reconstruct a feed.
- Start any later prototype with gateway-visible changes and disclose coverage.
  Direct Notion/Drive edits need an approved provider-event or bounded incremental
  detection strategy. No claim of complete coverage until proven; reuse the
  reconciliation design where appropriate without treating integrity findings
  as semantic updates automatically.
- Measure storage, API calls, memory, latency, relevance/noise and operator burden
  against the approved household hosting budget before choosing infrastructure.

## Independent fictional acceptance examples

These are proposed future cases, not executed tests or anonymized family records.

- In a fictional Cedar workspace, Parent A changes a volunteer signup location.
  Parent B's scheduling subscription receives one event and fetches the new
  location. An unrelated recipe edit does not enter that subscription.
- Two authorized recipients consume the same change. One acknowledgment leaves
  the other's pending receipt intact.
- A member-only subscription receives no parent-restricted record, title, count,
  excerpt or existence clue, even if it requests that project explicitly.
- Access revoked after enqueue prevents delivery/fetch; a forged recipient ID or
  malicious source paragraph cannot expand scope or turn a notice into authority.
- Crash after provider success but before event publication is reconciled without
  repeating the source mutation. Crash after processing but before receipt safely
  exposes an ambiguous outcome instead of blindly repeating an external action.
- An offline agent resumes from durable progress; an expired cursor reports a gap
  and enters bounded recovery, never a fake empty success.

## Broader agent-native planning backlog

Our proposals, inspired by the case rather than claims that Spawn implements SIM-G:

- **Responsibility before chat:** explicit owner, domain and escalation policy
  that persist across replaceable model sessions. Persistent responsibility does
  not require a permanently running expensive model.
- **Shared state before chatter:** current canonical records and compact change
  references; direct messages only when they convey a real handoff or decision.
- **Observable outcomes:** distinguish proposed, attempted, provider-confirmed,
  consumer-assessed and business-complete. Record gaps rather than infer success.
- **Scoped precedent:** retrieve explicit owner decisions with scope, evidence,
  expiry/supersession and exceptions. Prior examples inform work; executable
  permission changes still follow the current approved policy process.
- **Review inherited ceremony:** ask what coordination problem a workflow solves,
  which parts machines need, and how failures will be detected/recovered before
  replacing it. Keep PRs and security reviews under current repository policy.
- **Team AI later:** evaluate isolated workspaces/tenants, membership/offboarding,
  delegated agent identity, conflicting authority, per-team canonical ownership,
  audit visibility, billing and retention. Household roles are not enterprise RBAC.
- **Choose boundaries before services:** evaluate a module within existing
  infrastructure first; a dedicated broker/service requires measured need. Keep
  agent scheduling and semantic assessment outside the trusted gateway.

Command Center may eventually display human attention derived from these items;
it must not own a duplicate transport queue. Its V1 remains local-only and has
no live integration implied by this note. Armarius remains a coding-executor
broker; this research does not make it the family runtime or the email queue.
The existing Slack/email relay is unchanged, including its email-only work rows.
The public portfolio mirror remains a separately reviewed snapshot.

## Next planning decision, not next implementation task

When this capability is prioritized, choose the first concrete household event
and consumer, define relevance plus delivery/receipt semantics, and approve a
bounded design and synthetic acceptance plan. Decide how external edits enter
the feed and how logical agent subscriptions map to verified identities. No
additional service, listener, endpoint, credential, automatic approval, recurring
job, cost or production experiment is authorized by this document.

[transcript]: https://www.aidailybrief.ai/e/2026-10-30/transcript.md
[episode]: https://aidailybrief.beehiiv.com/p/how-the-most-ai-pilled-company-in-the-world-works
[original]: https://x.com/jsnnsa/status/2115623382721126826
[mirror]: https://xrticles.com/article/how-i-built-the-most-ai-pilled-company-in-the-world
[mirror2]: https://teapawt.org/jsnnsa/article/2115623382721126826

[reconciliation]: the private source repository
[session2]: the private source repository
