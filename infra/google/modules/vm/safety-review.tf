# A parent's safety review of a minor's personal section (Brain adoption
# amendment 2026-11-21, 3.3 and 4.6; security review SR-9 and SR-10). Its
# safety_review.* audit lines carry the session, parent, child, scope and
# times, never the reason or a record title, so they can reach logs and the
# alert email. A log-based alert emails both parents on start, each at their
# own mailbox; the in-band notice in list_approvals covers any lost email.
locals {
  safety_review_filter = join(" ", [
    local.instance_filter,
    "AND jsonPayload.logType=\"family_brain_audit\"",
    "AND jsonPayload.eventType=~\"^safety_review\\\\.\"",
  ])
  safety_review_started_filter = join(" ", [
    local.instance_filter,
    "AND jsonPayload.logType=\"family_brain_audit\"",
    "AND jsonPayload.eventType=\"safety_review.started\"",
  ])
  # SR-10 item 1: the project owner could quietly redirect or drop these
  # lines; any change to a sink, exclusion or log bucket emails both parents.
  logging_config_methods = [
    "CreateSink", "UpdateSink", "DeleteSink",
    "CreateExclusion", "UpdateExclusion", "DeleteExclusion",
    "UpdateBucket", "DeleteBucket",
  ]
  logging_changed_filter = join(" ", [
    "logName=\"projects/${local.project}/logs/cloudaudit.googleapis.com%2Factivity\"",
    "AND protoPayload.serviceName=\"logging.googleapis.com\"",
    "AND protoPayload.methodName=~\"(${join("|", local.logging_config_methods)})$\"",
  ])
}

# Locked in production: retention can then never be shortened, and the
# bucket cannot be deleted before its entries age out. Locking cannot be
# undone; development stays unlocked so it can be destroyed.
resource "google_logging_project_bucket_config" "safety_review" {
  project        = local.project
  location       = var.region
  bucket_id      = "family-brain-safety-review"
  retention_days = var.safety_review_retention_days
  locked         = local.production
  description    = "Parental safety review events (${var.environment}): session, parent, child, scope, times and record IDs; never the reason or titles."

  deletion_policy = local.protection

  depends_on = [google_project_service.required]
}

resource "google_logging_project_sink" "safety_review" {
  project                = local.project
  name                   = "family-brain-safety-review"
  destination            = "logging.googleapis.com/${google_logging_project_bucket_config.safety_review.id}"
  filter                 = local.safety_review_filter
  unique_writer_identity = true
}

resource "google_monitoring_notification_channel" "safety_review" {
  for_each = { for index, email in var.safety_review_alert_emails : tostring(index) => email }

  project      = local.project
  display_name = "SIM-G ${var.environment} safety review, parent ${tonumber(each.key) + 1}"
  type         = "email"
  labels = {
    email_address = each.value
  }

  depends_on = [google_project_service.required]
}

resource "google_monitoring_alert_policy" "safety_review_started" {
  project               = local.project
  display_name          = "SIM-G ${var.environment}: safety review started"
  combiner              = "OR"
  notification_channels = [for channel in google_monitoring_notification_channel.safety_review : channel.id]

  documentation {
    subject   = "SIM-G ${var.environment}: a parent started a safety review"
    mime_type = "text/markdown"
    content   = file("${path.module}/alerts/safety-review-started.md")
  }

  conditions {
    display_name = "safety_review.started"

    condition_matched_log {
      filter = local.safety_review_started_filter
      label_extractors = {
        safety_review_id = "EXTRACT(jsonPayload.safetyReviewId)"
        parent           = "EXTRACT(jsonPayload.parentPrincipalId)"
        child            = "EXTRACT(jsonPayload.childPrincipalId)"
        expires_at       = "EXTRACT(jsonPayload.expiresAt)"
      }
    }
  }

  # Log-based alerts allow at most one email per 5 minutes; a second review
  # inside that window still reaches the other parent in list_approvals.
  alert_strategy {
    notification_rate_limit {
      period = "300s"
    }
    auto_close = "1800s"
  }
}

resource "google_monitoring_alert_policy" "safety_review_logging_changed" {
  project      = local.project
  display_name = "SIM-G ${var.environment}: log routing changed"
  combiner     = "OR"
  notification_channels = concat(
    [for channel in google_monitoring_notification_channel.safety_review : channel.id],
    [google_monitoring_notification_channel.owner.id],
  )

  documentation {
    subject   = "SIM-G ${var.environment}: a log sink, exclusion or bucket changed"
    mime_type = "text/markdown"
    content   = file("${path.module}/alerts/logging-changed.md")
  }

  conditions {
    display_name = "Logging configuration changed"

    condition_matched_log {
      filter = local.logging_changed_filter
      label_extractors = {
        method = "EXTRACT(protoPayload.methodName)"
      }
    }
  }

  alert_strategy {
    notification_rate_limit {
      period = "300s"
    }
    auto_close = "1800s"
  }
}
