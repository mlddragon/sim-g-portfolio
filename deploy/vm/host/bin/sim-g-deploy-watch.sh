#!/usr/bin/env bash
# Follows the deploy pointer (VM design section 10). Run by its timer through
# sim-g-host-env.sh, so the running images and this project come from the
# validated host settings.
#
#  1. Read gs://<project>-sim-g-deploy/family-brain-gateway/release with a
#     metadata-server token, which reaches curl on stdin only. The release
#     names all four images by digest, in a fixed order:
#       family-brain-gateway=sha256:<64 hex>
#       sim-g-postgres=sha256:<64 hex>
#       nginx-unprivileged=sha256:<64 hex>
#       certbot=sha256:<64 hex>
#       gateway-config=sha256:<64 hex>     (optional, overnight releases)
#     The optional last line names the gateway configuration by the SHA-256
#     of its bytes: Promote uploads it to family-brain-gateway/config/<64
#     hex>.json from production's GitHub secret. The watcher downloads it,
#     checks its hash, keeps it under config/releases/ and installs it as
#     config/gateway.json together with the images (the gateway restarts for
#     it), restoring the previous one on a rollback. Without the line the
#     configuration on the VM is not managed.
#     Until a release exists (404), the gateway-only pointer
#     family-brain-gateway/gateway.digest is followed as before. Each
#     repository is always the running image's, so a pointer can name a
#     version but never a different image.
#  2. Pull every image that changed. Before anything runs them: a PostgreSQL
#     image must carry the data directory's major version (a major upgrade
#     is a supervised dump and restore, never automatic), a certbot image
#     must run, and an nginx image must accept the rendered configuration.
#  3. If the gateway or PostgreSQL changed, take a fresh backup and run the
#     new gateway's migrations and the new PostgreSQL image's runtime grants
#     (sim-g-migrate.sh) while everything keeps running, and the host
#     settings keep naming, the current images.
#  4. Only then record every new image in one rewrite and restart what
#     changed, in order, judging each before the next: PostgreSQL and the
#     gateway together (one transaction: the gateway requires PostgreSQL),
#     the gateway's health, then the ingress. certbot is a timer job: its new
#     image is used from the next renewal, so nothing restarts for it. If a
#     restart fails or a component is unhealthy, every previous image is
#     restored and restarted the same way.
#
# A marker (deploy-pending: a "release <id>" line, then one "component
# previous target" line per changed component, "config <old> <new>" for the
# configuration) is written before the images
# are recorded. A run that finds it
# restarts onto whichever images the settings name, then keeps a healthy
# release or rolls back an unhealthy one.
#
# Overnight releases (docs/runbooks/overnight-releases.md): Promote writes
# family-brain-gateway/release.window before the release, naming it:
#   window <release id>  hold it for the Saturday window;
#   now <release id>     deploy it at once (the emergency path);
#   hold <release id>    never deploy it (cancelled).
# No such object (development, older records) means now; one naming another
# release means window. Timer runs deploy only "now" releases. The window
# service (sim-g-release-window.sh) runs this script with SIM_G_DEPLOY_STAGE:
#   preflight  pull and check a window release's images, print
#              deploy_preflight_ready (or deploy_preflight_idle), change
#              nothing else;
#   window     deploy a window release as a timer run deploys a "now" one;
#   rollback   restore the images in SIM_G_ROLLBACK_TO ("component image"
#              lines) and reject SIM_G_ROLLBACK_RELEASE.
# One run at a time: a lock serializes the timer and the window service.
#
# A release whose checks, migrations or health failed is remembered and not
# retried until the pointer names another one. Failed pulls, failed backups,
# Docker daemon errors, a busy migration, a failed restart, maintenance and a
# stopped PostgreSQL are not the release's fault: they are retried or
# reported without rejecting it. Prints one JSON line when it acts
# (migrations add their own), and nothing when there is nothing to do.
set -euo pipefail
umask 077

file=/mnt/disks/data/sim-g/host.env
pending=/mnt/disks/data/sim-g/deploy-pending
rejected=/mnt/disks/data/sim-g/deploy-rejected
pgdata=/mnt/disks/data/postgres
config_dir=/mnt/disks/data/sim-g/config
config_file="${config_dir}/gateway.json"
config_store="${config_dir}/releases"
# A configuration document is small; anything larger is not one.
config_max_bytes=262144
edge_conf=/run/sim-g/edge/conf
certs=/mnt/disks/data/sim-g/edge/certs
storage_base="${SIM_G_STORAGE_BASE:-https://storage.googleapis.com/storage/v1/b}"
token_url="${SIM_G_METADATA_TOKEN_URL:-http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token}"
attempts="${SIM_G_HEALTH_ATTEMPTS:-60}"
interval="${SIM_G_HEALTH_INTERVAL:-2}"
# PostgreSQL and the ingress have no health check of their own: up means the
# same container is still running this long after it was first seen.
settle="${SIM_G_SETTLE_SECONDS:-10}"
label=""

fail() { # reason [digest]
  printf '{"severity":"ERROR","msg":"deploy_failed","reason":"%s","digest":"%s"}\n' "$1" "${2:-${label}}"
  exit 1
}

stage="${SIM_G_DEPLOY_STAGE:-}"
[[ "${stage}" =~ ^(|preflight|window|rollback)$ ]] || fail deploy_stage_invalid
# A preflight that finds nothing to do says why, so the window service can.
idle() { # reason
  [[ "${stage}" != preflight ]] ||
    printf '{"severity":"INFO","msg":"deploy_preflight_idle","reason":"%s"}\n' "$1"
  exit 0
}

[[ ! -e /run/sim-g/maintenance ]] || idle maintenance
: "${SIM_G_GATEWAY_IMAGE:?}" "${SIM_G_POSTGRES_IMAGE:?}" "${SIM_G_PROJECT:?}"

# One run at a time. A timer run that finds the lock held leaves this turn
# to the holder; the window service's stages wait for it.
mkdir -p /run/sim-g
exec 9>/run/sim-g/deploy.lock
if [[ -z "${stage}" ]]; then
  flock -n 9 || exit 0
else
  flock -w "${SIM_G_DEPLOY_LOCK_SECONDS:-1800}" 9 || fail deploy_busy
fi
# The images come from the settings file as it is now, not as it was when
# the caller started: a run that held the lock may have switched them. The
# wrapper validated the file; a line this cannot read leaves the value as
# the wrapper exported it.
if [[ -f "${file}" ]]; then
  while IFS='=' read -r name value; do
    case "${name}" in
      SIM_G_GATEWAY_IMAGE | SIM_G_POSTGRES_IMAGE | SIM_G_EDGE_IMAGE | SIM_G_CERTBOT_IMAGE)
        [[ "${value}" =~ ^[A-Za-z0-9@:/._-]+$ ]] && printf -v "${name}" '%s' "${value}" ;;
    esac
  done <"${file}"
fi

# The components in restart order, their host settings and their names in a
# release. An ingress image the settings do not name is not managed.
components=(gateway postgres edge certbot)
declare -A key=([gateway]=SIM_G_GATEWAY_IMAGE [postgres]=SIM_G_POSTGRES_IMAGE
  [edge]=SIM_G_EDGE_IMAGE [certbot]=SIM_G_CERTBOT_IMAGE)
declare -A current=() repository=() before=() after=()
for component in "${components[@]}"; do
  current[${component}]="${!key[${component}]:-}"
  repository[${component}]="${current[${component}]%@*}"
  before[${component}]="${current[${component}]}"
  after[${component}]="${current[${component}]}"
done
changed=()
pinned_digest='^sha256:[0-9a-f]{64}$'

# The configuration, named by the SHA-256 of its bytes. It is managed only
# when a release names one (config_after set); config_changed then says
# whether this run installs it.
config_hash() { # file
  printf 'sha256:%s' "$(sha256sum "$1" | cut -d' ' -f1)"
}
config_current=""
[[ ! -f "${config_file}" ]] || config_current="$(config_hash "${config_file}")"
config_before="${config_current}"
config_after="${config_current}"
config_changed=""
stored_config() { printf '%s/%s.json' "${config_store}" "${1#sha256:}"; }
# Installs a stored configuration as the served one, atomically, root-owned
# and 0644 as the gateway reads it (docs/runbooks/vm-host.md).
install_config() { # hash (empty: none was served)
  local source staged
  if [[ -z "$1" ]]; then
    rm -f "${config_file}"
    return 0
  fi
  source="$(stored_config "$1")"
  [[ -f "${source}" && "$(config_hash "${source}")" == "$1" ]] || return 1
  staged="$(mktemp "${config_file}.XXXXXX")" || return 1
  cat "${source}" >"${staged}" && chmod 0644 "${staged}" && mv -f "${staged}" "${config_file}"
}

# The token may only go to Google or, for the offline check, loopback.
loopback='^http://127\.0\.0\.1:[0-9]{1,5}/'
[[ "${storage_base}" == https://storage.googleapis.com/storage/v1/b || "${storage_base}" =~ ${loopback} ]] ||
  fail deploy_endpoint_refused
[[ "${token_url}" == http://metadata.google.internal/* || "${token_url}" =~ ${loopback} ]] ||
  fail deploy_endpoint_refused

# Writes $2 to $1 atomically; mktemp creates it 0600, owned by root.
replace() {
  local staged
  staged="$(mktemp "$1.XXXXXX")" || return 1
  printf '%s' "$2" >"${staged}" && mv -f "${staged}" "$1"
}

is_changed() { [[ " ${changed[*]} " == *" $1 "* ]]; }

# Names the before or after images of every changed component in one
# rewrite. The settings file is replaced only when the rewrite produced
# exactly the expected lines, so a failure never empties it.
set_images() { # before|after
  local -n images="$1"
  local content component line hash
  if [[ -n "${config_changed}" ]]; then
    hash="config_$1"
    install_config "${!hash}" || return 1
  fi
  ((${#changed[@]} > 0)) || return 0
  content="$(<"${file}")" || return 1
  for component in "${changed[@]}"; do
    line="${key[${component}]}=${images[${component}]}"
    # A whole-line, anchored replacement, which ${content//…} cannot express.
    # shellcheck disable=SC2001
    content="$(sed "s#^${key[${component}]}=.*#${line}#" <<<"${content}")" || return 1
    grep -qxF "${line}" <<<"${content}" || return 1
  done
  replace "${file}" "${content}"$'\n'
}

# Healthy means the running container is the expected image and reports
# healthy, so a stale container or its last health status never counts.
healthy() { # image
  local attempt
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    [[ "$(docker inspect --format '{{.State.Running}} {{.Config.Image}} {{.State.Health.Status}}' \
      sim-g-gateway 2>/dev/null)" == "true $1 healthy" ]] && return 0
    sleep "${interval}"
  done
  return 1
}

# Up means the container runs the expected image and is still the same
# running container a settling period later, so one that exits at once (and
# is recreated by its unit) never counts.
up() { # container image
  local attempt seen now
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    seen="$(docker inspect --format '{{.State.Running}} {{.Config.Image}} {{.State.StartedAt}}' "$1" 2>/dev/null)" || seen=""
    if [[ "${seen}" == "true $2 "* ]]; then
      sleep "${settle}"
      now="$(docker inspect --format '{{.State.Running}} {{.Config.Image}} {{.State.StartedAt}}' "$1" 2>/dev/null)" || now=""
      [[ "${now}" == "${seen}" ]] && return 0
    fi
    sleep "${interval}"
  done
  return 1
}

digest_of() { printf '%s' "${1##*@}"; }

# Restarts the changed components onto the images the settings now name and
# judges each before the next. Returns 1 when a restart failed and 2 when a
# component did not come up healthy.
bring_up() { # before|after
  local -n expected="$1"
  if is_changed postgres; then
    systemctl restart sim-g-postgres.service sim-g-gateway.service || return 1
    up sim-g-postgres "${expected[postgres]}" || return 2
  elif is_changed gateway || [[ -n "${config_changed}" ]]; then
    systemctl restart sim-g-gateway.service || return 1
  fi
  if is_changed postgres || is_changed gateway || [[ -n "${config_changed}" ]]; then
    healthy "${expected[gateway]}" || return 2
  fi
  if is_changed edge; then
    systemctl restart sim-g-edge.service || return 1
    up sim-g-edge "${expected[edge]}" || return 2
  fi
  return 0
}

reject() { # reason
  replace "${rejected}" "${release_id}"$'\n'
  fail "$1"
}

roll_back() { # reason [reject]
  set_images before || fail deploy_settings_write_failed
  # Only the release's own failures reject it; maintenance started mid-run
  # is never held against it.
  if [[ "${2:-}" == reject && ! -e /run/sim-g/maintenance ]]; then
    replace "${rejected}" "${release_id}"$'\n'
  fi
  if [[ ! -e /run/sim-g/maintenance ]]; then
    bring_up before || fail deploy_rollback_unhealthy
  fi
  rm -f "${pending}"
  fail "$1"
}

# Removes the changed components' other digest-pulled images, keeping each
# one's new and previous image (for rollback), so deploys never fill the boot
# disk's stateful partition. Unchanged components are never touched. It runs
# only after the deploy is complete, every Docker call is bounded, and a
# failed removal (an image a container still uses) never fails the deploy.
# Prints one line when it acted.
prune() {
  local component image removed=0 failed=0
  for component in "${changed[@]}"; do
    while IFS= read -r image; do
      [[ "${image%@*}" == "${repository[${component}]}" && "${image}" != "${before[${component}]}" &&
        "${image}" != "${after[${component}]}" ]] || continue
      if timeout 120 docker image rm "${image}" >/dev/null 2>&1; then
        removed=$((removed + 1))
      else
        failed=$((failed + 1))
      fi
    done < <(timeout 60 docker image ls --digests --format '{{.Repository}}@{{.Digest}}' \
      "${repository[${component}]}" 2>/dev/null || true)
  done
  if ((removed + failed > 0)); then
    printf '{"severity":"INFO","msg":"deploy_pruned","removed":%d,"failed":%d}\n' "${removed}" "${failed}"
  fi
  # Stored configurations: the new and the previous one stay.
  if [[ -n "${config_changed}" ]]; then
    for image in "${config_store}"/*.json; do
      [[ -f "${image}" && "${image}" != "$(stored_config "${config_before}")" &&
        "${image}" != "$(stored_config "${config_after}")" ]] || continue
      rm -f "${image}"
    done
  fi
}

finish() {
  local status=0 names
  bring_up after || status=$?
  case "${status}" in
    0) ;;
    1) roll_back deploy_restart_failed ;;
    *) roll_back deploy_rolled_back reject ;;
  esac
  rm -f "${pending}" "${rejected}"
  names="${changed[*]}${config_changed:+ config}"
  names="${names# }"
  printf '{"severity":"INFO","msg":"deploy_completed","digest":"%s","components":"%s"}\n' \
    "${label}" "${names// /,}"
  prune
  exit 0
}

# The window service's rollback: back to the images it recorded before the
# window, judged as any rollback, with the window's release rejected so no
# run retries it. It also settles a window run interrupted mid-switch.
if [[ "${stage}" == rollback ]]; then
  release_id="${SIM_G_ROLLBACK_RELEASE:-}"
  [[ "${release_id}" =~ ^release:sha256:[0-9a-f]{64}$ ]] || fail deploy_rollback_malformed
  [[ -f "${SIM_G_ROLLBACK_TO:-}" ]] || fail deploy_rollback_malformed
  while read -r component image extra; do
    [[ -z "${component:-}" ]] && continue
    if [[ "${component}" == config ]]; then
      # The configuration served before the window, kept in the store.
      [[ -z "${extra:-}" && "${image}" =~ ${pinned_digest} ]] || fail deploy_rollback_malformed
      [[ "${image}" == "${config_current}" || -f "$(stored_config "${image}")" ]] ||
        fail deploy_rollback_malformed
      config_before="${image}"
      [[ "${image}" == "${config_current}" ]] || config_changed=1
      continue
    fi
    [[ -z "${extra:-}" && -n "${key[${component}]:-}" && -n "${current[${component}]}" &&
      "${image%@*}" == "${repository[${component}]}" && "${image##*@}" =~ ${pinned_digest} ]] ||
      fail deploy_rollback_malformed
    before[${component}]="${image}"
    if [[ "${image}" != "${current[${component}]}" ]] && ! is_changed "${component}"; then
      changed+=("${component}")
    fi
  done <"${SIM_G_ROLLBACK_TO}"
  if ((${#changed[@]} == 0)) && [[ -z "${config_changed}" ]]; then
    rm -f "${pending}"
    replace "${rejected}" "${release_id}"$'\n'
    printf '{"severity":"INFO","msg":"deploy_rollback_unneeded"}\n'
    exit 0
  fi
  label="$(digest_of "${before[gateway]}")"
  roll_back deploy_rolled_back reject
fi

[[ "${stage}" != preflight || ! -f "${pending}" ]] || idle deploy_pending

# An interrupted run. The marker names its release, then each line must name
# a managed component, once, and two different pinned images of its running
# repository; the older two-image form is the gateway's, released by its
# digest. The settings must name either every
# previous image (never switched) or every new one. Anything else stops
# every run until an operator removes the marker.
if [[ -f "${pending}" ]]; then
  switched=0
  unswitched=0
  mapfile -t lines <"${pending}"
  release_id=""
  if ((${#lines[@]} == 1)) && read -r first second extra <<<"${lines[0]}" &&
    [[ -n "${second:-}" && -z "${extra:-}" && "${first}" == *@* ]]; then
    release_id="${second##*@}"
    lines=("gateway ${lines[0]}")
  elif ((${#lines[@]} > 1)) && [[ "${lines[0]}" =~ ^release\ ((release:)?sha256:[0-9a-f]{64})$ ]]; then
    release_id="${BASH_REMATCH[1]}"
    lines=("${lines[@]:1}")
  fi
  [[ -n "${release_id}" ]] || fail deploy_pending_malformed
  for line in "${lines[@]}"; do
    read -r component previous target extra <<<"${line}" || true
    if [[ "${component:-}" == config ]]; then
      [[ -z "${extra:-}" && -z "${config_changed}" && "${previous}" =~ ${pinned_digest} &&
        "${target}" =~ ${pinned_digest} && "${previous}" != "${target}" &&
        -f "$(stored_config "${previous}")" && -f "$(stored_config "${target}")" ]] ||
        fail deploy_pending_malformed
      config_changed=1
      config_before="${previous}"
      config_after="${target}"
      if [[ "${config_current}" == "${target}" ]]; then
        switched=$((switched + 1))
      elif [[ "${config_current}" == "${previous}" ]]; then
        unswitched=$((unswitched + 1))
      else
        fail deploy_pending_malformed
      fi
      continue
    fi
    [[ -n "${component:-}" && -z "${extra:-}" && -n "${key[${component}]:-}" ]] ||
      fail deploy_pending_malformed
    if [[ -z "${current[${component}]}" ]] || is_changed "${component}"; then
      fail deploy_pending_malformed
    fi
    [[ "${previous%@*}" == "${repository[${component}]}" && "${target%@*}" == "${repository[${component}]}" &&
      "${previous##*@}" =~ ${pinned_digest} && "${target##*@}" =~ ${pinned_digest} &&
      "${previous}" != "${target}" ]] || fail deploy_pending_malformed
    changed+=("${component}")
    before[${component}]="${previous}"
    after[${component}]="${target}"
    if [[ "${current[${component}]}" == "${target}" ]]; then
      switched=$((switched + 1))
    elif [[ "${current[${component}]}" == "${previous}" ]]; then
      unswitched=$((unswitched + 1))
    else
      fail deploy_pending_malformed
    fi
  done
  label="$(digest_of "${after[gateway]}")"
  total=$((${#changed[@]} + ${config_changed:-0}))
  if ((switched == total)); then
    # The new images were recorded, but they may not have been restarted
    # onto yet: restart, then judge them.
    finish
  fi
  ((unswitched == total)) || fail deploy_pending_malformed
  # Never switched: nothing ran on the new images; start again.
  rm -f "${pending}"
  changed=()
  config_changed=""
  config_before="${config_current}"
  config_after="${config_current}"
  for component in "${components[@]}"; do
    before[${component}]="${current[${component}]}"
    after[${component}]="${current[${component}]}"
  done
  label=""
fi

systemctl is-active --quiet sim-g-postgres.service || idle postgres_down

token="$(curl -sf --max-time 10 -H 'Metadata-Flavor: Google' "${token_url}" |
  sed -n 's/.*"access_token" *: *"\([^"]*\)".*/\1/p')" || fail deploy_token_unavailable
[[ -n "${token}" ]] || fail deploy_token_unavailable
body="$(mktemp)"
trap 'rm -f "${body}"' EXIT
fetch() { # object (URL-encoded); prints the HTTP status, the object goes to ${body}
  printf 'header = "Authorization: Bearer %s"\n' "${token}" |
    curl -s --max-time 10 --config - -o "${body}" -w '%{http_code}' \
      "${storage_base}/${SIM_G_PROJECT}-sim-g-deploy/o/$1?alt=media"
}
code="$(fetch family-brain-gateway%2Frelease)" || fail deploy_pointer_unavailable
case "${code}" in
  200)
    pointer="$(<"${body}")"
    digest='(sha256:[0-9a-f]{64})'
    release_pattern="^family-brain-gateway=${digest}"$'\n'"sim-g-postgres=${digest}"$'\n'
    release_pattern+="nginx-unprivileged=${digest}"$'\n'"certbot=${digest}"
    release_pattern+="("$'\n'"gateway-config=${digest})?\$"
    [[ "${pointer}" =~ ${release_pattern} ]] || fail deploy_pointer_malformed
    config_after="${BASH_REMATCH[6]:-${config_current}}"
    index=1
    for component in "${components[@]}"; do
      if [[ -n "${current[${component}]}" ]]; then
        after[${component}]="${repository[${component}]}@${BASH_REMATCH[${index}]}"
      fi
      index=$((index + 1))
    done
    release_id="release:sha256:$(printf '%s' "${pointer}" | sha256sum | cut -d' ' -f1)"
    # When the release may go live (see the header). Promote writes this
    # before the release, so a release is never seen without it.
    code="$(fetch family-brain-gateway%2Frelease.window)" || fail deploy_pointer_unavailable
    case "${code}" in
      200)
        timing="$(<"${body}")"
        [[ "${timing}" =~ ^(window|now|hold)\ (release:sha256:[0-9a-f]{64})$ ]] ||
          fail deploy_window_malformed
        if [[ "${BASH_REMATCH[2]}" == "${release_id}" ]]; then
          when="${BASH_REMATCH[1]}"
        else
          when=window
        fi
        ;;
      404) when=now ;;
      *) fail "deploy_window_http_${code}" ;;
    esac
    ;;
  404)
    # No release written yet: the gateway-only pointer, as before releases.
    when=now
    code="$(fetch family-brain-gateway%2Fgateway.digest)" || fail deploy_pointer_unavailable
    unset token
    case "${code}" in
      200) ;;
      404) idle no_pointer ;; # no pointer written yet
      *) fail "deploy_pointer_http_${code}" ;;
    esac
    pointer="$(<"${body}")"
    [[ "${pointer}" =~ ^sha256:[0-9a-f]{64}$ ]] || fail deploy_pointer_malformed
    after[gateway]="${repository[gateway]}@${pointer}"
    release_id="${pointer}"
    ;;
  *) fail "deploy_release_http_${code}" ;;
esac

for component in "${components[@]}"; do
  [[ "${after[${component}]}" == "${current[${component}]}" ]] || changed+=("${component}")
done
[[ "${config_after}" == "${config_current}" ]] || config_changed=1
((${#changed[@]} > 0)) || [[ -n "${config_changed}" ]] || idle no_change
[[ ! -f "${rejected}" ]] || ! grep -qxF "${release_id}" "${rejected}" || idle rejected
case "${when}" in
  hold) idle held ;;
  window) [[ -n "${stage}" ]] || exit 0 ;; # held for the window service
  now) [[ "${stage}" != preflight ]] || idle not_windowed ;;
esac
label="$(digest_of "${after[gateway]}")"

# The release's configuration: downloaded once, checked against its hash
# and stored. The one served now is stored too, for the rollback. A
# document that does not match its name is the release's fault.
if [[ -n "${config_changed}" ]]; then
  install -d -m 0755 "${config_store}"
  if [[ -n "${config_current}" && ! -f "$(stored_config "${config_current}")" ]]; then
    if ! cp "${config_file}" "$(stored_config "${config_current}").new" ||
      ! mv -f "$(stored_config "${config_current}").new" "$(stored_config "${config_current}")"; then
      fail deploy_config_store_failed
    fi
  fi
  if [[ ! -f "$(stored_config "${config_after}")" ]]; then
    code="$(fetch "family-brain-gateway%2Fconfig%2F${config_after#sha256:}.json")" ||
      fail deploy_pointer_unavailable
    [[ "${code}" == 200 ]] || fail "deploy_config_http_${code}"
    (($(wc -c <"${body}") <= config_max_bytes)) || reject deploy_config_mismatch
    [[ "$(config_hash "${body}")" == "${config_after}" ]] || reject deploy_config_mismatch
    chmod 0644 "${body}"
    mv -f "${body}" "$(stored_config "${config_after}")" || fail deploy_config_store_failed
    : >"${body}"
  fi
fi
unset token

for component in "${changed[@]}"; do
  timeout 600 docker pull "${after[${component}]}" >/dev/null || fail deploy_pull_failed
done

# Checks of the new images, before anything runs them for real. Docker's own
# failure (125) or a timeout (124) is not the release's.
check_image() { # reason command...
  local status=0
  "${@:2}" >/dev/null 2>&1 || status=$?
  ((status == 0)) && return 0
  ((status != 124 && status != 125)) || fail deploy_check_deferred
  [[ ! -e /run/sim-g/maintenance ]] || exit 0
  reject "$1"
}
if is_changed postgres; then
  major="$(timeout 60 docker image inspect --format '{{range .Config.Env}}{{println .}}{{end}}' \
    "${after[postgres]}" | sed -n 's/^PG_MAJOR=//p')" || fail deploy_check_deferred
  [[ -f "${pgdata}/PG_VERSION" ]] || fail deploy_postgres_not_bootstrapped
  [[ -n "${major}" && "${major}" == "$(<"${pgdata}/PG_VERSION")" ]] || reject deploy_postgres_major_changed
fi
if is_changed certbot; then
  check_image deploy_certbot_check_failed timeout 120 docker run --rm --network none \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges --user 101:101 \
    --memory 128m --memory-swap 128m --pids-limit 64 --tmpfs /tmp:size=32m,uid=101,gid=101 \
    --env HOME=/tmp "${after[certbot]}" --version
fi
# The configuration sim-g-edge.sh rendered for the running ingress.
if is_changed edge && [[ -f "${edge_conf}/nginx.conf" ]]; then
  check_image deploy_edge_config_failed timeout 120 docker run --rm --network none \
    --read-only --cap-drop=ALL --security-opt=no-new-privileges --user 101:101 \
    --memory 96m --memory-swap 96m --pids-limit 64 --tmpfs /tmp:size=16m,uid=101,gid=101 \
    --volume "${edge_conf}:/etc/nginx/sim-g:ro" \
    --volume "${certs}/live:/etc/sim-g/certs/live:ro" \
    --volume "${certs}/archive:/etc/sim-g/certs/archive:ro" \
    --entrypoint nginx "${after[edge]}" -t -q -c /etc/nginx/sim-g/nginx.conf
fi

# A preflight stops here: the images are pulled and checked, nothing ran.
if [[ "${stage}" == preflight ]]; then
  names="${changed[*]}${config_changed:+ config}"
  names="${names# }"
  printf '{"severity":"INFO","msg":"deploy_preflight_ready","release":"%s","gateway":"%s","components":"%s","config":"%s"}\n' \
    "${release_id}" "${after[gateway]}" "${names// /,}" "${config_changed:+$(stored_config "${config_after}")}"
  exit 0
fi

if is_changed gateway || is_changed postgres; then
  set +e
  SIM_G_GATEWAY_IMAGE="${after[gateway]}" SIM_G_POSTGRES_IMAGE="${after[postgres]}" \
    bash /etc/sim-g/bin/sim-g-migrate.sh
  migrated=$?
  set -e
  [[ ! -e /run/sim-g/maintenance ]] || exit 0
  case "${migrated}" in
    0) ;;
    3 | 4 | 5) fail deploy_migration_deferred ;;
    *) reject deploy_migration_failed ;;
  esac
fi
[[ ! -e /run/sim-g/maintenance ]] || exit 0

marker="release ${release_id}"$'\n'
for component in "${changed[@]}"; do
  marker+="${component} ${before[${component}]} ${after[${component}]}"$'\n'
done
if [[ -n "${config_changed}" ]]; then
  marker+="config ${config_before} ${config_after}"$'\n'
fi
replace "${pending}" "${marker}" || fail deploy_settings_write_failed
if ! set_images after; then
  rm -f "${pending}"
  fail deploy_settings_write_failed
fi
finish
