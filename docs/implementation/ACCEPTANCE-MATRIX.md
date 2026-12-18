# v1 acceptance matrix

This matrix translates PRD section 21 and the Engineering Design security
invariants into executable or manual evidence. Automated test names are stable
targets; they may begin as pending only until their owning implementation task.

## Automated acceptance

| ID  | Required behavior                                                                                                         |    Owning tasks | Required evidence                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------------------- | --------------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | Operator, Steward, and Participant authenticate independently and map from verified Google issuer plus immutable subject. |         2-4, 12 | Valid tokens map correctly; wrong signature, issuer, audience, hosted domain, expiry, and client-declared identity fail.                                                    |
| A02 | Role and Family Shared versus Parent & Stewardship boundaries are enforced on every operation.                            |        5, 10-12 | Table-driven principal/scope tests, including fresh authorization on targeted fetch.                                                                                        |
| A03 | `search_brain` fans out over every authorized Notion, Drive, and GitHub surface.                                          |        7-10, 12 | Provider-contract and application tests with normalized cross-provider fixtures.                                                                                            |
| A04 | Search results include stable IDs, provenance, canonical location, and per-provider completeness.                         |            7-10 | Response assertions for every normalized field and completeness state.                                                                                                      |
| A05 | `fetch_record` performs a current targeted provider fetch by opaque gateway ID.                                           |        7-10, 12 | Alias resolution, fresh authorization, current version/content, and stale-authorization denial tests.                                                                       |
| A06 | Canonical writes route deterministically to Notion or Drive only after policy.                                            |     5, 7, 8, 11 | Identical metadata gives identical routes; a provider call occurs only after an allowed decision.                                                                           |
| A07 | Missing or unsafe routing metadata yields structured retryable errors.                                                    |        2, 5, 12 | `insufficient_metadata` includes missing fields; `routing_ambiguous` includes candidates and required refinement.                                                           |
| A08 | GitHub is read-only at both type and runtime boundaries.                                                                  |     2, 6, 9, 11 | Adapter cannot satisfy the mutable port; all attempted GitHub mutations fail before an outbound call.                                                                       |
| A09 | GitHub retrieval intersects App access with the live-marker-verified Project Registry.                                    |            5, 9 | Registered repository passes; removed, malformed, drifted, or merely App-installed repositories fail closed.                                                                |
| A10 | Drive retrieval and writes remain inside explicitly registered roots.                                                     |            5, 8 | Direct/nested descendants pass; My Drive, broad corpora, supplied out-of-root IDs, and moved records fail.                                                                  |
| A11 | Provider operations use distinct least-privilege machine identities.                                                      |         6-9, 13 | Config and infrastructure tests reject human, duplicate cross-provider, and cross-environment credential bindings.                                                          |
| A12 | Participant's creator correction window is exactly 15 minutes.                                                            |           5, 11 | Gateway-derived creator/time tests at `14:59.999`, `15:00.000`, and `15:00.001`.                                                                                            |
| A13 | Protection, legal hold, and stricter policy override creator ownership and age.                                           |           5, 11 | Protected records cannot be replaced/deleted through the correction shortcut; legal-hold evidence rejects every update, append and delete, even with approval or elevation. |
| A14 | Approval-required operations are durable, non-expiring, and safely projected to Family Inbox.                             |        3, 7, 11 | Restart/time-passage tests plus an assertion that the projection contains no protected payload or secret.                                                                   |
| A15 | Either Operator or Steward may independently resolve a parent/steward approval.                                           |           5, 11 | Each parent can approve/decline/cancel; Participant and unauthenticated callers cannot resolve.                                                                             |
| A16 | Approval execution revalidates target, authorization, policy, and current state.                                          |           5, 11 | Changed, deleted, newly protected, unauthorized, superseded, and impossible targets never execute stale intent.                                                             |
| A17 | Mutations are idempotent across process restart.                                                                          |           3, 11 | Same principal/operation/key/fingerprint yields one provider mutation; changed fingerprint returns `idempotency_conflict`.                                                  |
| A18 | Uncertain provider outcomes reconcile before retry.                                                                       |     3, 7, 8, 11 | A simulated post-provider timeout enters `outcome_unknown`; retry fetches markers/state rather than mutating again.                                                         |
| A19 | Provider outage produces bounded partial reads with explicit metadata.                                                    |              10 | An adapter that fails or ignores cancellation cannot block the deadline; successful results remain marked incomplete.                                                       |
| A20 | Every operation, denial, approval, elevation, and outcome emits metadata-only durable audit.                              |     3, 6, 10-12 | Audit-outbox tests cover delivery/retry and required fields while excluding bodies, tokens, and secret values.                                                              |
| A21 | Broad or protected destructive actions never execute as routine writes.                                                   |    3, 5, 11, 12 | Classification tests plus bound, one-time, five-minute Operator/Steward elevation challenges; replay/mismatch and Participant fail.                                         |
| A22 | PostgreSQL persists operational machinery but not the Brain corpus.                                                       |               3 | Migration/restart tests cover bindings, operations, approvals, versions, reconciliation, elevation, and audit outbox only.                                                  |
| A23 | Development identities/configuration cannot mutate production.                                                            |        2, 6, 13 | Cross-environment configuration and credential/root tests fail closed.                                                                                                      |
| A24 | Executable policy and Project Registry cannot silently drift from governance.                                             |     3, 5, 9, 13 | Hash/source-marker validation blocks CI or promotion on missing, malformed, added, removed, or mismatched state.                                                            |
| A25 | Core semantics remain testable without Google or provider SDKs.                                                           | 2, 5, 6, 10, 11 | Port contract and architecture tests run entirely against fakes and reject infrastructure imports in core.                                                                  |
| A26 | Required operational telemetry is emitted without content leakage.                                                        |        6, 10-13 | Tests observe request/provider/database latency, timeout, partial frequency, errors by code, and approval age/count.                                                        |
| A27 | Provider capability limitations are stable and non-destructive.                                                           |             7-9 | Notion search limitation and Drive MIME matrix are surfaced; unsupported writes return `provider_capability_unsupported`.                                                   |
| A28 | API limits and safe errors prevent abuse and disclosure.                                                                  |           2, 12 | Authentication, body/content-type, rate, timeout, request-ID, error-shape, and no-stack/no-secret tests.                                                                    |

### ChatGPT connector (14b design, section 11)

| ID  | Required behavior                                                                                                         | Owning tasks | Required evidence                                                                                                                          |
| --- | ------------------------------------------------------------------------------------------------------------------------- | -----------: | ------------------------------------------------------------------------------------------------------------------------------------------ |
| A29 | `/mcp` refuses a missing, refused, expired or revoked token, and a token for another environment's resource.              |          14e | 401 with the RFC 9728 challenge; the gateway token provider resolves only this resource's live, unexpired grants.                          |
| A30 | Authorization-code and refresh-token reuse revoke what was issued.                                                        |          14e | A replayed code revokes its grant; a reused refresh token outside the 60-second window revokes the grant.                                  |
| A31 | Authorize refuses a wrong client or redirect, a wrong resource, and a missing or plain PKCE.                              |          14e | Error page for client and redirect; `invalid_target`, `invalid_request` back to ChatGPT otherwise.                                         |
| A32 | Participant's limits hold through MCP.                                                                                    |          14e | Participant is refused parent-only tools and scopes through the official SDK client.                                                       |
| A33 | Elevated mutations and approvals through MCP need a browser confirmation by the right person; no token reaches the model. |          14e | No `confirmationToken` in any MCP result; a confirm page by another person is refused; a retry without confirmation changes nothing.       |
| A34 | A second grant revokes the first, and repeated form or query parameters are refused.                                      |          14e | One live grant per principal and client; a repeated parameter is refused, never chosen.                                                    |
| A35 | Concurrent refreshes serialize and exactly one wins.                                                                      |          14e | Rotation locks the grant row; the losing refresh gets `invalid_grant` without revoking within the predecessor window.                      |
| A36 | Connector events are audited without secrets, and a failed audit record withholds the step.                               |          14e | `auth.oauth.*` and `auth.confirm.*` reach the outbox with identifiers only; an audit failure withholds tokens or withdraws a confirmation. |

## Automated evidence

Each row's named tests. Run them with `pnpm verify` (unit and contract),
`pnpm test:integration` (PostgreSQL) and `pnpm test:acceptance`.

| ID  | Tests                                                                                                                                                                                                                                    |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A01 | `unit/identity/google-oidc-identity-provider`, `unit/application/authentication-service`, `integration/api-postgres` ("authenticates a bound identity")                                                                                  |
| A02 | `unit/authorization/authorization-engine`, `unit/application/brain-query-service`, `unit/application/fetch-record-service`, `integration/api-postgres` ("enforces role policy for Participant")                                          |
| A03 | `acceptance/retrieval`, `unit/application/brain-query-service`, `unit/application/search-brain-service`, `unit/search/rank-and-deduplicate`                                                                                              |
| A04 | `acceptance/retrieval`, `unit/api/read-approval-routes`, provider suites (`unit/providers/notion-knowledge-provider`, `unit/drive/drive-knowledge-provider`, `unit/github/github-knowledge-provider`)                                    |
| A05 | `unit/application/fetch-record-service`, `unit/api/read-approval-routes`, `acceptance/retrieval`                                                                                                                                         |
| A06 | `unit/routing/canonical-router`, `unit/application/persist-knowledge`, `acceptance/mutations`                                                                                                                                            |
| A07 | `unit/routing/canonical-router`, `unit/application/persist-knowledge`                                                                                                                                                                    |
| A08 | `contract/github-provider.contract`, `unit/github/github-knowledge-provider`, `unit/providers/fake-knowledge-providers`                                                                                                                  |
| A09 | `unit/github/project-registry`, `unit/github/github-knowledge-provider`, `unit/policy/governance-validator`                                                                                                                              |
| A10 | `unit/drive/drive-root-guard`, `unit/drive/drive-knowledge-provider`, `contract/drive-provider.contract`, `unit/runtime/providers`                                                                                                       |
| A11 | `unit/config/environment`, `unit/runtime/configuration`, `contract/vm-infrastructure-boundaries`, `contract/deployment-artifact-boundaries`                                                                                              |
| A12 | `unit/authorization/authorization-engine`, `unit/authorization/destructive-boundaries`, `unit/application/delete-record`                                                                                                                 |
| A13 | `unit/authorization/destructive-boundaries`, `unit/authorization/authorization-engine` ("forbids a legal-hold delete … even with … elevation"), `unit/policy/container-policy`                                                           |
| A14 | `acceptance/approvals`, `integration/approval-service-postgres`, `unit/providers/notion-family-inbox`                                                                                                                                    |
| A15 | `acceptance/approvals`, `unit/application/approval-service`, `integration/approval-service-postgres`                                                                                                                                     |
| A16 | `unit/application/approval-service`, `acceptance/approvals`                                                                                                                                                                              |
| A17 | `acceptance/mutations`, `acceptance/http-mutations`, `integration/mutation-service-postgres`, `integration/api-postgres` ("persists durably once")                                                                                       |
| A18 | `unit/application/mutation-service`, `unit/application/stranded-recovery`, `integration/stranded-recovery-postgres`                                                                                                                      |
| A19 | `unit/application/brain-query-service`, provider suites (partial and `timed_out` states)                                                                                                                                                 |
| A20 | `unit/application/audited-brain-operations`, `integration/audited-operations-postgres`, `integration/audit-outbox-delivery`, `integration/operation-audit-transaction`, `unit/audit/*`                                                   |
| A21 | `unit/authorization/destructive-classifier`, `unit/authorization/elevation-service`, `unit/application/elevated-update`, `unit/application/elevated-create`, `acceptance/http-mutations` ("one-time HTTP elevation")                     |
| A22 | `integration/postgres-migrations` ("creates only the approved operational tables"), `integration/postgres-operational-state-store`                                                                                                       |
| A23 | `unit/config/environment`, `unit/config/chatgpt-connector-config`, `contract/vm-infrastructure-boundaries`                                                                                                                               |
| A24 | `unit/policy/governance-validator`, `unit/github/project-registry`, `pnpm policy:verify`                                                                                                                                                 |
| A25 | `contract/portability`, `unit/providers/fake-knowledge-providers`                                                                                                                                                                        |
| A26 | `unit/telemetry/cloud-logging-telemetry-sink`, `unit/application/search-brain-service`, `unit/application/fetch-record-service` (read observations)                                                                                      |
| A27 | `unit/providers/notion-knowledge-provider`, `unit/drive/drive-knowledge-provider`, `unit/application/persist-knowledge` (`provider_capability_unsupported`)                                                                              |
| A28 | `unit/api/build-app`, `unit/api/rate-limits`, `unit/api/rate-limiter`, `unit/api/mutation-routes`, `unit/server`                                                                                                                         |
| A29 | `unit/api/mcp-routes` (transport and 401 challenge), `unit/identity/gateway-access-token-identity-provider`, `integration/oauth-flow-postgres` (step 4 cases), `integration/chatgpt-end-to-end-postgres` ("refuses MCP without a token") |
| A30 | `integration/oauth-flow-postgres` ("refuses a replayed code"), `integration/oauth-state-store-postgres` (reuse cases)                                                                                                                    |
| A31 | `unit/api/oauth-routes` (authorize negative cases)                                                                                                                                                                                       |
| A32 | `integration/chatgpt-end-to-end-postgres` ("keeps Participant inside her own limits")                                                                                                                                                    |
| A33 | `unit/api/mcp-routes` (no token, browser proof), `integration/confirm-flow-postgres`, `integration/approval-confirmation-postgres`, `integration/chatgpt-end-to-end-postgres` ("only after Operator confirms")                           |
| A34 | `integration/oauth-flow-postgres` ("replaces the earlier grant"), `unit/api/oauth-routes` (repeated parameters), `unit/api/mcp-routes` (batches)                                                                                         |
| A35 | `integration/oauth-state-store-postgres` (concurrent rotation)                                                                                                                                                                           |
| A36 | `unit/audit/auth-audit-event`, `integration/auth-audit-outbox-postgres`, `integration/confirm-flow-postgres` ("withdraws the confirmation"), `unit/api/oauth-routes` (audit failure)                                                     |

**Gate, from a clean checkout (2026-11-09, commit `51a95ff`, the 14e
stack's tip):** `pnpm install --frozen-lockfile`, `pnpm verify` (1,731
tests), `pnpm test:integration` (204 passed, 1 skipped), `pnpm
test:acceptance` (19) and `pnpm audit --prod --audit-level=high` (no high or
critical; 5 low and 12 moderate) all passed.

PLAN Task 14 names six further acceptance files. 14c adds none: every row
above already has named tests (ruling, 2026-11-09).

## Manual and deployed acceptance

| ID  | Required evidence                                                                                                                                                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M01 | Anonymous calls to all eight Brain operations return no Brain data; liveness exposes no infrastructure detail.                                                                                                                     |
| M02 | PostgreSQL on the e2-micro VM listens on no TCP port and has no firewall rule; the gateway reaches it only over the local Unix socket.                                                                                             |
| M03 | Negative API probes and log review show that provider secrets, tokens, SQL, and full protected content are absent.                                                                                                                 |
| M04 | A real Operator AI client completes authorization-code plus PKCE and executes authenticated search/fetch.                                                                                                                          |
| M05 | Operator or Steward reviews and resolves a pending request conversationally; PostgreSQL, Inbox projection, execution, and audit correlate.                                                                                         |
| M06 | Representative cross-provider queries have acceptable relevance, bounded latency, clear partial-result behavior, and no authority-breaking duplicates.                                                                             |
| M07 | The real client understands returned stable IDs, provenance, canonical location, completeness, and targeted-fetch guidance.                                                                                                        |
| M08 | Operator completes the normal daily retrieve/write/update/append/delete/approval workflow against designated safe records.                                                                                                         |
| M09 | Steward and Participant sign in separately and complete allowed and denied representative workflows without repeated technical intervention.                                                                                       |
| M10 | Backup/PITR restore, migration rollback, provider reconciliation, alerting, and incident/runbook steps are exercised in development.                                                                                               |
| M11 | The production plan promotes the exact development-validated image digest and has owner-approved cost, retention, HA/recovery, and reader settings.                                                                                |
| M12 | ChatGPT on the web and then on Operator's phone: connect with Google, search, fetch, each write, an elevated change and an approval with browser confirmation, refusals, and the cross-account linking go/no-go test (design 5.3). |

## Fixed interpretations

- `replace` is the destructive mode of `update_record`, not a ninth operation.
- The creator window is `elapsed <= 15 minutes`, using provider/gateway-owned
  metadata and an injected clock.
- Pending approvals do not expire with time. PostgreSQL is authoritative;
  Family Inbox is a safe projection.
- v1 deletion means recoverable provider trash/archive. Permanent purge is not
  exposed.
- Unauthorized providers are omitted from a principal's search fan-out; an
  authorized provider outage is reported explicitly as partial.
- Governance or Registry drift blocks production promotion. Runtime policy is
  deterministic and contains no autonomous model.
