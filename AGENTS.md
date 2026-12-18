# Agent instructions

Start with root `STATUS.md` for the current branch, recovery checkpoint,
verification results, and single next slice. It supersedes historical progress
notes, but never the approved PRD or Engineering Design.

**Hosting update (owner, 2026-10-24):** Before F13 work, read
`docs/engineering/2026-10-24-e2-micro-hosting-decision.md`. For hosting direction
and the immediate F13 planning action only, this approved addendum supersedes
older Cloud Run/Cloud SQL prescriptions and unresolved Mac Mini placement notes.
It amends Engineering Design section 2 (with a clarifying note in 18.2); every other PRD, Engineering
Design, `SECURITY.md` and Task 13 safeguard still binds (see PLAN Task 13). The
target is cloud-only `e2-micro`, under USD 10/month and preferably USD 5 or
less. The current slice is always the one under `NEXT:` in root `STATUS.md`. It
does not authorize cloud provisioning, real-data tests, weaker safeguards or
automatic upsizing.

**Workstations (owner, 2026-12-02):** the MacBook Pro stays the primary SIM-G
workstation; the Mac Mini is a household server and shared family device, not a
SIM-G workstation. Read `docs/implementation/WORKSTATION-HANDOFF.md` for the
standing owner rules for agents and the private operator toolkit that lives
outside the repository.

Read these files completely, in order, before making implementation decisions:

1. `docs/product/knowledge_gateway_prd_v1.md`
2. `docs/engineering/knowledge_gateway_engineering_design_v1.md`, then its
   owner-approved amendment `docs/engineering/2026-10-24-e2-micro-hosting-decision.md`
3. `docs/implementation/STATUS.md`
4. `docs/implementation/PLAN.md`
5. `SECURITY.md`
6. `AI_CONTRIBUTING.md`

The PRD is authoritative for product behavior, security, users, scope, and acceptance. The Engineering Design is authoritative for architecture and sequencing. Stop only for a material conflict affecting behavior, security, privacy, ownership, or architecture; record ordinary engineering rulings in `docs/implementation/STATUS.md` and continue.

## Hard boundaries

- No anonymous Family Brain operation.
- Verified Google OIDC identity is authoritative; client-declared identity is never authoritative.
- Provider credentials are dedicated machine identities and stay server-side.
- PostgreSQL stores operational state, not a mirror of Brain content, and is never publicly exposed.
- Participant can read Family Shared and her own personal section, and receives exactly the approved 15-minute creator correction rule.
- Each personal section is readable only by its owner, except a parent's audited, 20-minute, read-only safety review of a minor's section (approved amendment `docs/engineering/2026-11-21-brain-adoption-and-personal-sections.md`).
- Protected, legal-hold, governance, security, permission, credential, and broad destructive actions cannot become routine deletes.
- GitHub is read-only and restricted by the Example Project Registry allowlist.
- Drive access is restricted to registered Brain roots.
- Dev identities and credentials cannot mutate prod.
- No embedded autonomous LLM in the trusted gateway path.
- Never turn the service into a generic provider proxy.

## Engineering workflow

- Work on the one bounded slice in root `STATUS.md` under `NEXT:`; consult
  `docs/implementation/STATUS.md` and `PLAN.md` for milestone detail. Their F13
  instructions were reconciled with the hosting addendum in F13a.
- Use test-driven development for production behavior: add a failing test, observe the expected failure, implement the smallest correct behavior, and rerun the relevant and full suites.
- Use only fictional synthetic fixtures. Never request or commit real family content.
- Keep cloud, identity, state, audit, secret, and provider dependencies behind ports.
- Keep `main` healthy. Use feature branches and reviewable commits after the initial repository foundation.
- Run fresh tests, type checking, linting, builds, security checks, and policy validation before claiming a milestone is complete.
- Update root `STATUS.md` at every durable checkpoint with actual verification
  and an exact next action; keep the detailed milestone history synchronized.
- Do not push credentials, `.env` files, Terraform state, provider exports, database dumps, logs, or generated household data.

## GitHub Actions minutes

The repository is private, and the owner's GitHub plan includes 2,000 Actions
minutes a month (they reset on the 1st). At 100% CI, Deploy and Promote stop
until the reset, so every session works to stay under it (owner ruling
2026-12-17). A merged code pull request costs about 30 minutes (CI on the pull
request, CI again on `main`, Deploy and Secret scan). A prose-only one costs
about 5.

- **Push each pull request once, when it is ready.** Run the checks locally
  first (`pnpm verify`, plus `pnpm test:integration` or the container scripts
  when the change touches them). Every push to an open pull request runs CI
  again. Don't push work in progress, fixups or "try CI" commits. Gather review
  fixes and push them together.
- **Don't re-run CI to retry a flaky step** until you know why it failed.
- **Batch small changes.** Put docs and runbook edits in the code pull request
  they belong to, or gather them into one docs pull request. Open one
  promotion-record pull request per release, not one per build.
- **Prose-only merges are cheap; keep them that way.** CI on `main` runs Verify
  alone for a push that changes only prose since the last deployed commit (the
  `docs/**`, `*.md` and promotion-record paths in `ci.yml`). Deploy refuses to
  build a commit whose CI skipped the full checks. To deploy one anyway,
  re-run all jobs of its CI run.
