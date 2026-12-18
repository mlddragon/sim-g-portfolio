# Owner inputs (VM design section 14); none of these has a default.
variable "project_id" {
  type = string
}

variable "region" {
  type = string
}

variable "zone" {
  type = string
}

variable "boot_image" {
  description = "An exact cos-cloud COS image: an LTS build (cos-<milestone>-<build>) or cos-stable."
  type        = string
}

variable "audit_retention_days" {
  type = number
}

variable "domain" {
  description = "The gateway's host name."
  type        = string
}

variable "operator_email" {
  description = "The one human operator (OS Login and IAP)."
  type        = string
}

variable "alert_email" {
  description = "The alert recipient, from approved configuration."
  type        = string
}

variable "safety_review_alert_emails" {
  description = "Both parents' own mailboxes for the safety review start alert; never committed."
  type        = list(string)
}

variable "safety_review_retention_days" {
  description = "Safety review log retention (owner decision; locked in production)."
  type        = number
}

variable "github_repository" {
  type = string
}

variable "github_repository_id" {
  type = string
}


variable "billing_account_id" {
  description = "Optional, for the cost-alert budget; never committed."
  type        = string
  default     = null
}

variable "state_bucket" {
  description = "This environment's Terraform state bucket (owner-created; also the backend at init)."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$", var.state_bucket))
    error_message = "state_bucket must be a Cloud Storage bucket name."
  }
}

variable "offsite_transfer_agent_email" {
  description = "Optional: the offsite root's offsite_transfer_agent output, applied after the offsite root (docs/engineering/2026-12-04-offsite-backup-copy.md). Null grants nothing."
  type        = string
  default     = null
}
