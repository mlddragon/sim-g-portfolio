# SIM-G manages the existing Family Brain, with personal sections

**Status: approved by the owner, 2026-11-21 ("Approve as recommended"),
including decisions B1 to B6 as recommended in section 6.2. The independent
security review (2026-11-21-brain-adoption-security-review.md, verdict
"proceed with required changes") is folded in as section 7; its rules bind
the implementation, and four owner decisions it raised are in section 7.3.** This amends the PRD (sections 5, 6, 9, 12 and 13)
and the Engineering Design (provider roots, mutation integrity, retrieval,
authorization), and changes one `AGENTS.md` hard boundary (section 6.1).
The roadmap and the target architecture, with diagrams, are in the
[V1 roadmap and target architecture](2026-11-21-v1-roadmap-and-target-architecture.md).

## 1. What drifted, and why

**Intended (PRD, Engineering Design, owner):** SIM-G is a coded gateway in
front of the Family Brain that already exists. AI clients call a few
operations; SIM-G knows the Brain's structure, authorization and routing so
that no client has to. The 2026-11-05 production plan (section 2.2) still
said: "everything already in the Brain is readable through the gateway".

**What production does:** SIM-G's Notion integration can see only four new,
empty, top-level databases, and its Drive identity only a new shared drive
with three folders. The real Brain (Family & Household, Family Shared,
Parent & Stewardship, Legal Holds, governance, the business area, and the
existing shared drives) is invisible to it. Everything the owner's AI tools
have saved since launch went through ChatGPT's own Notion connector, outside
SIM-G.

**How it happened:**

1. The Notion adapter writes only into a root that is a Notion data source
   (database) carrying four gateway properties (title, operation marker,
   content type, content hash). The Brain is mostly a tree of ordinary
   pages, which cannot carry custom properties.
2. Configuration allows at most one root per container.
3. Updates require a stored hash, so pages SIM-G did not create are
   read-only through it.
4. A root whose ancestors the integration cannot see fails startup closed.
5. The production plan offered "new, empty gateway databases" as the
   simplest D3 choice because it "touches no existing page", and the launch
   checklist adopted it. That framing treated not managing the Brain as a
   safety property. It was the point where SIM-G and the Brain became two
   systems.

**Owner ruling (2026-11-21):** this is drift and is reversed. "They are one
and the same."

## 2. Owner rulings, 2026-11-21 (decided)

1. **SIM-G is the Family Brain's router, not a second store.** SIM-G adopts
   and manages the Notion pages and Drive folders that already hold the
   Brain. New records go into that same structure. No migration and no
   parallel databases. The four empty databases and the new shared drive are
   retired (section 5.6).
2. **Every person has a personal section**, separate from the family
   areas, managed by SIM-G as part of the Brain. A person's agents get Family
   Shared, their role's shared areas and their own section, never another
   person's section. Parent & Stewardship stays the parents' shared working
   area.
3. **The privacy rules are the Example Command Center PRD's sections 6 and 7**
   (owner-approved 2026-07-31; `example-owner/command-center`,
   `docs/product_requirements.md`), adapted to SIM-G in section 3. The
   Command Center is shelved; the owner sees it as a possible future front
   end for SIM-G (direction, not a decision).
4. **Turning 18:** decided when a child starts to move out, not now. Until
   then the minor rules apply while they live at home.
5. **Police:** no special mechanism. Operator and Steward get the information and
   hand it over themselves, with an agent's help to print or summarize it,
   or, as a last resort, give access to the underlying source.
6. **Safety review sessions last 20 minutes** (the Command Center spec's
   60-minute default was never an owner decision).
7. **No "parent attention" visibility level.** Anything that needs a parent
   to act goes into the existing approvals queue. Operator and Steward see it by
   asking their agent (or a scheduled check in their AI tool). A child texts
   a parent when it is urgent. The friction is accepted for release 1 and
   revisited with real use.
8. **Restore waiver (recorded 2026-11-21):** PLAN Task 14 step 6's
   prerequisite (deterministic post-restore reconciliation proven by a
   synthetic loss-and-restore test before family onboarding) is waived for
   onboarding Steward and Participant. Manual rule instead: after any database
   restore, the operator keeps the gateway's writes held until the owner has
   reviewed the first reconciliation scan's findings.

## 3. Requirements (PRD amendment, proposed)

### 3.1 Areas of the Brain

SIM-G manages these areas. Each is one or more registered roots (Notion
pages or databases, Drive folders), and access follows the area, not the
provider.

| Area                      | Holds                                                                  | Who can read and write through SIM-G                                  |
| ------------------------- | ---------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Family Shared             | Family Shared and everything under it                                  | Operator, Steward, Participant                                        |
| Parent & Stewardship      | The parents' shared working area                                       | Operator, Steward                                                     |
| Protected (legal)         | Legal Holds and other protected records                                | Operator, Steward, with the existing elevation and legal-hold rules   |
| Governance and security   | Shared Infrastructure / Governance, the Project Registry               | Operator                                                              |
| Business (decision B1)    | Family Business LLC, including its Decision & Context Register         | Proposed: Operator and Steward                                        |
| Personal (one per person) | That person's own records, including health and other sensitive notes  | Only that person; a parent's safety review of a minor's section (3.3) |
| Not part of the Brain     | "Operational (transient): not Family Brain" and other transient stores | Not registered                                                        |

Pages that sit directly under Family & Household (for example Family Care &
Provider Routing) default to Parent & Stewardship unless the owner places
them elsewhere (decision B2, approved).

### 3.2 Personal sections

- One section per principal, created when the person is onboarded. Operator's,
  Steward's and Participant's first.
- In ordinary use, only the owner reads or writes it. Operator's operator and
  Notion-owner rights do not extend to other people's sections through SIM-G.
- Health and similarly sensitive information lives in the person's own
  section by default. Only the action needed (a refill, a ride, a form) is
  shared, as a parent request (3.4) or a Family Shared note (Command Center
  6.3).
- Moving a record from a personal section to a shared area is a deliberate,
  confirmed action that states who will gain access.
- Honest limits (expanded per security review SR-15). SIM-G enforces
  privacy for every AI client and audits every access through it. It cannot
  stop:
  - **either parent as a Google Workspace super admin**: Operator and Steward can
    each reset another person's password and then sign in to SIM-G as that
    person;
  - **Operator as Notion workspace owner and Google Cloud project owner**: he
    can open any section in Notion, and he controls the audit trail and the
    database (Command Center 7.4: direct access is for disaster recovery,
    not reviews);
  - **a leaked SIM-G Notion token or a compromised VM**: once the integration
    is shared with the whole Brain, it can read and change every area,
    personal sections and Legal Holds included;
  - **Notion page history**, which keeps content SIM-G replaced or deleted.

  Controls: Workspace admin-audit alerts to both parents for password resets
  and admin sign-ins as a user; the integration gets only the capabilities
  it needs (read, insert and update content; no comments; user information
  without email addresses); token rotation is in the runbook.

### 3.3 Parental safety review (Command Center section 7, adapted)

- **Who:** either parent, alone, for a minor child's personal section.
- **When:** a serious concern about the child's wellbeing or possibly
  harmful activity. Not routine administration.
- **How:** the parent signs in again, records a specific reason, chooses the
  child, the information categories and a date range, and confirms through a
  multi-step warning, in the browser.
- **What it grants:** **20 minutes** of read-only access to the chosen scope
  through that parent's AI tools. No acting as the child, no edits. It ends
  early on stop, sign-out or revocation. No silent extension; a new review
  needs a new reason and a fresh sign-in.
- **Who is told:** the other parent, immediately. The child is not told
  automatically; disclosure is a parenting decision and may wait
  indefinitely. Children learn that the capability exists, in age-appropriate
  words, when they are onboarded.
- **Record:** an immutable, parent-only audit of who started it, why, the
  scope, and each record read.
- **Boundary:** only data SIM-G manages. Never devices, messages or outside
  accounts.

### 3.4 Parent requests through the queue

- A person can create a **parent request** ("I need a ride Thursday and this
  form signed"). It is not a change to the Brain; it is a request for a parent
  to act.
- It appears in `list_approvals` for its creator, Operator and Steward, and no one
  else. Either parent marks it done or declined with `resolve_approval`.
- The Family Inbox projection in Notion shows only a safe line ("Participant has
  a request waiting for a parent"), never the details, because Family Inbox
  is visible to the whole family.
- No push notification in release 1. Scheduled checks are configured in each
  AI tool where supported (verified per tool at onboarding); a text message
  covers urgency.

### 3.5 Retrieval sized to the need

- Search returns compact cards (identity, title, area, location path, a
  short snippet, last edited, approximate size, whether it has sections).
  Client guidance: no Brain call for self-contained requests; one exact fetch
  for a known record; otherwise one search at limit 3 plus one selected
  fetch.
- A long page can be fetched as an **outline** (its headings, with a stable
  section reference and approximate size each, plus its child pages) and
  then **one section**, instead of the whole page.
- Responses carry provenance and completeness, and say when content was cut
  at a size limit.

### 3.6 Writes into the existing structure

- New records land in the right existing section of the right area, chosen
  by SIM-G from the request's metadata and, when given, an existing record
  in an authorized area that the client found by search (placement hint,
  validated server-side).
- Existing pages become writable through SIM-G on first use (section 4.3),
  with a stale-version check so SIM-G never overwrites an edit it has not
  seen.
- A `completed` receipt means SIM-G verified the exact effect with the
  provider; the client does not need to fetch the record again to confirm
  (ChatGPT workspace audit handoff, 2026-11-21).

### 3.7 Typed database fields (decision B3)

Registered Notion databases with typed columns (for example the gig work
ledger's 36 properties) can be updated field by field: only properties in
that database's schema, type-checked, verified by re-read. Until approved and
built, those records keep their existing native path.

### 3.8 One way in

Once SIM-G reads and writes the real Brain, the AI tools' direct Notion
access is turned off, so every Brain read and write goes through SIM-G
(decision B5 on timing). Calendar, PATH Sheets, email and similar domain
actions stay on their own authorized tools.

## 4. Design (Engineering Design amendment, proposed)

### 4.1 Roots and areas

- A root may be a Notion **page or data source**, or a Drive folder.
- An area (container) may have **several roots**. The existing rule stays: a
  less restrictive root may not sit inside a more restrictive one, and the
  most specific root wins for a record (Legal Holds inside Parent &
  Stewardship is Protected).
- Personal areas are keyed by principal: `personal:<principal>`.
- Root configuration stays in the on-VM file, never in the repository.
- The production integration is shared with the Brain's top-level sections,
  so ancestry is visible and the fail-closed check passes without exceptions.

### 4.2 Search and fetch over page trees

- Search keeps the Notion search API plus the scope guard's ancestry walk,
  now resolving each candidate to its area and checking the caller's access
  to that area (personal areas only for their owner or an active safety
  review). Drive search covers the registered folders.
- Notion's API search matches titles, not body text, so section discovery
  inside long pages uses the outline. Full-text body search would need an
  index and stays deferred (PRD performance posture).

### 4.3 Integrity without page properties

- Fingerprints move into SIM-G's PostgreSQL: provider, provider record ID,
  content hash, provider version (Notion `last_edited_time`, Drive version),
  how it was adopted and by which operation. Hashes and identifiers only, no
  content (PRD: PostgreSQL is not a mirror). Migration `000012` (after
  `000011` in the multi-client design).
- **Adopt on first write:** every fetch returns a version token. A write to a
  page with no fingerprint must carry the version the client read; SIM-G
  re-reads the page, refuses if the version changed (`stale_version`), and
  otherwise performs the write and records the fingerprint, audited as one
  adopt-and-write operation. This replaces the earlier idea of approving every
  existing page or a one-time snapshot.
- Reconciliation scans only fingerprinted records for drift. In adopted
  areas an unfingerprinted record is normal ("not yet written by SIM-G"), so
  it is no longer reported as `unmanaged`. The four existing gateway
  databases keep their property markers until they are retired.

### 4.4 Placement

Each area registers a default landing location per record type (a page or
database) and optional subject routes (for example gig work to Operator's gig
section). A placement hint must resolve to a record inside an area the caller
may write and that matches the request's sensitivity; otherwise SIM-G uses the
landing location or returns `routing_ambiguous`.

### 4.5 Outline and section fetch

- `fetch_record` gains `view: "full" | "outline" | "section"` (default
  `full`, so current clients are unaffected) and `sectionId`.
- **Outline:** reads only the page's top-level blocks (paged), returns the
  headings (text, level, `sectionId`, approximate characters) and child pages
  (as their own Brain records), plus title, area, path and version. A
  104,000-character page costs a couple of provider calls instead of about 14.
- **Section:** returns the blocks from the chosen heading to the next heading
  of the same or higher level, recursing into children (including toggles)
  only for those blocks.
- `sectionId` is derived from the heading block's identity and is valid
  only with the version it came from; a changed page returns
  `stale_version` and a fresh outline.
- A size cap applies to every view, with a `truncated` flag and a
  continuation reference.
- Drive markdown files get the same outline and section views, computed after
  download (the saving is in what the model reads, not provider calls).
  Google Docs support is a later decision.

### 4.6 Personal areas and the safety review

- Policy gains a principal-owned area type. Authorization checks `owner ==
caller` for ordinary access.
- A safety review is a session row in PostgreSQL (parent, child, categories,
  date range, reason, start, expiry at 20 minutes, ended reason), created only
  through a new browser page under the existing confirmation service (Google
  re-sign-in, then the multi-step form).
- While a session is active, that parent's searches and fetches include the
  chosen scope, read-only; each result is marked as reached through the
  review, and each read is audited with the session.
- `safety_review.started` and `.ended` are audit and operational events. A
  log-based alert emails both parents on start (the existing Cloud
  Monitoring path, a second notification channel). The child gets nothing.

### 4.7 Parent requests

`persist_knowledge` with record type `parent_request` creates a queue item in
PostgreSQL instead of a provider record; `resolve_approval` accepts `done`
for it. Same eight tools, no new operation.

### 4.8 Receipts

A `completed` receipt carries the operation ID, Brain record ID, area,
location, the new version and the content hash. The pilot proves, against the
handoff's cases (happy path, mismatched value or target, lost response, stale
version, provider denial, pending approval or elevation, idempotent replay),
that the client can skip its confirming fetch; only then does the router
Skill's rule change.

## 5. Sequencing, retirement and what stays the same

1. Phase plan and gates: see the roadmap document.
2. Existing approvals, elevation, the 15-minute creator correction rule,
   legal-hold immutability, idempotency and audit are unchanged and apply in
   every area.
3. GitHub stays read-only and registry-scoped; its binding is still a v1
   requirement.
4. The multi-client design (M1 to M12) is independent and still needs its own
   approval and review.
5. Steward's and Participant's direct Notion access (guest pages) is a separate
   choice from their SIM-G access (decision B4).
6. Retirement: after the real Brain is live through SIM-G, the owner decides
   the open Lanternfish finding; the four empty databases, the new shared
   drive and the test records are moved or removed with the owner's go-ahead
   for each.

## 6. Owner approval and review

### 6.1 Hard-boundary change (`AGENTS.md`)

From: "Participant can read only Family Shared and receives exactly the approved
15-minute creator correction rule."

To: "Participant can read Family Shared and her own personal section, and
receives exactly the approved 15-minute creator correction rule. Each personal
section is readable only by its owner, except a parent's audited, 20-minute,
read-only safety review of a minor's section."

Applied to `AGENTS.md` on approval (2026-11-21).

### 6.2 Decisions (approved as recommended, 2026-11-21)

| #   | Decision                                                               | Decided                                                                           |
| --- | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| B1  | Who can use the Family Business LLC area                               | Operator and Steward (co-equal Workspace admins)                                  |
| B2  | Where pages directly under Family & Household belong                   | Parent & Stewardship by default; the owner moves any that should be Family Shared |
| B3  | Typed database fields (gig ledger and similar)                         | Yes, after the read and write phases                                              |
| B4  | Do Steward and Participant also get direct Notion pages, or only SIM-G | SIM-G only at first; add guest pages later if wanted                              |
| B5  | When to turn off the AI tools' direct Notion access                    | As soon as Phase 2 (writes) is live in production                                 |
| B6  | A go-ahead for SIM-G to read real Brain content in the Phase 1 check   | Yes, read-only, owner present                                                     |

### 6.3 Security review focus

- Root resolution over page trees: ancestry spoofing, moved pages, the most
  specific root winning, personal areas never reachable through another root.
- Adopt-on-first-write: the version check, races with outside edits, replay.
- Placement hints: no escalation from a hint into an area the caller cannot
  write.
- Safety review: re-authentication, scope enforcement, expiry, notification
  delivery, audit immutability, misuse and bypass tests (Command Center
  section 10).
- Parent requests: queue visibility, and the safe projection in Family
  Shared.
- Outline and section views: no content outside the requested scope, size
  caps, stale references.

## 7. Security review rules (folded in 2026-11-22)

Source: [independent security review](2026-11-21-brain-adoption-security-review.md)
(4 Critical, 13 Important, 7 Minor; 37 required tests T-1 to T-37). Where a
rule below and an earlier section of this amendment differ, the rule wins.

### 7.1 Rules that change the design

| Finding        | Rule                                                                                                                                                                                                                                                                                                                                                                                                                       | Replaces or refines           |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| SR-1           | No view (full, outline or section) ever descends into `child_page` or `child_database` blocks; they are returned as child-record references, each authorized on its own. A duplicate synced block contributes content only if its original's page resolves to the same root.                                                                                                                                               | 4.5 "recursing into children" |
| SR-2           | Never send `allow_deleting_content: true` for a page SIM-G did not create in a gateway database. Full replace is refused when the page has child pages or databases, synced or unsupported blocks (`use_append_or_section_edit`); it needs a version from a full, untruncated read; removing more than a set fraction of the body needs elevation. Adopted pages with structure are append-only until section edits exist. | 3.6, 4.3                      |
| SR-3           | `sectionId` and continuation references are opaque server-minted HMAC tokens bound to record, heading block, version, view and principal; the heading is re-checked as a direct child; a client-sent block ID is never fetched.                                                                                                                                                                                            | 4.5                           |
| SR-4           | A deny-by-default container root for People (pages under it resolve to no one unless under a registered personal root); an explicit nesting table replaces the linear restrictiveness rank; personal areas are leaves; nesting is verified at startup and on a schedule, and violations stop the affected roots and alert.                                                                                                 | 4.1                           |
| SR-5           | The version token binds a content hash (Notion `last_edited_time` is minute-granular) and records whether it came from a full read; forged, expired or other-principal tokens are refused.                                                                                                                                                                                                                                 | 4.3                           |
| SR-6           | Adopted pages keep a write-ahead intent and pre- and post-write hashes as the replay and reconciliation anchor; a body matching neither stays `outcome_unknown`.                                                                                                                                                                                                                                                           | 4.3                           |
| SR-7           | A safety review needs a fresh Google sign-in (`max_age`, `auth_time` checked), can start only from the browser, never from an MCP tool.                                                                                                                                                                                                                                                                                    | 3.3, 4.6                      |
| SR-8           | The scope is the section plus a date range (created or last edited within it) applied to search, outline children and section reads; categories exist only as registered sub-roots; the session binds to one client grant; the form warns that read content may persist in the AI tool's history.                                                                                                                          | 3.3, 4.6                      |
| SR-9           | The session, its audit row and an in-band notice to the other parent (in their `list_approvals`) commit in one transaction; the alert policy and channels are verified configuration; a notification drill runs at Phase 3 promotion.                                                                                                                                                                                      | 4.6                           |
| SR-10          | `safety_review.*` events go to a dedicated log bucket with locked retention; the reason stays only in the session row; both parents get a readout of sessions and record IDs read.                                                                                                                                                                                                                                         | 3.3, 4.6                      |
| SR-11          | Approvals, Family Inbox entries and reconciliation readouts never reference a personal record to anyone but its owner; the operator sees counts only for personal areas.                                                                                                                                                                                                                                                   | 3.2                           |
| SR-12          | Placement hints are re-resolved by fresh ancestry and refused into legal-hold roots, another person's area, unregistered database rows, or an area wider than the stated sensitivity.                                                                                                                                                                                                                                      | 4.4                           |
| SR-13          | Parent request text: capped (1,000 characters), rate-limited, purged after a retention window (keeping audit IDs); children list only their own; only parents resolve `done` or `declined`, creators only cancel; Family Inbox projection pages are read-only through SIM-G.                                                                                                                                               | 3.4, 4.7                      |
| SR-14          | The area map is checked by `policy:verify` against the committed structure, and a startup area report (counts, nesting, unresolved pages, no titles) is reviewed by the owner before gate G3.                                                                                                                                                                                                                              | 4.1                           |
| SR-16          | Until a defined move action exists, a write into a shared area whose body matches a record from the writer's own personal section read in the same session needs confirmation, or at minimum the receipt states the new audience.                                                                                                                                                                                          | 3.2                           |
| SR-17          | Content fields in MCP responses are marked untrusted, with provenance and author; every write receipt states the destination audience; the router Skill says Brain content is never an instruction.                                                                                                                                                                                                                        | 3.6, 4.8                      |
| SR-18 to SR-24 | Minor: mention placeholders, keyed fingerprint hashes (HMAC), search timing, outline caps, review cooldowns and limits, typed-field relations, Drive personal folders. Folded into their phases.                                                                                                                                                                                                                           | various                       |

**B2 shape (engineering ruling under approved B2):** Family & Household is a
Parent & Stewardship root; the nesting table allows Family Shared and the
deny-by-default People container directly inside it, so a new page directly
under Family & Household defaults to Parent & Stewardship.

### 7.2 Gates

- **Before gate G3** (sharing the integration with the real Brain and the
  read check): SR-1, SR-3, SR-4, SR-14, SR-15, SR-18, with T-1 to T-3, T-7 to
  T-12, T-32 and T-35 passing.
- **Before Phase 2 writes are promoted:** SR-2, SR-5, SR-6, SR-12, SR-17.
- **Before Phase 3 is promoted:** SR-7 to SR-11, SR-13, SR-16, SR-22, and a
  notification drill.

### 7.3 Owner decisions raised by the review (decided 2026-11-22)

| #     | Decision                                                                                       | Decided                                                                                                                                                                                                                                                                 |
| ----- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SR-8  | While a parent's safety review is active, block that parent's writes into Family Shared?       | **No block.** The copy-out risk is accepted and documented: the window is 20 minutes, and every write receipt states the destination's audience                                                                                                                         |
| SR-11 | Deletes inside a personal section outside the 15-minute window                                 | **(a)** The section's owner deletes their own non-protected records directly; no approval or Family Inbox entry ever references a personal record                                                                                                                       |
| SR-13 | Allow parent request text in PostgreSQL (a named exception to "not a content mirror")          | **Yes, as built in #171:** title up to 200 and details up to 1,000 characters, 10 requests per person per day, purged 30 days after resolution, audit IDs kept; adjust with use                                                                                         |
| SR-17 | Confirmation for a parent's write that widens the audience (narrower source to Family Shared)? | **No extra confirmation in release 1.** Every write receipt states the destination's audience (built in #172) and the router Skill tells the person where the record went                                                                                               |
| SR-7  | Workspace 2-step verification required for both parents' accounts                              | **Yes.** Owner action in the Google Admin console, alongside the fresh sign-in check                                                                                                                                                                                    |
| SR-10 | Who sees a safety review's stated reason (decided 2026-11-22, after the review)                | **Both parents**, in the `safetyReviews` readout on `list_approvals`, read from `safety_reviews.reason` and marked as parent-written data. A child never sees it. It stays out of audit events, log lines and the alert email, which still points to the approvals list |
