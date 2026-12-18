# What it means

No 15-minute backup has completed for 45 minutes, so recent changes may not
be copied off the server. This check runs outside the server, so it also
fires when the server is stopped, rebooting or in maintenance, or cannot
send its logs. Nothing in this email is family content.

# What to do

1. If you stopped, rebooted or replaced the server on purpose, or this is
   the development environment and its server is stopped, nothing more is
   needed. The alert closes after the next backup completes.
2. Look for other SIM-G emails from the same time (`backup_stale`,
   `postgres_failed` or `log_ship_failed`). Their text says what to do.
3. Check in the Google Cloud console that the server is running.
4. If backups do not resume within the next 15 minutes, follow
   `docs/runbooks/backup-and-restore.md` (Backups: daily and recent tiers).
