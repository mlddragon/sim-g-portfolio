# What it means

Someone created, changed or deleted a Cloud Logging **sink, exclusion or log
bucket** in the SIM-G project. Those decide where the gateway's audit lines,
including parental safety review events, are kept. The email's **method**
label names the change; the incident links to the Admin Activity entry,
which says who made it.

This email goes to both parents and the owner (security review SR-10).

# What to do

- If it was a planned, reviewed Terraform change: nothing.
- Otherwise, open the Admin Activity entry, find who made the change and
  why, and put the configuration back with `terraform apply` from `main`.
  The safety review bucket is locked in production, so its retention cannot
  be shortened and its entries cannot be deleted early.

See `docs/runbooks/safety-review.md`.
