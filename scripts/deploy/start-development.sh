#!/usr/bin/env bash
# Starts the development VM (on demand, owner decision 2026-12-13). Deploy
# runs it on every merge that builds, so development boots while the images
# build and picks the new build up from the pointer, and on a run started by
# hand with "wake" set, to wake it without building.
#
# The deployer may only read the VM's status and start it (custom role
# simGDevelopmentStarter, on that one VM; infra/google/modules/vm/on-demand.tf).
#
# Environment:
#   SIM_G_ACCESS_TOKEN          the deployer's short-lived access token
#   SIM_G_DEVELOPMENT_INSTANCE  projects/<project>/zones/<zone>/instances/<name>
#                               (the development Terraform output
#                               development_instance)
#   SIM_G_WAKE                  "true" for a wake, where any failure fails the
#                               run. After a merge a failure only warns: the
#                               build still deploys, and development picks it
#                               up at its next boot.
#   SIM_G_COMPUTE_API           tests only: a stand-in for the Compute API
#
# Prints Markdown for the run summary. The token reaches curl on stdin only.
set -euo pipefail

instance="${SIM_G_DEVELOPMENT_INSTANCE:-}"
token="${SIM_G_ACCESS_TOKEN:-}"
api="${SIM_G_COMPUTE_API:-https://compute.googleapis.com/compute/v1}"
wake="${SIM_G_WAKE:-false}"
wait_seconds="${SIM_G_START_WAIT_SECONDS:-180}"
poll_seconds="${SIM_G_START_POLL_SECONDS:-5}"

fail() {
  if [[ "${wake}" == true ]]; then
    echo "start-development: $*" >&2
    exit 1
  fi
  echo "::warning::development was not started: $*" >&2
  echo "Development was not started: $*."
  exit 0
}

# Until the variable is set after the development apply, a deploy only warns.
[[ -n "${instance}" ]] || fail "SIM_G_DEVELOPMENT_INSTANCE is not set"
[[ "${instance}" =~ ^projects/[a-z][a-z0-9-]{4,28}[a-z0-9]/zones/[a-z]+-[a-z]+[0-9]+-[a-z]/instances/[a-z]([-a-z0-9]{0,61}[a-z0-9])?$ ]] ||
  fail "SIM_G_DEVELOPMENT_INSTANCE is not projects/<project>/zones/<zone>/instances/<name>"
[[ -n "${token}" ]] || fail "no access token"

work="$(mktemp -d)"
trap 'rm -rf "${work}"' EXIT

call() { # method path-suffix -> HTTP status; body in ${work}/body.json
  printf 'header = "Authorization: Bearer %s"\n' "${token}" |
    curl --silent --show-error --config - --request "$1" \
      --output "${work}/body.json" --write-out '%{http_code}' \
      --max-time 30 --retry 2 --retry-delay 2 "${api}/${instance}$2"
}

read_state() { # sets current to the instance's status
  local http
  http="$(call GET '')" || fail "the status read could not be sent"
  [[ "${http}" == 200 ]] || fail "reading the status returned HTTP ${http}"
  current="$(python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1])).get("status", "UNKNOWN"))' \
    "${work}/body.json")" || fail "the status answer is malformed"
}

# Reads the status again while it is one of the given ones, up to the limit.
wait_out() { # status...
  local deadline=$((SECONDS + wait_seconds))
  read_state
  while [[ " $* " == *" ${current} "* ]] && ((SECONDS < deadline)); do
    sleep "${poll_seconds}"
    read_state
  done
}

name="${instance##*/}"
current=""
read_state
# An idle stop may be under way: let it finish, then start.
if [[ "${current}" == STOPPING ]]; then
  wait_out STOPPING
fi

case "${current}" in
  RUNNING)
    echo "Development (\`${name}\`) is already running."
    exit 0
    ;;
  PROVISIONING | STAGING)
    echo "Development (\`${name}\`) is already starting; SIM-G answers in about 3 minutes."
    exit 0
    ;;
  TERMINATED | STOPPED) ;;
  *) fail "development is ${current}; only a stopped VM can be started" ;;
esac

http="$(call POST /start)" || fail "the start request could not be sent"
[[ "${http}" == 200 ]] || fail "starting returned HTTP ${http}"
wait_out TERMINATED STOPPED PROVISIONING STAGING
[[ "${current}" == RUNNING ]] || fail "development did not reach RUNNING (it is ${current})"
echo "Started development (\`${name}\`) at $(date -u +%H:%M) UTC; SIM-G answers in about 3 minutes."
