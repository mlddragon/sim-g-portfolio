# Plans the e2-micro VM module against a mocked Google provider: no
# credentials, project or API call is involved, and nothing can be applied.

mock_provider "google" {}

override_data {
  target = data.google_project.this
  values = {
    project_id = "synthetic-gateway-dev"
    number     = "123456789012"
    labels     = { family_brain_environment = "development" }
  }
}

variables {
  project_id           = "synthetic-gateway-dev"
  region               = "us-central1"
  zone                 = "us-central1-a"
  environment          = "development"
  boot_image           = "projects/cos-cloud/global/images/cos-stable-121-18867-90-38"
  audit_retention_days = 90
  domain               = "gateway-dev.sim-g.test"
  operator_email       = "operator@example.invalid"
  alert_email          = "alerts@example.invalid"
  # Each parent's own mailbox (security review SR-9 item 5); fictional.
  safety_review_alert_emails   = ["parent-one@example.invalid", "parent-two@example.invalid"]
  safety_review_retention_days = 3650
  github_repository            = "synthetic-owner/synthetic-gateway"
  github_repository_id         = "123456789"
  state_bucket                 = "synthetic-gateway-dev-tfstate"
}

run "plans_a_free_tier_shaped_shielded_vm" {
  command = plan

  assert {
    condition     = google_compute_instance.gateway.machine_type == "e2-micro"
    error_message = "The approved target is one e2-micro."
  }
  assert {
    condition     = google_compute_instance.gateway.scheduling[0].preemptible == false && google_compute_instance.gateway.scheduling[0].provisioning_model == "STANDARD"
    error_message = "The free tier needs a non-Spot VM."
  }
  assert {
    condition     = google_compute_instance.gateway.boot_disk[0].initialize_params[0].type == "pd-standard" && google_compute_instance.gateway.boot_disk[0].initialize_params[0].size == 10
    error_message = "The boot disk is a 10 GB standard PD (balanced is not free)."
  }
  assert {
    condition     = google_compute_disk.data.type == "pd-standard" && google_compute_disk.data.size == 10
    error_message = "The data disk is a 10 GB standard PD."
  }
  assert {
    condition     = google_compute_instance.gateway.shielded_instance_config[0].enable_secure_boot && google_compute_instance.gateway.shielded_instance_config[0].enable_vtpm && google_compute_instance.gateway.shielded_instance_config[0].enable_integrity_monitoring
    error_message = "Shielded VM is fully on."
  }
  assert {
    condition = alltrue([
      google_compute_instance.gateway.metadata["enable-oslogin"] == "TRUE",
      google_compute_instance.gateway.metadata["block-project-ssh-keys"] == "TRUE",
      google_compute_instance.gateway.metadata["serial-port-enable"] == "FALSE",
      google_compute_instance.gateway.metadata["google-logging-enabled"] == "true",
    ])
    error_message = "OS Login, no project keys, no serial port, logging agent on."
  }
  assert {
    condition     = google_compute_instance.gateway.network_interface[0].access_config[0].network_tier == "STANDARD"
    error_message = "The IPv4 is on the Standard tier."
  }
}

run "keeps_development_temporary" {
  command = plan

  assert {
    condition     = length(google_compute_address.ingress) == 0
    error_message = "Development reserves no static IPv4, which would bill while unattached."
  }
  assert {
    condition = alltrue([
      !google_compute_instance.gateway.deletion_protection,
      google_compute_disk.data.deletion_policy == "DELETE",
      google_storage_bucket.backups.deletion_policy == "DELETE",
      google_storage_bucket.recent_backups.deletion_policy == "DELETE",
      google_logging_project_bucket_config.audit.deletion_policy == "DELETE",
    ])
    error_message = "Development can be torn down completely."
  }
  assert {
    condition     = google_compute_instance.gateway.metadata["sim-g-idle-minutes"] == "30" && google_compute_instance.gateway.metadata["sim-g-idle-unused-minutes"] == "10" && google_compute_instance.gateway.metadata["sim-g-session-limit-hours"] == "12"
    error_message = "A development VM stops itself after 30 idle minutes, after 10 when unused since boot, and after 12 hours whatever the traffic (on demand, 2026-12-13 and 2026-12-15)."
  }
  assert {
    condition     = google_project_iam_custom_role.development_starter[0].permissions == toset(["compute.instances.get", "compute.instances.start"])
    error_message = "The development starter can read the VM's status and start it, and nothing else."
  }
  assert {
    condition     = google_compute_instance_iam_member.deployer_starts_development[0].instance_name == google_compute_instance.gateway.name && google_compute_instance_iam_member.deployer_starts_development[0].role == "projects/synthetic-gateway-dev/roles/simGDevelopmentStarter"
    error_message = "The deployer may start development's one VM, through the starter role only."
  }
  assert {
    condition     = length(google_cloud_run_v2_service.front_door) == 0 && length(google_service_account.front_door) == 0 && length(google_compute_instance_iam_member.front_door_starts_development) == 0
    error_message = "The front door stays off until the owner names its image."
  }
  assert {
    condition     = contains([for policy in google_artifact_registry_repository.images.cleanup_policies : policy.id if policy.action == "KEEP" && contains(try(policy.condition[0].package_name_prefixes, []), "sim-g-front-door")], "keep-front-door")
    error_message = "Development never removes a front door image, since Cloud Run serves the digest Terraform names."
  }
  assert {
    condition     = length(google_dns_managed_zone.development) == 1 && google_dns_managed_zone.development[0].dns_name == "gateway-dev.sim-g.test."
    error_message = "Development has its own zone holding only its own name (2026-12-12)."
  }
  assert {
    condition     = google_compute_instance.gateway.metadata["sim-g-dns-zone"] == google_dns_managed_zone.development[0].name
    error_message = "A development VM learns its zone from metadata, so it can register its address at boot."
  }
  assert {
    condition     = google_dns_managed_zone_iam_member.runtime_registers_address[0].role == "roles/dns.admin" && google_dns_managed_zone_iam_member.runtime_registers_address[0].managed_zone == google_dns_managed_zone.development[0].name
    error_message = "The runtime manages development's zone and no other."
  }
  assert {
    condition     = google_dns_record_set.development_caa[0].type == "CAA" && google_dns_record_set.development_caa[0].rrdatas == tolist(["0 issue \"letsencrypt.org\""]) && google_dns_record_set.development_caa[0].managed_zone == google_dns_managed_zone.development[0].name
    error_message = "Only Let's Encrypt may issue for the development name; the CAA lives in the delegated zone."
  }
}

run "protects_production" {
  command = plan

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-prod"
      number     = "210987654321"
      labels     = { family_brain_environment = "production" }
    }
  }

  variables {
    project_id  = "synthetic-gateway-prod"
    environment = "production"
  }

  assert {
    condition     = length(google_compute_address.ingress) == 1 && google_compute_address.ingress[0].network_tier == "STANDARD" && google_compute_address.ingress[0].deletion_policy == "PREVENT"
    error_message = "Production has one protected static Standard-tier IPv4."
  }
  assert {
    condition = alltrue([
      google_compute_instance.gateway.deletion_protection,
      google_compute_disk.data.deletion_policy == "PREVENT",
      google_storage_bucket.backups.deletion_policy == "PREVENT",
      google_storage_bucket.recent_backups.deletion_policy == "PREVENT",
      google_storage_bucket.deploy.deletion_policy == "PREVENT",
      google_logging_project_bucket_config.audit.deletion_policy == "PREVENT",
      google_logging_project_bucket_config.safety_review.deletion_policy == "PREVENT",
    ])
    error_message = "Terraform cannot destroy production's VM, data, backups, deploy history or audit trail."
  }
  assert {
    condition     = google_logging_project_bucket_config.safety_review.locked == true
    error_message = "Production locks the safety review log bucket's retention (SR-10)."
  }
  assert {
    condition     = !contains(keys(google_compute_instance.gateway.metadata), "sim-g-session-limit-hours") && !contains(keys(google_compute_instance.gateway.metadata), "sim-g-idle-minutes") && !contains(keys(google_compute_instance.gateway.metadata), "sim-g-idle-unused-minutes")
    error_message = "Production never stops itself."
  }
  assert {
    condition     = length(google_project_iam_custom_role.development_starter) == 0 && length(google_compute_instance_iam_member.deployer_starts_development) == 0
    error_message = "No deploy identity can start production's VM."
  }
  assert {
    condition     = length(google_cloud_run_v2_service.front_door) == 0 && length(google_compute_instance_iam_member.front_door_starts_development) == 0
    error_message = "Production has no front door."
  }
  assert {
    condition     = google_monitoring_alert_policy.health.enabled && google_monitoring_alert_policy.recent_backup_missing.enabled
    error_message = "Production's health and recent-backup alerts are always on."
  }
  assert {
    condition     = length(google_dns_managed_zone.development) == 0 && length(google_dns_managed_zone_iam_member.runtime_registers_address) == 0 && length(google_dns_record_set.development_caa) == 0
    error_message = "Production has no zone of its own: its static address is in the registrar's DNS."
  }
  assert {
    condition     = !contains(keys(google_compute_instance.gateway.metadata), "sim-g-dns-zone")
    error_message = "Production never registers its own address."
  }
}

run "opens_only_https_and_iap_ssh" {
  command = plan

  assert {
    condition     = length(google_compute_firewall.https.allow) == 1 && alltrue([for rule in google_compute_firewall.https.allow : rule.ports == tolist(["443"])])
    error_message = "The HTTPS rule opens 443 only."
  }
  assert {
    condition     = google_compute_firewall.iap_ssh.source_ranges == toset(["35.235.240.0/20"]) && alltrue([for rule in google_compute_firewall.iap_ssh.allow : rule.ports == tolist(["22"])])
    error_message = "SSH only from IAP."
  }
  assert {
    condition     = google_compute_network.gateway.auto_create_subnetworks == false
    error_message = "A custom VPC with no default subnets or rules."
  }
}

run "opens_port_80_for_redirects_and_validation" {
  command = plan

  # Owner decision 2026-10-27: port 80 serves only HTTPS redirects and the
  # ACME HTTP-01 challenge (nginx), so it is always open, and only to the
  # edge tag.
  assert {
    condition     = length(google_compute_firewall.http.allow) == 1 && alltrue([for rule in google_compute_firewall.http.allow : rule.ports == tolist(["80"])]) && google_compute_firewall.http.target_tags == toset(["sim-g-edge"])
    error_message = "Port 80 is open to the edge tag only."
  }
}

run "keeps_buckets_private_and_bounded" {
  command = plan

  assert {
    condition = alltrue([
      for bucket in [google_storage_bucket.backups, google_storage_bucket.recent_backups, google_storage_bucket.deploy] :
      bucket.uniform_bucket_level_access && bucket.public_access_prevention == "enforced"
    ])
    error_message = "Every bucket is private with uniform access."
  }
  assert {
    condition     = google_storage_bucket.backups.retention_policy[0].retention_period == "3024000" && google_storage_bucket.backups.soft_delete_policy[0].retention_duration_seconds == 7 * 86400
    error_message = "Backups are retained 35 days with the minimum soft delete."
  }
  assert {
    condition = alltrue([
      google_storage_bucket.backups.name == "synthetic-gateway-dev-sim-g-backups",
      [for rule in google_storage_bucket.backups.lifecycle_rule : one(rule.condition).age] == [36],
    ])
    error_message = "The daily bucket is unchanged: its name and deletion at 36 days."
  }
  assert {
    # The host wrapper derives exactly this name from the project.
    condition     = google_storage_bucket.recent_backups.name == "synthetic-gateway-dev-sim-g-recent-backups"
    error_message = "The recent bucket has the name the VM derives."
  }
  assert {
    condition = alltrue([
      google_storage_bucket.recent_backups.retention_policy[0].retention_period == "259200",
      google_storage_bucket.recent_backups.soft_delete_policy[0].retention_duration_seconds == 7 * 86400,
      length(google_storage_bucket.recent_backups.lifecycle_rule) == 1,
      [for rule in google_storage_bucket.recent_backups.lifecycle_rule : one(rule.condition).age] == [4],
      [for rule in google_storage_bucket.recent_backups.lifecycle_rule : one(rule.action).type] == ["Delete"],
    ])
    error_message = "Recent backups are retained 3 days, deleted at 4, with the minimum soft delete."
  }
  assert {
    condition = alltrue([
      google_storage_bucket.recent_backups.location == google_storage_bucket.backups.location,
      google_storage_bucket.recent_backups.location == "US-CENTRAL1",
      google_storage_bucket.recent_backups.storage_class == "STANDARD",
      google_storage_bucket.recent_backups.labels == google_storage_bucket.backups.labels,
      google_storage_bucket.recent_backups.labels == tomap({ application = "family-brain-gateway", environment = "development", managed_by = "terraform" }),
    ])
    error_message = "The recent bucket sits beside the daily one: same region, class and labels."
  }
  assert {
    # Locking is irreversible and stays an owner decision.
    condition = alltrue([
      for bucket in [google_storage_bucket.backups, google_storage_bucket.recent_backups] :
      !coalesce(bucket.retention_policy[0].is_locked, false)
    ])
    error_message = "Neither backup retention policy is locked."
  }
  assert {
    condition     = google_logging_project_bucket_config.audit.retention_days == 90
    error_message = "Audit retention is explicit."
  }
  assert {
    condition     = strcontains(google_logging_project_sink.audit.filter, "resource.type=\"gce_instance\"") && strcontains(google_logging_project_sink.audit.filter, "family_brain_audit")
    error_message = "The audit sink selects the VM's audit lines."
  }
}

run "refuses_another_environments_project" {
  command = plan

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-dev"
      number     = "123456789012"
      labels     = { family_brain_environment = "production" }
    }
  }

  expect_failures = [data.google_project.this]
}

run "refuses_another_environments_project_even_when_targeted" {
  command = plan

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-dev"
      number     = "123456789012"
      labels     = { family_brain_environment = "production" }
    }
  }

  plan_options {
    target = [google_storage_bucket.deploy]
  }

  expect_failures = [data.google_project.this]
}

run "refuses_a_zone_outside_the_region" {
  command = plan

  variables {
    zone = "us-east1-b"
  }

  expect_failures = [var.zone]
}

run "refuses_a_non_free_tier_region" {
  command = plan

  variables {
    region = "us-east4"
    zone   = "us-east4-a"
  }

  expect_failures = [var.region]
}

run "grants_only_per_resource_roles_and_one_log_writer" {
  command = plan

  assert {
    condition     = google_project_iam_member.runtime_writes_logs.role == "roles/logging.logWriter"
    error_message = "The one project-level role is the runtime's log writer."
  }
  assert {
    condition     = alltrue([for grant in google_storage_bucket_iam_member.runtime_creates_backups : grant.role == "roles/storage.objectCreator"])
    error_message = "The runtime may only create backup objects."
  }
  assert {
    condition     = length(google_secret_manager_secret.gateway) == 6 && length(google_secret_manager_secret_iam_member.runtime) == 6
    error_message = "Six empty secrets, each with its own accessor grant."
  }
  assert {
    condition     = google_secret_manager_secret.gateway["fetch-reference-key"].secret_id == "family-brain-fetch-reference-key" && google_secret_manager_secret_iam_member.runtime["fetch-reference-key"].role == "roles/secretmanager.secretAccessor"
    error_message = "The fetch reference key (security review SR-3, SR-5, SR-19) is an empty Terraform container with its own accessor grant."
  }
  assert {
    condition     = google_secret_manager_secret.gateway["chatgpt-client-secret-hash"].secret_id == "family-brain-chatgpt-client-secret-hash" && google_secret_manager_secret.gateway["google-oauth-client-secret"].secret_id == "family-brain-google-oauth-client-secret"
    error_message = "The ChatGPT connector's two secrets (14b design, 5.2) are Terraform containers like every credential."
  }
  assert {
    condition     = google_artifact_registry_repository_iam_member.runtime_pulls.role == "roles/artifactregistry.reader" && google_artifact_registry_repository_iam_member.deployer_pushes.role == "roles/artifactregistry.writer"
    error_message = "The runtime pulls and the deployer pushes, on the one repository."
  }
  assert {
    condition     = google_artifact_registry_repository.images.docker_config[0].immutable_tags == true
    error_message = "Tags are immutable; deployment is by digest."
  }
  assert {
    condition     = google_compute_instance.gateway.metadata["enable-oslogin-2fa"] == "TRUE"
    error_message = "OS Login requires two-step verification (owner decision)."
  }
  assert {
    condition     = google_compute_instance_iam_member.operator_logs_in.member == "user:operator@example.invalid" && google_iap_tunnel_instance_iam_member.operator_tunnels.member == "user:operator@example.invalid"
    error_message = "Only the named operator logs in, through IAP."
  }
}

run "federates_only_the_deploy_workflow_on_main" {
  command = plan

  assert {
    condition     = strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "assertion.repository_id == \"123456789\"") && strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "assertion.ref == \"refs/heads/main\"")
    error_message = "Only the repository's main branch."
  }
  assert {
    condition     = strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "assertion.job_workflow_ref == \"synthetic-owner/synthetic-gateway/.github/workflows/deploy.yml.example@refs/heads/main\"") && strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "assertion.environment == \"development\"")
    error_message = "Only the deploy workflow, in this environment."
  }
  assert {
    condition     = strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "(assertion.event_name == \"workflow_dispatch\" || assertion.event_name == \"workflow_run\")")
    error_message = "Development deploys by hand or after CI passes on main (owner ruling 2026-11-04)."
  }
  assert {
    condition     = toset([for policy in google_artifact_registry_repository.images.cleanup_policies : policy.id]) == toset(["keep-recent", "keep-front-door", "delete-old"])
    error_message = "Development keeps the newest images and every front door image, and removes older ones."
  }
}

run "alerts_the_owner_on_health_events_and_missing_backups" {
  command = plan

  assert {
    condition     = google_monitoring_notification_channel.owner.labels.email_address == "alerts@example.invalid"
    error_message = "Alerts go to the configured recipient."
  }
  assert {
    condition     = google_monitoring_uptime_check_config.health.http_check[0].path == "/healthz" && google_monitoring_uptime_check_config.health.http_check[0].validate_ssl == true
    error_message = "The uptime check reads /healthz over verified TLS."
  }
  assert {
    condition     = strcontains(google_logging_metric.ops_event.filter, "\"backup_stale\"") && strcontains(google_logging_metric.ops_event.filter, "\"certificate_renewal_failed\"") && strcontains(google_logging_metric.ops_event.filter, "NOT (jsonPayload.msg=\"backup_failed\" AND jsonPayload.tier=\"recent\")")
    error_message = "Operational events page; a recent-tier backup failure does not."
  }
  assert {
    condition     = strcontains(google_logging_metric.ops_event.filter, "\"log_ship_failed\"") && strcontains(google_logging_metric.ops_event.filter, "jsonPayload.MESSAGE=~")
    error_message = "A failed host log shipper pages through COS's own journal path."
  }
  assert {
    condition     = google_monitoring_alert_policy.recent_backup_missing.conditions[0].condition_absent[0].duration == "2700s"
    error_message = "The off-VM alert fires after 45 minutes without a recent backup."
  }
  assert {
    condition     = !google_monitoring_alert_policy.health.enabled && !google_monitoring_alert_policy.recent_backup_missing.enabled
    error_message = "Development sleeps when idle, so its health and recent-backup alerts exist switched off (2026-12-13)."
  }
  assert {
    condition     = length(google_billing_budget.monthly) == 0
    error_message = "No budget without the owner's billing account."
  }
}

run "adds_cost_alerts_when_the_owner_supplies_the_billing_account" {
  command = plan

  variables {
    billing_account_id = "000000-000000-000000"
  }

  assert {
    condition     = length(google_billing_budget.monthly) == 1 && google_billing_budget.monthly[0].amount[0].specified_amount[0].units == "10"
    error_message = "Alerts at 50 and 80 percent of USD 10."
  }
}

run "binds_production_federation_to_the_production_environment" {
  command = plan

  variables {
    environment = "production"
  }

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-dev"
      number     = "123456789012"
      labels     = { family_brain_environment = "production" }
    }
  }

  assert {
    condition     = strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "assertion.environment == \"production\"") && !strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "development")
    error_message = "Production federation accepts only the production GitHub environment."
  }
  assert {
    condition     = strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "(assertion.event_name == \"workflow_dispatch\")") && !strcontains(google_iam_workload_identity_pool_provider.github.attribute_condition, "workflow_run")
    error_message = "Production accepts only a manual dispatch."
  }
  assert {
    condition     = length(google_artifact_registry_repository.images.cleanup_policies) == 0
    error_message = "Production images are never removed automatically."
  }
}

# Owner decision 2026-10-30 (COS patching): patches are VM replacements from
# an exact, reviewed cos-cloud LTS image.
run "accepts_an_exact_cos_lts_image" {
  command = plan

  variables {
    boot_image = "projects/cos-cloud/global/images/cos-129-19506-578-21"
  }

  assert {
    condition     = one(google_compute_instance.gateway.boot_disk[0].initialize_params).image == "projects/cos-cloud/global/images/cos-129-19506-578-21"
    error_message = "The boot disk uses the exact LTS image."
  }
  assert {
    condition     = google_compute_instance.gateway.shielded_instance_config[0].enable_secure_boot && google_compute_instance.gateway.shielded_instance_config[0].enable_vtpm && google_compute_instance.gateway.shielded_instance_config[0].enable_integrity_monitoring
    error_message = "Secure Boot, vTPM and integrity monitoring stay on."
  }
}

run "refuses_an_image_family" {
  command = plan

  variables {
    boot_image = "projects/cos-cloud/global/images/family/cos-129-lts"
  }

  expect_failures = [var.boot_image]
}

run "refuses_a_beta_image" {
  command = plan

  variables {
    boot_image = "projects/cos-cloud/global/images/cos-beta-133-19999-44-170"
  }

  expect_failures = [var.boot_image]
}

run "refuses_an_image_from_another_project" {
  command = plan

  variables {
    boot_image = "projects/debian-cloud/global/images/cos-129-19506-578-21"
  }

  expect_failures = [var.boot_image]
}

run "refuses_an_arm64_image" {
  command = plan

  variables {
    boot_image = "projects/cos-cloud/global/images/cos-arm64-129-19506-578-21"
  }

  expect_failures = [var.boot_image]
}

run "refuses_a_dev_image" {
  command = plan

  variables {
    boot_image = "projects/cos-cloud/global/images/cos-dev-137-20100-1-0"
  }

  expect_failures = [var.boot_image]
}

run "refuses_trailing_text_after_the_build" {
  command = plan

  variables {
    boot_image = "projects/cos-cloud/global/images/cos-129-19506-578-21-x"
  }

  expect_failures = [var.boot_image]
}

# A parent's safety review (amendment 2026-11-21, 4.6; security review SR-9
# and SR-10; test T-23's configuration half).
run "routes_safety_reviews_to_their_own_bucket_and_emails_both_parents" {
  command = plan

  assert {
    condition = alltrue([
      google_logging_project_bucket_config.safety_review.bucket_id == "family-brain-safety-review",
      google_logging_project_bucket_config.safety_review.retention_days == 3650,
      google_logging_project_bucket_config.safety_review.locked == false,
    ])
    error_message = "Safety review events have their own bucket; development stays unlocked so it can be destroyed."
  }
  assert {
    condition     = strcontains(google_logging_project_sink.safety_review.filter, "jsonPayload.logType=\"family_brain_audit\"") && strcontains(google_logging_project_sink.safety_review.filter, "jsonPayload.eventType=~\"^safety_review\\\\.\"")
    error_message = "Only safety_review.* audit lines reach the dedicated bucket."
  }
  assert {
    condition     = sort([for channel in google_monitoring_notification_channel.safety_review : channel.labels.email_address]) == tolist(["parent-one@example.invalid", "parent-two@example.invalid"])
    error_message = "One email channel per parent."
  }
  assert {
    condition     = length(google_monitoring_alert_policy.safety_review_started.notification_channels) == 2
    error_message = "The start alert emails both parents."
  }
  assert {
    condition     = strcontains(google_monitoring_alert_policy.safety_review_started.conditions[0].condition_matched_log[0].filter, "jsonPayload.eventType=\"safety_review.started\"")
    error_message = "The start alert fires on safety_review.started."
  }
  assert {
    condition     = strcontains(google_monitoring_alert_policy.safety_review_logging_changed.conditions[0].condition_matched_log[0].filter, "DeleteSink") && strcontains(google_monitoring_alert_policy.safety_review_logging_changed.conditions[0].condition_matched_log[0].filter, "UpdateExclusion")
    error_message = "A change to a log sink, exclusion or bucket alerts (SR-10 item 1)."
  }
}

run "refuses_a_single_safety_review_recipient" {
  command = plan

  variables {
    safety_review_alert_emails = ["parent-one@example.invalid"]
  }

  expect_failures = [var.safety_review_alert_emails]
}

run "refuses_the_same_safety_review_recipient_twice" {
  command = plan

  variables {
    safety_review_alert_emails = ["parent-one@example.invalid", "parent-one@example.invalid"]
  }

  expect_failures = [var.safety_review_alert_emails]
}

run "refuses_a_short_safety_review_retention" {
  command = plan

  variables {
    safety_review_retention_days = 30
  }

  expect_failures = [var.safety_review_retention_days]
}

run "lets_only_the_offsite_transfer_agent_read_production_daily_backups" {
  command = plan

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-prod"
      number     = "210987654321"
      labels     = { family_brain_environment = "production" }
    }
  }

  variables {
    project_id                   = "synthetic-gateway-prod"
    environment                  = "production"
    offsite_transfer_agent_email = "project-345678901234@storage-transfer-service.iam.gserviceaccount.com"
  }

  assert {
    condition = toset([for grant in google_storage_bucket_iam_member.offsite_reads_daily : grant.role]) == toset([
      "roles/storage.objectViewer",
      "roles/storage.legacyBucketReader",
    ])
    error_message = "The offsite agent can list and read the daily bucket, nothing else."
  }
  assert {
    condition     = alltrue([for grant in google_storage_bucket_iam_member.offsite_reads_daily : grant.bucket == google_storage_bucket.backups.name && grant.member == "serviceAccount:project-345678901234@storage-transfer-service.iam.gserviceaccount.com"])
    error_message = "Only the daily bucket, never the recent or deploy buckets."
  }
}

run "grants_no_offsite_reader_by_default" {
  command = plan

  assert {
    condition     = length(google_storage_bucket_iam_member.offsite_reads_daily) == 0
    error_message = "No offsite reader unless the owner names the agent."
  }
}

run "never_lets_development_backups_leave_for_the_offsite_copy" {
  command = plan

  variables {
    offsite_transfer_agent_email = "project-345678901234@storage-transfer-service.iam.gserviceaccount.com"
  }

  expect_failures = [var.offsite_transfer_agent_email]
}

run "refuses_an_offsite_reader_that_is_not_a_transfer_agent" {
  command = plan

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-prod"
      number     = "210987654321"
      labels     = { family_brain_environment = "production" }
    }
  }

  variables {
    project_id                   = "synthetic-gateway-prod"
    environment                  = "production"
    offsite_transfer_agent_email = "someone@example.invalid"
  }

  expect_failures = [var.offsite_transfer_agent_email]
}

run "turns_on_the_development_front_door_with_its_image" {
  command = plan

  variables {
    front_door_image = "us-central1-docker.pkg.dev/synthetic-gateway-dev/sim-g/sim-g-front-door@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }

  assert {
    condition     = google_cloud_run_v2_service.front_door[0].template[0].containers[0].image == var.front_door_image
    error_message = "The front door runs the named digest."
  }
  assert {
    condition     = google_cloud_run_v2_service.front_door[0].template[0].scaling[0].min_instance_count == 0 && google_cloud_run_v2_service.front_door[0].template[0].scaling[0].max_instance_count == 1 && google_cloud_run_v2_service.front_door[0].template[0].containers[0].resources[0].cpu_idle
    error_message = "The front door bills per request: no minimum instance, one at most."
  }
  assert {
    condition     = google_cloud_run_v2_service.front_door[0].invoker_iam_disabled && google_cloud_run_v2_service.front_door[0].ingress == "INGRESS_TRAFFIC_ALL"
    error_message = "ChatGPT reaches the front door without a Google identity, as it reaches the VM."
  }
  assert {
    condition = toset([for variable in google_cloud_run_v2_service.front_door[0].template[0].containers[0].env : "${variable.name}=${variable.value}"]) == toset([
      "SIM_G_DEVELOPMENT_INSTANCE=projects/synthetic-gateway-dev/zones/us-central1-a/instances/family-brain-gateway",
      "SIM_G_UPSTREAM=https://gateway-dev.sim-g.test",
    ])
    error_message = "The front door knows only the development VM and its address: no secret."
  }
  assert {
    condition     = google_service_account.front_door[0].account_id == "sim-g-front-door"
    error_message = "The front door runs as its own identity."
  }
  assert {
    condition     = google_compute_instance_iam_member.front_door_starts_development[0].instance_name == google_compute_instance.gateway.name && google_compute_instance_iam_member.front_door_starts_development[0].role == "projects/synthetic-gateway-dev/roles/simGDevelopmentStarter"
    error_message = "The front door may start development's one VM, through the starter role only."
  }
  assert {
    condition     = google_project_service.required["run.googleapis.com"].service == "run.googleapis.com"
    error_message = "Development enables Cloud Run for the front door."
  }
}

run "refuses_a_front_door_image_from_another_project" {
  command = plan

  variables {
    front_door_image = "us-central1-docker.pkg.dev/synthetic-gateway-prod/sim-g/sim-g-front-door@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }

  expect_failures = [var.front_door_image]
}

run "refuses_a_front_door_image_by_tag" {
  command = plan

  variables {
    front_door_image = "us-central1-docker.pkg.dev/synthetic-gateway-dev/sim-g/sim-g-front-door:front-door-0123456789ab"
  }

  expect_failures = [var.front_door_image]
}

run "refuses_a_production_front_door" {
  command = plan

  override_data {
    target = data.google_project.this
    values = {
      project_id = "synthetic-gateway-prod"
      number     = "210987654321"
      labels     = { family_brain_environment = "production" }
    }
  }

  variables {
    project_id       = "synthetic-gateway-prod"
    environment      = "production"
    front_door_image = "us-central1-docker.pkg.dev/synthetic-gateway-prod/sim-g/sim-g-front-door@sha256:0000000000000000000000000000000000000000000000000000000000000000"
  }

  expect_failures = [var.front_door_image]
}
