# Notion token rotation and emergency revocation

Security review SR-15 (amendment `2026-11-21-brain-adoption-and-personal-sections.md`,
section 7.1). Once the production integration is shared with the whole
Brain, its token can read and change every area, personal sections and
Legal Holds included. This runbook is how the owner replaces that token,
and how to cut it off fast if it may have leaked.

The token lives only in Secret Manager as versions of
`family-brain-notion-token` (`family-brain-notion-token` in the development
project for the development integration). It never appears in the
repository, chat, GitHub, Notion, logs or shell history.

## When to rotate

- At once, using the emergency steps below, if the token may have leaked:
  it appeared anywhere outside Secret Manager, the VM may be compromised, or
  a laptop holding operator credentials was lost.
- When anyone with operator or VM access no longer should have it.
- Otherwise on a routine schedule the owner chooses (suggested: once a
  year), so the procedure stays practised.

## Routine rotation (owner, about 10 minutes)

Refreshing the secret in Notion stops the old token at once, so SIM-G's
Notion reads and writes fail until the new token is stored and picked up.
Do it at a quiet time and keep the steps together.

1. **Refresh the secret in Notion.** Go to `notion.so/profile/integrations`,
   open the production integration, and on its configuration page use the
   button that refreshes (regenerates) the internal integration secret. Copy
   the new secret to the clipboard only. Do not paste it anywhere else.
2. **Store it as a new version, with a hidden prompt.** In your own
   terminal:

   ```bash
   read -rsp "New Notion token (hidden): " T; echo; printf '%s' "$T" | gcloud secrets versions add family-brain-notion-token --project="<production project ID>" --data-file=-; unset T
   ```

   Then clear the clipboard (copy any other text).

3. **Make the gateway use it.** The secret provider caches a value for at
   most 5 minutes (`cacheTtlMs`, [Google Secret Manager](google-secret-manager.md)),
   so the new token is used within 5 minutes without a restart. To switch at
   once, restart the gateway over IAP SSH: `sudo systemctl restart
sim-g-gateway.service` ([VM host](vm-host.md)).
4. **Disable the old version.** List versions and disable every version
   older than the one you just added (disable, not destroy, so the history
   stays):

   ```bash
   gcloud secrets versions list family-brain-notion-token --project="<production project ID>"
   ```

   ```bash
   gcloud secrets versions disable <old version number> --secret=family-brain-notion-token --project="<production project ID>"
   ```

5. **Check.** From an AI client, run one SIM-G search that should find a
   Family Shared page. It must succeed. In Cloud Logging, the gateway must
   show no new Notion `provider_unavailable` errors after the switch.
6. **Record** the date, the old and new version numbers, and the check's
   outcome in the operator ledger. Never record the token.

## Emergency revocation (suspected leak)

Cut the leaked token off first; restore service second.

1. **Stop the token in Notion now.** Refresh the integration's secret (step 1
   above). If you cannot rotate right away, instead remove the integration's
   access to the Brain pages from the integration's access settings. Either
   one makes the leaked token useless. SIM-G fails closed: Notion
   operations return errors until a new token is stored.
2. **Restore service** with routine steps 2 to 6.
3. **Look for damage** made with the leaked token during the exposure
   window:
   - Notion's workspace audit log and the page history of recently edited
     pages, for edits by the integration that SIM-G's audit log does not
     account for;
   - SIM-G's reconciliation findings for pages that changed outside SIM-G.
     The owner adopts or reverts each finding; never hand-edit
     `record_fingerprints` (the same rule as after a restore,
     [backup and restore](backup-and-restore.md), step 9).
4. **If the VM itself may be compromised,** follow the
   [compromised VM runbook](compromised-vm.md) instead; it contains these
   steps. In short: rotate every other secret
   bound on the VM (database connection, GitHub App key, Google client
   secret, ChatGPT client secret hash, fetch reference key) and revoke every
   ChatGPT connection (backup and restore, step 12). Rotating the fetch
   reference key invalidates outstanding fetch references and every stored
   fingerprint; see the [configuration runbook](configuration.md).

## Development

The development integration and its `family-brain-notion-token` secret in
the development project rotate the same way, with development names. A
development token must never be stored in the production project, and the
reverse.
