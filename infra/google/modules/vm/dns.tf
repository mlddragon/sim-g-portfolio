# Development's own DNS name (owner decision 2026-12-12). Development's IPv4
# is ephemeral (cost model), so the registrar delegates only the development
# name to this zone, and the VM writes the zone's apex A record at every boot
# (deploy/vm/host/bin/sim-g-dns-register.sh). Production has no zone: its
# static address stays in the registrar's DNS, untouched.
resource "google_dns_managed_zone" "development" {
  count = local.production ? 0 : 1

  project     = local.project
  name        = "${local.name}-dev"
  dns_name    = "${var.domain}."
  description = "Only the development gateway's own name; the VM keeps its A record current."
  visibility  = "public"
  labels      = local.labels

  # The registrar's delegation requires DNSSEC off for the delegated name.
  dnssec_config {
    state = "off"
  }

  # Development can be torn down completely; the VM's own record goes with it.
  force_destroy = true

  depends_on = [google_project_service.required]
}

# The runtime manages that one zone and no other: a zone-level member, never a
# project-level DNS role. Cloud DNS offers no narrower predefined zone role.
resource "google_dns_managed_zone_iam_member" "runtime_registers_address" {
  count = local.production ? 0 : 1

  project      = local.project
  managed_zone = google_dns_managed_zone.development[0].name
  role         = "roles/dns.admin"
  member       = "serviceAccount:${google_service_account.runtime.email}"
}

# Only Let's Encrypt may issue for the development name. The registrar used
# to hold this CAA beside the old A record; once the name was delegated here
# (2026-12-12) resolvers stop reading the registrar's copy, so it lives in
# the zone that now answers for the name. The VM's boot script manages only
# the apex A record and leaves this one alone.
resource "google_dns_record_set" "development_caa" {
  count = local.production ? 0 : 1

  project      = local.project
  managed_zone = google_dns_managed_zone.development[0].name
  name         = google_dns_managed_zone.development[0].dns_name
  type         = "CAA"
  ttl          = 300
  rrdatas      = ["0 issue \"letsencrypt.org\""]
}
