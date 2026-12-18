# The development front door (owner decision 2026-12-13): ChatGPT's QA
# connector points at this small Cloud Run service instead of the VM. While
# development runs it passes every request through; while development
# sleeps, a sign-in renewal, an MCP call carrying a token or a sign-in page
# starts it and is told to retry in about three minutes (src/front-door).
# It never answers for development, so it holds no secret and no data.
#
# Development only, and only once the owner names an image built by the
# deploy (front_door_image). Its identity can do one thing: read the
# development VM's status and start it (the starter role in on-demand.tf).
# Cloud Run's request-based tier keeps it within the free allowance: no
# minimum instance, one instance at most.

locals {
  front_door = !local.production && var.front_door_image != null
}

resource "google_service_account" "front_door" {
  count = local.front_door ? 1 : 0

  project      = local.project
  account_id   = "sim-g-front-door"
  display_name = "SIM-G development front door"

  depends_on = [google_project_service.required]
}

resource "google_compute_instance_iam_member" "front_door_starts_development" {
  count = local.front_door ? 1 : 0

  project       = local.project
  zone          = var.zone
  instance_name = google_compute_instance.gateway.name
  role          = "projects/${local.project}/roles/${google_project_iam_custom_role.development_starter[0].role_id}"
  member        = "serviceAccount:${google_service_account.front_door[0].email}"

  # A COS image replacement deletes the instance and its IAM policy; the
  # name stays the same, so the grant must be recreated with it.
  lifecycle {
    replace_triggered_by = [google_compute_instance.gateway.id]
  }
}

resource "google_cloud_run_v2_service" "front_door" {
  count = local.front_door ? 1 : 0

  project     = local.project
  name        = "sim-g-front-door"
  location    = var.region
  description = "Wakes on-demand development and passes the QA connector through to it."
  labels      = local.labels
  ingress     = "INGRESS_TRAFFIC_ALL"
  # ChatGPT calls it without a Google identity, like the VM's own address;
  # the gateway behind it authenticates every Brain operation.
  invoker_iam_disabled = true
  deletion_protection  = false

  template {
    service_account                  = google_service_account.front_door[0].email
    timeout                          = "300s"
    max_instance_request_concurrency = 40

    scaling {
      min_instance_count = 0
      max_instance_count = 1
    }

    containers {
      image = var.front_door_image

      ports {
        container_port = 8080
      }
      env {
        name  = "SIM_G_DEVELOPMENT_INSTANCE"
        value = "projects/${local.project}/zones/${var.zone}/instances/${google_compute_instance.gateway.name}"
      }
      env {
        name  = "SIM_G_UPSTREAM"
        value = "https://${var.domain}"
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "256Mi"
        }
        cpu_idle          = true
        startup_cpu_boost = true
      }
    }
  }

  depends_on = [
    google_project_service.required,
    google_compute_instance_iam_member.front_door_starts_development,
  ]
}
