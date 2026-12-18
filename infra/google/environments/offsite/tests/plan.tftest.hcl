# Plans the offsite root against a mocked Google provider: no credentials,
# project, state bucket or API call is involved.

mock_provider "google" {}

override_data {
  target = module.offsite.data.google_project.this
  values = {
    project_id = "synthetic-gateway-offsite"
    number     = "345678901234"
    labels     = { family_brain_environment = "offsite" }
  }
}

override_data {
  target = module.offsite.data.google_storage_transfer_project_service_account.agent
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

run "plans_offsite" {
  command = plan

  assert {
    condition     = output.offsite.offsite_transfer_agent == "project-345678901234@storage-transfer-service.iam.gserviceaccount.com"
    error_message = "The root names the agent the production root must grant."
  }
}
