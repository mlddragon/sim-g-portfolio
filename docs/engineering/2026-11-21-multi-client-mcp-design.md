# SIM-G multi-client MCP connector design (proposed)

**Owner:** Operator Example
**Date:** 2026-11-21
**Status:** Proposed Engineering Design amendment. Not approved. No code,
credential, cloud, configuration or production change is authorized by this
document. It needs the owner's approval (decisions M1 to M12, section 10) and
an independent security review (section 11) before any implementation.
**Amends, on approval:** the [ChatGPT connector design](2026-11-05-chatgpt-connector-design.md)
(approved 14b) sections 3, 4, 5.1 to 5.7, 6, 7 and 8, and through it
Engineering Design sections 4.2, 9, 16, 18.1 and 19. Every other PRD,
Engineering Design, hosting-addendum, `SECURITY.md` and 14b requirement still
binds. In particular the eight operations, the authorization policy, the
browser confirmation of elevated operations and approvals, Google sign-in as
the only source of identity, and "never a generic provider proxy" are
unchanged.
**Request (owner, 2026-11-21):** have all of Operator's AI tools use SIM-G in
production, not only ChatGPT.

## 1. Problem

SIM-G production has served ChatGPT since 2026-11-17. Its OAuth authorization
server was approved as ChatGPT-only:

- one static client (`chatgptConnector.chatgptClient`: client ID, secret hash,
  one redirect URI), confidential, client secret required;
- the redirect URI must match `https://chatgpt.com/connector/oauth/<id>` in
  configuration (`src/config/environment.ts`) and in a database `CHECK`
  constraint (`migrations/000007_oauth_state.sql`);
- the access token provider refuses any grant whose client is not that one,
  and labels every MCP call `chatgpt` in audit and rate limiting
  (`GatewayAccessTokenIdentityProvider`);
- the consent and confirm pages say "ChatGPT".

Operator's other tools (section 2) are different OAuth clients with different
callbacks. Several run on Operator's own computer and cannot keep a client secret
(RFC 8252 native apps). Adding them changes the identity boundary: which
software may hold a token that acts as a family member. That is why this is a
design amendment with owner approval and a security review, not an
engineering ruling.

## 2. Research: what each client supports

Read 2026-11-21 from vendor documentation. "Not stated" means the official
pages do not say; those items are checked live before the client is enabled
(section 9). Forum statements by vendor staff are marked as such.

### 2.1 Summary table

| Owner's tool                                               | Remote MCP over streamable HTTP with OAuth                                                                                                          | Pre-registered client                                                                                                                 | DCR / CIMD                                                                     | Redirect URI(s)                                                                                                                                                                                                             | PKCE, resource, refresh                                                                                                                                                 | Sources                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ChatGPT chat (web, phone)                                  | Yes; live since 2026-11-17                                                                                                                          | Yes, client ID + secret in the workspace app (verified live in 14f)                                                                   | Both supported by ChatGPT; SIM-G offers neither                                | `https://chatgpt.com/connector/oauth/<callback ID>` (live)                                                                                                                                                                  | S256, `resource` sent, rotating refresh (live)                                                                                                                          | [14b design §13](2026-11-05-chatgpt-connector-design.md#13-sources-read-2026-11-05)                                                                                                                                                                                                                                       |
| ChatGPT agent ("work") mode                                | Uses the workspace's apps; whether it uses the same per-member connection is **not stated**                                                         | Same workspace app (expected)                                                                                                         | —                                                                              | Same as ChatGPT (expected)                                                                                                                                                                                                  | Same as ChatGPT (expected)                                                                                                                                              | [OpenAI Help: developer mode and MCP apps](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt) (search summary only, not read in full)                                                                                                                                                   |
| Codex CLI, IDE extension, Codex in the ChatGPT desktop app | Yes, `codex mcp add <name> --url …`, `codex mcp login`; the three share `config.toml`                                                               | Yes: `--oauth-client-id`; optional `--oauth-client-secret`, saved **in plain text** in `config.toml`                                  | Both; CIMD first, then DCR; a configured client ID skips registration          | Loopback `http://127.0.0.1/callback`, listener port inserted at run time; may append a server-specific callback ID when the server does not advertise issuer support; fixed port via `mcp_servers.<id>.oauth.callback_port` | PKCE **not stated**; RFC 8707 resource is a config key (`oauth_resource`), so it may not be sent unless set; refresh **not stated**; credentials in `keyring` or `file` | [Codex MCP](https://developers.openai.com/codex/mcp), [Codex config reference](https://learn.chatgpt.com/docs/config-file/config-reference)                                                                                                                                                                               |
| Codex cloud                                                | **Not stated**: the cloud page does not mention MCP; the MCP page warns local MCP "may not be available in the cloud"                               | —                                                                                                                                     | —                                                                              | —                                                                                                                                                                                                                           | —                                                                                                                                                                       | [Codex cloud](https://learn.chatgpt.com/docs/cloud), [Codex MCP](https://developers.openai.com/codex/mcp)                                                                                                                                                                                                                 |
| Cursor desktop (IDE, CLI)                                  | Yes ("Streamable HTTP … OAuth")                                                                                                                     | Yes: `mcp.json` `auth` with `CLIENT_ID` (required), `CLIENT_SECRET` (optional), `scopes`                                              | DCR as a public client; a static client skips DCR; CIMD **not stated**         | `http://localhost:8787/callback` (fixed port, new default); `cursor://anysphere.cursor-mcp/oauth/callback` (still a fallback, staff on forum); no setting to choose                                                         | PKCE (authorization code with PKCE); refresh used when issued; `resource` **not stated**                                                                                | [Cursor MCP docs](https://cursor.com/docs/context/mcp), [Cursor forum 165019](https://forum.cursor.com/t/oauth-redirect-uri-changed-from-cursor-to-http-localhost-for-streamable-http-mcp/165019)                                                                                                                         |
| Cursor Cloud Agents and web                                | Yes; sign-ins kept "on Cursor's servers"                                                                                                            | Same `auth` object; team servers from the dashboard                                                                                   | As above                                                                       | `https://www.cursor.com/agents/mcp/oauth/callback`                                                                                                                                                                          | As above                                                                                                                                                                | [Cursor MCP docs](https://cursor.com/docs/context/mcp)                                                                                                                                                                                                                                                                    |
| "Grokbot" (owner's name; **to confirm**, M2)               | The likely product, Grok Bot (xAI, with Cursor), can add a custom remote HTTPS MCP server by URL                                                    | UI takes an OAuth client ID; a client secret field appears once one is entered                                                        | **Not stated**                                                                 | **Not stated**. Tokens "held on Cursor's connector backend", so probably a Cursor-hosted callback; unverified                                                                                                               | **Not stated**                                                                                                                                                          | [Grok Bot overview](https://docs.x.ai/grok-bot/overview), [Grok Bot computer and apps](https://docs.x.ai/grok-bot/computer-and-apps)                                                                                                                                                                                      |
| Claude web, Desktop, Cowork, mobile                        | Yes; connectors are brokered from Anthropic's cloud, not the device, on every Claude surface                                                        | Yes: "Use your own OAuth client" under Advanced: client ID, optional secret (blank means public client)                               | Both, by default; CIMD only if the server advertises CIMD and `none`, else DCR | `https://claude.ai/api/mcp/auth_callback`; `claude.com/api/mcp/auth_callback` **not stated** in Anthropic's pages                                                                                                           | S256 on every request; refreshes on `401` and up to 5 minutes before expiry; `resource` **not stated**; token auth method for secrets **not stated**                    | [Claude connector authentication](https://claude.com/docs/connectors/building/authentication), [Add an unlisted connector](https://claude.com/docs/connectors/custom/add-unlisted), [Claude Help: custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) |
| "Claude Duet" (owner's name; **to confirm**, M3)           | The likely product, Claude Duet (Anthropic research preview), "uses your Claude account, including … connectors" and runs on its own cloud computer | Inherits the Claude account's connectors (expected)                                                                                   | —                                                                              | Same as Claude web (expected; **not stated**)                                                                                                                                                                               | —                                                                                                                                                                       | [Claude Duet](https://claude.com/duet)                                                                                                                                                                                                                                                                                    |
| Claude Code (CLI, local)                                   | Yes, HTTP transport with OAuth; `/mcp` or `claude mcp login`                                                                                        | Yes: `--client-id`, `--client-secret` (prompted; kept in the macOS keychain), `--callback-port`; client ID only means a public client | Both; CIMD discovered automatically                                            | `http://localhost:<port>/callback`, random port unless `--callback-port`; one release (2.1.229) sent `127.0.0.1` instead                                                                                                    | Refresh with retry once; PKCE and `resource` **not stated** on the Claude Code page (Anthropic's connector page says S256 on every request)                             | [Claude Code MCP](https://code.claude.com/docs/en/mcp), [Claude connector authentication](https://claude.com/docs/connectors/building/authentication)                                                                                                                                                                     |
| Claude Code on the web (cloud sessions)                    | Uses connectors granted at claude.ai through the session's proxy; no own sign-in                                                                    | Covered by the Claude web client                                                                                                      | —                                                                              | Same as Claude web                                                                                                                                                                                                          | —                                                                                                                                                                       | [Claude Code MCP](https://code.claude.com/docs/en/mcp)                                                                                                                                                                                                                                                                    |

### 2.2 What the research decides

- **No client forces Dynamic Client Registration.** Every in-scope client
  accepts a pre-registered client ID. SIM-G keeps no registration endpoint and
  no CIMD (section 5.4).
- **Three OAuth shapes, not ten products.** Several products share one OAuth
  client surface:
  - **Hosted (vendor cloud holds the tokens):** ChatGPT; Claude web, Desktop,
    Cowork, mobile, Claude Code on the web and (expected) Claude Duet, all
    behind one claude.ai connector; Cursor Cloud Agents and (probably) Grok
    Bot behind `www.cursor.com`.
  - **Native loopback (Operator's computer holds the tokens):** Claude Code,
    Codex CLI and IDE, Cursor desktop.
  - **Native private-use scheme:** Cursor's `cursor://` fallback.
- **Audit cannot tell surfaces apart inside one hosted client.** One Claude
  connector serves web, Desktop, Cowork, mobile and Duet; SIM-G sees one
  client. The label is the client, not the app window (residual, section 8).
- **Excluded for now:** Codex cloud (no documented MCP support). Revisit when
  OpenAI documents it.

## 3. Shape

The single static ChatGPT client becomes a **closed registry of named,
pre-registered clients** in environment configuration. Each entry is one
OAuth client with its own client ID, its own authentication rule, its own
exact redirect URIs, its own audit label and display name, and its own
allowlist of who may link through it.

```mermaid
flowchart LR
  subgraph Hosted["Hosted, confidential (secret required)"]
    CG[chatgpt]
    CL[claude]
    CC[cursor-cloud]
    GB[grokbot]
  end
  subgraph Native["Native, public (PKCE only)"]
    CD[claude-code]
    CX[codex]
    CU[cursor]
  end
  Hosted --> AS["/oauth/* one issuer, one resource"]
  Native --> AS
  AS -->|Google sign-in, principal binding, consent| G[(grant per principal and client)]
  G --> MCP["/mcp the same eight tools, the same policy"]
```

Nothing else changes shape:

- the same paths (`/mcp`, `/oauth/*`, `/confirm`, the two metadata
  documents), the same issuer and the same single resource
  `https://brain.example.invalid/mcp`;
- the same scope, `family_brain`;
- the same Google sign-in, nonce, principal binding and `AuthenticationService`
  on every request;
- the same eight tools, schemas and annotations, through the same
  `AuditedBrainOperations` path with the same authorization, approvals,
  elevation, idempotency, audit and limits;
- the same browser confirmation for elevated operations and approvals, whose
  page names the client that asked.

## 4. Client registry (decisions)

### 4.1 Client kinds

| Kind     | Who holds tokens        | Token endpoint authentication                                                                                   | Allowed redirect URIs                                                                                                                                                                                                                                                    |
| -------- | ----------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `hosted` | The vendor's servers    | Client secret required (`client_secret_post` or `client_secret_basic`); the gateway keeps only its SHA-256 hash | HTTPS only, and only a host and path from a **closed list in code**: `chatgpt.com/connector/oauth/<id>`, `claude.ai/api/mcp/auth_callback`, `www.cursor.com/agents/mcp/oauth/callback`. A new vendor callback is a code change and a review, never a configuration edit. |
| `native` | Operator's own computer | None (`token_endpoint_auth_method=none`, RFC 8252 public client). A secret sent by a native client is refused.  | Loopback `http://127.0.0.1:<port>/<path>` or `http://localhost:<port>/<path>`, exact port by default; or a private-use scheme from a closed list in code (`cursor://anysphere.cursor-mcp/oauth/callback`). Never HTTPS, never another host.                              |

**Why hosted clients must be confidential.** The hosted callbacks are shared
by every customer of that vendor. Without a secret, anyone could add their own
Claude or Cursor connector with the family's (public) client ID, start an
authorization, and send the sign-in link to Operator; if he completed it, the
code would arrive at the shared callback and could be attached to the
attacker's connector (the consent-phishing case in 14b section 5.2). A secret
held only in Operator's own connector settings makes such a code unredeemable.
Claude, Cursor and Grok Bot all accept a secret, so this costs nothing.

**Why native clients are public and still safe from remote phishing.** A
secret on a laptop is not a secret: Codex writes it to `config.toml` in plain
text, Cursor to `mcp.json`. RFC 8252 treats such apps as public and relies on
PKCE and a redirect that only reaches the device. A phishing link built with
the family's native client ID sends Google's code to Operator's own
`127.0.0.1` (or `cursor://` handler), not to the attacker. Only software
already running on Operator's computer could catch it, and such software can
read the clients' token stores anyway (residual, section 8).

### 4.2 Loopback ports (RFC 8252)

RFC 8252 section 7.3 asks authorization servers to accept any port on a
loopback redirect, because native apps often pick a free port at run time.
Every native client here can instead use a fixed port (Claude Code
`--callback-port`, Codex `oauth.callback_port`; Cursor's 8787 is fixed by
Cursor). So the decision is stricter than the RFC's default:

- **Exact port by default.** Each native redirect URI is registered with its
  port and compared byte for byte, like the hosted ones.
- **Any port only by exception.** An entry may set `loopbackAnyPort: true`
  for a loopback URI only if a live test shows the client cannot hold a fixed
  port. Then the scheme, host and path still match exactly and only the port
  varies (1024 to 65535). This needs the owner's approval at that time (M5).
- **Host as the client sends it.** RFC 8252 section 8.3 prefers
  `127.0.0.1`, but Claude Code and Cursor send `localhost`. Each entry lists
  the exact host its client sends; `localhost` is accepted only where listed.
  Claude Code lists both, because one release sent `127.0.0.1`.

### 4.3 Proposed entries (production)

Client IDs are generated by the gateway's operator (128 random bits,
base64url) per environment; the values below are illustrative shapes only.
Ports are recommendations for the owner to confirm.

| Label          | Display name          | Kind     | Covers                                                                                      | Redirect URIs (exact)                                                                                                                          | Who may link                   | Phase |
| -------------- | --------------------- | -------- | ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ | ----- |
| `chatgpt`      | ChatGPT               | `hosted` | ChatGPT chat on web and phone, and (verify) agent mode; unchanged                           | the existing `https://chatgpt.com/connector/oauth/<callback ID>`                                                                               | all three principals, as today | live  |
| `claude`       | Claude                | `hosted` | Claude web, Desktop, Cowork, mobile, Claude Code on the web, and (expected, M3) Claude Duet | `https://claude.ai/api/mcp/auth_callback`                                                                                                      | Operator                       | A     |
| `claude-code`  | Claude Code           | `native` | Claude Code on Operator's computer                                                          | `http://localhost:47681/callback`, `http://127.0.0.1:47681/callback`                                                                           | Operator                       | B     |
| `codex`        | Codex                 | `native` | Codex CLI, IDE extension and Codex in the ChatGPT desktop app (one shared `config.toml`)    | the exact URI `codex mcp add` prints with `callback_port = 47682`, for example `http://127.0.0.1:47682/callback` or `…/callback/<callback ID>` | Operator                       | B     |
| `cursor`       | Cursor                | `native` | Cursor IDE and Cursor CLI on Operator's computer                                            | `http://localhost:8787/callback`, `cursor://anysphere.cursor-mcp/oauth/callback`                                                               | Operator                       | B     |
| `cursor-cloud` | Cursor Cloud Agents   | `hosted` | Cursor Cloud Agents and Cursor on the web                                                   | `https://www.cursor.com/agents/mcp/oauth/callback`                                                                                             | Operator                       | C     |
| `grokbot`      | Grok Bot (to confirm) | `hosted` | The owner's "Grokbot", once confirmed (M2) and its redirect is seen live                    | to be observed; accepted only if it is on the closed hosted list                                                                               | Operator                       | C     |

Notes:

- **ChatGPT keeps its client ID,** so its existing production grants keep
  working with no reconnect (section 7).
- **Cursor Cloud Agents and Grok Bot may share one callback.** They still get
  separate client IDs and separate secrets, so a code issued to one cannot be
  redeemed by the other, and audit tells them apart. If Grok Bot turns out to
  use a callback that is not on the closed list, adding it is a code change
  and a review.
- **Codex cloud is not registered** (section 2.2).
- **Who may link** is a new per-client `allowedPrincipals` list, checked after
  Google sign-in and before consent. It restricts which family members can
  create a grant through a client; it never widens what a principal can do.
  ChatGPT stays open to Steward and Participant as approved in 14b; every new client
  starts Operator-only (M6). Refusal is audited (`auth.oauth.signin_failed`,
  `principal_not_allowed_for_client`) and shows a plain error page.

### 4.4 Lifetimes

The 14b caps (access 15 minutes, refresh idle 14 days, grant 30 days) stay as
the maximum. A client entry may only shorten them. Recommended (M4):

- **hosted:** unchanged (15 minutes, 14 days, 30 days);
- **native:** access 15 minutes, refresh idle **7 days**, grant 30 days. A
  public client's refresh token works without a secret, so its idle window is
  halved; rotation and reuse detection (14b 5.4) are unchanged.

## 5. OAuth server changes

### 5.1 Authorization request

`GET /oauth/authorize` looks up `client_id` in the registry, then requires
`redirect_uri` to match one of that entry's URIs under section 4.2's rules.
Unknown client or unmatched redirect: a plain error page, no redirect, nothing
stored, no audit (as today). Every other 14b rule is unchanged: `state`, S256
`code_challenge`, `resource` equal to the MCP URL, `scope` absent or exactly
`family_brain`, the request limits and pools, the `__Host-fbg_oauth` binding,
Google `select_account` with `hd`, nonce and PKCE.

The stored request keeps the client ID and the **exact redirect URI the client
sent** (including a loopback port), and the code and token steps compare
against that stored value.

**`resource` stays required.** Codex treats RFC 8707 as an optional config key
(`oauth_resource`), and Claude's and Cursor's pages do not say whether they
send it. The MCP authorization specification requires clients to send it.
Setup instructions tell Operator to set it where a client allows. If a live test
shows a client omits it, the fallback is a per-client `resourceOptional: true`,
meaning an absent `resource` binds to the gateway's one resource. That is safe
here because the gateway has exactly one resource, but it is an owner decision
at that time (M7).

### 5.2 Sign-in and consent

After the unchanged Google verification and principal binding, the gateway
checks the entry's `allowedPrincipals`, then shows the consent page with the
entry's display name and kind-specific wording (section 6.1). The page also
lists the principal's other live connections by display name and date, so a
connection Operator did not make is visible.

### 5.3 Token endpoint

- **Client authentication by kind.** A `hosted` client must authenticate with
  its secret, exactly as ChatGPT does today (post or basic, never both). A
  `native` client must send `client_id` in the form body and no secret, no
  `Authorization` header; anything else is `invalid_client`.
- **Every code, refresh token and grant is bound to its client.** The
  redeeming client must equal the code's client; the refreshing client must
  equal the grant's client. A mismatch is `invalid_grant` and is audited; a
  code presented by another client also revokes what that code issued, as a
  reuse would.
- **PKCE S256** is required for every client, and is the only proof a native
  client has.
- **Refresh rotation, the 60-second predecessor window, reuse revocation,
  binding re-check and absent-`resource`-on-refresh rules** are unchanged
  (14b 5.4).
- **One live grant per principal and client** (the existing unique index on
  `oauth_grants (principal_id, client_id)`). A new Claude grant replaces
  Operator's previous Claude grant and never touches his ChatGPT or Codex grants.
  Operator using Claude Code on two computers would therefore replace one with
  the other; if he needs both, the owner registers a second entry (for example
  `claude-code-studio`), a configuration change.

### 5.4 Metadata

Authorization server metadata changes in one field:
`token_endpoint_auth_methods_supported` becomes
`["client_secret_post", "client_secret_basic", "none"]`, because native
clients use `none`.

Still deliberately absent: `registration_endpoint` (no DCR),
`client_id_metadata_document_supported` (no CIMD), the RFC 9207 `iss`
parameter (14b 5.2: it keeps ChatGPT on its callback-specific redirect), OpenID
scopes, a JWKS and a revocation endpoint. Advertising `none` does not invite
CIMD: Claude chooses CIMD only when the server also advertises CIMD support,
which SIM-G does not.

Protected resource metadata is unchanged.

### 5.5 MCP endpoint

- **`Origin`:** still rejected unless absent or on `mcpAllowedOrigins`, which
  becomes a closed list in code of the hosted vendors' origins
  (`https://chatgpt.com`, `https://claude.ai`, `https://www.cursor.com`),
  each added to a deployment's configuration only after a live test shows that
  client sends it. Native clients are expected to send none.
- **Access token resolution:** `GatewayAccessTokenIdentityProvider` resolves
  the token's grant, then requires the grant's client to be **in the registry
  now** (removing an entry cuts its tokens off on the next request) and
  returns that entry's audit label as `clientId`.
- **Tool results and `actingAs`** are unchanged. Tool descriptions stay
  client-neutral; the ones that say "ChatGPT" are reworded to "the assistant".

### 5.6 Browser confirmation

The confirm link, page, cookie, CSRF, Google sign-in and same-principal rule
are unchanged. The confirmation records the client label that created it, so
the page says "Claude asked to update …" instead of always "ChatGPT", and
`auth.confirm.*` events carry the right client. For a native client the link
is printed in the terminal or chat; the person opens it in their browser as
today.

## 6. Pages and wording

### 6.1 Consent page, per kind

All variants keep 14b's structure: display name, never email; the Allow and
Cancel posts with the single-use CSRF token; `no-referrer`, the strict CSP and
`no-store`. The CSP `form-action` gains the matched redirect's origin for that
request only (Chrome applies `form-action` to the redirect that follows the
post), never a fixed list of all vendors.

- **Hosted:**

  > Connect **Claude** to the Family Brain as **Operator**? Claude will be
  > able to search, read and change Brain records within your own permissions.
  > Claude keeps this connection on Anthropic's servers, and it works in every
  > Claude app signed in to your Claude account. Only continue if you just
  > started connecting Claude yourself. This replaces any earlier Claude
  > connection for you.

  The vendor sentence comes from the entry: ChatGPT "on OpenAI's servers …
  every ChatGPT app in your workspace"; Cursor Cloud Agents and Grok Bot "on
  Cursor's servers".

- **Hosted autonomous agents** (entries with `autonomous: true`: Grok Bot,
  and Claude while Claude Duet is in use) add:

  > It can act while you are away. Changes that need elevation, and
  > approvals, still wait for you to confirm in a browser.

- **Native:**

  > Connect **Codex** on this computer to the Family Brain as
  > **Operator**? Codex will be able to search, read and change Brain records
  > within your own permissions. The connection is kept by the app on this
  > computer. Only continue if you just started connecting Codex here
  > yourself. This replaces any earlier Codex connection for you.

- **Every variant** then lists "Your other connections: ChatGPT (since 17
  November), Claude (since 21 November)".

### 6.2 Confirm page

Today: "ChatGPT asked to **update** …". Becomes "**{display name}** asked to
…", from the confirmation's client, and "Return to **{display name}** and ask
it to continue." Everything else is unchanged.

### 6.3 Error pages

"Return to ChatGPT and tap Connect to try again" becomes "Return to the app
you were connecting and try again."

## 7. Configuration and migration

### 7.1 Configuration schema

`chatgptConnector` is replaced by `mcpConnector`, and
`requireChatgptConnector` by `requireMcpConnector`. For one release the loader
also accepts the legacy `chatgptConnector` section and maps it to a registry
with one `chatgpt` entry, so a promotion can never ship code that refuses the
running production configuration. A document with both sections is refused.
The legacy form is removed in the release after production's configuration
moves.

Fictional example:

```json
{
  "mcpConnector": {
    "environment": "production",
    "issuer": "https://brain.example.test",
    "resource": "https://brain.example.test/mcp",
    "googleClientSecret": { "name": "oauth-google-client-secret" },
    "lifetimes": {
      "accessTokenSeconds": 900,
      "refreshIdleSeconds": 1209600,
      "grantMaxSeconds": 2592000
    },
    "mcpAllowedOrigins": [],
    "clients": [
      {
        "label": "chatgpt",
        "displayName": "ChatGPT",
        "kind": "hosted",
        "vendor": "openai",
        "clientId": "FICTIONALchatgptCLIENTid0001",
        "clientSecretHash": { "name": "oauth-chatgpt-client-secret-hash" },
        "redirectUris": ["https://chatgpt.com/connector/oauth/FICTIONALcb01"],
        "allowedPrincipals": ["operator", "steward", "participant"]
      },
      {
        "label": "claude",
        "displayName": "Claude",
        "kind": "hosted",
        "vendor": "anthropic",
        "autonomous": true,
        "clientId": "FICTIONALclaudeCLIENTid00001",
        "clientSecretHash": { "name": "oauth-claude-client-secret-hash" },
        "redirectUris": ["https://claude.ai/api/mcp/auth_callback"],
        "allowedPrincipals": ["operator"],
        "rateLimitPerMinute": 300
      },
      {
        "label": "codex",
        "displayName": "Codex",
        "kind": "native",
        "clientId": "FICTIONALcodexCLIENTid000001",
        "redirectUris": ["http://127.0.0.1:47682/callback"],
        "allowedPrincipals": ["operator"],
        "lifetimes": { "refreshIdleSeconds": 604800 },
        "rateLimitPerMinute": 300
      }
    ]
  },
  "requireMcpConnector": true
}
```

Validation, at startup, fail-closed:

- `label`: `^[a-z][a-z0-9-]{1,31}$`, unique; `displayName`: 1 to 40 plain
  characters; `clientId`: the existing 16 to 128 pattern, unique; at most 12
  entries.
- `kind: hosted` requires `clientSecretHash` and `vendor` (`openai`,
  `anthropic` or `cursor`); each redirect must be on that vendor's closed list
  (section 4.1). `kind: native` refuses `clientSecretHash` and `vendor`; each
  redirect must be a loopback with an explicit port, or a listed private-use
  scheme URI. `loopbackAnyPort` is allowed only on `native`.
- 1 to 4 redirect URIs per entry, unique across the registry except where two
  hosted entries share a vendor's single callback (Cursor Cloud Agents and
  Grok Bot).
- `allowedPrincipals`: 1 to 3 principal keys, each an existing principal,
  checked against the database at startup.
- Per-client `lifetimes` may only shorten the connector's; `rateLimitPerMinute`
  1 to 600; `resourceOptional` defaults to false.
- `mcpAllowedOrigins`: only origins on the closed vendor list.
- The secret handles resolve at startup; a missing one fails startup, as
  today.

The closed vendor lists live in code next to the schema, so adding a vendor
callback, a vendor origin or a private-use scheme is a reviewed code change.

### 7.2 Database migration (`000011_multi_client_oauth.sql`)

| Change                                                                                                                                                                                                           | Why                                                                                  | Effect on existing rows                                             |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------- |
| Replace the `oauth_authorization_requests.redirect_uri` `CHECK` (ChatGPT pattern) with: length 1 to 512 and a prefix of `https://`, `http://127.0.0.1:`, `http://localhost:` or `cursor://anysphere.cursor-mcp/` | The exact match is enforced by the registry; the database keeps a coarse shape guard | None; existing rows satisfy the new check                           |
| Rename `oauth_authorization_requests.chatgpt_state` to `client_state`                                                                                                                                            | It holds any client's `state`                                                        | None; in-flight requests (10 minutes) survive a rename              |
| Add `browser_confirmations.client_label` (text, nullable, `^[a-z][a-z0-9-]{1,31}$`)                                                                                                                              | The confirm page and `auth.confirm.*` name the asking client                         | Existing rows expire within 10 minutes; `NULL` is read as `chatgpt` |
| Add `client_removed` to `oauth_grants.revoke_reason`                                                                                                                                                             | `fbg oauth revoke --client` after an entry is removed                                | None                                                                |

**Grants table client IDs.** `oauth_grants.client_id`,
`oauth_authorization_codes.client_id` and `oauth_authorization_requests.client_id`
already hold the configured client ID, not a label, so they need no data
change. Production's live ChatGPT grants keep working as long as the
`chatgpt` entry keeps the current ChatGPT client ID, which section 4.3
requires. The unique index of one live grant per principal and client already
has the right shape for many clients.

**Runtime grants.** The migration adds no table, so the O9 DELETE grant set
(five OAuth tables) is unchanged; the contract test that pins it stays green.

**Rollback.** The migration is additive apart from the rename and the wider
check. Rolling back code to a ChatGPT-only release needs the inverse
migration, which refuses to run while any request, code or grant row names a
non-ChatGPT client; the operator revokes those grants first.

### 7.3 Audit labels

Today `brain.*` events carry `clientId: "chatgpt"` (the label) but
`auth.oauth.*` and `auth.confirm.*` carry the configured client ID. From this
change both carry the **label**, which is stable, readable and not secret.
Existing audit rows are not rewritten. Labels are never reused for a
different product.

### 7.4 Secrets and cost

One new secret per hosted client per environment: the hash of its client
secret (production: `claude` in phase A, `cursor-cloud` and `grokbot` in phase
C). Native clients have none. Each active secret version beyond the free six
costs about USD 0.06 a month, so at most about USD 0.18 a month in production,
inside the e2-micro budget. Compute, network and database are unchanged.

## 8. Threat model additions

| Threat                                                                                                       | Control                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Consent phishing through a shared hosted callback (claude.ai, cursor.com)                                    | Hosted clients must be confidential; the secret lives only in Operator's own connector settings; Google `select_account`; consent page with the vendor sentence and the list of other connections; audit.                                                                                                                                           |
| Consent phishing through a native client (public client ID)                                                  | The code can only reach Operator's own loopback port or `cursor://` handler; PKCE S256; 60-second single-use code; exact port.                                                                                                                                                                                                                      |
| Code interception on Operator's computer (another local process on the port; a hijacked `cursor://` handler) | PKCE: the verifier never leaves the real client; exact redirect; short single-use code. **Residual:** malware already on the computer can read every local token store; that is outside the gateway.                                                                                                                                                |
| Stolen native refresh token (Codex `file` store, Cursor, Claude Code)                                        | Rotation with reuse revocation; 7-day idle and 30-day absolute; per-client revocation; setup recommends Codex `mcp_oauth_credentials_store = "keyring"`. **Residual:** a public client's refresh token is usable without a secret until rotation or expiry.                                                                                         |
| One client redeeming another's code or refresh token                                                         | Codes, refresh tokens and grants are bound to a client ID; mismatches are `invalid_grant`, audited, and a crossed code revokes what it issued.                                                                                                                                                                                                      |
| Two hosted clients on one callback (Cursor Cloud Agents and Grok Bot)                                        | Separate client IDs and secrets; the code is bound to the client that started the request.                                                                                                                                                                                                                                                          |
| A configuration typo or tampering points a hosted client at an attacker's host                               | Hosted redirects must be on a closed list in code; configuration cannot add a host.                                                                                                                                                                                                                                                                 |
| A family member links a tool that was meant for Operator                                                     | `allowedPrincipals` per client, checked after Google sign-in; every new client starts Operator-only.                                                                                                                                                                                                                                                |
| Autonomous agents (Claude Duet, Grok Bot, Cursor Cloud Agents) act while Operator is away                    | The same policy: Participant's limits, protected and legal-hold rules, approvals, idempotency and audit; elevated operations and approvals still need Operator in a browser. Each client's own "ask before acting" settings stay on through first use (M9). **Residual:** routine writes can happen without a human present, as with any AI client. |
| More vendors hold live refresh tokens for Operator (OpenAI, Anthropic, Cursor or xAI)                        | Per-client revocation; per-client lifetimes; one grant per client; the consent page lists connections. **Residual:** a breach at any one vendor exposes that vendor's grant until revoked or expired.                                                                                                                                               |
| Audit cannot tell Claude web from Desktop, Cowork or Duet                                                    | **Residual, accepted:** one connector, one client. If the owner needs the split, the only lever is separate Claude accounts.                                                                                                                                                                                                                        |
| Removed client keeps working                                                                                 | The token provider checks the registry on every request; refresh too; `fbg oauth revoke --client` cleans up.                                                                                                                                                                                                                                        |
| A client omits `resource`                                                                                    | Refused by default (`invalid_target`); `resourceOptional` only by owner decision after a live test (M7).                                                                                                                                                                                                                                            |

Unchanged from 14b and still binding: no anonymous Brain operation, Google
sign-in as the only identity source, opaque hash-looked-up tokens, Google
tokens discarded, no token passthrough, browser confirmation outside the
model, restore revokes all grants, dev and prod fully separate.

## 9. Revocation, rate limits and operations

### 9.1 Revocation per client

- `fbg oauth list` prints the client label with each grant.
- `fbg oauth revoke --client <label>` ends every grant of that client;
  `--principal <key> --client <label>` ends one; `--grant` and `--all` are
  unchanged. Reasons `operator` or `client_removed`.
- **Removing an entry** from configuration stops its tokens on the next
  request and its refresh at once, before any revocation; the operator then
  revokes to record it.
- **Disabling a principal's binding** still stops every client at once.
- **In each vendor's app**, disconnecting leaves the gateway grant to expire
  on its idle or absolute limit (no revocation endpoint, as in 14b 5.7). The
  offboarding runbook gains "revoke every client".

### 9.2 Rate limits

- **Per principal, shared by all clients:** 300 requests (120 until
  2026-12-08; the owner raised it while ChatGPT's protocol fallback costs
  about four requests per tool call) and 30 mutations a minute. Operator running several agents at once shares these, so
  more clients never raise his total.
- **Per client (now per label):** `rateLimitPerMinute`, default 600 for
  ChatGPT (three people) and 300 for each Operator-only client.
- **Per address and global** nginx limits and the OAuth request pools are
  unchanged. The 3-per-address pending-request limit still applies; Claude's
  and Cursor Cloud's sign-ins start from Operator's browser, not the vendor.

### 9.3 Live verification before each client is enabled

In development, with fictional data and the owner present, for each client:
connect; check the redirect, `resource`, `Origin` and token authentication
method the client actually sends; search and fetch; a Family Shared write;
an elevated update confirmed in the browser; a second connection replacing
the first; per-client revocation; a refresh after 15 minutes. Results go in a
dated evidence note. Production configuration follows only after that, with
the owner's go-ahead.

## 10. Owner decisions

| #   | Decision                                                                                                              | Recommendation                                                                                                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1  | Replace the ChatGPT-only authorization server with a closed registry of named, pre-registered clients (this document) | Approve. It keeps every 14b control and adds only clients the owner names.                                                                                                                                          |
| M2  | What "Grokbot" is                                                                                                     | **Owner to confirm.** The likely match is Grok Bot from xAI with Cursor ([overview](https://docs.x.ai/grok-bot/overview)), whose connector tokens live on Cursor's backend. Phase C only.                           |
| M3  | What "Claude Duet" is                                                                                                 | **Owner to confirm.** The likely match is Anthropic's research preview at [claude.com/duet](https://claude.com/duet), which uses the Claude account's connectors, so it rides on the `claude` client.               |
| M4  | Native tools (Claude Code, Codex, Cursor desktop) as public PKCE-only clients with a 7-day refresh idle window        | Approve. A secret on a laptop protects nothing; Codex would store it in plain text.                                                                                                                                 |
| M5  | Fixed loopback ports, with any-port only as a later, approved exception                                               | Approve. Ports 47681 (Claude Code) and 47682 (Codex); Cursor's 8787 is fixed by Cursor.                                                                                                                             |
| M6  | New clients link Operator only; ChatGPT stays open to the family                                                      | Approve. Widening a client to Steward or Participant is a later configuration decision.                                                                                                                             |
| M7  | If a client omits `resource`, allow `resourceOptional` for that client                                                | Decide only if a live test shows it.                                                                                                                                                                                |
| M8  | Phasing                                                                                                               | A: Claude hosted (covers web, Desktop, Cowork, mobile, Claude Code on the web and likely Duet; same shape as ChatGPT, smallest change). B: Claude Code, Codex, Cursor desktop. C: Cursor Cloud Agents and Grok Bot. |
| M9  | Write confirmations in each client                                                                                    | Keep each client's "ask before tool use" on for the destructive tools through first use, as O4 did for ChatGPT.                                                                                                     |
| M10 | Codex cloud                                                                                                           | Excluded until OpenAI documents MCP there.                                                                                                                                                                          |
| M11 | ChatGPT agent mode                                                                                                    | No new client; verify live that it uses Operator's existing connection.                                                                                                                                             |
| M12 | Legacy `chatgptConnector` accepted for one release                                                                    | Approve, so code can be promoted before production's configuration moves.                                                                                                                                           |

## 11. Security review points

An independent reviewer, who has not seen the drafting, reads this document,
the 14b design, `SECURITY.md`, the OAuth code and configuration, and the
vendor pages in section 2, and answers at least:

1. Is the hosted/native split sound, and is a hosted client without a secret
   correctly impossible to configure?
2. Can any configuration value add a redirect host, an origin or a scheme
   outside the closed lists in code?
3. Native public clients: is PKCE plus an exact loopback or private-use
   redirect enough against remote consent phishing? Is the 7-day idle window
   right?
4. Are codes, refresh tokens and grants bound to their client at every step,
   including the reuse and predecessor-window paths?
5. Does advertising `none` change any client's registration choice (CIMD,
   DCR) in a way that bypasses the static registry?
6. Is `allowedPrincipals` checked before any code is issued, and audited?
7. Does a removed entry stop working at once, for access and refresh?
8. Do the consent and confirm pages always name the right client, and can a
   client's display name inject markup (escaping, CSP)?
9. Is the per-request `form-action` origin derived only from the validated
   redirect?
10. Do labels in audit and rate limiting come only from the verified grant,
    never from anything the client sends?
11. Does the migration keep the O9 DELETE grant set and the CI backup round
    trip unchanged, and is its inverse safe?
12. Is any new path an anonymous Brain operation or a generic proxy?

Findings and resolutions are recorded in a section of this document before
the owner approves it.

## 12. Tests

Test-driven and fictional, with a fake Google as in 14e:

- **Configuration:** every validation rule in 7.1, including a hosted entry
  without a secret, a native entry with one, a hosted redirect off the closed
  list, a non-loopback native redirect, a loopback without a port,
  `loopbackAnyPort` on a hosted entry, duplicate labels, IDs and redirects,
  an unknown principal key, both connector sections at once, and the legacy
  section mapping to one `chatgpt` entry.
- **Authorize:** for each kind, the exact redirect is accepted and every
  near miss (port, host `localhost` versus `127.0.0.1`, trailing slash, path
  case, extra query) is refused with an error page and no redirect; with
  `loopbackAnyPort`, only the port varies.
- **Sign-in:** a principal outside `allowedPrincipals` gets an error page, no
  consent, an audit event, and no code.
- **Token:** hosted secret post and basic; native `none`; a native client
  sending a secret; a hosted client sending none; code redeemed by another
  client (refused and revokes); refresh by another client; PKCE missing or
  plain; `resource` missing; per-client lifetimes shorter than the cap.
- **Grants:** one live grant per principal and client; a new Claude grant
  leaves the ChatGPT grant live.
- **Access tokens:** a grant whose entry was removed is refused; the label is
  the entry's; per-client rate limit buckets.
- **Pages:** consent wording per kind and for autonomous entries, the other
  connections list, escaping of display names, the per-request `form-action`;
  the confirm page names the client; legacy `NULL` label reads as ChatGPT.
- **Metadata:** `none` added; still no registration, CIMD or `iss`.
- **Migration:** applies twice cleanly on PostgreSQL 17, keeps live ChatGPT
  rows valid, the inverse refuses with non-ChatGPT rows, O9 grant set
  unchanged.
- **End to end** (`tests/integration`): the official MCP SDK client through
  the whole flow as a hosted client (Claude shape), a native loopback client
  (Codex shape) and a private-use scheme client (Cursor shape): search,
  persist, Participant refused on a Operator-only client, an elevated update
  confirmed in the browser naming the right client.
- **CLI:** `list` shows labels; `revoke --client`.
- **Logs:** the existing no-secret log scan covers the new paths.
- **Acceptance matrix:** a case per item above that is user-visible; manual
  case M-Clients per client from section 9.3.

## 13. Implementation plan (after approval)

Sizes are focused engineering hours, including tests written first. Owner
time for live sessions is listed separately.

| Step | Work                                                                                                                                  |  Hours |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------- | -----: |
| 0    | Independent security review of this document; resolve findings; owner approval                                                        |      3 |
| 1    | Configuration: `mcpConnector` registry, closed vendor lists, legacy mapping, startup principal check                                  |      4 |
| 2    | Migration `000011` and store changes (rename, wider check, confirmation label, revoke reason)                                         |      3 |
| 3    | Authorize and sign-in: registry lookup, redirect matching rules, `allowedPrincipals`, stored exact redirect                           |      4 |
| 4    | Token endpoint: kind-based client authentication, client binding on codes and refresh, per-client lifetimes                           |      4 |
| 5    | Token provider, audit labels for both event kinds, per-client rate limits, `Origin` list, metadata `none`                             |      3 |
| 6    | Consent, confirm and error pages per client; other-connections list; per-request `form-action`                                        |      3 |
| 7    | CLI `--client`; runbooks (connection setup per client, offboarding, restore unchanged); `SECURITY.md` and Engineering Design pointers |      3 |
| 8    | End-to-end tests for the three shapes; acceptance matrix; full verification (`pnpm verify`, PostgreSQL integration, edge check)       |      4 |
| 9    | Code review of the PR and fixes                                                                                                       |      2 |
|      | **Engineering total**                                                                                                                 | **33** |

Owner-gated steps, in order, each with the owner's go-ahead at the time:

1. Merge; development deploys automatically.
2. **Phase A in development** (about 1 hour of owner time): generate the
   `claude` client, store its secret hash in development's Secret Manager,
   add the entry, connect Claude with a fictional principal, run 9.3.
3. **Phase A in production** (about 30 minutes): the owner dispatches
   Promote; add the production `claude` entry and secret; Operator connects.
4. **Phase B** (about 1.5 hours across the three native clients), development
   then production, the same way, after M4 and M5.
5. **Phase C** after M2 is confirmed and the Grok Bot redirect is observed.

Realistic timeline: the earliest any new client can be used in production is
after the security review, owner approval, implementation and phase A's
development check, about one working day of engineering plus the owner's
sessions. Nothing here can be enabled today without code, because the
database and configuration accept only ChatGPT's redirect.

## 14. Sources (read 2026-11-21)

- [Claude: connector authentication](https://claude.com/docs/connectors/building/authentication):
  DCR and CIMD defaults, static client option, `https://claude.ai/api/mcp/auth_callback`,
  S256, refresh timing, Claude Code loopback, cloud origin
- [Claude: add an unlisted connector](https://claude.com/docs/connectors/custom/add-unlisted):
  client ID and optional secret under Advanced; settings fixed after adding
- [Claude Help: custom connectors using remote MCP](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp):
  brokered from Anthropic's cloud on every Claude surface
- [Claude Code: MCP](https://code.claude.com/docs/en/mcp): `--client-id`,
  `--client-secret`, `--callback-port`, `http://localhost:<port>/callback`,
  DCR and CIMD, refresh, cloud sessions use claude.ai connectors
- [Claude Duet](https://claude.com/duet): uses the Claude account's
  connectors; cloud computer; research preview
- [Cursor: MCP](https://cursor.com/docs/context/mcp): `auth` object, static
  redirects, DCR as public client, PKCE, refresh, Cloud Agents sign-ins on
  Cursor's servers
- [Cursor forum: redirect changed to localhost](https://forum.cursor.com/t/oauth-redirect-uri-changed-from-cursor-to-http-localhost-for-streamable-http-mcp/165019):
  fixed port 8787, `cursor://` fallback, no setting to choose (staff replies)
- [Grok Bot: overview](https://docs.x.ai/grok-bot/overview) and
  [computer and apps](https://docs.x.ai/grok-bot/computer-and-apps): custom
  remote MCP by URL, client ID and secret fields, tokens on Cursor's backend
- [Codex: MCP](https://developers.openai.com/codex/mcp) (now served from
  learn.chatgpt.com): `codex mcp add --url --oauth-client-id`, CIMD and DCR,
  loopback callback and callback ID, shared configuration
- [Codex: configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference):
  `oauth.client_id`, `client_secret`, `callback_port`, `callback_url`,
  `oauth_resource`, credential store
- [Codex: cloud](https://learn.chatgpt.com/docs/cloud): no MCP mention
- [OpenAI Help: developer mode and MCP apps](https://help.openai.com/en/articles/12584461-developer-mode-and-mcp-apps-in-chatgpt):
  workspace apps and agents (search summary; not read in full)
- [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252): native apps, loopback
  and private-use scheme redirects (sections 7.1, 7.3, 8.3)
- [MCP specification 2025-11-25: authorization](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)

Some vendor pages were read through a fetch tool's extracted summary rather
than verbatim; every item that decides a redirect URI or an authentication
method is also listed for the live check in 9.3.
