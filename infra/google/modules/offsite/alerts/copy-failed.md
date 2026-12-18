# What it means

The daily copy of production's encrypted backups to the separate offsite
project failed for at least one file. Production and its own backups are not
affected; only the second, offsite copy may be missing a day. The copy runs
again tomorrow and looks back three days, so one failure usually heals
itself. Nothing in this email is family content.

# What to do

1. Open the incident from this email and follow its link to the log entry.
   Its error type says why, for example a permission or a missing bucket.
2. If it says permission denied on the source, production's grant to the
   offsite transfer agent is missing: re-apply the production root with
   `offsite_transfer_agent_email` set.
3. If it fails again tomorrow, follow
   `docs/engineering/2026-12-04-offsite-backup-copy.md` (Operating it).
