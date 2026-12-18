# Owner inputs (docs/engineering/2026-12-04-offsite-backup-copy.md); none has
# a default.
variable "project_id" {
  description = "The separate offsite project, labelled family_brain_environment=offsite. It holds nothing else."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "project_id must be a Google Cloud project ID."
  }
}

variable "source_region" {
  description = "Production's region, where its daily backup bucket lives."
  type        = string
}

variable "region" {
  description = "The copy's region: a US region other than production's."
  type        = string

  validation {
    condition     = can(regex("^us-[a-z]+[0-9]+$", var.region)) && var.region != var.source_region
    error_message = "region must be a US region other than source_region, so one regional outage cannot take both copies."
  }
}

variable "source_bucket" {
  description = "Production's daily backup bucket (the production root's backup_bucket output)."
  type        = string

  validation {
    condition     = endswith(var.source_bucket, "-sim-g-backups") && can(regex("^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$", var.source_bucket))
    error_message = "source_bucket must be production's daily backup bucket, <project>-sim-g-backups. Never the recent or development buckets."
  }
}

variable "retention_days" {
  description = "Days each copy can be neither deleted nor replaced, by anyone. At least the daily bucket's 35."
  type        = number

  validation {
    condition     = var.retention_days >= 35 && var.retention_days <= 3650 && floor(var.retention_days) == var.retention_days
    error_message = "retention_days must be a whole number from 35 to 3650."
  }
}

variable "lock_retention" {
  description = "Lock the retention policy. IRREVERSIBLE: nobody, including the owner and Google support, can then shorten it or delete the bucket until every object has aged out. Owner decision."
  type        = bool
}

variable "alert_email" {
  description = "Recipient of the copy-failed alert, from approved configuration; never committed."
  type        = string
}
