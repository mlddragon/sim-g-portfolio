output "offsite" {
  description = "Names to record (no credentials)."
  value = {
    offsite_bucket         = module.offsite.offsite_bucket
    offsite_transfer_agent = module.offsite.offsite_transfer_agent
  }
}
