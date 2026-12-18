#!/usr/bin/env bash
# Run by .github/workflows/promote.yml.example after the evidence gate and
# federation, never by hand. It copies the four dev-validated images, by
# digest and byte for byte (a carbon copy, never a rebuild), from the
# development repository into this environment's repository, checks each
# digest arrived, then writes the release pointer (all four digests) and the
# gateway-only pointer the VM's watcher follows (VM design section 10). Prints the host.env lines.
#
# Inputs, from the production GitHub environment's variables, the auth step
# and the evidence gate:
#   SIM_G_SOURCE_REGISTRY <region>-docker.pkg.dev/<dev project>/sim-g
#   SIM_G_REGISTRY        <region>-docker.pkg.dev/<prod project>/sim-g
#   SIM_G_DEPLOY_BUCKET   <prod project>-sim-g-deploy
#   SIM_G_ACCESS_TOKEN    production's deployer, short-lived
#   SIM_G_IMAGES          name=sha256:… lines, from the evidence gate
#   SIM_G_WHEN            window, now or hold: when the VM may deploy it
#                         (release.window, written before the release)
#   SIM_G_GATEWAY_CONFIG  optional: production's gateway configuration, from
#                         the production environment's secret of that name.
#                         When set, it is uploaded as
#                         family-brain-gateway/config/<sha256>.json and the
#                         release names it (gateway-config=sha256:…), so the
#                         VM installs it with the images. Set the secret only
#                         once production's host layer reads that line: an
#                         older watcher refuses the release (it deploys
#                         nothing, fail closed).
set -euo pipefail

cd "$(dirname "$0")/../.."

fail() {
  echo "promote: $1" >&2
  exit 1
}

pattern='^([a-z0-9-]+-docker\.pkg\.dev)/([a-z][a-z0-9-]{4,28}[a-z0-9])/sim-g$'
registry="${SIM_G_REGISTRY:-}"
source_registry="${SIM_G_SOURCE_REGISTRY:-}"
bucket="${SIM_G_DEPLOY_BUCKET:-}"
[[ "${registry}" =~ ${pattern} ]] || fail "SIM_G_REGISTRY must be <region>-docker.pkg.dev/<project>/sim-g"
host="${BASH_REMATCH[1]}"
project="${BASH_REMATCH[2]}"
[[ "${source_registry}" =~ ${pattern} ]] || fail "SIM_G_SOURCE_REGISTRY must be <region>-docker.pkg.dev/<project>/sim-g"
source_host="${BASH_REMATCH[1]}"
source_project="${BASH_REMATCH[2]}"
[[ "${source_project}" != "${project}" ]] || fail "the source and target repositories are the same project"
[[ "${bucket}" == "${project}-sim-g-deploy" ]] || fail "SIM_G_DEPLOY_BUCKET must be ${project}-sim-g-deploy"
[[ -n "${SIM_G_ACCESS_TOKEN:-}" ]] || fail "no access token"
when="${SIM_G_WHEN:-}"
[[ "${when}" =~ ^(window|now|hold)$ ]] || fail "SIM_G_WHEN must be window, now or hold"

declare -A images=()
while IFS='=' read -r name digest; do
  [[ -z "${name}" ]] && continue
  [[ "${name}" =~ ^(family-brain-gateway|sim-g-postgres|nginx-unprivileged|certbot)$ ]] || fail "unexpected image ${name}"
  [[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "malformed digest for ${name}"
  images["${name}"]="${digest}"
done <<<"${SIM_G_IMAGES:-}"
((${#images[@]} == 4)) || fail "expected four images"

# The configuration holds only references and handles (never secret
# values), but its Notion and Drive IDs stay off the public repository. It
# must be a production configuration document; the VM's root probe checks
# the rest before the window switches to it.
config="${SIM_G_GATEWAY_CONFIG:-}"
config_line=""
if [[ -n "${config}" ]]; then
  ((${#config} <= 262144)) || fail "the gateway configuration is too large"
  jq -e 'type == "object" and .environment == "production"' >/dev/null <<<"${config}" ||
    fail "the gateway configuration is not a production configuration document"
  config_hash="sha256:$(printf '%s' "${config}" | sha256sum | cut -d' ' -f1)"
  config_line="gateway-config=${config_hash}"
fi

for login in "${host}" "${source_host}"; do
  printf '%s' "${SIM_G_ACCESS_TOKEN}" |
    docker login --username oauth2accesstoken --password-stdin "https://${login}" >/dev/null
done

commit="$(git rev-parse HEAD)"
tag="promoted-${commit:0:12}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
[[ "${tag}" =~ ^promoted-[0-9a-f]{12}-[0-9a-z]+-[0-9]+$ ]] || fail "unexpected tag"
declare -A promoted=()
for name in family-brain-gateway sim-g-postgres nginx-unprivileged certbot; do
  digest="${images[${name}]}"
  # An image production already holds (a gateway-only record keeps the
  # other three digests) is not copied again: development removes old
  # versions after two weeks, and production never does.
  if docker buildx imagetools inspect "${registry}/${name}@${digest}" >/dev/null 2>&1; then
    promoted["${name}"]="${registry}/${name}@${digest}"
    continue
  fi
  # --prefer-index=false copies the single source as is, so the digest
  # in production is exactly the one development validated.
  docker buildx imagetools create --prefer-index=false \
    --tag "${registry}/${name}:${tag}" "${source_registry}/${name}@${digest}" >/dev/null
  docker buildx imagetools inspect "${registry}/${name}@${digest}" >/dev/null ||
    fail "${name} did not arrive with its digest"
  promoted["${name}"]="${registry}/${name}@${digest}"
done

# The release (all four images) first; the gateway-only pointer after it,
# for a host layer that predates releases.
digest="${images[family-brain-gateway]}"
release="$(printf 'family-brain-gateway=%s\nsim-g-postgres=%s\nnginx-unprivileged=%s\ncertbot=%s\n%s' \
  "${digest}" "${images[sim-g-postgres]}" "${images[nginx-unprivileged]}" "${images[certbot]}" "${config_line}")"
release="${release%$'\n'}"
# The configuration the release names, before the release, under its hash.
if [[ -n "${config}" ]]; then
  status="$(printf '%s' "${config}" | curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
    --config <(printf 'header = "Authorization: Bearer %s"\n' "${SIM_G_ACCESS_TOKEN}") \
    --header 'Content-Type: application/json' --data-binary @- \
    "https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=family-brain-gateway%2Fconfig%2F${config_hash#sha256:}.json")"
  [[ "${status}" == 200 ]] || fail "the gateway configuration was not written (HTTP ${status})"
fi
# When the VM may deploy it, written first, so the watcher never sees the
# release without it. It names the release as the watcher identifies it.
release_id="release:sha256:$(printf '%s' "${release}" | sha256sum | cut -d' ' -f1)"
status="$(printf '%s %s\n' "${when}" "${release_id}" | curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --config <(printf 'header = "Authorization: Bearer %s"\n' "${SIM_G_ACCESS_TOKEN}") \
  --header 'Content-Type: text/plain' --data-binary @- \
  "https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=family-brain-gateway%2Frelease.window")"
[[ "${status}" == 200 ]] || fail "the release timing was not written (HTTP ${status})"
status="$(printf '%s\n' "${release}" | curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --config <(printf 'header = "Authorization: Bearer %s"\n' "${SIM_G_ACCESS_TOKEN}") \
  --header 'Content-Type: text/plain' --data-binary @- \
  "https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=family-brain-gateway%2Frelease")"
[[ "${status}" == 200 ]] || fail "the release pointer was not written (HTTP ${status})"
status="$(printf '%s\n' "${digest}" | curl --silent --show-error --output /dev/null --write-out '%{http_code}' \
  --config <(printf 'header = "Authorization: Bearer %s"\n' "${SIM_G_ACCESS_TOKEN}") \
  --header 'Content-Type: text/plain' --data-binary @- \
  "https://storage.googleapis.com/upload/storage/v1/b/${bucket}/o?uploadType=media&name=family-brain-gateway%2Fgateway.digest")"
[[ "${status}" == 200 ]] || fail "the deploy pointer was not written (HTTP ${status})"

printf 'Release %s, deployed: **%s**\n\n' "${release_id}" "${when}"
if [[ -n "${config}" ]]; then
  printf 'Gateway configuration: %s\n\n' "${config_hash}"
fi
printf '```\nSIM_G_GATEWAY_IMAGE=%s\nSIM_G_POSTGRES_IMAGE=%s\nSIM_G_EDGE_IMAGE=%s\nSIM_G_CERTBOT_IMAGE=%s\n```\n' \
  "${promoted[family-brain-gateway]}" "${promoted[sim-g-postgres]}" \
  "${promoted[nginx-unprivileged]}" "${promoted[certbot]}"
