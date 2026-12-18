# Development runs on demand (owner decision 2026-12-13): it powers itself
# off after 30 idle minutes (sim-g-session-limit.sh, from the metadata in
# compute.tf) and starts again when a merge deploys or someone wakes it.
# Starting needs one narrow permission on that one VM: a custom role that can
# read the VM's status and start it, and nothing else (it cannot stop,
# change, reset, log in to or act as anything on it). Production never has
# the role or the grant, so no deploy identity can start or stop it.

resource "google_project_iam_custom_role" "development_starter" {
  count = local.production ? 0 : 1

  project     = local.project
  role_id     = "simGDevelopmentStarter"
  title       = "SIM-G development starter"
  description = "Read the development VM's status and start it; nothing else."
  stage       = "GA"
  permissions = ["compute.instances.get", "compute.instances.start"]
}

# The deploy workflow starts development after it points it at a new build,
# and when started by hand to wake it (.github/workflows/deploy.yml.example).
resource "google_compute_instance_iam_member" "deployer_starts_development" {
  count = local.production ? 0 : 1

  project       = local.project
  zone          = var.zone
  instance_name = google_compute_instance.gateway.name
  role          = "projects/${local.project}/roles/${google_project_iam_custom_role.development_starter[0].role_id}"
  member        = "serviceAccount:${google_service_account.deployer.email}"

  # A COS image replacement deletes the instance and its IAM policy; the
  # name stays the same, so the grant must be recreated with it.
  lifecycle {
    replace_triggered_by = [google_compute_instance.gateway.id]
  }
}
