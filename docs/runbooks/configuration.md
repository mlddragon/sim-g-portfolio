# Runtime configuration

> **Hosting note (2026-10-24).** Cloud Run references below describe the
> earlier deployment target. Production is now one Compute Engine `e2-micro`
> (PLAN Task 13). F13c revisits the production defaults that assumed Cloud Run:
> `GATEWAY_TRUSTED_PROXY_HOPS` 1, `GATEWAY_HOST` `0.0.0.0`, and the shutdown
> grace period. Until then, set them explicitly for the VM's actual ingress.

The gateway is configured by one JSON document validated by
`parseEnvironment` (`src/config/environment.ts`) and loaded by
`loadEnvironmentConfig` (`src/runtime/configuration.ts`). The document holds
only references and handles, never secret values.

## Loading

`loadEnvironmentConfig(path)` reads the document, rejects anything over
64 KiB, tolerates a leading byte-order mark, parses JSON and validates the
strict schema. Load failures carry a fixed, path-free reason and never the
content or cause: `environment_configuration_unreadable`,
`environment_configuration_too_large` or `environment_configuration_malformed`
(`invalid_request`). An invalid shape fails with
`invalid_environment_configuration`. A value scoped to another environment
fails with `environment_boundary_violation` and only the offending field paths
(for example `providers.notion.credential`).

## Sections

- `environment`: `development`, `test` or `production`. Every scoped reference,
  handle and machine identity in the document must name the same environment.
- `secrets`: where credential handles resolve.
  - `{"provider": "environment", "bindings": {handle: ENV_VAR}}`, allowed for
    `development` and `test` only. Environment variable names are upper case.
  - `{"provider": "google_secret_manager", "projectNumber": "<number>",
"bindings": {handle: secretId}}`, allowed for `development` and
    `production`. The project number (not the project ID) is required. See the
    [Secret Manager runbook](google-secret-manager.md). Nothing in the document
    ties the project number to the environment: a development document naming
    the production project would parse. Give each environment its own project
    and a runtime identity that can read only that project's bound secrets;
    that IAM boundary, not the configuration, keeps development from reading
    production secrets.

  The bindings must cover exactly the secret-backed handles: the database
  connection secret, the fetch reference secret when configured, and every
  provider credential whose `kind` is `secret`. A
  missing or extra binding is rejected. `workload_identity` credentials (such
  as Drive) need no binding.

- `server`: `port` and `logLevel`.
- `database.connectionSecret`: the handle whose secret is the PostgreSQL URL.
  `resolveDatabaseUrl` never echoes the value and accepts two
  `postgresql:`/`postgres:` forms only:
  - **The local PostgreSQL socket** on the same VM:
    `user:password@/database?host=/run/postgresql`, with no TCP host (e2-micro
    design section 6).
    - `/run/postgresql` is the only accepted socket directory, and `host` is
      the only allowed query key.
    - A database name is required, and so are a role and password in
      `production` (SCRAM over the socket).
    - The retired Cloud Run `/cloudsql/` form is refused.
  - **TCP to a named host**, with `sslmode=verify-full`.
    - Outside `production`, a loopback host (`127.0.0.1` or `localhost`; IPv6 literal hosts are not accepted)
      may omit TLS.
    - `sslmode` is the only allowed query key, so `require` and `verify-ca`
      (accepted only through a client deprecation alias), `ssl`,
      `uselibpqcompat` and certificate files are refused.

  Also refused, in either form:
  - any repeated query key, any malformed `%` escape, whitespace or control
    character;
  - a percent-encoded hostname (which the client would decode to a socket
    path);
  - surrounding whitespace.

  After parsing, the URL is checked against what node-postgres itself will
  use, its host and TLS settings, so the validator and the client cannot
  disagree about either. The client also reads `PG*` environment variables
  for anything the URL omits (port, user, session options), so `main`
  refuses to start when any is set (`postgres_environment_override_refused`).

- `identity`: the Google OIDC `issuer`, `audience` and Workspace `hostedDomain`
  for `createIdentityProvider`.
- `policy`: references to the executable policy, the canonical governance
  source and the project registry.
- `providers`: dedicated machine identities and credentials for Notion, Drive
  and the read-only GitHub App. Credential handles and machine identities must be
  unique across providers. The Notion credential must be a `secret`; the Drive
  credential must be a `workload_identity`.
  - `notion.roots` and `drive.roots`: the governed roots, up to 32 per
    provider (Brain adoption amendment 2026-11-21, section 4.1). Each names
    its **area** in `container`, never a scope, plus its provider object (a
    Notion `page` or `data_source` ID; a Drive folder and optional shared-drive
    ID) and a display path. Areas:

    | `container`              | Scope                    | Who reads through SIM-G         |
    | ------------------------ | ------------------------ | ------------------------------- |
    | `family_shared`          | `family_shared`          | Operator, Steward, Participant  |
    | `parent_and_stewardship` | `parent_and_stewardship` | Operator, Steward               |
    | `protected`              | `legal`                  | Operator, Steward               |
    | `governance`             | `governance`             | Operator                        |
    | `business`               | `business`               | Operator, Steward (decision B1) |
    | `personal:<principal>`   | `personal`               | only that principal             |
    | `people`                 | (none)                   | no one                          |

    `<principal>` is the principal key, one of the policy's
    `personalAreaOwners` (`operator`, `steward`, `participant`); any other refuses to
    start. `people` is the container that holds the personal sections
    (security review SR-4): it is never searchable, so a page under it that is
    not inside a registered personal section is invisible to everyone, with no
    fallback to the area above. The root's scope, sensitivity and protected class come only from
    the executable policy. `legalHold: true` is allowed only on a `protected`
    root and only tightens it to `legal_hold`. The generic `restricted`
    container is not accepted.

  - An area may have **several roots**. The first may omit `key`; every other
    root of the same area needs a distinct `key` (lower-case letters, digits
    and hyphens, for example `legal-holds`). A root's reference is its area's
    container key (`notion.family_shared`, `notion.personal:steward`), plus
    `/<key>` when it has one (`notion.protected/legal-holds`). Never change or
    reuse a key once records have been read through it: stored record aliases
    carry the reference, and a changed one makes those aliases fail closed.
    An unkeyed root of `family_shared`, `parent_and_stewardship` or
    `protected` keeps exactly the reference it had before the amendment.
  - Notion `mutationPropertyIds` (title, operation marker, content type and
    content hash) make a `data_source` root a create target. At least one is
    required. They are allowed only on an unkeyed `data_source` root of
    `family_shared`, `parent_and_stewardship` or `protected`, the containers
    the canonical router writes to. New records reach other roots as child
    pages: under an unkeyed page root of a routed area (amendment 4.3), or
    through `notion.placement` and placement hints (amendment 4.4), which
    also reach keyed, `business` and personal roots. `governance` and
    `protected` page roots never take placed records.
  - `notion.familyInbox`: the Family Inbox data source, its nine property IDs
    and six status option IDs, all distinct.
  - `notion.placement` (optional, amendment 4.4): where new records land in
    each area. One entry per area, each with `environment`, `area`
    (`family_shared`, `parent_and_stewardship`, `business` or
    `personal:<principal>`; never `protected`, `governance` or `people`),
    `landings` (a map from Notion record type, `structured_record`,
    `knowledge`, `decision` or `procedure`, to a target) and `subjects` (up to
    32 routes of `match`, 1 to 16 subjects; optional `recordTypes`; and a
    `target`). A target is `{"kind": "page", "id": "<Notion page ID>"}` or
    `{"kind": "data_source", "id": "<data source ID>"}`. A `data_source`
    target must be a configured root of the same area with
    `mutationPropertyIds`; a `page` target must not be the Family Inbox, a
    database root or another area's root. Subjects match the request's
    `semanticMetadata.subject` ignoring case, spaces, hyphens and
    underscores, and must stay distinct within an area. The area needs at
    least one Notion root, and a personal area's owner must be in the
    policy's `personalAreaOwners`. Page targets are checked by a fresh
    ancestry walk before every write: one that has moved out of its area
    fails `placement_landing_invalid` and nothing is written. An area without
    an entry keeps the routed container. IDs stay in this file, never in the
    repository. Example:

    ```json
    "placement": [
      {
        "environment": "production",
        "area": "personal:operator",
        "landings": { "knowledge": { "kind": "page", "id": "<page id>" } },
        "subjects": [
          {
            "match": ["gig work"],
            "target": { "kind": "page", "id": "<gig section page id>" }
          }
        ]
      }
    ]
    ```

  `createRuntimeProviders` (`src/runtime/providers.ts`) builds the adapters:
  - the Notion token is resolved only through the configured secret handle;
  - Drive uses the injected workload-identity auth;
  - one surface is registered per configured root, carrying its area and, for
    a personal area, its owner; search and fetch decide access by that area
    (a personal area only for its owner, with no operator override) and
    return the area on each result;
  - GitHub is `UnregisteredGitHubProvider` until the Project Registry is bound;
  - at startup it walks each root's ancestry to its nearest registered
    ancestor and refuses (`invalid_root_nesting`) any pair the policy's
    reviewed nesting table (`areaNesting`, security review SR-4) does not
    list:

    | Root of area                                       | May sit directly inside                   |
    | -------------------------------------------------- | ----------------------------------------- |
    | `family_shared`                                    | `parent_and_stewardship`                  |
    | `protected`                                        | `family_shared`, `parent_and_stewardship` |
    | `people`                                           | `parent_and_stewardship`                  |
    | `personal:<principal>`                             | `people`                                  |
    | `parent_and_stewardship`, `governance`, `business` | (top of the tree only)                    |

    Any root may also sit at the top of the tree, or inside another root of
    its own area (a personal section only inside the same person's), but a
    root without legal hold never inside a legal-hold root. Personal sections
    are leaves. B2 (engineering ruling): Family & Household is registered as
    a `parent_and_stewardship` root holding Family Shared, Legal Holds and the
    People container, so pages placed directly under it are Parent &
    Stewardship. A record always resolves to its most specific root. A walk
    stops at the first registered ancestor (whose own walk covers the rest)
    and retries a transient provider failure at most twice;

  - the same check runs before every reconciliation scan. A root that now
    sits in an unlisted place, or whose place can no longer be seen, is
    suspended together with the root around it: the guards drop it from
    every access scope, so its records are neither read nor written and never
    fall back to an outer root. The `root_nesting_violation` operational
    event pages the owner. A transient provider failure suspends nothing. A
    suspension lasts until the gateway restarts, when startup verifies the
    layout again;
  - at startup, and with every scheduled check, it logs `brain_area_report`:
    roots per area, each nesting pair, refused, unresolved and suspended
    counts, whether the area map is committed, the area map's SHA-256
    fingerprint, and `unassignedUnderPeople`: pages and databases directly
    under a Notion People container that no personal root covers (invisible
    to everyone until placed; `null` when People could not be listed). Areas
    and counts only: no titles, provider IDs or content. Review it before G3
    and after every root change;
  - only roots that accept writes (unkeyed `family_shared`,
    `parent_and_stewardship` and `protected` roots) are scanned for
    unmanaged records. A fingerprinted record in a personal section that
    drifts never becomes a finding: the scan logs only a count
    (`reconciliation_personal_drift`), and the operator readout and decisions
    skip any stored personal finding (security review SR-11);
  - a record alias never stores a personal record's title: its stored
    location keeps only the provider and root reference (SR-11, SR-14);
  - a Drive root folder must be on its configured shared drive.

  **Committed area map (security review SR-14).** `config/policy/area-map.yaml`
  lists, per environment and provider, which areas have roots and their keys
  (no provider IDs). When the configuration's environment has a section
  there, startup refuses (`policy_drift`, `area_map_root_mismatch`) unless the
  configured roots match it exactly. Change the section in a reviewed change
  first, then the VM file. Check a VM file before deploying it:

  ```bash
  pnpm policy:verify --config /path/to/gateway.json
  ```

  Notion IDs may be written dashed or undashed in any case; they are
  canonicalised to Notion's dashed lower-case form, so a root can never fail to
  match because of how its ID was written.

  **Onboarding decision (owner):** an ancestor the Notion integration or the
  Drive workload identity cannot see fails
  startup closed (`root_ancestry_unavailable`) rather than being treated as the
  top of the tree. With least-privilege sharing (only the root pages or folders shared with
  the machine identity) startup will fail until either each root's ancestry is
  made visible to it, or the owner accepts treating an invisible
  ancestor as the top. That is unsafe only if access was explicitly removed from
  an intermediate page and re-granted below it. Decide this before live roots
  are configured.

  `legalHold: true` on a `protected` root makes everything in it
  immutable, including protected records that are not evidence and new records
  created there (they cannot be corrected afterwards). Use it only for a root
  that holds original evidence.

- `fetchReferences` (optional): `{"keySecret": {"environment", "name"}}`, a
  secret handle for the key that seals `fetch_record` version tokens,
  section IDs and continuations (security review SR-3, SR-5; see the
  [HTTP API runbook](http-api.md#fetch_record)). The owner provisions it: at
  least 32 characters of random text (for example `openssl rand -base64 48`)
  in the environment's secret store, bound under `secrets.bindings` like
  every other handle. A shorter value fails startup with
  `invalid_fetch_reference_key`. Without the section the gateway uses a
  random key per process, so references stop working at each restart and
  clients fetch again. Rotating the secret has the same effect once.

  **Provisioning (owner).** Terraform creates the empty container
  `family-brain-fetch-reference-key` and the runtime's accessor grant. Add
  the value out of band, so it is never displayed, typed or stored anywhere
  else:

  ```bash
  openssl rand -base64 48 | tr -d '\n' | gcloud secrets versions add family-brain-fetch-reference-key --project=<environment project ID> --data-file=-
  ```

  Then bind it in the VM configuration file as the examples in
  `deploy/vm/examples/` show (`fetch_reference_key_<environment>` under
  `secrets.bindings`, plus the `fetchReferences` section) and restart the
  gateway. Configuring it enables page-tree writes; after any database
  restore, keep it unset until the restore checklist allows (backup and
  restore runbook).
  The same secret, through its own HKDF label, keys stored record
  fingerprints (security review SR-19), so writes to existing Brain pages
  (amendment 4.3) are enabled only when it is configured. Rotating it makes
  every stored fingerprint mismatch: after a rotation the owner reviews the
  first reconciliation scan before writes resume.

## Policy bundle

`loadVerifiedPolicyBundle(directory)` requires a directory URL ending in `/`, reads `family-brain-v1.yaml`,
`governance-lock.json`, `project-registry.yaml` and `project-registry-lock.json`
and verifies their hashes and versions against the locks. Any mismatch fails
with `policy_drift`.

## Database pool

`createDatabasePool(url)` uses the shared bounded pool settings: at most 10
connections, a 5 s connection timeout, a 30 s idle timeout and a 15 s statement
timeout. It connects lazily.

## Running the gateway

`node dist/cli.js` (`pnpm start` after `pnpm build`) runs `main()` and exits
the process with its status:

1. Read `GATEWAY_CONFIG_PATH` (required) and load the configuration.
2. Verify the policy bundle in `config/policy/` (relative to the working
   directory).
3. Create the secret provider. Only the `environment` provider receives the
   process environment, and only the bound variables are read.
4. Resolve the database URL and create the pool.
5. Build the Google OIDC verifier, the Drive workload auth and the governed
   provider adapters.
6. Compose the audited gateway, wiring in the Cloud Logging telemetry sink, and
   serve until `SIGTERM` or `SIGINT`.
7. Once listening, run in-process audit delivery: bounded outbox passes
   (batches of 100) through the Cloud Logging audit sink. Passes run back to
   back while a full batch is delivered cleanly, otherwise every 5 s. A failed
   pass logs
   `{"severity":"WARNING","msg":"audit_delivery_failed","reason":"<fixed>"}`;
   a pass that deferred events logs `audit_delivery_deferred` with integer
   `failed` and `lostClaims` counts only. Both wait for the next interval. On
   shutdown delivery stops before the pool closes. An event mid-delivery is
   marked for retry; its bytes may already have been written, so delivery is
   at least once. Undelivered events stay in PostgreSQL for the next process.

It never runs migrations. Every startup step runs under one 30-second
deadline (`startup_timeout`), and a pool created by a step that finishes late
is still closed.

| Variable                     | Meaning                                                                                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GATEWAY_CONFIG_PATH`        | Path to the configuration document.                                                                                                                                                                                                                                            |
| `PORT`                       | Listening port; Cloud Run sets it. Defaults to `server.port`.                                                                                                                                                                                                                  |
| `GATEWAY_HOST`               | Listening address; defaults to `0.0.0.0`.                                                                                                                                                                                                                                      |
| `GATEWAY_TRUSTED_PROXY_HOPS` | 0 to 2. Defaults to 1 (Cloud Run's single front end) only in `production`; elsewhere it is required (`trusted_proxy_hops_required`), so a direct run never trusts a client-supplied `X-Forwarded-For` by default.                                                              |
| `GATEWAY_DATABASE_TRANSPORT` | Unset, or `unix_socket`. With `unix_socket` (the e2-micro VM sets it: owner decision 2026-10-27, Option A) only the local `/run/postgresql` socket is accepted and any TCP URL fails with `database_socket_required`. Any other value fails with `invalid_database_transport`. |
| Bound secret variables       | Only with the `environment` secret provider (development and test).                                                                                                                                                                                                            |

Drive authenticates as its dedicated service account
(`providers.drive.machineIdentity.id`, which must be a service-account email).
The runtime's own credentials impersonate it with only the Drive scope, so the
runtime service account needs `roles/iam.serviceAccountTokenCreator` on that
Drive service account and nothing else. The source credential is allowlisted,
not denylisted: the metadata-server identity (Cloud Run) everywhere, and a
service-account key file outside production. Everything else fails with
`source_credential_refused`, including a user login, a workforce user, and a
user token chained through
`gcloud auth application-default login --impersonate-service-account`.

Any startup failure writes one JSON line to stderr,
`{"severity":"ERROR","msg":"startup_failed","reason":"<fixed reason>"}`. The
line carries no path, value or message. The pool is closed and the process
exits 1. A graceful shutdown exits 0. An idle database client dropped by the
server (failover or maintenance) logs one fixed
`{"severity":"WARNING","msg":"database_idle_client_error"}` line and is replaced,
instead of crashing the process.

The policy files and their locks are read from the working directory's
`config/policy/`. The locks detect accidental drift but not an attacker who can
write that directory, so run only from an immutable image.

## Not yet covered

The canonical GitHub Project Registry source (an external binding) is not
built. The production target is one Compute Engine `e2-micro` with colocated
PostgreSQL (PLAN Task 13). Its database transport is the local Unix socket
above, enforced on the VM by `GATEWAY_DATABASE_TRANSPORT=unix_socket`
(F13c-2, owner-reviewed before merge). The container image
and its checks are described in the [container image runbook](container-image.md).
No real configuration document, secret or credential is committed.
