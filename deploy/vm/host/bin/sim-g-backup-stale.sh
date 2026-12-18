#!/usr/bin/env bash
# The backup tiers' staleness check (recovery point investigation, section 5).
# Usage: sim-g-backup-stale.sh [recent|daily]
#
#  - recent (no argument): run every 15 minutes by sim-g-backup-stale.timer.
#    Reports backup_stale when the last recent-tier success is more than 35
#    minutes old (two consecutive missed runs). Its lines are unchanged.
#  - daily: run hourly by sim-g-backup-daily-stale.timer. Reports
#    backup_stale with "tier":"daily" when the last daily success is more
#    than 26 hours old: the daily timer (09:15 UTC plus up to 15 minutes of
#    random delay) and a slow run fit inside it, a whole missed day does not.
#    An off-VM absence alert cannot do this, because Cloud Monitoring's
#    absence window stops at 23.5 hours; the off-VM recent-tier alert
#    already covers a VM that stops logging altogether.
#
# Either tier is also stale when its marker is missing or invalid. Both stay
# quiet for 35 minutes after boot, whatever the marker says; the uptime check
# covers the outage itself. A missing daily marker stays quiet for 26 hours
# after boot, so a replaced VM does not page before its first daily backup.
# Neither pauses for operator maintenance: a forgotten maintenance file must
# not silence it.
#
# Prints one JSON line; exits 1 when stale.
set -euo pipefail

uptime_file="${SIM_G_UPTIME_FILE:-/proc/uptime}"
grace=2100
# Tolerated clock difference for a marker that appears to be in the future.
skew=300

tier="${1-recent}"
# An empty argument is not "recent": it fails like any other unknown tier.
case "$#:${tier}" in
  0:recent | 1:recent | 1:daily) ;;
  *)
    printf '{"severity":"ERROR","msg":"backup_stale","reason":"invalid_stale_tier"}\n'
    exit 1
    ;;
esac
case "${tier}" in
  recent) threshold=2100 missing_grace=2100 tier_field="" fresh=backup_recent_fresh
    marker="${SIM_G_BACKUP_MARKER:-/var/lib/sim-g/backup-recent.last}" ;;
  daily) threshold=93600 missing_grace=93600 tier_field=',"tier":"daily"' fresh=backup_daily_fresh
    marker="${SIM_G_BACKUP_DAILY_MARKER:-/var/lib/sim-g/backup-daily.last}" ;;
esac

stale() { # reason [age]
  printf '{"severity":"ERROR","msg":"backup_stale"%s,"reason":"%s"%s}\n' "${tier_field}" "$1" "${2:+,\"age_seconds\":$2}"
  exit 1
}
deferred() { # reason
  printf '{"severity":"INFO","msg":"backup_stale_check_deferred"%s,"reason":"%s"}\n' "${tier_field}" "$1"
  exit 0
}

now="$(date -u +%s)"
# An unreadable uptime is not a reason to stay quiet.
uptime="$(cut -d. -f1 "${uptime_file}" 2>/dev/null || true)"
booted=""
[[ "${uptime}" =~ ^[0-9]{1,12}$ ]] && booted=$((10#${uptime}))
[[ -n "${booted}" ]] && ((booted < grace)) && deferred boot_grace

[[ ! -L "${marker}" ]] || stale marker_invalid
if [[ ! -e "${marker}" ]]; then
  # Only the daily tier's grace is longer than the boot grace.
  [[ -n "${booted}" ]] && ((booted < missing_grace)) && deferred awaiting_first_daily
  stale marker_missing
fi
[[ -f "${marker}" ]] || stale marker_invalid
completed="$(head -c 32 "${marker}" 2>/dev/null | tr -d '\n')" || stale marker_invalid
# Exactly what date +%s writes: no sign, no leading zero (never octal).
[[ "${completed}" =~ ^[1-9][0-9]{0,11}$ ]] || stale marker_invalid
age=$((now - completed))
((age >= -skew)) || stale marker_invalid
((age <= threshold)) || stale backup_too_old "${age}"
((age >= 0)) || age=0
printf '{"severity":"INFO","msg":"%s","age_seconds":%s}\n' "${fresh}" "${age}"
