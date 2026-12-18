# The offsite copy of production's daily backups, in its own project and
# state (docs/engineering/2026-12-04-offsite-backup-copy.md).
module "offsite" {
  source = "../../modules/offsite"

  project_id     = var.project_id
  region         = var.region
  source_region  = var.source_region
  source_bucket  = var.source_bucket
  retention_days = var.retention_days
  lock_retention = var.lock_retention
  alert_email    = var.alert_email
}
