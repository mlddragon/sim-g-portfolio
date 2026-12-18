# Plans the offsite backup copy against a mocked Google provider: no
# credentials, project or API call is involved, and nothing can be applied.

mock_provider "google" {}

override_data {
  target = data.google_project.this
  values = {
    project_id = "synthetic-gateway-offsite"
    number     = "345678901234"
    labels     = { family_brain_environment = "offsite" }
  }
}

override_data {
  target = data.google_storage_transfer_project_service_account.agent
  values = {
    email  = "project-345678901234@storage-transfer-service.iam.gserviceaccount.com"
    member = "serviceAccount:project-345678901234@storage-transfer-service.iam.gserviceaccount.com"
  }
}

variables {
  project_id     = "synthetic-gateway-offsite"
  region         = "us-east1"
  source_region  = "us-central1"
  source_bucket  = "synthetic-gateway-prod-sim-g-backups"
  retention_days = 90
  lock_retention = false
  alert_email    = "alerts@example.invalid"
}

run "copies_daily_backups_to_another_region_and_project" {
  command = plan

  assert {
    condition     = google_storage_bucket.offsite.name == "synthetic-gateway-offsite-sim-g-offsite-backups" && google_storage_bucket.offsite.location == "US-EAST1"
    error_message = "The copy lives in its own project's bucket, in the chosen region."
  }
  assert {
    condition = alltrue([
      google_storage_bucket.offsite.uniform_bucket_level_access,
      google_storage_bucket.offsite.public_access_prevention == "enforced",
      google_storage_bucket.offsite.deletion_policy == "PREVENT",
    ])
    error_message = "The copy is private and Terraform can never destroy it."
  }
  assert {
    condition     = google_storage_bucket.offsite.retention_policy[0].retention_period == "7776000" && !google_storage_bucket.offsite.retention_policy[0].is_locked
    error_message = "Objects cannot be deleted or replaced for retention_days; the lock is the owner's choice."
  }
  assert {
    condition     = one([for rule in google_storage_bucket.offsite.lifecycle_rule : one(rule.condition).age if one(rule.action).type == "Delete"]) == 91
    error_message = "Objects are removed the day after their retention ends."
  }
  assert {
    condition     = google_storage_transfer_job.daily.transfer_spec[0].gcs_data_source[0].bucket_name == "synthetic-gateway-prod-sim-g-backups" && google_storage_transfer_job.daily.transfer_spec[0].gcs_data_sink[0].bucket_name == google_storage_bucket.offsite.name
    error_message = "The job copies the production daily bucket into the offsite bucket."
  }
  assert {
    condition = alltrue([
      google_storage_transfer_job.daily.transfer_spec[0].transfer_options[0].overwrite_when == "NEVER",
      !google_storage_transfer_job.daily.transfer_spec[0].transfer_options[0].delete_objects_unique_in_sink,
      !google_storage_transfer_job.daily.transfer_spec[0].transfer_options[0].delete_objects_from_source_after_transfer,
    ])
    error_message = "The job only ever adds objects: it never overwrites, and never deletes on either side."
  }
  assert {
    condition     = google_storage_transfer_job.daily.transfer_spec[0].transfer_options[0].metadata_options[0].time_created == "TIME_CREATED_PRESERVE_AS_CUSTOM_TIME"
    error_message = "A copy keeps the source creation time (as customTime), which the restore chooses by."
  }
  assert {
    condition     = google_storage_transfer_job.daily.schedule[0].repeat_interval == "86400s" && google_storage_transfer_job.daily.schedule[0].start_time_of_day[0].hours == 11
    error_message = "Daily, after the 09:15-09:30 UTC daily backup."
  }
  assert {
    condition     = google_storage_transfer_job.daily.transfer_spec[0].object_conditions[0].max_time_elapsed_since_last_modification == "259200s"
    error_message = "Each run looks back three days, so a missed run is caught up."
  }
}

run "grants_the_transfer_agent_create_only_on_the_copy" {
  command = plan

  assert {
    condition = toset([for grant in google_storage_bucket_iam_member.agent_writes_copy : grant.role]) == toset([
      "roles/storage.objectCreator",
      "roles/storage.legacyBucketReader",
    ])
    error_message = "The agent can list the copy and create objects in it; it cannot delete or overwrite."
  }
  assert {
    condition     = alltrue([for grant in google_storage_bucket_iam_member.agent_writes_copy : grant.member == "serviceAccount:project-345678901234@storage-transfer-service.iam.gserviceaccount.com"])
    error_message = "Only this project's transfer agent."
  }
}

run "emails_the_owner_when_a_copy_fails" {
  command = plan

  assert {
    condition     = strcontains(google_monitoring_alert_policy.copy_failed.conditions[0].condition_matched_log[0].filter, "resource.type=\"storage_transfer_job\"") && strcontains(google_monitoring_alert_policy.copy_failed.conditions[0].condition_matched_log[0].filter, "jsonPayload.status.statusCode!=\"OK\"")
    error_message = "Any failed find or copy pages."
  }
  assert {
    condition     = toset(google_storage_transfer_job.daily.logging_config[0].log_action_states) == toset(["FAILED"]) && toset(google_storage_transfer_job.daily.logging_config[0].log_actions) == toset(["FIND", "COPY"])
    error_message = "The job logs its failures, which the alert reads."
  }
}

run "locks_retention_only_when_the_owner_says_so" {
  command = plan

  variables {
    lock_retention = true
  }

  assert {
    condition     = google_storage_bucket.offsite.retention_policy[0].is_locked
    error_message = "lock_retention locks the retention policy (irreversible)."
  }
}

run "refuses_the_source_region" {
  command = plan

  variables {
    region = "us-central1"
  }

  expect_failures = [var.region]
}

run "refuses_a_retention_shorter_than_the_daily_bucket" {
  command = plan

  variables {
    retention_days = 30
  }

  expect_failures = [var.retention_days]
}

run "refuses_another_environments_project" {
  command = plan

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-offsite"
      number     = "345678901234"
      labels     = { family_brain_environment = "production" }
    }
  }

  expect_failures = [data.google_project.this]
}
