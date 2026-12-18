# Public mirror refresh

The public portfolio mirror (`mlddragon/sim-g-portfolio`) is a sanitized,
history-free copy of this repository. It is refreshed by hand with
`scripts/mirror/export.mjs`. Nothing syncs automatically, and nothing in this
repository can push to the mirror.

## What the tooling does

- `scripts/mirror/manifest.json` lists which tracked files are exported
  (`include`), which never are (`exclude`), path renames, and the mirror's own
  files (`mirrorOwned`: README, NOTICE, STATUS, KNOWN_ISSUES, the decisions
  summaries, issue records and the sanitization note), which the export never
  touches. A tracked file that matches neither list stops the export.
- `scripts/mirror/replacements.json` is the ordered rewrite map: household
  members become Operator, Steward and Participant, the QA tester becomes
  Tester, and the domain, surname, package and project names, private links,
  workstation paths and time zone become placeholders. It holds the real
  values, so `scripts/mirror/**` is excluded from every export.
- `scripts/mirror/deny.json` adds formats that must never appear: real cloud
  project ids and numbers, OAuth client ids, service accounts and emails
  outside example domains, Notion-style ids, provider tokens and keys.
- Files unchanged since `scripts/mirror/last-export.txt` keep their reviewed
  mirror copy unless that copy fails the scan. `--full` re-exports everything.
- After writing, the export runs the mirror's prettier, recomputes the policy
  lock hashes, then scans the whole mirror tree with every `deny: true`
  replacement and every deny pattern. Any finding exits 1.

## Refresh steps

1. Clone the mirror somewhere outside this repository and install its
   dependencies: `pnpm install --frozen-lockfile`.
2. From a clean checkout of `main` here:
   `node scripts/mirror/export.mjs --mirror <mirror-path>`.
3. In the mirror, run `pnpm verify`, `pnpm test:acceptance` and a secret
   scanner (`gitleaks dir .`). Fix failures in this repository or in the map,
   never by hand in the mirror, so the next export stays clean.
4. Hand-review new kinds of data the scan can't recognize (for example a real
   page title copied into a test fixture), and add each to the map.
5. Update the mirror-owned files that describe the current stage (README,
   STATUS, KNOWN_ISSUES, `docs/validation.md`).
6. Show the owner the change, then publish it as one commit. Pushing to the
   public mirror publishes immediately, so the owner's OK comes first.
7. Set `scripts/mirror/last-export.txt` to the `main` commit you exported.

## Keeping exports cheap

Most rewrites come from names in test fixtures and code comments. New code
should use roles ("owner", "parent", "QA tester") rather than people's names,
and fixtures should stay fictional, so each refresh needs fewer rewrites and
less review.
