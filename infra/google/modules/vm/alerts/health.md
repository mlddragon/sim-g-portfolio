# What it means

SIM-G's health check has failed from more than one Google location for 10
minutes. Family members probably cannot use SIM-G from ChatGPT right now.
Nothing in this email is family content.

# What to do

1. If you stopped or are replacing the server on purpose, or this is the
   development environment and its server is stopped, nothing more is
   needed. The alert closes when the check passes again.
2. Look for other SIM-G emails from the same time (an operational event
   such as `postgres_failed`, `startup_failed`, `edge_failed` or
   `certificate_renewal_failed`). Their text says what to do.
3. Check in the Google Cloud console that the server is running. The server
   restarts failed services every 5 minutes, so a short outage may clear
   itself.
4. If it does not recover, follow `docs/runbooks/vm-host.md` (Checks) and
   `docs/runbooks/ingress.md`.
