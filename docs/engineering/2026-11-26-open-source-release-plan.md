# SIM-G as an open-source family agent brain: audit and release plan (proposed)

**Owner:** Operator Example
**Date:** 2026-11-26
**Status:** Proposed planning document. Not approved. No code,
configuration, credential, cloud or production change is authorized by this
document. Its recommendations are engineering proposals for the owner to
accept, change or reject (decisions OS1 to OS9, section 7). If approved, each
phase still gets its own design amendment, and the identity, client
registration and policy changes get an independent security review before
any code. Merging this document into `main` keeps it for further review; it
is not approval. Approval needs an explicit owner decision recorded in root
`STATUS.md`. Owner (2026-12-04): not ready to approve or implement; expects
several more review passes first.
**Would amend, on approval:** PRD sections 1, 4, 5, 6, 9, 13 and 19;
Engineering Design sections 2, 4.2, 4.3, 9, 11, 14, 15, 16 and 18; decision
M1 of the proposed [multi-client MCP design](2026-11-21-multi-client-mcp-design.md);
the `AGENTS.md` hard boundaries that name family members. These stay
unchanged: no anonymous operation; verified identity is authoritative;
provider credentials stay server-side; PostgreSQL is never public and never
a mirror of Brain content; the eight operations; deterministic policy with no
embedded LLM in the trusted path; never a generic provider proxy; dev and
prod separation; legal-hold evidence is immutable.
**Request (owner, 2026-11-25):** plan how to release SIM-G on GitHub as an
open-source, family-focused agent brain. Owner report: the few people the
owner has talked to would be excited to set something like this up for their
own families, but it is not there yet, and it still takes too much of the
owner's own work to get up and running, beyond ordinary development. The goal
is that it is easy to install, set up and run, and open for others to
contribute.
**Audited:** `main` at `bf20ebe` (2026-11-25). `9f7735d`, merged since,
adds one runbook and status notes only.

## 1. Summary

The trusted core is close to shareable. Identity, policy, routing, idempotent
execution and audit already sit behind ports, are heavily tested, and decide
by role rather than by name. What is shaped around the Example household is
everything around that core: who can sign in, how the household is
described, which knowledge sources are mandatory, how AI clients connect, and
how the service is hosted. Those five areas account for most of the owner's
setup work today, and they are what this plan redesigns.

The recommended path is to make the core generic inside this repository, as
ordinary refactors under the existing tests, until the Example deployment is
just one household's configuration. Then publish a new public repository
with a clean history, and turn this private repository into the Example
deployment that consumes released images.

## 2. What is ready to share

- **Port boundaries.** Identity, state, audit, secrets and knowledge providers
  are ports, and [`tests/contract/portability.test.ts`](../../tests/contract/portability.test.ts)
  keeps Google SDKs out of the domain.
- **The safety model.** Deterministic policy, no model in the trusted path,
  eight operations, never a generic proxy, and content kept out of audit
  events.
- **Write semantics.** Idempotency keys, write-ahead intent, reconciliation
  before any retry of an uncertain write, and verified receipts.
- **Tests and supply chain.** About 41,000 lines of TypeScript source and
  64,000 lines of tests, an acceptance suite, digest-pinned images, secret
  scanning and Dependabot.
- **A mostly generic data model.** Principals carry a role and a `minor`
  flag, personal areas are keyed by principal, and the safety review looks up
  roles, never names.
- **Audit output.** [`CloudLoggingAuditSink`](../../src/adapters/audit/cloud-logging-audit-sink.ts)
  writes JSON lines to standard output, so it already works anywhere. Only
  its name, retention and alerting are Google Cloud specific.

## 3. Audit findings

### 3.1 Sign-in and onboarding

- The Google adapter requires the Workspace hosted-domain claim
  ([`google-oidc-identity-provider.ts:142`](../../src/adapters/identity/google-oidc-identity-provider.ts)).
  Ordinary Google accounts (`@gmail.com`) do not carry one, so a family
  without Google Workspace cannot sign in at all.
- Adding a person is a hand-written SQL insert into `identity_bindings`
  ([Google OIDC setup runbook](../runbooks/google-oidc-setup.md), "Controlled
  onboarding").
- The three principals are created by a migration that names them
  ([`000002_seed_principals.sql`](../../migrations/000002_seed_principals.sql)).
- Each Google account is created by hand in the Admin console, with a
  manual choice between a paid Workspace seat and a free Cloud Identity
  account. The binding is keyed on `(issuer, sub)`, so it cannot be prepared
  before the person's first sign-in. Steward and Participant were onboarded this way
  on 2026-12-09. Tracked in
  #208.

### 3.2 Household model

- The policy schema pins the Example household as literal values: the
  15-minute correction window, the 5-minute elevation window, the exact
  area-to-sensitivity table, the nesting table and owner-only personal areas
  ([`policy-loader.ts:55-143`](../../src/domain/policy/policy-loader.ts)).
  This is deliberate protection against accidental loosening, but it means
  another family can change nothing without forking the code.
- The three roles and seven scopes are fixed in code
  ([`principal.ts:3`](../../src/domain/principal.ts),
  [`records.ts:10`](../../src/domain/records.ts)).
- Reason codes and copy name family members: `participant_parent_approval_required`
  ([`authorization-engine.ts:397`](../../src/domain/authorization/authorization-engine.ts))
  and "tell Operator" ([`oauth-routes.ts:145`](../../src/api/oauth-routes.ts)).

### 3.3 Knowledge sources

- Notion, Drive and GitHub are all mandatory in the configuration schema
  ([`environment.ts:327`](../../src/config/environment.ts)).
- Notion roots and the Family Inbox need hand-copied data source, property
  and select-option IDs. The production example
  ([`gateway.json`](../../deploy/vm/examples/production/gateway.json)) is
  200 lines with 35 placeholder IDs.
- Drive authenticates only by impersonating a Google Cloud service account
  ([`drive-auth.ts`](../../src/runtime/drive-auth.ts)), so using Drive at all
  requires a Google Cloud project and IAM setup.
- Approvals exist only as a Notion Family Inbox projection.
- There is no way to start without an existing Brain in Notion.

### 3.4 AI client connection

- The OAuth server accepts one static ChatGPT client. The redirect URI is
  pinned to `chatgpt.com` in the configuration schema
  ([`environment.ts:252`](../../src/config/environment.ts)) and in a database
  `CHECK` constraint
  ([`000007_oauth_state.sql`](../../migrations/000007_oauth_state.sql)).
- The proposed multi-client design keeps a closed registry and rejects
  Dynamic Client Registration (DCR) and Client ID Metadata Documents (CIMD).
  That is a sound choice for one household, but every other family would have
  to edit configuration for each AI client.

### 3.5 Hosting and operations

- The only deployment path is Google Cloud: Terraform modules,
  Container-Optimized OS, 26 systemd units, Secret Manager, Workload Identity
  Federation, Cloud Monitoring alert emails (including the safety-review
  notice), Cloud Storage backups, Artifact Registry and the Promote workflow.
- There is no `docker compose up`. The
  [local development runbook](../runbooks/local-development.md) defers a
  runnable `.env` path until "a runnable composition root exists".

### 3.6 Setup documentation

There are 34 runbooks. Most are accurate and careful, but a new family would
have to read many of them to reach a first sign-in.

### 3.7 Repository and history

- `package.json` is `UNLICENSED`, and [`NOTICE.md`](../../NOTICE.md) forbids
  redistribution.
- Root `STATUS.md` is about 364 KB, and `AGENTS.md` describes an owner-gated
  workflow that outside contributors cannot follow.
- Dated owner-decision and evidence documents, links to private Notion
  records (for example in `AI_CONTRIBUTING.md`), the production domain (about
  20 files), Google Cloud project names and the owner's GitHub account
  (12 files) appear throughout. `CODEOWNERS` names one person.
- The README still says nothing is deployed, which is out of date.
- All 181 commits carry this material, so the history cannot be published as
  it is.

## 4. Target experience

Proposed bar: **a technically comfortable parent goes from nothing to every
family member using the Brain from ChatGPT or Claude in under 30 minutes,
with no SQL, no copied IDs and no cloud console, for USD 5 a month or less,
or free on hardware the family already owns.**

The first-run path this implies:

1. One command, `docker compose up`, on a mini PC, NAS, VPS or Raspberry Pi,
   or the existing Google Cloud `e2-micro` recipe. The certificate is
   automatic, with a Cloudflare Tunnel or Tailscale Funnel option for home
   hardware, since hosted AI clients must reach the server over public HTTPS.
2. A setup wizard in the browser: the first admin signs in, picks a household
   template, and adds members with a name, role and adult or minor flag. Each
   member gets a single-use invite link.
3. The admin chooses where the Brain lives: built in, with no accounts, or
   Notion or Drive. The wizard finds the shared pages or folders and the
   admin assigns each one to an area.
4. Each person opens their invite, signs in, and lands on a "connect your AI"
   page with the server URL and steps for each client.
5. Approvals, audit, backups, the safety review and updates live in the same
   admin web app.

The stack should fit in 1 GB of memory, the `e2-micro` size, measured with
the existing capacity harness.

## 5. Proposed redesigns

### R1. Engine and household deployment are separate

The public repository holds the engine, adapters, installer and generic
documentation. The Example deployment becomes a private repository holding the
household file, area map, Terraform variables and Example decisions, and it
pins a released image. Example decisions stop leaking into the public project,
and the Example deployment takes releases like every other household.

### R2. The household is data; the safety floor is code

- A household file (or database rows written by the wizard) generated from
  templates: two parents with children, a couple, a single parent, and a
  multi-generational household.
- Settings change only within limits enforced in code: the correction window
  between 5 and 60 minutes, a bounded elevation window, legal-hold evidence
  always immutable, minors never able to elevate, personal areas owner-only,
  governance admin-only.
- The policy lock stays and locks the household file.
- Role-based reason codes and copy (`minor_parent_approval_required`,
  `creator_correction_window`).
- Principals are created by the wizard or the CLI, not by a migration. The
  Example household becomes one configuration that behaves exactly as today.

### R3. Invites instead of SQL

- A single-use invite binds the Google `sub` on first sign-in. The existing
  rule that a binding never silently moves to another principal stays.
- Personal Google accounts are accepted for invited people. A Workspace
  domain becomes an optional extra restriction, and the Example configuration
  keeps it.
- A generic OIDC adapter for other providers (Microsoft, and self-hosted
  providers such as Authentik or Pocket ID).
- A `simg member` CLI (and later the admin app) creates and changes members,
  and an invite can be created before the person's first sign-in.
- Optional operator tool, for households with their own Workspace or Cloud
  Identity domain, that creates the Google account through the Admin SDK and
  assigns a paid license only when wanted.
- Detailed scope and draft acceptance checks:
  #208.

### R4. AI clients connect by URL

- Support CIMD, with DCR as a fallback, so any compliant MCP client connects
  with only the server URL.
- A newly registered client stays pending until an admin approves it in the
  admin app. That keeps the multi-client design's control (the admin decides
  which software may act as a family member) without editing configuration.
- A household may keep a closed client list instead; the Example configuration
  can choose that.
- The consent and confirmation pages name the client generically instead of
  "ChatGPT".

### R5. Sources are optional and configure themselves

- At least one source is required, in any combination.
- **Built-in store (default):** a Markdown vault on disk that Obsidian or any
  editor can open, with git-friendly backups. Content stays on disk, so
  PostgreSQL still holds only operational state. Writes are local, which makes
  reconciliation simple.
- **Notion:** the wizard lists the pages shared with the integration, the
  admin maps pages to areas, and the wizard creates or repairs the marker
  properties and the approvals database itself and records their IDs. Ship a
  Notion template for families starting fresh.
- **Drive:** a dedicated family Google account through OAuth, or a service
  account key in self-hosted mode, with My Drive folders allowed. The current
  impersonation setup remains the hardened Google Cloud option.
- **GitHub:** optional, with a fine-grained read-only token as the simple
  path beside the GitHub App.

### R6. Approvals and notifications are built in

- An approvals inbox in the admin app, alongside `list_approvals` and
  `resolve_approval`. The Notion Family Inbox becomes an optional projection.
- A notifier port with email (SMTP), ntfy, Pushover and webhook adapters for
  approval requests, safety-review starts and backup failures. This replaces
  the dependence on Cloud Monitoring emails.

### R7. Runs anywhere

- One Compose file: gateway, PostgreSQL, Caddy for automatic HTTPS, and a
  backup service. Migrations run automatically with the separate migrator
  role.
- Secrets from environment variables or Docker secrets, or stored encrypted
  under a master key when entered in the wizard.
- A local audit table with a viewer in the admin app; standard output stays
  for anyone shipping logs.
- Nightly encrypted (`age`) backups to local disk, with optional
  S3-compatible storage (Backblaze B2, Cloudflare R2).
- A `simg` CLI: `init`, `doctor`, `backup`, `restore`, `upgrade`, `invite` and
  `reset-admin`.
- Multi-architecture images (amd64 and arm64) on GitHub Container Registry.
- The Google Cloud Terraform stays as the hardened reference deployment.

### R8. Admin web app

A small server-rendered app on the same server: members, sources and areas,
AI clients, approvals, audit, safety review, backups and health. Admin
actions require a fresh sign-in, which PRD section 17 already asks of the
control plane.

### R9. Agent experience

- MCP server `instructions` tell clients how to use the Brain, so a family
  does not need a custom router skill.
- Setup pages for each supported client.
- A demo mode with a fictional household and synthetic content, needing no
  accounts.

### Safety review

Keep the parental safety review, but make it opt-in during setup, with a
plain-language explanation, a visible audit trail and an option to notify the
minor. It is the feature most likely to draw public scrutiny, so the public
documentation should explain why it exists and how it is limited.

## 6. Phases

No durations; each phase ends at a check.

| Phase                       | Goal                                                                 | Ends when                                                                                                                         |
| --------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 0. Decide                   | Owner decisions OS1 to OS9; an open-source PRD and design amendment  | Amendment approved                                                                                                                |
| 1. Remove Example specifics | R2, provider-optional configuration, role-based codes and copy       | Example production behaves identically, and a fictional household passes the same acceptance suite with a different configuration |
| 2. Runs anywhere            | R7 and the notifier port from R6                                     | A fresh VPS and a Raspberry Pi serve `/healthz` over HTTPS with no Google Cloud                                                   |
| 3. Anyone can connect       | R3, R4 and the built-in approvals inbox; security review first       | ChatGPT, Claude, Claude Code and Cursor connect by URL, and a member joins with only an invite link                               |
| 4. Bring a Brain, or don't  | R5                                                                   | A household with no external accounts works end to end, and a Notion household is configured without copying an ID                |
| 5. Wizard and admin app     | R8 and R9                                                            | At least three beta households, from the people the owner has talked to, reach the 30-minute bar without the owner's help         |
| 6. Open the repository      | Section 9, plus an independent security review of the public release | Public v0.1                                                                                                                       |

**Sequencing with Example V1 (recommendation, OS5).** Gate G3 and Example
phases 2 to 4 continue as planned on the current code, so the real-Brain read
check and the first real writes are not on a moving target. Phase 0 is
documentation and can happen now. Phase 1 starts after G3. Example phase 5
(other AI tools) and phase 6 (Steward and Participant) are built as phase 3 here,
once, in the general form, which also removes the SQL onboarding step for
Steward and Participant.

## 7. Owner decisions

| ID  | Decision                    | Recommendation                                                                                                                                                              |
| --- | --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OS1 | License                     | Apache-2.0 for the widest adoption and a patent grant. Choose AGPL-3.0 instead if a hosted offering through Family Business is likely, since it blocks closed hosted forks. |
| OS2 | Public name                 | Owner's choice. SIM-G and "Family Brain" are personal; check GitHub, npm and domain availability.                                                                           |
| OS3 | Repository strategy         | New public repository from a cleaned tree with a single initial commit; this repository keeps its history and becomes the Example deployment repository (R1).               |
| OS4 | Default knowledge store     | Built-in Markdown vault, with Notion, Drive and GitHub optional (R5).                                                                                                       |
| OS5 | Sequencing with Example V1  | As in section 6: G3 and Example phases 2 to 4 first; Example phases 5 and 6 built as phase 3 here.                                                                          |
| OS6 | AI client registration      | CIMD with DCR fallback, new clients pending admin approval; a closed list stays available per household (R4). Supersedes M1 for the public project only.                    |
| OS7 | Identity                    | Personal Google accounts by invite plus a generic OIDC adapter; Workspace domain optional (R3).                                                                             |
| OS8 | Safety review default       | Off until a household turns it on, with disclosure and an option to notify the minor.                                                                                       |
| OS9 | Hosted offering and support | No hosted offering before v0.1; community support only, stated plainly. Revisit with OS1.                                                                                   |

## 8. Risks

- **Loosening the pinned policy could weaken safety.** Keep today's invariant
  tests as the floor, add property tests across every template, and review
  before the public release.
- **Support load.** Families who are less technical will ask for help. The
  documentation should say plainly that this is self-hosted, with community
  support only (OS9).
- **Drift between the public and private repositories.** The Example
  deployment consumes released images only and carries no engine code.
- **MCP authorization churn.** Client behavior differs, as the multi-client
  research table shows, and the specification is still moving. Keep live
  checks for each supported client in the release process.
- **Public code.** Security already does not depend on obscurity, but the
  owner's instance domain and project names must stay out of the public
  repository.
- **Children's data.** No telemetry by default, a plain privacy statement
  (family data stays in the family's own accounts and server), and the
  safety-review disclosure.

## 9. Launch checklist

- New public repository from the cleaned tree. Remove or replace root
  `STATUS.md`, `docs/evidence/`, dated owner-decision and evidence documents,
  private Notion links, the production domain, Google Cloud names and owner
  account references. Turn the lasting decisions into public architecture
  decision records.
- `LICENSE` (OS1); replace `NOTICE.md`; `package.json` license and name.
- Rewrite `AGENTS.md` and `CONTRIBUTING.md` for outside contributors: a
  standard pull request flow with DCO sign-off and no owner gates. Add
  `CODE_OF_CONDUCT.md` and a short `GOVERNANCE.md`.
- `SECURITY.md` with GitHub private vulnerability reporting.
- README with a short pitch and quickstart; a documentation site covering the
  install paths, connecting each client, household templates, the security
  and threat model, and a FAQ for parents.
- Releases: semantic versioning, a changelog, signed multi-architecture
  images with an SBOM and provenance, and upgrade notes with migration
  guarantees.
- CodeQL, OpenSSF Scorecard, Dependabot, issue forms, Discussions, and a set
  of starter issues.

## 10. Not decided here

- The household file format, the vault layout and the admin app technology.
  Each belongs in its phase's design amendment.
- Whether a SQLite operational store would simplify small installs further.
  PostgreSQL in Compose is assumed until measurement says otherwise.
- Any change to the Example production deployment, which stays governed by its
  own roadmap and gates.
