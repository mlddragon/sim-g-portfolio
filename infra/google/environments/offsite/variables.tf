# Owner inputs; none of these has a default.
variable "project_id" {
  type = string
}

variable "region" {
  type = string
}

variable "source_region" {
  type = string
}

variable "source_bucket" {
  type = string
}

variable "retention_days" {
  type = number
}

variable "lock_retention" {
  description = "IRREVERSIBLE once applied as true (owner decision)."
  type        = bool
}

variable "alert_email" {
  type = string
}
