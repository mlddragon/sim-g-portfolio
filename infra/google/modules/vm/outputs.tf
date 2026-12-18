output "project_number" {
  description = "For the configuration document's secrets.projectNumber."
  value       = data.google_project.this.number
}

output "dns_name_servers" {
  description = "Development only: the name servers the registrar delegates the development name to (2026-12-12). Empty in production."
  value       = local.production ? [] : google_dns_managed_zone.development[0].name_servers
}

output "ingress_address" {
  description = "The public IPv4: static in production (the DNS A record), ephemeral in development."
  value       = local.production ? google_compute_address.ingress[0].address : google_compute_instance.gateway.network_interface[0].access_config[0].nat_ip
}

output "runtime_service_account" {
  value = google_service_account.runtime.email
}

output "backup_bucket" {
  value = google_storage_bucket.backups.name
}

output "recent_backup_bucket" {
  value = google_storage_bucket.recent_backups.name
}

output "deploy_bucket" {
  value = google_storage_bucket.deploy.name
}

output "audit_log_bucket" {
  value = google_logging_project_bucket_config.audit.id
}

output "artifact_repository" {
  description = "Where the deploy workflow pushes images: <region>-docker.pkg.dev/<project>/sim-g."
  value       = "${google_artifact_registry_repository.images.location}-docker.pkg.dev/${local.project}/${google_artifact_registry_repository.images.repository_id}"
}

output "deployer_service_account" {
  description = "For the GitHub environment variable GCP_DEPLOYER_SERVICE_ACCOUNT."
  value       = google_service_account.deployer.email
}

output "development_instance" {
  description = "Development only: for the development GitHub environment variable SIM_G_DEVELOPMENT_INSTANCE, the VM Deploy starts (2026-12-13). Null in production."
  value       = local.production ? null : "projects/${local.project}/zones/${var.zone}/instances/${google_compute_instance.gateway.name}"
}

output "front_door_url" {
  description = "Development only: the front door's address, for the QA connector and development's connector issuer. Null without a front door."
  value       = local.front_door ? google_cloud_run_v2_service.front_door[0].uri : null
}

output "workload_identity_provider" {
  description = "For the GitHub environment variable GCP_WORKLOAD_IDENTITY_PROVIDER."
  value       = google_iam_workload_identity_pool_provider.github.name
}

output "drive_service_account" {
  description = "Share only the registered Drive roots with this identity (providers.drive.machineIdentity.id)."
  value       = google_service_account.drive.email
}

output "secret_ids" {
  description = "Empty secret containers; their values are added out of band."
  value       = sort([for secret in google_secret_manager_secret.gateway : secret.secret_id])
}

output "safety_review_log_bucket" {
  description = "The locked bucket for safety_review.* events (SR-10)."
  value       = google_logging_project_bucket_config.safety_review.id
}

output "safety_review_alert_policy" {
  description = "The start alert's name, for the readiness check (SR-9)."
  value       = google_monitoring_alert_policy.safety_review_started.name
}

output "offsite_reader_roles" {
  description = "Roles the offsite transfer agent holds on the daily bucket (empty unless configured)."
  value       = sort([for grant in google_storage_bucket_iam_member.offsite_reads_daily : grant.role])
}
