#!/usr/bin/env bash
# Points a development VM's own DNS name at its ephemeral IPv4 (owner
# decision 2026-12-12), run once per boot by sim-g-dns-register.service,
# before the ingress certificate. The zone comes only from the instance
# metadata attribute sim-g-dns-zone, which Terraform sets on development
# only: on production the attribute is absent and this script does nothing,
# because production's static address lives in the registrar's DNS.
#
# The zone holds only the development name (the registrar delegates that one
# name to it), so the record is the zone's own apex A record. The runtime
# may manage that zone and no other. The metadata-server token reaches curl
# on stdin only. Prints one JSON line; never prints the token.
set -euo pipefail

zone_url=http://metadata.google.internal/computeMetadata/v1/instance/attributes/sim-g-dns-zone
address_url=http://metadata.google.internal/computeMetadata/v1/instance/network-interfaces/0/access-configs/0/external-ip
project_url=http://metadata.google.internal/computeMetadata/v1/project/project-id
token_url=http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token
api=https://dns.googleapis.com/dns/v1
ttl=60

fail() { # reason [http]
  if [[ -n "${2:-}" ]]; then
    printf '{"severity":"ERROR","msg":"dns_register_failed","reason":"%s","http":%s}\n' "$1" "$((10#$2))"
  else
    printf '{"severity":"ERROR","msg":"dns_register_failed","reason":"%s"}\n' "$1"
  fi
  exit 1
}
meta() { curl -sf --max-time 3 -H 'Metadata-Flavor: Google' "$1"; }

zone="$(meta "${zone_url}" || true)"
if [[ -z "${zone}" ]]; then
  exit 0 # no zone: production, or the attribute removed on purpose
fi
[[ "${zone}" =~ ^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || fail dns_zone_invalid

address="$(meta "${address_url}" || true)"
octet='(25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])'
[[ "${address}" =~ ^${octet}\.${octet}\.${octet}\.${octet}$ ]] || fail dns_address_invalid

project="$(meta "${project_url}" || true)"
[[ "${project}" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || fail dns_project_unavailable

token="$(meta "${token_url}" | sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p' || true)"
[[ -n "${token}" ]] || fail dns_token_unavailable

body="$(mktemp)"
trap 'rm -f "${body}"' EXIT

call() { # method url [json]; prints the HTTP status, the response goes to ${body}
  local data=()
  [[ -z "${3:-}" ]] || data=(-H 'Content-Type: application/json' --data "$3")
  printf 'header = "Authorization: Bearer %s"\n' "${token}" |
    curl -s --max-time 10 --config - -X "$1" "${data[@]}" -o "${body}" -w '%{http_code}' "$2" ||
    printf 000
}

zone_path="${api}/projects/${project}/managedZones/${zone}"
status="$(call GET "${zone_path}")"
[[ "${status}" == 200 ]] || fail dns_zone_unreadable "${status}"
name="$(sed -n 's/.*"dnsName" *: *"\([^"]*\)".*/\1/p' "${body}" | head -n 1)"
[[ "${name}" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+$ ]] || fail dns_zone_unreadable "${status}"

record="{\"name\":\"${name}\",\"type\":\"A\",\"ttl\":${ttl},\"rrdatas\":[\"${address}\"]}"
status="$(call GET "${zone_path}/rrsets/${name}/A")"
case "${status}" in
  200)
    current="$(tr -d ' \n' <"${body}" | sed -n 's/.*"rrdatas":\[\([^]]*\)\].*/\1/p')"
    if [[ "${current}" == "\"${address}\"" ]]; then
      printf '{"severity":"INFO","msg":"dns_record_current","ttl":%s}\n' "${ttl}"
      exit 0
    fi
    action=patched
    status="$(call PATCH "${zone_path}/rrsets/${name}/A" "${record}")"
    ;;
  404)
    action=created
    status="$(call POST "${zone_path}/rrsets" "${record}")"
    ;;
  *) fail dns_record_unreadable "${status}" ;;
esac
[[ "${status}" == 200 ]] || fail dns_write_failed "${status}"
unset token
printf '{"severity":"INFO","msg":"dns_record_updated","action":"%s","ttl":%s}\n' "${action}" "${ttl}"
