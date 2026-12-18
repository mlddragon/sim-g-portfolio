output "offsite_bucket" {
  description = "The offsite copy's bucket."
  value       = google_storage_bucket.offsite.name
}

output "offsite_transfer_agent" {
  description = "Give this to the production root as offsite_transfer_agent_email."
  value       = local.agent
}
