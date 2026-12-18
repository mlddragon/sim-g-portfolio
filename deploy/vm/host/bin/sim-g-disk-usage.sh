#!/usr/bin/env bash
# Disk usage on both disks (VM design section 11), run every 15 minutes by
# sim-g-disk-usage.timer: the data disk (PostgreSQL, backup staging) and the
# boot disk's stateful partition (images, the journal, the log-ship cursor).
#
# Prints one JSON line per disk. Above 80 % used, or unreadable, it reports
# disk_usage_high, which pages through the operational-event alert, and
# exits 1. It runs no container.
set -euo pipefail

threshold=80
data=/mnt/disks/data
boot=/mnt/stateful_partition
# Tests point these at stand-ins; on the VM they are the fixed paths above.
data="${SIM_G_DISK_DATA:-${data}}"
boot="${SIM_G_DISK_BOOT:-${boot}}"

status=0
for entry in "data=${data}" "boot=${boot}"; do
  name="${entry%%=*}"
  path="${entry#*=}"
  # POSIX df: the fifth field of the second line is "NN%".
  used="$(df -P -- "${path}" 2>/dev/null | awk 'NR == 2 { sub("%", "", $5); print $5 }' || true)"
  if [[ ! "${used}" =~ ^[0-9]{1,3}$ ]]; then
    printf '{"severity":"ERROR","msg":"disk_usage_high","disk":"%s","reason":"unreadable"}\n' "${name}"
    status=1
  elif ((10#${used} > threshold)); then
    printf '{"severity":"ERROR","msg":"disk_usage_high","disk":"%s","percent":%s}\n' "${name}" "$((10#${used}))"
    status=1
  else
    printf '{"severity":"INFO","msg":"disk_usage_ok","disk":"%s","percent":%s}\n' "${name}" "$((10#${used}))"
  fi
done
exit "${status}"
