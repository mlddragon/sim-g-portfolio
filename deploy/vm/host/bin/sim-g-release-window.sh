#!/usr/bin/env bash
# Usage: sim-g-release-window.sh preflight|switch|watch
#
# The weekly release window (docs/runbooks/overnight-releases.md), run by its
# two timers through sim-g-host-env.sh. Promote stages a release during the
# week ("window"); this is the only thing that deploys it.
#
#   preflight (Saturday 00:30 America/New_York): nothing users see changes.
#     A fresh daily backup must exist; the deploy watcher pulls and checks
#     the staged release's images (SIM_G_DEPLOY_STAGE=preflight); the new
#     gateway image runs the non-serving root probe against the
#     configuration it will serve. It records what passed for the switch.
#   switch (Saturday 01:00): records the running images, has the watcher
#     deploy the release (backup, migrations, restarts, its own health
#     rollback), then runs the smoke checks until they pass. If they have not
#     passed 10 minutes after the switch began, or the watcher could not
#     deploy, the previous images come back (SIM_G_DEPLOY_STAGE=rollback) and
#     the release is rejected. A rollback that does not pass the smoke checks
#     leaves maintenance on, so nothing else restarts or redeploys, for the
#     owner in the morning.
#   watch (Saturday 01:15, until 02:15): only after a completed switch. The
#     smoke checks, the canary reads included, run every 5 minutes; two
#     failures in a row bring the previous images back. After Tester's
#     scheduled round (01:30-01:50) it grades the tool calls the gateway
#     logged in those minutes: more than one in five failing on the server's
#     side (two at least) also rolls back. No calls is reported, not failed.
#
# The canary (smoke, both stages): a one-shot container of the serving
# gateway image searches for and reads one made-up Notion page and one
# made-up Drive document through the providers (src/canary-main.ts). A
# configuration without a canary section skips it.
#
# Prints one release_* JSON line per outcome (the morning email), plus
# whatever the watcher prints. release_idle (nothing staged) pages no one.
set -euo pipefail
umask 077

file=/mnt/disks/data/sim-g/host.env
pending=/mnt/disks/data/sim-g/deploy-pending
state_dir=/mnt/disks/data/sim-g/release-window
staged="${state_dir}/staged"
before="${state_dir}/before"
completed="${state_dir}/completed"
config=/mnt/disks/data/sim-g/config/gateway.json
watcher="${SIM_G_WATCHER:-/etc/sim-g/bin/sim-g-deploy-watch.sh}"
daily_marker="${SIM_G_BACKUP_DAILY_MARKER:-/var/lib/sim-g/backup-daily.last}"
# The owner's limit (2026-12-10): 10 minutes from the switch to passing smoke.
outage_limit="${SIM_G_OUTAGE_LIMIT_SECONDS:-600}"
rollback_limit="${SIM_G_ROLLBACK_LIMIT_SECONDS:-900}"
smoke_interval="${SIM_G_SMOKE_INTERVAL:-10}"
# A preflight older than this is not trusted by the switch.
preflight_ttl="${SIM_G_PREFLIGHT_TTL_SECONDS:-10800}"
backup_max_age=93600
# The watch hour (owner's design, 2026-12-10): until 02:15, smoke every 5
# minutes, Tester's round 01:30-01:50, all America/New_York clock times (the
# watch may start late if the switch ran long).
release_tz="${SIM_G_RELEASE_TZ:-America/New_York}"
watch_interval="${SIM_G_WATCH_INTERVAL:-300}"
# A switch older than this is not watched (the timer missed its slot).
watch_max_age="${SIM_G_WATCH_MAX_AGE_SECONDS:-5400}"

release=""
components=""

emit() { # severity msg [reason] [extra json fields, each starting with a comma]
  printf '{"severity":"%s","msg":"%s"%s%s%s}\n' "$1" "$2" \
    "${release:+,\"release\":\"${release}\"}" "${3:+,\"reason\":\"$3\"}" "${4:-}"
}
# The reason a watcher line gave, or a fallback.
reason_of() { # output fallback
  local found
  found="$(sed -n 's/.*"reason":"\([a-z0-9_]*\)".*/\1/p' <<<"$1" | tail -1)"
  printf '%s' "${found:-$2}"
}
# Passes on what the watcher printed, without an empty line.
relay() { [[ -z "$1" ]] || printf '%s\n' "$1"; }
field_of() { # output msg field
  { grep -F "\"msg\":\"$2\"" <<<"$1" || true; } | tail -1 | sed -n "s/.*\"$3\":\"\\([^\"]*\\)\".*/\\1/p"
}
# A one-shot command of a gateway image (the root probe or the canary reads),
# with the configuration it serves, no database, no port and no writes.
# Prints what it printed; returns its status (124: it ran out of time).
one_shot() { # image probe|canary configuration
  local image="$1" cli="$2" served="$3"
  [[ "${cli}" =~ ^(probe|canary)$ && -f "${served}" ]] || return 2
  timeout 300 docker run --rm --network sim-g-gateway-egress --read-only \
    --cap-drop=ALL --security-opt=no-new-privileges --user 1000:1000 \
    --memory 256m --memory-swap 256m --pids-limit 128 --tmpfs /tmp:size=16m \
    --env GATEWAY_CONFIG_PATH=/etc/sim-g/gateway.json \
    --volume "${served}:/etc/sim-g/gateway.json:ro" \
    "${image}" node "dist/${cli}-cli.js" 2>/dev/null
}

[[ "${1:-}" =~ ^(preflight|switch|watch)$ ]] || {
  emit ERROR release_aborted release_mode_invalid
  exit 1
}
mode="$1"
install -d -m 0700 "${state_dir}"

if [[ -e /run/sim-g/maintenance ]]; then
  emit WARNING release_skipped maintenance
  exit 0
fi

# --- preflight ------------------------------------------------------------
if [[ "${mode}" == preflight ]]; then
  rm -f "${staged}"
  set +e
  output="$(SIM_G_DEPLOY_STAGE=preflight bash "${watcher}" 2>&1)"
  status=$?
  set -e
  relay "$(grep -v '"msg":"deploy_preflight_' <<<"${output}" || true)"
  if ((status != 0)); then
    emit ERROR release_aborted "preflight_$(reason_of "${output}" watcher_failed)"
    exit 1
  fi
  if ! grep -qF '"msg":"deploy_preflight_ready"' <<<"${output}"; then
    why="$(reason_of "${output}" no_change)"
    case "${why}" in
      no_change | no_pointer | not_windowed) emit INFO release_idle nothing_staged ;;
      *) emit WARNING release_skipped "${why}" ;;
    esac
    exit 0
  fi
  release="$(field_of "${output}" deploy_preflight_ready release)"
  gateway="$(field_of "${output}" deploy_preflight_ready gateway)"
  components="$(field_of "${output}" deploy_preflight_ready components)"
  # A release that ships its configuration names the stored copy; the probe
  # reads that one, as the gateway will.
  probe_config="$(field_of "${output}" deploy_preflight_ready config)"
  probe_config="${probe_config:-${config}}"
  # The watcher names the running gateway's repository at a pinned digest.
  [[ "${release}" =~ ^release:sha256:[0-9a-f]{64}$ && "${gateway%@*}" == "${SIM_G_GATEWAY_IMAGE%@*}" &&
    "${gateway##*@}" =~ ^sha256:[0-9a-f]{64}$ &&
    "${probe_config}" =~ ^/mnt/disks/data/sim-g/config/(gateway|releases/[0-9a-f]{64})\.json$ ]] || {
    emit ERROR release_aborted preflight_unreadable
    exit 1
  }

  # The owner's rule: no release without a daily backup from the last 26 hours.
  now="$(date -u +%s)"
  made="$(cat "${daily_marker}" 2>/dev/null || true)"
  if [[ ! "${made}" =~ ^[0-9]{1,12}$ ]] || ((now - 10#${made} > backup_max_age)); then
    emit ERROR release_aborted backup_stale
    exit 1
  fi

  # The new gateway image's own startup, with no database, port or writes,
  # against the configuration it will serve.
  set +e
  probe="$(one_shot "${gateway}" probe "${probe_config}")"
  status=$?
  set -e
  roots="$(grep -F '"msg":"probe_passed"' <<<"${probe}" | sed -n 's/.*"roots":\([0-9]*\).*/\1/p' | tail -1 || true)"
  if ((status != 0)) || [[ -z "${roots}" ]]; then
    case "${status}" in
      124 | 125) why=probe_unavailable ;;
      *) why="$(reason_of "${probe}" probe_unavailable)" ;;
    esac
    emit ERROR release_aborted "${why}"
    exit 1
  fi

  printf 'release %s\nroots %s\ncomponents %s\nat %s\n' "${release}" "${roots}" "${components}" "$(date -u +%s)" \
    >"${staged}.new"
  mv -f "${staged}.new" "${staged}"
  emit INFO release_preflight_passed "" ",\"roots\":${roots},\"components\":\"${components}\""
  exit 0
fi

# --- switch and watch: what is being released ------------------------------
if [[ "${mode}" == switch ]]; then
  [[ -f "${staged}" ]] || {
    emit INFO release_idle nothing_staged
    exit 0
  }
  source_file="${staged}" too_old="${preflight_ttl}" stale=preflight_stale
else
  # Only a switch that completed is watched; each one once.
  [[ -f "${completed}" ]] || {
    emit INFO release_idle nothing_released
    exit 0
  }
  source_file="${completed}" too_old="${watch_max_age}" stale=watch_stale
fi
release="$(sed -n 's/^release //p' "${source_file}")"
roots="$(sed -n 's/^roots //p' "${source_file}")"
components="$(sed -n 's/^components //p' "${source_file}")"
at="$(sed -n 's/^at //p' "${source_file}")"
rm -f "${source_file}"
start="$(date -u +%s)"
if [[ ! "${release}" =~ ^release:sha256:[0-9a-f]{64}$ || ! "${roots}" =~ ^[0-9]+$ ||
  ! "${at}" =~ ^[0-9]{1,12}$ ]] || ((start - 10#${at} > too_old)); then
  emit ERROR release_aborted "${stale}"
  exit 1
fi

if [[ "${mode}" == switch ]]; then
  # The running images, for the rollback (the watch hour's too).
  : >"${before}"
  for pair in gateway:SIM_G_GATEWAY_IMAGE postgres:SIM_G_POSTGRES_IMAGE edge:SIM_G_EDGE_IMAGE certbot:SIM_G_CERTBOT_IMAGE; do
    image="$(sed -n "s/^${pair#*:}=//p" "${file}")"
    [[ -z "${image}" ]] || printf '%s %s\n' "${pair%%:*}" "${image}" >>"${before}"
  done
  # The served configuration, which a release may replace.
  [[ ! -f "${config}" ]] || printf 'config sha256:%s\n' "$(sha256sum "${config}" | cut -d' ' -f1)" >>"${before}"
elif [[ ! -s "${before}" ]]; then
  emit ERROR release_aborted watch_no_rollback_images
  exit 1
fi
gateway_before="$(sed -n 's/^gateway //p' "${before}")"

# Smoke: the gateway is the image the settings name and healthy; through the
# ingress on this host (so TLS and nginx count), health answers, the MCP
# endpoint is routed (it refuses an anonymous call) and the OAuth metadata is
# served; after a gateway restart, its area report matches the preflight's;
# last, the canary records are found and read through the providers.
failed=""
smoke() { # since
  local image report expected bad count name canary status
  failed=""
  expected="$(sed -n 's/^SIM_G_GATEWAY_IMAGE=//p' "${file}")"
  [[ "$(docker inspect --format '{{.State.Running}} {{.Config.Image}} {{.State.Health.Status}}' \
    sim-g-gateway 2>/dev/null)" == "true ${expected} healthy" ]] || {
    failed=gateway_unhealthy
    return 1
  }
  if [[ -n "${SIM_G_DOMAIN:-}" ]]; then
    local base="https://${SIM_G_DOMAIN}" resolve=(--resolve "${SIM_G_DOMAIN}:443:127.0.0.1")
    [[ "$(curl -s --max-time 10 "${resolve[@]}" -o /dev/null -w '%{http_code}' "${base}/healthz")" == 200 ]] || {
      failed=edge_health
      return 1
    }
    [[ "$(curl -s --max-time 10 "${resolve[@]}" -o /dev/null -w '%{http_code}' \
      "${base}/.well-known/oauth-protected-resource")" == 200 ]] || {
      failed=oauth_metadata
      return 1
    }
    [[ "$(curl -s --max-time 10 "${resolve[@]}" -o /dev/null -w '%{http_code}' -X POST \
      -H 'Content-Type: application/json' --data '{}' "${base}/mcp")" == 401 ]] || {
      failed=mcp_route
      return 1
    }
  fi
  if [[ "${expected}" != "${gateway_before}" || ",${components}," == *,config,* ]]; then
    report="$(docker logs --since "$1" sim-g-gateway 2>&1 | grep -F '"msg":"brain_area_report"' | tail -1 || true)"
    [[ -n "${report}" ]] || {
      failed=area_report_missing
      return 1
    }
    # Every root served: none refused, unresolved, unavailable or suspended,
    # and as many as the preflight probe found.
    bad=0
    for name in refused unresolved unavailable suspendedRoots; do
      count="$(sed -n "s/.*\"${name}\":\([0-9]*\).*/\1/p" <<<"${report}")"
      bad=$((bad + ${count:-1}))
    done
    image=-1
    if ((bad == 0)); then
      image=0
      for count in $(grep -o '"rootsPerArea":{[^}]*}' <<<"${report}" | grep -o ':[0-9][0-9]*' | tr -d :); do
        image=$((image + count))
      done
    fi
    [[ "${image}" == "${roots}" ]] || {
      failed=area_report_mismatch
      return 1
    }
  fi
  set +e
  canary="$(one_shot "${expected}" canary "${config}")"
  status=$?
  set -e
  if ((status != 0)) || ! grep -qE '"msg":"canary_(passed|skipped)"' <<<"${canary}"; then
    failed="$(reason_of "${canary}" canary_unavailable)"
    [[ "${failed}" == canary_* ]] || failed="canary_${failed}"
    return 1
  fi
  return 0
}

# Runs smoke until it passes or the deadline; returns 0 on a pass.
smoke_until() { # deadline since
  while :; do
    smoke "$2" && return 0
    (($(date -u +%s) + smoke_interval <= $1)) || return 1
    sleep "${smoke_interval}"
  done
}

rollback() { # reason
  local why="$1" output status since deadline
  since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  deadline=$(($(date -u +%s) + rollback_limit))
  set +e
  output="$(SIM_G_DEPLOY_STAGE=rollback SIM_G_ROLLBACK_TO="${before}" SIM_G_ROLLBACK_RELEASE="${release}" \
    bash "${watcher}" 2>&1)"
  status=$?
  set -e
  relay "${output}"
  # The watcher restored the images (or found them already restored).
  if { [[ "$(reason_of "${output}" "")" == deploy_rolled_back ]] ||
    { ((status == 0)) && grep -qF '"msg":"deploy_rollback_unneeded"' <<<"${output}"; }; } &&
    smoke_until "${deadline}" "${since}"; then
    emit ERROR release_rolled_back "${why}" ",\"components\":\"${components}\""
    exit 1
  fi
  mkdir -p /run/sim-g
  touch /run/sim-g/maintenance
  emit ERROR release_rollback_failed "${why}" ",\"smoke\":\"${failed:-rollback_watcher}\""
  exit 1
}

# Tester's round: the tool calls the gateway logged between two times. A call
# fails on the server's side when it answered 5xx or the tool reported an
# internal, provider, unknown-outcome or policy-drift error; a refusal, a
# missing record or a throttled call is the caller's business.
tester=not_graded tester_calls=0 tester_failures=0
grade_tester() { # from until (epoch seconds)
  local calls
  calls="$(docker logs --since "$(date -u -d "@$1" +%Y-%m-%dT%H:%M:%SZ)" \
    --until "$(date -u -d "@$2" +%Y-%m-%dT%H:%M:%SZ)" sim-g-gateway 2>&1 |
    grep -F '"msg":"request_completed"' | grep -F '"tool":"' || true)"
  tester_calls="$(grep -c . <<<"${calls}" || true)"
  tester_failures="$(grep -cE '"statusCode":5[0-9][0-9]|"errorCode":"(internal_error|provider_unavailable|outcome_unknown|policy_drift)"' \
    <<<"${calls}" || true)"
  if ((tester_calls == 0)); then
    tester=absent
  elif ((tester_failures >= 2 && tester_failures * 5 > tester_calls)); then
    tester=failed
  else
    tester=passed
  fi
}

# --- watch ----------------------------------------------------------------
if [[ "${mode}" == watch ]]; then
  # Today's clock time in the release time zone, as epoch seconds; without
  # the zone files, the time it would be had the watch started at 01:15.
  clock() { # HH:MM fallback-seconds-after-start
    TZ="${release_tz}" date -d "$1" +%s 2>/dev/null || echo $((start + $2))
  }
  tester_from="${SIM_G_TESTER_FROM_AT:-$(clock 01:30 900)}"
  tester_until="${SIM_G_TESTER_UNTIL_AT:-$(clock 01:50 2100)}"
  end="${SIM_G_WATCH_UNTIL_AT:-$(clock 02:15 3600)}"
  since="$(date -u -d "@${at}" +%Y-%m-%dT%H:%M:%SZ)"
  graded="" misses=0
  while :; do
    if smoke "${since}"; then
      misses=0
    else
      misses=$((misses + 1))
      ((misses < 2)) || rollback "watch_${failed:-smoke}"
    fi
    now="$(date -u +%s)"
    if [[ -z "${graded}" ]] && ((now >= tester_until)); then
      graded=1
      grade_tester "${tester_from}" "${tester_until}"
      [[ "${tester}" != failed ]] || rollback tester_errors
    fi
    ((now + watch_interval < end)) || break
    sleep "${watch_interval}"
  done
  if [[ -z "${graded}" ]] && (($(date -u +%s) >= tester_until)); then
    grade_tester "${tester_from}" "${tester_until}"
    [[ "${tester}" != failed ]] || rollback tester_errors
  fi
  emit INFO release_watch_passed "" ",\"components\":\"${components}\",\"tester\":\"${tester}\",\"tester_calls\":${tester_calls},\"tester_failures\":${tester_failures}"
  exit 0
fi

# --- switch ---------------------------------------------------------------
since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
log="$(mktemp)"
trap 'rm -f "${log}"' EXIT
SIM_G_DEPLOY_STAGE=window bash "${watcher}" >"${log}" 2>&1 &
child=$!
switched=""
while kill -0 "${child}" 2>/dev/null; do
  [[ -n "${switched}" || ! -f "${pending}" ]] || switched="$(date -u +%s)"
  sleep 1
done
set +e
wait "${child}"
status=$?
set -e
output="$(<"${log}")"
relay "${output}"
switched="${switched:-${start}}"

if ((status != 0)); then
  why="$(reason_of "${output}" watcher_failed)"
  case "${why}" in
    deploy_rolled_back | deploy_restart_failed)
      # The watcher put the previous images back itself; confirm they serve.
      smoke_until $(($(date -u +%s) + rollback_limit)) "${since}" && {
        emit ERROR release_rolled_back "${why}" ",\"components\":\"${components}\""
        exit 1
      }
      rollback "${why}"
      ;;
    deploy_rollback_unhealthy | deploy_settings_write_failed) rollback "${why}" ;;
    *)
      # Nothing was switched (pull, backup, image check or migration).
      emit ERROR release_aborted "${why}"
      exit 1
      ;;
  esac
fi
if ! grep -qF '"msg":"deploy_completed"' <<<"${output}"; then
  emit WARNING release_skipped not_applied
  exit 0
fi

if smoke_until $((switched + outage_limit)) "${since}"; then
  outage=$(($(date -u +%s) - switched))
  # For the watch hour (01:15).
  printf 'release %s\nroots %s\ncomponents %s\nat %s\n' "${release}" "${roots}" "${components}" "${switched}" \
    >"${completed}.new"
  mv -f "${completed}.new" "${completed}"
  emit INFO release_completed "" ",\"components\":\"${components}\",\"roots\":${roots},\"outage_seconds\":${outage}"
  exit 0
fi
if (($(date -u +%s) >= switched + outage_limit)); then
  rollback "outage_limit_${failed:-smoke}"
fi
rollback "smoke_${failed:-failed}"
