locals {
  # Empty containers only. Their values are added out of band as secret
  # versions and never pass through Terraform or its state. The gateway's
  # configuration document is a file on the data disk holding only
  # references (vm-host runbook), so it is not a secret here.
  secrets = {
    "database-url"   = { purpose = "database_connection", provider = "postgresql" }
    "notion-token"   = { purpose = "provider_credential", provider = "notion" }
    "github-app-key" = { purpose = "provider_credential", provider = "github" }
    # The ChatGPT connector (14b design, 5.2): the SHA-256 of the static
    # client's secret, and the existing Google web client's secret for the
    # sign-in code exchange.
    "chatgpt-client-secret-hash" = { purpose = "oauth_client_credential", provider = "chatgpt" }
    "google-oauth-client-secret" = { purpose = "oauth_client_credential", provider = "google" }
    # Seals fetch_record references and keys stored record fingerprints
    # (security review SR-3, SR-5, SR-19). Page-tree writes stay refused
    # until it is configured.
    "fetch-reference-key" = { purpose = "signing_key", provider = "gateway" }
  }
}

resource "google_secret_manager_secret" "gateway" {
  for_each = local.secrets

  project   = local.project
  secret_id = "family-brain-${each.key}"
  labels = merge(local.labels, {
    purpose  = each.value.purpose
    provider = each.value.provider
  })

  replication {
    user_managed {
      replicas {
        location = var.region
      }
    }
  }

  depends_on = [google_project_service.required]
}

# Per-secret access: one binding never widens to another secret.
resource "google_secret_manager_secret_iam_member" "runtime" {
  for_each = google_secret_manager_secret.gateway

  project   = local.project
  secret_id = each.value.secret_id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.runtime.email}"
}
