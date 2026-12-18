# Sanitization and refresh procedure

This is a history-free mirror of a private project's
implementation and design decisions. It is intended for review without access to
the original knowledge systems or deployment environment.

## What is retained

- The source, tests, SQL migrations, provider adapters, authorization and
  approval logic, audit/state handling, infrastructure templates and operating
  scripts, rewritten as described below.
- The PRD, engineering design, implementation plan, acceptance matrix, threat
  model, architecture rulings, design amendments and runbooks.
- Original alternatives and decision states, including unfinished and superseded work.

## What changes or stays private

Real people, organizations, hosted domains, private provider links, account numbers,
local user paths and operational source revisions are replaced or removed from the
design archive. These replacements are intentionally nonfunctional. The original
Git database, remote configuration, issues, releases, access settings, credentials,
runtime files, billing records and approval ledgers are not exported. Technical
lessons are separated from those private execution records.

The deployment workflow is an inactive example template. The source's deployment
permissions and approvals do not transfer to this mirror. Neither original household
data nor installed dependencies are vendored here. Third-party dependencies keep
their own licensing requirements. The initial portfolio release reserves rights,
recognizes GitHub's public viewing/forking terms and grants no additional reuse
license. Open-source licensing is deferred for a separate decision after V1 works.

## Updating the mirror

Each refresh is a scripted, reviewed export. The export tooling and its
replacement map live only in the private source; they are never published.

1. The export copies only files on an allowlist. Every tracked source file must
   be listed as included or excluded, so a new kind of file stops the export
   until someone classifies it. Operational ledgers, release evidence,
   promotion records and launch checklists are excluded.
2. Each exported file is rewritten: people become roles (Operator, Steward,
   Participant, Tester), and the live domain, project and package names,
   workstation paths, private links and the household time zone become
   placeholders. Policy lock hashes are recomputed for the rewritten policy.
3. Files unchanged since the previous export keep their reviewed mirror copy,
   unless that copy fails the scan.
4. The whole tree is scanned for every replaced value and for token, key,
   email, cloud identifier and Notion-style identifier formats. Any finding
   stops the export. A separate secret scanner and the documented checks run
   on the result.
5. The owner reviews the exact change before it is published. Each refresh is
   one commit; the private history is never copied.

There is no automatic synchronization that could copy a future private commit
or newly added operational record.

## Release scope and remaining checks

The snapshot retains the unfixed Drive append race (SIM-G-001). The nested
Notion title-disclosure finding (SIM-G-002) is fixed. Both are documented in
[KNOWN_ISSUES.md](../../KNOWN_ISSUES.md). The open finding's documented status
does not make the affected behavior safe for use with real sensitive data.

Publication uses the portfolio notice with rights reserved and GitHub's
public viewing/forking terms. No original repository visibility change is
required. No automatic synchronization with the private source is configured.
