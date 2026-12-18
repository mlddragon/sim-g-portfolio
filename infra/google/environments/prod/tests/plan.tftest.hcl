# Plans the production root against a mocked Google provider: no credentials,
# project, state bucket or API call is involved.

mock_provider "google" {}

override_data {
  target = module.gateway.data.google_project.this
  values = {
    project_id = "synthetic-gateway-prod"
    number     = "123456789012"
    labels     = { family_brain_environment = "production" }
  }
}

variables {
  project_id           = "synthetic-gateway-prod"
  region               = "us-central1"
  zone                 = "us-central1-a"
  boot_image           = "projects/cos-cloud/global/images/cos-stable-121-18867-90-38"
  audit_retention_days = 90
  domain               = "gateway.sim-g.test"
  operator_email       = "operator@example.invalid"
  alert_email          = "alerts@example.invalid"
  # Each parent's own mailbox (security review SR-9 item 5); fictional.
  safety_review_alert_emails   = ["parent-one@example.invalid", "parent-two@example.invalid"]
  safety_review_retention_days = 3650
  github_repository            = "synthetic-owner/synthetic-gateway"
  github_repository_id         = "123456789"
  state_bucket                 = "synthetic-gateway-prod-tfstate"
}

# The fixed environment is checked through the label guard: a root wired to
# the wrong environment fails this plan.
run "plans_prod" {
  command = plan
}

run "passes_the_offsite_agent_through" {
  command = plan

  variables {
    offsite_transfer_agent_email = "project-345678901234@storage-transfer-service.iam.gserviceaccount.com"
  }

  assert {
    condition     = length(module.gateway.offsite_reader_roles) == 2
    error_message = "The production root grants the offsite agent read on the daily bucket."
  }
}
