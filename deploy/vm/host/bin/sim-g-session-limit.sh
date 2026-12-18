#!/usr/bin/env bash
# Development runs on demand (owner decision 2026-12-13): it powers itself
# off once nobody has used it for a while, with a longer backstop on its
# whole uptime (14f overrun, 2026-11-13). Run every 5 minutes by
# sim-g-session-limit.timer. Both limits come only from instance metadata
# that Terraform sets on development only:
#
#  - sim-g-idle-minutes: power off once nobody has used the gateway for this
#    many minutes. The idle clock starts at boot and again whenever the
#    gateway container starts (a deploy brings a build to QA). Use is a
#    completed request other than liveness (/healthz), unknown routes, 401
#    answers, OAuth discovery (/.well-known/...) and sign-in renewals
#    (/oauth/token), and, on /mcp, only a tool call (tools/call): uptime
#    checks, the release smoke checks, scanners and ChatGPT's own background
#    traffic (a renewal about every 50 minutes, then a handshake and a tool
#    list; seen 2026-12-14) never keep development awake. A person's first
#    call after a nap is a renewal too, which is why the front door still
#    wakes the VM for one (src/front-door).
#  - sim-g-idle-unused-minutes (optional): the shorter limit while nobody has
#    used development since it booted, counted from boot or the gateway's
#    start, so a wake by a background renewal ends quickly. Use is
#    remembered in /run (emptied at boot) across gateway restarts. Without
#    it, sim-g-idle-minutes applies throughout.
#  - sim-g-session-limit-hours: power off once uptime passes this, whatever
#    the traffic.
#
# On production neither attribute exists and this script does nothing, so
# production never stops itself. Neither limit cuts a deploy, a backup, a
# certificate renewal or a release step short: the VM waits for the next
# check. The operator can keep development up, after the owner approves, by
# writing an RFC 3339 UTC time to /mnt/disks/data/sim-g/session-until
# (root-owned). Powering off from inside the guest stops the instance, so it
# stops billing for the VM; the disks and the data stay. It runs no
# container: it only reads the gateway container's log.
set -euo pipefail

metadata=http://metadata.google.internal/computeMetadata/v1/instance/attributes
until_file=/mnt/disks/data/sim-g/session-until
# Tests point these at stand-ins; on the VM they are the fixed values above.
hours_attribute="${SIM_G_SESSION_ATTRIBUTE:-${metadata}/sim-g-session-limit-hours}"
idle_attribute="${SIM_G_IDLE_ATTRIBUTE:-${metadata}/sim-g-idle-minutes}"
unused_attribute="${SIM_G_IDLE_UNUSED_ATTRIBUTE:-${metadata}/sim-g-idle-unused-minutes}"
until_file="${SIM_G_SESSION_UNTIL:-${until_file}}"
use_file="${SIM_G_USE_FILE:-/run/sim-g/session-last-use}"
uptime_file="${SIM_G_UPTIME_FILE:-/proc/uptime}"
now="${SIM_G_NOW:-$(date -u +%s)}"
poweroff="${SIM_G_POWEROFF:-systemctl poweroff}"
# The reason line is shipped before the VM goes down: the host shipper runs
# once a minute, and the line was lost when power-off followed at once
# (2026-12-13). A moment for the journal, then one shipping run.
poweroff_delay="${SIM_G_POWEROFF_DELAY:-2}"
log_ship="${SIM_G_LOG_SHIP:-systemctl start sim-g-log-ship.service}"
# A routine deploy poll runs every two minutes for a few seconds: look again
# for up to a minute before calling the VM busy, so an overlapping poll does
# not postpone the stop by another check (seen twice on 2026-12-13).
busy_checks="${SIM_G_BUSY_CHECKS:-7}"
busy_pause="${SIM_G_BUSY_PAUSE:-10}"
# Work that must finish before the VM stops.
busy_units=(sim-g-deploy-watch.service sim-g-backup.service sim-g-backup-recent.service
  sim-g-migrate.service sim-g-certificate.service sim-g-release-preflight.service
  sim-g-release-switch.service sim-g-release-watch.service)

attribute() { # url
  curl -sf --max-time 3 -H 'Metadata-Flavor: Google' "$1" || true
}
invalid() { # attribute-name
  printf '{"severity":"ERROR","msg":"session_limit_invalid","attribute":"%s"}\n' "$1"
  exit 1
}

hours="$(attribute "${hours_attribute}")"
idle="$(attribute "${idle_attribute}")"
if [[ -z "${hours}" && -z "${idle}" ]]; then
  exit 0 # no limit: production, or the attributes removed on purpose
fi
if [[ -n "${hours}" ]] && { [[ ! "${hours}" =~ ^[0-9]{1,2}$ ]] || ((10#${hours} < 1)); }; then
  invalid sim-g-session-limit-hours
fi
if [[ -n "${idle}" ]] && { [[ ! "${idle}" =~ ^[0-9]{1,3}$ ]] || ((10#${idle} < 1)); }; then
  invalid sim-g-idle-minutes
fi
unused=""
if [[ -n "${idle}" ]]; then
  unused="$(attribute "${unused_attribute}")"
  if [[ -n "${unused}" ]] && { [[ ! "${unused}" =~ ^[0-9]{1,3}$ ]] || ((10#${unused} < 1)); }; then
    invalid sim-g-idle-unused-minutes
  fi
fi

read -r uptime _ <"${uptime_file}"
uptime="${uptime%.*}"

# An operator extension, only from a root-owned, non-writable-by-others file.
if [[ -f "${until_file}" && ! -L "${until_file}" ]]; then
  read -r owner mode < <(stat -c '%u %a' "${until_file}")
  if [[ "${owner}" == 0 && $((8#${mode} & 8#022)) -eq 0 ]]; then
    stamp="$(head -c 64 "${until_file}" | tr -d '[:space:]')"
    if [[ "${stamp}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]; then
      until="$(date -u -d "${stamp}" +%s 2>/dev/null || true)"
      if [[ -n "${until}" ]] && ((until > now)); then
        printf '{"severity":"INFO","msg":"session_extended","remaining_minutes":%s}\n' "$(((until - now) / 60))"
        exit 0
      fi
    fi
  fi
fi

busy_unit() { # prints the first unit still at work
  local unit
  for unit in "${busy_units[@]}"; do
    case "$(systemctl show --property ActiveState --value "${unit}" 2>/dev/null || true)" in
      activating | deactivating | reloading | refreshing)
        printf '%s' "${unit}"
        return 0
        ;;
    esac
  done
  return 1
}
checks=1
while unit="$(busy_unit)"; do
  if ((checks >= busy_checks)); then
    printf '{"severity":"INFO","msg":"session_busy","unit":"%s"}\n' "${unit}"
    exit 0
  fi
  checks=$((checks + 1))
  sleep "${busy_pause}"
done

power_off() {
  sleep "${poweroff_delay}"
  ${log_ship} || true
  ${poweroff}
}

remaining="" # seconds until the nearer limit
if [[ -n "${hours}" ]]; then
  limit=$((10#${hours} * 3600))
  if ((uptime >= limit)); then
    printf '{"severity":"WARNING","msg":"session_limit_reached","limit_hours":%s}\n' "$((10#${hours}))"
    power_off
    exit 0
  fi
  remaining=$((limit - uptime))
fi

if [[ -n "${idle}" ]]; then
  window=$((10#${idle} * 60))
  # The latest of: boot, the gateway's start, the last use.
  boot=$((now - uptime))
  last="${boot}"
  later() { # time-text
    local at
    # Nothing to read (no gateway container): GNU date would take an empty
    # text as today's midnight, so it must not move the clock.
    [[ -n "$1" ]] || return 0
    at="$(date -u -d "$1" +%s 2>/dev/null || true)"
    if [[ "${at}" =~ ^[0-9]+$ ]] && ((at > last)); then last="${at}"; fi
  }
  later "$(docker inspect --format '{{.State.StartedAt}}' sim-g-gateway 2>/dev/null || true)"
  requests="$(docker logs --since "$((10#${idle}))m" sim-g-gateway 2>&1 |
    grep -F '"msg":"request_completed"' |
    grep -vF -e '"route":"/healthz"' -e '"route":"unmatched"' -e '"statusCode":401' \
      -e '"route":"/oauth/token"' -e '"route":"/.well-known/' || true)"
  used="" # when development was last used, in seconds
  use() { # log lines, oldest first
    local stamp at=""
    [[ -n "$1" ]] || return 0
    stamp="$(tail -n 1 <<<"$1" | sed -n 's/.*"time":"\([0-9T:.Z-]*\)".*/\1/p')"
    [[ -z "${stamp}" ]] || at="$(date -u -d "${stamp}" +%s 2>/dev/null || true)"
    # A request whose time cannot be read was still inside the window.
    [[ "${at}" =~ ^[0-9]+$ ]] || at="${now}"
    if [[ -z "${used}" ]] || ((at > used)); then used="${at}"; fi
  }
  use "$(grep -vF '"route":"/mcp"' <<<"${requests}" || true)"
  use "$(grep -F '"route":"/mcp"' <<<"${requests}" | grep -F '"rpcMethod":"tools/call"' || true)"
  if [[ -n "${unused}" ]]; then
    # Use since boot, kept across gateway restarts: a deploy replaces the
    # container and its log.
    stored=""
    if [[ -f "${use_file}" && ! -L "${use_file}" ]]; then
      read -r stored <"${use_file}" || true
      if [[ "${stored}" =~ ^[0-9]{1,12}$ ]] && ((stored >= boot)); then
        if [[ -z "${used}" ]] || ((stored > used)); then used="${stored}"; fi
      else
        stored=""
      fi
    fi
    if [[ -z "${used}" ]]; then
      window=$((10#${unused} * 60))
    elif [[ "${used}" != "${stored}" ]]; then
      { mkdir -p "$(dirname "${use_file}")" && printf '%s\n' "${used}" >"${use_file}.new" &&
        mv -f "${use_file}.new" "${use_file}"; } 2>/dev/null || true
    fi
  fi
  if [[ -n "${used}" ]] && ((used > last)); then last="${used}"; fi
  idle_for=$((now - last))
  if ((idle_for >= window)); then
    printf '{"severity":"WARNING","msg":"session_idle_reached","idle_minutes":%s}\n' "$((window / 60))"
    power_off
    exit 0
  fi
  if [[ -z "${remaining}" ]] || ((window - idle_for < remaining)); then
    remaining=$((window - idle_for))
  fi
fi

printf '{"severity":"INFO","msg":"session_within_limit","remaining_minutes":%s}\n' "$((remaining / 60))"
