#!/usr/bin/env bash
# Run by the deploy workflow (.github/workflows/deploy.yml.example) after workload
# identity federation, never by hand. It builds the gateway and the
# PostgreSQL, nginx and certbot derivatives from this exact commit for the VM
# (linux/amd64), pushes all four to this environment's Artifact Registry
# repository, then writes
# the release pointer (all four digests) and the gateway-only pointer, which
# the VM's watcher follows (VM design section 10). It prints the host.env lines for the four images,
# and writes the release file the workflow publishes as the `sim-g-release`
# artifact, so the promotion record can be written from GitHub alone
# (scripts/deploy/write-promotion-record.sh).
#
# Inputs, from the GitHub environment's variables and the auth step:
#   SIM_G_REGISTRY      <region>-docker.pkg.dev/<project>/sim-g
#   SIM_G_DEPLOY_BUCKET <project>-sim-g-deploy (the same project)
#   SIM_G_ACCESS_TOKEN  the deployer's short-lived access token
#   SIM_G_CI_RUN_ID     CI's successful run for this commit (the workflow's gate)
#   SIM_G_RELEASE_FILE  where to write the release file (outside the checkout)
set -euo pipefail

cd "$(dirname "$0")/../.."

fail() {
  echo "deploy: $1" >&2
  exit 1
}

registry="${SIM_G_REGISTRY:-}"
bucket="${SIM_G_DEPLOY_BUCKET:-}"
[[ "${registry}" =~ ^([a-z0-9-]+-docker\.pkg\.dev)/([a-z][a-z0-9-]{4,28}[a-z0-9])/sim-g$ ]] ||
  fail "SIM_G_REGISTRY must be <region>-docker.pkg.dev/<project>/sim-g"
host="${BASH_REMATCH[1]}"
project="${BASH_REMATCH[2]}"
[[ "${bucket}" == "${project}-sim-g-deploy" ]] || fail "SIM_G_DEPLOY_BUCKET must be ${project}-sim-g-deploy"
[[ -n "${SIM_G_ACCESS_TOKEN:-}" ]] || fail "no access token"
[[ "${SIM_G_CI_RUN_ID:-}" =~ ^[1-9][0-9]{0,19}$ ]] || fail "SIM_G_CI_RUN_ID must be CI's run id"
[[ "${SIM_G_RELEASE_FILE:-}" == /* ]] || fail "SIM_G_RELEASE_FILE must be an absolute path"
commit="$(git rev-parse HEAD)"

printf '%s' "${SIM_G_ACCESS_TOKEN}" |
  docker login --username oauth2accesstoken --password-stdin "https://${host}" >/dev/null

# Prints the pushed image's repository@digest.
# Tags are immutable and builds are not reproducible, so each workflow run
# (and attempt) gets its own tag; deployment itself is by digest.
tag="${commit:0:12}-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}"
[[ "${tag}" =~ ^[0-9a-f]{12}-[0-9a-z]+-[0-9]+$ ]] || fail "unexpected tag"
push() { # local-tag remote-name
  local remote="${registry}/$2:${tag}"
  docker tag "$1" "${remote}"
  docker push --quiet "${remote}" >/dev/null
  docker image inspect --format '{{range .RepoDigests}}{{println .}}{{end}}' "${remote}" |
    grep -m1 "^${registry}/$2@sha256:"
}

docker build --quiet --platform linux/amd64 --tag sim-g-deploy-gateway . >/dev/null
gateway="$(push sim-g-deploy-gateway family-brain-gateway)"
docker build --quiet --platform linux/amd64 --tag sim-g-deploy-postgres deploy/vm/postgres >/dev/null
postgres="$(push sim-g-deploy-postgres sim-g-postgres)"
# The ingress derivatives: pinned upstream bases with security updates.
docker build --quiet --platform linux/amd64 --file deploy/vm/edge/nginx.Dockerfile \
  --tag sim-g-deploy-edge deploy/vm/edge >/dev/null
edge="$(push sim-g-deploy-edge nginx-unprivileged)"
docker build --quiet --platform linux/amd64 --file deploy/vm/edge/certbot.Dockerfile \
  --tag sim-g-deploy-certbot deploy/vm/edge >/dev/null
certbot="$(push sim-g-deploy-certbot certbot)"

# The pointers name only digests; the VM keeps its own repositories. The
# release (all four images) is written first; the gateway-only pointer
# after it, for a host layer that predates releases.
digest="${gateway##*@}"
[[ "${digest}" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "no gateway digest"
for image in "${postgres}" "${edge}" "${certbot}"; do
  [[ "${image##*@}" =~ ^sha256:[0-9a-f]{64}$ ]] || fail "no digest for ${image%@*}"
done
release="$(printf 'family-brain-gateway=%s\nsim-g-postgres=%s\nnginx-unprivileged=%s\ncertbot=%s\n' \
  "${digest}" "${postgres##*@}" "${edge##*@}" "${certbot##*@}")"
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

printf '```\nSIM_G_GATEWAY_IMAGE=%s\nSIM_G_POSTGRES_IMAGE=%s\nSIM_G_EDGE_IMAGE=%s\nSIM_G_CERTBOT_IMAGE=%s\n```\n' \
  "${gateway}" "${postgres}" "${edge}" "${certbot}"

# The release file: digests and run ids only, never the repository path or token.
python3 -I - "${SIM_G_RELEASE_FILE}" "${commit}" "${SIM_G_CI_RUN_ID}" "${GITHUB_RUN_ID:-0}" \
  "${digest}" "${postgres##*@}" "${edge##*@}" "${certbot##*@}" <<'PY' || fail "the release file was not written"
import json, sys
path, commit, ci, run, gateway, postgres, edge, certbot = sys.argv[1:]
release = {
    "sourceCommit": commit,
    "ciRunId": int(ci),
    "deployRunId": int(run),
    "images": {
        "family-brain-gateway": gateway,
        "sim-g-postgres": postgres,
        "nginx-unprivileged": edge,
        "certbot": certbot,
    },
}
with open(path, "w") as out:
    json.dump(release, out, indent=2)
    out.write("\n")
PY

# The development front door, outside the release: rebuilt only when its
# inputs change, and a failure leaves the release above as it is.
if ! bash scripts/deploy/push-front-door.sh; then
  echo "::warning::the front door image was not pushed; development itself deployed" >&2
fi
