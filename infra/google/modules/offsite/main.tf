# The offsite copy of production's daily backups (design
# docs/engineering/2026-12-04-offsite-backup-copy.md): a separate project, a
# different region, and a bucket only the daily Storage Transfer job writes.
# The objects are the same age ciphertext; the key never comes here.
locals {
  project = data.google_project.this.project_id
  # Google's documented, deterministic agent address, so the grants are
  # known at plan time; the data source below makes sure the agent exists.
  agent = "project-${data.google_project.this.number}@storage-transfer-service.iam.gserviceaccount.com"
  labels = {
    application = "family-brain-gateway"
    environment = "offsite"
    managed_by  = "terraform"
  }
  services = toset([
    "cloudresourcemanager.googleapis.com",
    "logging.googleapis.com",
    "monitoring.googleapis.com",
    "serviceusage.googleapis.com",
    "storage.googleapis.com",
    "storagetransfer.googleapis.com",
  ])
}

resource "google_project_service" "required" {
  for_each = local.services

  project            = local.project
  service            = each.value
  disable_on_destroy = false
}

# The same label guard as the gateway roots: pointed at the production or
# development project, this root fails before any change.
data "google_project" "this" {
  project_id = var.project_id

  lifecycle {
    postcondition {
      condition     = lookup(self.labels, "family_brain_environment", "") == "offsite"
      error_message = "The project must be labelled family_brain_environment=offsite."
    }
  }
}

# Google's own per-project Storage Transfer agent; no key, no user account.
# Reading it creates the agent on first use.
data "google_storage_transfer_project_service_account" "agent" {
  project = local.project

  depends_on = [google_project_service.required]
}

resource "google_storage_bucket" "offsite" {
  project                     = local.project
  name                        = "${var.project_id}-sim-g-offsite-backups"
  location                    = upper(var.region)
  storage_class               = "STANDARD"
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  labels                      = local.labels

  retention_policy {
    # Seconds, as a string in provider 8.x.
    retention_period = tostring(var.retention_days * 86400)
    is_locked        = var.lock_retention
  }

  soft_delete_policy {
    retention_duration_seconds = 7 * 86400
  }

  lifecycle_rule {
    condition {
      age = var.retention_days + 1
    }
    action {
      type = "Delete"
    }
  }

  deletion_policy = "PREVENT"

  depends_on = [google_project_service.required]
}

# The agent lists the copy (to skip what is already there) and creates
# objects. No delete: with overwrite_when NEVER it never needs one, and the
# retention policy would refuse it anyway.
resource "google_storage_bucket_iam_member" "agent_writes_copy" {
  for_each = toset([
    "roles/storage.objectCreator",
    "roles/storage.legacyBucketReader",
  ])

  bucket = google_storage_bucket.offsite.name
  role   = each.value
  member = "serviceAccount:${local.agent}"

  depends_on = [data.google_storage_transfer_project_service_account.agent]
}

# Daily at 11:00 UTC, after the 09:15-09:30 daily backup. Each run looks back
# three days, so a missed or failed run is caught up the next day; objects
# already copied are skipped.
resource "google_storage_transfer_job" "daily" {
  project     = local.project
  description = "SIM-G production daily backups to the offsite copy"

  transfer_spec {
    gcs_data_source {
      bucket_name = var.source_bucket
    }
    gcs_data_sink {
      bucket_name = google_storage_bucket.offsite.name
    }
    object_conditions {
      max_time_elapsed_since_last_modification = "259200s"
    }
    transfer_options {
      overwrite_when                            = "NEVER"
      delete_objects_unique_in_sink             = false
      delete_objects_from_source_after_transfer = false
      metadata_options {
        # A copy's own timeCreated is when it was copied. The restore
        # chooses by the backup's creation time, so keep it as customTime.
        time_created = "TIME_CREATED_PRESERVE_AS_CUSTOM_TIME"
      }
    }
  }

  schedule {
    schedule_start_date {
      year  = 2026
      month = 12
      day   = 1
    }
    start_time_of_day {
      hours   = 11
      minutes = 0
      seconds = 0
      nanos   = 0
    }
    repeat_interval = "86400s"
  }

  logging_config {
    log_actions       = ["FIND", "COPY"]
    log_action_states = ["FAILED"]
  }

  depends_on = [google_storage_bucket_iam_member.agent_writes_copy]
}

resource "google_monitoring_notification_channel" "owner" {
  project      = local.project
  display_name = "SIM-G offsite alerts"
  type         = "email"
  labels = {
    email_address = var.alert_email
  }

  depends_on = [google_project_service.required]
}

# Any failed listing or copy pages, at most once an hour. A job that stops
# running logs nothing; the quarterly restore drill checks the newest copy
# (docs/runbooks/production-restore-drill.md).
resource "google_monitoring_alert_policy" "copy_failed" {
  project               = local.project
  display_name          = "SIM-G offsite: backup copy failed"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.owner.id]

  documentation {
    subject   = "SIM-G offsite: backup copy failed, see what to do"
    mime_type = "text/markdown"
    content   = file("${path.module}/alerts/copy-failed.md")
  }

  conditions {
    display_name = "A Storage Transfer find or copy failed"

    condition_matched_log {
      filter = "resource.type=\"storage_transfer_job\" AND jsonPayload.status.statusCode!=\"OK\""
    }
  }

  alert_strategy {
    notification_rate_limit {
      period = "3600s"
    }
    auto_close = "86400s"
  }
}
