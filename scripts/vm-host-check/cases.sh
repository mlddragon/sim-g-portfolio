#!/usr/bin/env bash
# Behaviour cases for the host scripts, run in the check container after
# run.sh has written them to /etc/sim-g/bin. Real blkid, mkfs.ext4, dd, cmp
# and iptables (in the container's own network namespace) are used where they
# can be; docker, systemctl, curl and the mount tools are stubs that record
# their arguments. Nothing outside the container is touched.
set -euo pipefail

bin=/etc/sim-g/bin
stubs="$(mktemp -d)"
log="${stubs}/calls.log"
export STUB_LOG="${log}"
: >"${log}"
real_path="${PATH}"
failures=0

stub() { # name body
  printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$(basename "$0") $*" >>"${STUB_LOG}"\n%s\n' "$2" \
    >"${stubs}/$1"
  chmod +x "${stubs}/$1"
}
stub blkid 'printf "%b" "${STUB_BLKID_EXPORT:-}"; exit "${STUB_BLKID_STATUS:-0}"'
stub blockdev 'echo "${STUB_DISK_SIZE:-67108864}"'
stub dd '
[[ -z "${STUB_DD_FAIL:-}" ]] || exit 1
count=16777216
for arg in "$@"; do [[ "${arg}" == count=* ]] && count="${arg#count=}"; done
if [[ -n "${STUB_DISK_ZERO:-}" ]]; then head -c "${count}" /dev/zero; else head -c "${count}" /dev/urandom; fi'
stub mkfs.ext4 'exit 0'
stub mount 'exit 0'
stub mountpoint 'exit "${STUB_MOUNTED:-1}"'
stub findmnt 'echo "${STUB_FINDMNT_SOURCE:-}"'
stub curl '
case "$*" in
  *project-id*) [[ -z "${STUB_CURL_FAIL:-}" ]] || exit 22; echo "${STUB_PROJECT:-synthetic-gateway-dev}" ;;
  *service-accounts/default/token*)
    [[ -z "${STUB_TOKEN_FAIL:-}" ]] || exit 22
    echo "{\"access_token\": \"synthetic-token\"}" ;;
  *storage.googleapis.com/upload/*)
    # The backup upload: drain the header config on stdin, report a status.
    cat >/dev/null
    printf "%s" "${STUB_UPLOAD_HTTP:-200}" ;;
  *family-brain-gateway%2Fconfig%2F*)
    # A release'"'"'s gateway configuration, stored under its hash.
    out=""
    while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out="$2"; shift; done
    [[ -n "${out}" ]] && printf "%s" "${STUB_CONFIG_BODY:-}" >"${out}"
    printf "%s" "${STUB_CONFIG_HTTP:-200}" ;;
  *family-brain-gateway%2Frelease.window*)
    # When the release may go live: absent (404) unless a case sets it.
    out=""
    while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out="$2"; shift; done
    [[ -n "${out}" ]] && printf "%s\n" "${STUB_WINDOW:-}" >"${out}"
    printf "%s" "${STUB_WINDOW_HTTP:-404}" ;;
  *--resolve*)
    # The release window smoke checks, through the ingress on this host.
    case "${*: -1}" in
      */healthz) printf "%s" "${STUB_EDGE_HEALTH:-200}" ;;
      */.well-known/oauth-protected-resource) printf "%s" "${STUB_OAUTH_METADATA:-200}" ;;
      */mcp)
        # Unrouted while the container runs STUB_SMOKE_BAD_DIGEST.
        image="$(cat /tmp/stub-container 2>/dev/null || true)"
        if [[ -n "${STUB_SMOKE_BAD_DIGEST:-}" && "${image}" == *"${STUB_SMOKE_BAD_DIGEST}"* ]]; then printf 404
        else printf "%s" "${STUB_MCP:-401}"; fi ;;
      *) printf 000 ;;
    esac ;;
  *family-brain-gateway%2Frelease*)
    # The release pointer: absent (404) unless a case sets one.
    [[ -z "${STUB_POINTER_FAIL:-}" ]] || { printf 000; exit 7; }
    cat >"${STUB_LOG}.config"
    out=""
    while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out="$2"; shift; done
    [[ -n "${out}" ]] && printf "%s\n" "${STUB_RELEASE:-}" >"${out}"
    printf "%s" "${STUB_RELEASE_HTTP:-404}" ;;
  *gateway.digest*)
    [[ -z "${STUB_POINTER_FAIL:-}" ]] || { printf 000; exit 7; }
    cat >"${STUB_LOG}.config"
    out=""
    while [[ $# -gt 0 ]]; do [[ "$1" == -o ]] && out="$2"; shift; done
    [[ -n "${out}" ]] && printf "%s\n" "${STUB_POINTER:-}" >"${out}"
    printf "%s" "${STUB_POINTER_HTTP:-200}" ;;
  *sim-g-session-limit-hours*)
    [[ -n "${STUB_SESSION_HOURS:-}" ]] || exit 22
    echo "${STUB_SESSION_HOURS}" ;;
  *sim-g-idle-minutes*)
    [[ -n "${STUB_IDLE_MINUTES:-}" ]] || exit 22
    echo "${STUB_IDLE_MINUTES}" ;;
  *sim-g-idle-unused-minutes*)
    [[ -n "${STUB_IDLE_UNUSED_MINUTES:-}" ]] || exit 22
    echo "${STUB_IDLE_UNUSED_MINUTES}" ;;
  *sim-g-dns-zone*)
    [[ -n "${STUB_DNS_ZONE:-}" ]] || exit 22
    echo "${STUB_DNS_ZONE}" ;;
  *access-configs/0/external-ip*)
    [[ -z "${STUB_IP_FAIL:-}" ]] || exit 22
    echo "${STUB_EXTERNAL_IP:-203.0.113.7}" ;;
  *dns.googleapis.com/dns/v1/*)
    # Cloud DNS: the zone, its A record set, and creating or patching it.
    cat >"${STUB_LOG}.dns-config"
    method=GET out="" data=""
    while [[ $# -gt 0 ]]; do
      case "$1" in -X) method="$2" ;; -o) out="$2" ;; --data) data="$2" ;; esac
      shift
    done
    printf "%s\n" "dns ${method} ${data}" >>"${STUB_LOG}"
    url="${*: -1}"
    case "${method}" in
      GET)
        if [[ "${STUB_DNS_ZONE_HTTP:-200}" != 200 ]]; then printf "%s" "${STUB_DNS_ZONE_HTTP}"; exit 0; fi
        if [[ -n "${STUB_DNS_RECORD:-}" ]]; then
          printf "{\n \"name\": \"gateway-dev.sim-g.test.\",\n \"dnsName\": \"gateway-dev.sim-g.test.\",\n \"rrdatas\": [\n  \"%s\"\n ]\n}\n" "${STUB_DNS_RECORD}" >"${out}"
          printf 200
        else
          printf "{\n \"dnsName\": \"gateway-dev.sim-g.test.\"\n}\n" >"${out}"
          # The zone exists; its A record does not.
          if [[ -e /tmp/stub-dns-zone-read ]]; then printf 404; else touch /tmp/stub-dns-zone-read; printf 200; fi
        fi ;;
      *) printf "{}" >"${out}"; printf "%s" "${STUB_DNS_WRITE_HTTP:-200}" ;;
    esac ;;
  *) exit 22 ;;
esac'
stub docker-credential-gcr 'exit "${STUB_GCR_STATUS:-0}"'
stub systemctl '
case "$*" in
  # One unit still running (STUB_ACTIVE_UNIT), for the session limit.
  "show --property ActiveState --value ${STUB_ACTIVE_UNIT:-none}") echo activating; exit 0 ;;
  "show --property ActiveState --value sim-g-backup-recent.service")
    # Running for STUB_BUSY_CHECKS checks, then done (a file counts them).
    n="$(cat /tmp/stub-busy 2>/dev/null || echo 0)"; echo $((n + 1)) >/tmp/stub-busy
    if [[ "${n}" -lt "${STUB_BUSY_CHECKS:-0}" ]]; then echo activating; else echo inactive; fi
    [[ -z "${STUB_MAINTENANCE_DURING_WAIT:-}" ]] || { mkdir -p /run/sim-g; touch /run/sim-g/maintenance; }
    exit 0 ;;
  "show --property ActiveState --value "*) echo inactive; exit 0 ;;
  "show --property LoadState --value "*)
    [[ " ${STUB_UNLOADED:-} " == *" ${*: -1} "* ]] && { echo not-found; exit 0; }
    echo loaded; exit 0 ;;
  "stop "*" ${STUB_UNLOADED:-none} "* | "stop "*" ${STUB_UNLOADED:-none}") exit 5 ;;
  "reboot") [[ -z "${STUB_SYSTEMCTL_REBOOT_FAIL:-}" ]] || exit 1; exit 0 ;;
  "is-active --quiet sim-g-postgres.service") [[ -z "${STUB_POSTGRES_DOWN:-}" ]] || exit 3; exit 0 ;;
  "restart sim-g-gateway.service")
    # "once": only the first restart fails, so the rollback restart succeeds.
    if [[ "${STUB_RESTART_FAIL:-}" == once && ! -e /tmp/stub-restart-failed ]]; then
      touch /tmp/stub-restart-failed
      exit 1
    fi
    [[ -z "${STUB_RESTART_FAIL:-}" || "${STUB_RESTART_FAIL}" == once ]] || exit 1
    # The restarted container runs the image the settings now name.
    sed -n "s/^SIM_G_GATEWAY_IMAGE=//p" /mnt/disks/data/sim-g/host.env >/tmp/stub-container
    exit 0 ;;
  "restart sim-g-postgres.service sim-g-gateway.service")
    if [[ "${STUB_PG_RESTART_FAIL:-}" == once && ! -e /tmp/stub-pg-restart-failed ]]; then
      touch /tmp/stub-pg-restart-failed
      exit 1
    fi
    [[ -z "${STUB_PG_RESTART_FAIL:-}" || "${STUB_PG_RESTART_FAIL}" == once ]] || exit 1
    sed -n "s/^SIM_G_POSTGRES_IMAGE=//p" /mnt/disks/data/sim-g/host.env >/tmp/stub-container-sim-g-postgres
    sed -n "s/^SIM_G_GATEWAY_IMAGE=//p" /mnt/disks/data/sim-g/host.env >/tmp/stub-container
    exit 0 ;;
  "restart sim-g-edge.service")
    [[ -z "${STUB_EDGE_RESTART_FAIL:-}" ]] || exit 1
    sed -n "s/^SIM_G_EDGE_IMAGE=//p" /mnt/disks/data/sim-g/host.env >/tmp/stub-container-sim-g-edge
    exit 0 ;;
esac
exit "${STUB_SYSTEMCTL_STATUS:-0}"'
stub docker '
if [[ "$1 $2" == "network inspect" ]]; then
  name="${*: -1}"
  for entry in ${STUB_NETWORKS:-}; do
    if [[ "${entry%%=*}" == "${name}" ]]; then
      printf "%s\n" "${entry#*=}" | tr "," " "
      exit 0
    fi
  done
  exit 1
fi
if [[ "$1" == run && "$*" == *migration-cli* && -n "${STUB_MAINTENANCE_DURING_MIGRATION:-}" ]]; then
  mkdir -p /run/sim-g && touch /run/sim-g/maintenance
fi
# The release window root probe of a new gateway image.
if [[ "$1" == run && "$*" == *probe-cli.js* ]]; then
  if [[ -n "${STUB_PROBE_OUTPUT+set}" ]]; then printf "%s\n" "${STUB_PROBE_OUTPUT}"
  else printf "%s\n" "{\"msg\":\"probe_passed\",\"roots\":3}"; fi
  exit "${STUB_PROBE_STATUS:-0}"
fi
# The release canary: reads through the serving gateway image.
if [[ "$1" == run && "$*" == *canary-cli.js* ]]; then
  if [[ -n "${STUB_CANARY_BAD_DIGEST:-}" && "$*" == *"${STUB_CANARY_BAD_DIGEST}"* ]]; then
    printf "%s\n" "{\"msg\":\"canary_failed\",\"reason\":\"canary_drive_fetch_missing\"}"
    exit 1
  fi
  if [[ -n "${STUB_CANARY_OUTPUT+set}" ]]; then printf "%s\n" "${STUB_CANARY_OUTPUT}"
  else printf "%s\n" "{\"msg\":\"canary_passed\",\"checks\":4}"; fi
  exit "${STUB_CANARY_STATUS:-0}"
fi
# When the gateway container started (for the idle clock of the session limit).
if [[ "$*" == "inspect --format {{.State.StartedAt}} sim-g-gateway" ]]; then
  [[ -n "${STUB_GATEWAY_STARTED:-}" ]] || exit 1
  printf "%s\n" "${STUB_GATEWAY_STARTED}"
  exit 0
fi
# The gateway log since a restart: its area report.
if [[ "$1" == logs ]]; then
  if [[ -n "${STUB_GATEWAY_LOGS+set}" ]]; then printf "%s\n" "${STUB_GATEWAY_LOGS}"
  else printf "%s\n" "{\"msg\":\"brain_area_report\",\"rootsPerArea\":{\"notion.family_shared\":2,\"drive.family_shared\":1},\"refused\":0,\"unresolved\":0,\"unavailable\":0,\"suspendedRoots\":0}"; fi
  exit 0
fi
if [[ "$1" == run && -n "${STUB_DOCKER_RUN_FAIL:-}" ]]; then exit "${STUB_DOCKER_RUN_FAIL}"; fi
# The deploy watcher checks a new certbot and nginx image.
if [[ "$1" == run && "$*" == *" --version"* ]]; then exit "${STUB_CERTBOT_CHECK:-0}"; fi
if [[ "$1" == run && "$*" == *" -t -q -c "* ]]; then exit "${STUB_NGINX_TEST:-0}"; fi
# A PostgreSQL image names its major version (the upstream images set it).
if [[ "$1 $2" == "image inspect" ]]; then
  printf "PATH=/usr/local/bin\nPG_MAJOR=%s\n" "${STUB_PG_MAJOR-17}"
  exit 0
fi
# certbot: writes the chain it "obtained" (STUB_CERTBOT_CHAIN), if any.
if [[ "$1" == run && "$*" == *certonly* && -n "${STUB_CERTBOT_CHAIN:-}" ]]; then
  live="/mnt/disks/data/sim-g/edge/certs/live/${SIM_G_DOMAIN}"
  mkdir -p "${live}"
  printf "%s\n" "${STUB_CERTBOT_CHAIN}" >"${live}/fullchain.pem"
  printf "synthetic key\n" >"${live}/privkey.pem"
fi
if [[ "$1" == exec ]]; then [[ -n "${STUB_EXEC_READY:-}" ]] && exit 0; exit 2; fi
# The PostgreSQL container appears only after STUB_CONTAINER_ABSENT_CHECKS
# checks (its image is still being pulled).
if [[ "$1 $2" == "container inspect" ]]; then
  n="$(cat /tmp/stub-absent 2>/dev/null || echo 0)"; echo $((n + 1)) >/tmp/stub-absent
  [[ "${n}" -ge "${STUB_CONTAINER_ABSENT_CHECKS:-0}" ]] || exit 1
  exit 0
fi
# The backup encryption container: the dump in, an age file out.
if [[ "$1" == run && "$*" == *"age --encrypt"* ]]; then
  cat >/dev/null
  printf "age-encryption.org/v1\nsynthetic ciphertext\n"
  exit 0
fi
if [[ "$1" == pull && -n "${STUB_PULL_FAIL:-}" ]]; then exit 1; fi
if [[ "$1 $2" == "image ls" ]]; then printf "%s\n" ${STUB_IMAGES:-}; exit 0; fi
if [[ "$1 $2" == "image rm" && -n "${STUB_RM_FAIL:-}" ]]; then exit 1; fi
if [[ "$1" == inspect && ( "${*: -1}" == sim-g-postgres || "${*: -1}" == sim-g-edge ) ]]; then
  # PostgreSQL and the ingress: running unless they run the bad digest.
  image="$(cat "/tmp/stub-container-${*: -1}" 2>/dev/null || true)"
  if [[ -n "${STUB_BAD_DIGEST:-}" && "${image}" == *"${STUB_BAD_DIGEST}"* ]]; then
    echo "false ${image} 2026-12-04T00:00:00Z"
  else
    echo "true ${image} 2026-12-04T00:00:00Z"
  fi
  exit 0
fi
if [[ "$1" == inspect ]]; then
  # The running container: healthy unless it runs the bad digest.
  image="$(cat /tmp/stub-container 2>/dev/null || true)"
  if [[ -n "${STUB_ALWAYS_UNHEALTHY:-}" ]] ||
    { [[ -n "${STUB_BAD_DIGEST:-}" ]] && [[ "${image}" == *"${STUB_BAD_DIGEST}"* ]]; }; then
    echo "true ${image} unhealthy"
  else
    echo "true ${image} healthy"
  fi
fi
exit 0'
export PATH="${stubs}:${PATH}"

# Runs one command; records its stdout and exit status.
# Every line any case printed, so the log shipper's shape can be checked
# against all of them at the end.
printed="${stubs}/printed.log"
: >"${printed}"
run() {
  : >"${log}"
  set +e
  output="$(env "$@" 2>/dev/null)"
  status=$?
  set -e
  printf '%s\n' "${output}" >>"${printed}"
}
check() { # description condition...
  local description="$1"
  shift
  if "$@"; then
    echo "ok   ${description}"
  else
    echo "FAIL ${description}" >&2
    echo "     status=${status:-} output=${output:-}" >&2
    sed 's/^/     call: /' "${log}" >&2 || true
    failures=$((failures + 1))
  fi
}
succeeded() { [[ "${status}" -eq 0 ]]; }
reason() { [[ "${status}" -ne 0 && "${output}" == *"\"reason\":\"$1\""* ]]; }
called() { grep -qF -- "$1" "${log}"; }
not_called() { ! grep -qF -- "$1" "${log}"; }
calls() { grep -cF -- "$1" "${log}" || true; }
fails() { ! "$@"; }

# --- data disk: the blank test, with the real tools ------------------------
images="$(mktemp -d)"
blank() ( PATH="${real_path}" && source "${bin}/sim-g-data-disk.sh" && blank_disk "$1" )

head -c $((64 << 20)) /dev/zero >"${images}/zero.img"
check "blank test: an all-zero disk is blank" blank "${images}/zero.img"

cp "${images}/zero.img" "${images}/tail.img"
printf 'EFI PART' | PATH="${real_path}" dd of="${images}/tail.img" bs=1 seek=$(((64 << 20) - 512)) conv=notrunc status=none
check "blank test: data near the end (a backup GPT) is not blank" \
  fails blank "${images}/tail.img"

head -c $((64 << 20)) /dev/zero >"${images}/ext4.img"
PATH="${real_path}" mkfs.ext4 -q -F -L sim-g-data "${images}/ext4.img"
# One byte of the primary superblock changed, as a torn write might leave it.
printf '\xff' | PATH="${real_path}" dd of="${images}/ext4.img" bs=1 seek=$((1024 + 0x78)) conv=notrunc status=none
set +e
PATH="${real_path}" blkid -p -o export "${images}/ext4.img" >/dev/null 2>&1
probe_status=$?
set -e
check "blank test: real blkid reports a damaged ext4 as having no signature (exit 2)" \
  test "${probe_status}" -eq 2
check "blank test: a damaged ext4 is still not blank, so it is never formatted" \
  fails blank "${images}/ext4.img"

# A filesystem whose first 16 MiB were wiped still has backup superblocks
# further in, for 1 KiB blocks (8 MiB groups) and 4 KiB blocks (128 MiB).
for block in 1024 4096; do
  truncate -s 512M "${images}/wiped-${block}.img"
  PATH="${real_path}" mkfs.ext4 -q -F -b "${block}" -L sim-g-data "${images}/wiped-${block}.img"
  PATH="${real_path}" dd if=/dev/zero of="${images}/wiped-${block}.img" bs=1M count=16 \
    conv=notrunc status=none
  set +e
  PATH="${real_path}" blkid -p -o export "${images}/wiped-${block}.img" >/dev/null 2>&1
  probe_status=$?
  set -e
  check "blank test: real blkid finds nothing on an ext4 (${block}-byte blocks) with a wiped head" \
    test "${probe_status}" -eq 2
  check "blank test: its backup superblocks make it not blank" fails blank "${images}/wiped-${block}.img"
done

truncate -s $(((64 << 20) + 512)) "${images}/unaligned.img"
printf 'EFI PART' | PATH="${real_path}" dd of="${images}/unaligned.img" bs=1 seek=$((64 << 20)) \
  conv=notrunc status=none
check "blank test: data in the last sector of an unaligned disk is not blank" \
  fails blank "${images}/unaligned.img"

head -c $((1 << 20)) /dev/zero >"${images}/small.img"
check "blank test: a disk too small to check is not blank" \
  fails blank "${images}/small.img"
check "blank test: an unreadable disk is not blank" \
  fails blank "${images}/missing.img"

# --- data disk: every outcome of the script ------------------------------
device=/dev/disk/by-id/google-sim-g-data
mkdir -p "$(dirname "${device}")"
rm -f "${device}"
run bash "${bin}/sim-g-data-disk.sh"
check "data disk: a missing device fails" reason data_disk_missing
check "data disk: a missing device is never formatted" not_called mkfs.ext4

mknod "${device}" b 7 200
run STUB_BLKID_STATUS=2 STUB_DISK_ZERO=1 bash "${bin}/sim-g-data-disk.sh"
check "data disk: a blank disk is formatted and mounted" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"formatted\":true"* ]]' "${status}" "${output}"
check "data disk: formatted with the label" called "mkfs.ext4 -q -L sim-g-data"
check "data disk: mounted nodev,nosuid,noexec" \
  called "mount -o nodev,nosuid,noexec ${device} /mnt/disks/data"

run STUB_BLKID_STATUS=2 bash "${bin}/sim-g-data-disk.sh"
check "data disk: no signature but data present fails" reason data_disk_not_blank
check "data disk: no signature but data present is never formatted" not_called mkfs.ext4

run STUB_BLKID_STATUS=2 STUB_DD_FAIL=1 bash "${bin}/sim-g-data-disk.sh"
check "data disk: a read error fails" reason data_disk_not_blank
check "data disk: a read error is never formatted" not_called mkfs.ext4

run STUB_BLKID_EXPORT='TYPE=ext4\nLABEL=sim-g-data\n' bash "${bin}/sim-g-data-disk.sh"
check "data disk: an existing filesystem is mounted" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"formatted\":false"* ]]' "${status}" "${output}"
check "data disk: an existing filesystem is never formatted" not_called mkfs.ext4
check "data disk: postgres directory belongs to uid 70" \
  bash -c '[[ "$(stat -c "%u %a" /mnt/disks/data/postgres)" == "70 700" ]]'

run STUB_BLKID_EXPORT='TYPE=xfs\nLABEL=sim-g-data\n' bash "${bin}/sim-g-data-disk.sh"
check "data disk: another filesystem type fails" reason data_disk_unexpected_filesystem
check "data disk: another filesystem type is never formatted" not_called mkfs.ext4
check "data disk: another filesystem type is never mounted" not_called "mount -o"

run STUB_BLKID_EXPORT='TYPE=ext4\nLABEL=other\n' bash "${bin}/sim-g-data-disk.sh"
check "data disk: a foreign label fails" reason data_disk_unexpected_label
check "data disk: a foreign label is never formatted" not_called mkfs.ext4

run STUB_BLKID_EXPORT='PTTYPE=gpt\n' bash "${bin}/sim-g-data-disk.sh"
check "data disk: a partition table fails" reason data_disk_unexpected_filesystem
check "data disk: a partition table is never formatted" not_called mkfs.ext4

for code in 4 8; do
  run STUB_BLKID_STATUS="${code}" bash "${bin}/sim-g-data-disk.sh"
  check "data disk: blkid exit ${code} fails" reason data_disk_probe_failed
  check "data disk: blkid exit ${code} is never formatted" not_called mkfs.ext4
done

run STUB_MOUNTED=0 STUB_FINDMNT_SOURCE="${device}" STUB_BLKID_STATUS=2 STUB_DISK_ZERO=1 \
  bash "${bin}/sim-g-data-disk.sh"
check "data disk: its own existing mount is kept" succeeded
check "data disk: its own existing mount is never formatted" not_called mkfs.ext4

run STUB_MOUNTED=0 STUB_FINDMNT_SOURCE=tmpfs bash "${bin}/sim-g-data-disk.sh"
check "data disk: something else mounted there fails" reason data_disk_unexpected_mount
check "data disk: something else mounted there is never prepared" \
  bash -c '[[ $0 -ne 0 ]]' "${status}"

# --- docker networks -----------------------------------------------------
run bash "${bin}/sim-g-networks.sh"
check "networks: missing networks are created" succeeded
for spec in \
  "172.31.250.0/28 --opt com.docker.network.bridge.name=sim-g-int0 --opt com.docker.network.driver.mtu=1460 --internal sim-g-internal" \
  "172.31.250.16/28 --opt com.docker.network.bridge.name=sim-g-gw0 --opt com.docker.network.driver.mtu=1460 sim-g-gateway-egress" \
  "172.31.250.32/28 --opt com.docker.network.bridge.name=sim-g-edge0 --opt com.docker.network.driver.mtu=1460 sim-g-edge-egress"; do
  check "networks: ${spec##* } has its subnet, bridge name and MTU" \
    called "docker network create --driver bridge --subnet ${spec}"
done

matching='sim-g-internal=172.31.250.0/28,true,false,sim-g-int0,1460 sim-g-gateway-egress=172.31.250.16/28,false,false,sim-g-gw0,1460 sim-g-edge-egress=172.31.250.32/28,false,false,sim-g-edge0,1460'
run STUB_NETWORKS="${matching}" bash "${bin}/sim-g-networks.sh"
check "networks: matching networks are kept" succeeded
check "networks: matching networks are not recreated" not_called "network create"

run STUB_NETWORKS="${matching/28,true/28,false}" bash "${bin}/sim-g-networks.sh"
check "networks: an internal bridge with egress fails" reason network_mismatch_sim-g-internal
run STUB_NETWORKS="${matching/16\/28,false,false/16\/28,false,true}" bash "${bin}/sim-g-networks.sh"
check "networks: an IPv6-enabled bridge fails" reason network_mismatch_sim-g-gateway-egress
run STUB_NETWORKS="${matching/sim-g-gw0/docker7}" bash "${bin}/sim-g-networks.sh"
check "networks: another bridge name fails" reason network_mismatch_sim-g-gateway-egress
run STUB_NETWORKS="${matching/sim-g-edge0,1460/sim-g-edge0,1500}" bash "${bin}/sim-g-networks.sh"
check "networks: another MTU fails" reason network_mismatch_sim-g-edge-egress

# --- metadata-server isolation, with the real iptables -------------------
ipt() { PATH="${real_path}" iptables -w "$@"; }
firewall() { run PATH="${real_path}" bash "${bin}/sim-g-firewall.sh"; }
expected='-N SIM-G-METADATA
-A SIM-G-METADATA -p udp -m udp --dport 53 -j RETURN
-A SIM-G-METADATA -p tcp -m tcp --dport 53 -j RETURN
-A SIM-G-METADATA ! -i sim-g-gw0 -j DROP
-A SIM-G-METADATA ! -s 172.31.250.16/28 -j DROP'
jumps() { ipt -S DOCKER-USER | grep -cF -- '-d 169.254.169.254/32 -j SIM-G-METADATA' || true; }

firewall
check "firewall: a missing DOCKER-USER chain fails closed" reason firewall_chain_missing

ipt -N DOCKER-USER
firewall
check "firewall: the rules are installed" succeeded
check "firewall: the metadata chain holds exactly the reviewed rules" \
  bash -c '[[ "$(PATH=$1 iptables -w -S SIM-G-METADATA)" == "$2" ]]' _ "${real_path}" "${expected}"
check "firewall: DOCKER-USER sends metadata traffic to it once" test "$(jumps)" -eq 1

firewall
check "firewall: a second run succeeds" succeeded
check "firewall: a second run adds nothing" test "$(jumps)" -eq 1

ipt -I DOCKER-USER 1 -j ACCEPT
firewall
check "firewall: a rule ahead of the metadata jump fails closed" reason firewall_jump_not_first
ipt -D DOCKER-USER 1

ipt -D SIM-G-METADATA 3
firewall
check "firewall: an altered metadata chain fails closed" reason firewall_rules_mismatch

# The ingress connection limits (nginx's published ports), from a clean slate.
ipt -F DOCKER-USER
for chain in SIM-G-METADATA SIM-G-INGRESS; do ipt -F "${chain}" 2>/dev/null || true; ipt -X "${chain}" 2>/dev/null || true; done
ingress='-N SIM-G-INGRESS
-A SIM-G-INGRESS -m conntrack --ctstate NEW -m hashlimit --hashlimit-above 20/sec --hashlimit-burst 40 --hashlimit-mode srcip --hashlimit-name sim-g-ingress -j DROP
-A SIM-G-INGRESS -m conntrack --ctstate NEW -m connlimit --connlimit-above 32 --connlimit-mask 32 --connlimit-saddr -j DROP'
ingress_jumps() { ipt -S DOCKER-USER | grep -cF -- '-d 172.31.250.32/28 -p tcp -m multiport --dports 8080,8443 -j SIM-G-INGRESS' || true; }
firewall
check "firewall: the ingress limits are installed" succeeded
check "firewall: the ingress chain holds exactly the reviewed rules" \
  bash -c '[[ "$(PATH=$1 iptables -w -S SIM-G-INGRESS)" == "$2" ]]' _ "${real_path}" "${ingress}"
check "firewall: only nginx's published ports jump to it, once" test "$(ingress_jumps)" -eq 1
check "firewall: the metadata jump stays first and the ingress jump second" bash -c '
  rules="$(PATH=$1 iptables -w -S DOCKER-USER)"
  [[ "$(sed -n 2p <<<"${rules}")" == *"-j SIM-G-METADATA" && "$(sed -n 3p <<<"${rules}")" == *"-j SIM-G-INGRESS" ]]' _ "${real_path}"
firewall
check "firewall: a second run adds no ingress jump" test "$(ingress_jumps)" -eq 1

ipt -D SIM-G-INGRESS 2
firewall
check "firewall: an altered ingress chain fails closed" reason firewall_rules_mismatch
ipt -A SIM-G-INGRESS -m conntrack --ctstate NEW -m connlimit --connlimit-above 32 --connlimit-mask 32 --connlimit-saddr -j DROP

ipt -I DOCKER-USER 2 -j ACCEPT
firewall
check "firewall: a rule between the jumps fails closed" reason firewall_ingress_jump_not_second
ipt -D DOCKER-USER 2

# --- host settings -------------------------------------------------------
env_file=/mnt/disks/data/sim-g/host.env
mkdir -p "$(dirname "${env_file}")"
digest="sha256:$(printf '%064d' 0)"
registry=us-central1-docker.pkg.dev
gateway_image="${registry}/synthetic-gateway-dev/sim-g/family-brain-gateway@${digest}"
postgres_image="${registry}/synthetic-gateway-dev/sim-g/sim-g-postgres@${digest}"
edge_image="${registry}/synthetic-gateway-dev/sim-g/nginx-unprivileged@${digest}"
certbot_image="${registry}/synthetic-gateway-dev/sim-g/certbot@${digest}"
recipient="age1$(printf 'q%.0s' {1..58})"
settings=("SIM_G_GATEWAY_IMAGE=${gateway_image}" "SIM_G_POSTGRES_IMAGE=${postgres_image}"
  SIM_G_BACKUP_BUCKET=synthetic-gateway-dev-sim-g-backups "SIM_G_BACKUP_RECIPIENT=${recipient}"
  "SIM_G_EDGE_IMAGE=${edge_image}" "SIM_G_CERTBOT_IMAGE=${certbot_image}"
  SIM_G_DOMAIN=gateway-dev.sim-g.test)
write_settings() {
  rm -f "${env_file}"
  { printf '# synthetic host settings\n\n'; printf '%s\n' "${settings[@]}" "$@"; } >"${env_file}"
  chmod 0600 "${env_file}"
}
probe=/tmp/print-settings.sh
printf '#!/usr/bin/env bash\nenv | grep -E "^(SIM_G_|HOME=)" | sort\n' >"${probe}"
with_settings() { run "$@" bash "${bin}/sim-g-host-env.sh" "${probe}"; }

write_settings
with_settings
check "host settings: valid settings pass" succeeded
check "host settings: they reach the command" \
  bash -c '[[ $0 == *"SIM_G_GATEWAY_IMAGE=$1"* && $0 == *"SIM_G_BACKUP_RECIPIENT=$2"* ]]' \
  "${output}" "${gateway_image}" "${recipient}"
check "host settings: the validated project reaches the command" \
  bash -c '[[ $0 == *"SIM_G_PROJECT=synthetic-gateway-dev"* ]]' "${output}"
check "host settings: the recent backup bucket is derived from the project" \
  bash -c '[[ $0 == *"SIM_G_RECENT_BACKUP_BUCKET=synthetic-gateway-dev-sim-g-recent-backups"* ]]' "${output}"
check "host settings: docker gets a writable home" \
  bash -c '[[ $0 == *"HOME=/var/lib/sim-g/home"* ]]' "${output}"
check "host settings: Artifact Registry pulls are configured" \
  called "docker-credential-gcr configure-docker --registries=${registry}"
mkdir -p /var/lib/sim-g/home/.docker
printf '{\n  "credHelpers": {\n    "%s": "gcr"\n  }\n}\n' "${registry}" \
  >/var/lib/sim-g/home/.docker/config.json
with_settings
check "host settings: an existing registry set-up is not rewritten" not_called configure-docker
rm -rf /var/lib/sim-g/home/.docker

chmod 0620 "${env_file}"
with_settings
check "host settings: a group-writable file fails" reason host_env_insecure
check "host settings: an insecure file never runs the command" bash -c '[[ $0 != *SIM_G_* ]]' "${output}"

write_settings
chown 1000 "${env_file}"
with_settings
check "host settings: a file not owned by root fails" reason host_env_insecure

write_settings
mv "${env_file}" "${env_file}.real"
ln -s "${env_file}.real" "${env_file}"
with_settings
check "host settings: a symlink fails" reason host_env_missing
rm -f "${env_file}" "${env_file}.real"

write_settings 'LD_PRELOAD=/tmp/x.so'
with_settings
check "host settings: an unexpected key fails" reason host_env_unexpected_key

write_settings 'SIM_G_RECENT_BACKUP_BUCKET=another-project-x-sim-g-recent-backups'
with_settings
check "host settings: the recent bucket cannot be set in the file" reason host_env_unexpected_key

write_settings 'BASH_ENV=/tmp/x.sh'
with_settings
check "host settings: BASH_ENV is refused" reason host_env_unexpected_key

write_settings "SIM_G_BACKUP_BUCKET=synthetic-gateway-dev-sim-g-backups"
with_settings
check "host settings: a repeated key fails" reason host_env_duplicate_key

settings[0]="SIM_G_GATEWAY_IMAGE=\"${gateway_image}\""
write_settings
with_settings
check "host settings: a quoted value fails" reason host_env_malformed
settings[0]="SIM_G_GATEWAY_IMAGE=${gateway_image}"

settings[0]="SIM_G_GATEWAY_IMAGE=${gateway_image%@*}:latest"
write_settings
with_settings
check "host settings: a tag instead of a digest fails" reason gateway_image_not_pinned
settings[0]="SIM_G_GATEWAY_IMAGE=${gateway_image}"

settings[1]="SIM_G_POSTGRES_IMAGE=${registry}/another-project-x/sim-g/sim-g-postgres@${digest}"
write_settings
with_settings
check "host settings: an image from another project fails" reason postgres_image_not_pinned
settings[1]="SIM_G_POSTGRES_IMAGE=postgres@${digest}"
write_settings
with_settings
check "host settings: an image outside Artifact Registry fails" reason postgres_image_not_pinned
settings[1]="SIM_G_POSTGRES_IMAGE=${postgres_image}"

settings[2]=SIM_G_BACKUP_BUCKET=another-project-x-sim-g-backups
write_settings
with_settings
check "host settings: another project's bucket fails" reason invalid_backup_bucket
settings[2]=SIM_G_BACKUP_BUCKET=synthetic-gateway-dev-sim-g-backups

settings[3]=SIM_G_BACKUP_RECIPIENT=AGE-SECRET-KEY-1
write_settings
with_settings
check "host settings: a non-recipient key fails" reason invalid_backup_recipient
settings[3]="SIM_G_BACKUP_RECIPIENT=${recipient}"

settings[4]="SIM_G_EDGE_IMAGE=nginxinc/nginx-unprivileged@${digest}"
write_settings
with_settings
check "host settings: an ingress image outside Artifact Registry fails" reason edge_image_not_pinned
settings[4]="SIM_G_EDGE_IMAGE=${edge_image}"

settings[5]="SIM_G_CERTBOT_IMAGE=${certbot_image%@*}:v5"
write_settings
with_settings
check "host settings: a certbot tag instead of a digest fails" reason certbot_image_not_pinned
settings[5]="SIM_G_CERTBOT_IMAGE=${certbot_image}"

for bad in Gateway.sim-g.test localhost -lead.sim-g.test 'sim-g.test.' a..b.test; do
  settings[6]="SIM_G_DOMAIN=${bad}"
  write_settings
  with_settings
  check "host settings: the host name ${bad} fails" reason invalid_domain
done
settings[6]=SIM_G_DOMAIN=gateway-dev.sim-g.test

settings_without_ingress=("${settings[@]:0:4}")
rm -f "${env_file}"
{ printf '%s\n' "${settings_without_ingress[@]}"; } >"${env_file}"
chmod 0600 "${env_file}"
with_settings
check "host settings: the ingress settings are optional for the other units" succeeded

write_settings
with_settings
check "host settings: terms not yet agreed are allowed" succeeded
check "host settings: the ingress settings reach the command" \
  bash -c '[[ $0 == *"SIM_G_DOMAIN=gateway-dev.sim-g.test"* && $0 == *"SIM_G_EDGE_IMAGE=$1"* && $0 == *"SIM_G_ACME_TERMS="* ]]' \
  "${output}" "${edge_image}"
write_settings SIM_G_ACME_TERMS=yes
with_settings
check "host settings: terms other than agreed fail" reason invalid_acme_terms
write_settings SIM_G_ACME_TERMS=agreed
with_settings
check "host settings: agreed terms pass" succeeded

write_settings
with_settings STUB_CURL_FAIL=1
check "host settings: an unknown project fails closed" reason metadata_project_unavailable
with_settings STUB_GCR_STATUS=1
check "host settings: a registry set-up failure fails closed" reason registry_auth_failed

# --- backup tiers (recovery point investigation, section 5) ----------------
marker=/var/lib/sim-g/backup-recent.last
daily_marker=/var/lib/sim-g/backup-daily.last
daily_bucket=synthetic-gateway-dev-sim-g-backups
recent_bucket=synthetic-gateway-dev-sim-g-recent-backups
backup_settings=("SIM_G_BACKUP_BUCKET=${daily_bucket}" "SIM_G_BACKUP_RECIPIENT=${recipient}"
  "SIM_G_POSTGRES_IMAGE=${postgres_image}")
backup=(env "${backup_settings[@]}" "SIM_G_RECENT_BACKUP_BUCKET=${recent_bucket}" bash "${bin}/sim-g-backup.sh")
# Today's daily line, which the recent tier must leave exactly as it is.
daily_line='^\{"severity":"INFO","msg":"backup_completed","object":"family-brain-gateway/[0-9]{4}/[0-9]{2}/[0-9]{2}/[0-9]{8}T[0-9]{6}Z\.dump\.age","bytes":[0-9]+\}$'
matches() { [[ "${output}" =~ $1 ]]; }
rm -f "${marker}" "${daily_marker}"

run "${backup[@]}"
check "backup: the daily tier succeeds" succeeded
check "backup: the daily line is unchanged" matches "${daily_line}"
check "backup: the daily tier uploads to the daily bucket" called "/b/${daily_bucket}/o?"
check "backup: the daily tier never touches the recent bucket" not_called "${recent_bucket}"
check "backup: the daily tier writes no recent marker" test ! -e "${marker}"
check "backup: a daily success records its completion time" \
  bash -c '[[ "$(cat "$0")" =~ ^[0-9]+$ ]] && (( $(date -u +%s) - $(cat "$0") < 60 ))' "${daily_marker}"
check "backup: the daily marker is writable only by root" \
  bash -c '[[ "$(stat -c %u "$0")" == 0 && $((8#$(stat -c %a "$0") & 8#022)) -eq 0 ]]' "${daily_marker}"
run "${backup[@]}" daily
check "backup: an explicit daily tier is the same" matches "${daily_line}"

run "${backup[@]}" recent
check "backup: the recent tier succeeds" succeeded
check "backup: the recent line names its tier" \
  matches '^\{"severity":"INFO","msg":"backup_completed","tier":"recent","object":"family-brain-gateway/[^"]+\.dump\.age","bytes":[0-9]+\}$'
check "backup: the recent tier uploads to the recent bucket" called "/b/${recent_bucket}/o?"
check "backup: the recent tier never touches the daily bucket" not_called "/b/${daily_bucket}/o?"
rm -f "${daily_marker}"
run "${backup[@]}" recent
check "backup: the recent tier writes no daily marker" test ! -e "${daily_marker}"
check "backup: a recent success records its completion time" \
  bash -c '[[ "$(cat "$0")" =~ ^[0-9]+$ ]] && (( $(date -u +%s) - $(cat "$0") < 60 ))' "${marker}"
check "backup: the marker is writable only by root" \
  bash -c '[[ "$(stat -c %u "$0")" == 0 && $((8#$(stat -c %a "$0") & 8#022)) -eq 0 ]]' "${marker}"

rm -f "${marker}"
run STUB_UPLOAD_HTTP=503 "${backup[@]}" recent
check "backup: a failed recent upload fails with its tier" \
  matches '^\{"severity":"ERROR","msg":"backup_failed","tier":"recent","reason":"backup_upload_http_503"\}$'
check "backup: a failed recent upload records nothing" test ! -e "${marker}"
rm -f "${daily_marker}"
run STUB_UPLOAD_HTTP=503 "${backup[@]}"
check "backup: a failed daily upload keeps today's line" \
  matches '^\{"severity":"ERROR","msg":"backup_failed","reason":"backup_upload_http_503"\}$'
check "backup: a failed daily upload records nothing" test ! -e "${daily_marker}"

run "${backup[@]}" weekly
check "backup: an unknown tier fails" reason invalid_backup_tier
check "backup: an unknown tier runs nothing" not_called "docker run"
run "${backup[@]}" recent extra
check "backup: extra arguments fail" reason invalid_backup_tier
run "${backup[@]}" ""
check "backup: an empty tier fails" reason invalid_backup_tier
run env "${backup_settings[@]}" bash "${bin}/sim-g-backup.sh"
check "backup: the daily tier needs no recent bucket" matches "${daily_line}"
run env "${backup_settings[@]}" bash "${bin}/sim-g-backup.sh" recent
check "backup: a recent run without its bucket fails" reason invalid_backup_bucket
check "backup: a recent run without its bucket runs nothing" not_called "docker run"
run env "${backup_settings[@]}" "SIM_G_RECENT_BACKUP_BUCKET=${daily_bucket}" bash "${bin}/sim-g-backup.sh" recent
check "backup: the recent tier never writes to the daily bucket" reason invalid_backup_bucket
check "backup: a recent bucket equal to the daily one runs nothing" not_called "docker run"

mkdir -p "${marker}"
run "${backup[@]}" recent
check "backup: a marker that cannot be written fails the run" reason backup_marker_failed
rm -rf "${marker}"
ln -s /tmp/elsewhere "${marker}"
run "${backup[@]}" recent
check "backup: a symlinked marker is never followed" reason backup_marker_failed
check "backup: a symlinked marker writes nothing through it" test ! -e /tmp/elsewhere
rm -f "${marker}"
ln -s /tmp/elsewhere "${marker}.tmp"
run "${backup[@]}" recent
check "backup: a planted temporary name is never written through" test ! -e /tmp/elsewhere
check "backup: a planted temporary name never becomes the marker" test ! -L "${marker}"
rm -f "${marker}" "${marker}.tmp"
check "backup: no temporary marker is left behind" \
  bash -c '! compgen -G "$0.*" >/dev/null' "${marker}"

rm -f "${daily_marker}"
mkdir -p "${daily_marker}"
run "${backup[@]}"
check "backup: a daily marker that cannot be written fails the run" \
  matches '^\{"severity":"ERROR","msg":"backup_failed","reason":"backup_marker_failed"\}$'
rm -rf "${daily_marker}"
ln -s /tmp/elsewhere "${daily_marker}"
run "${backup[@]}"
check "backup: a symlinked daily marker is never followed" reason backup_marker_failed
check "backup: a symlinked daily marker writes nothing through it" test ! -e /tmp/elsewhere
rm -f "${daily_marker}"

# --- disk usage (VM design section 11) ------------------------------------
fake_df=/tmp/fake-df
mkdir -p "${fake_df}"
usage() { # percent
  printf '#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"\necho "/dev/x 100 %s 0 %s%% /x"\n' "$1" "$1" >"${fake_df}/df"
  chmod +x "${fake_df}/df"
}
disk=("PATH=${fake_df}:${PATH}" SIM_G_DISK_DATA=/tmp SIM_G_DISK_BOOT=/ bash "${bin}/sim-g-disk-usage.sh")
usage 80
run "${disk[@]}"
check "disk: 80 % on both disks is quiet" \
  bash -c '[[ $1 -eq 0 && $0 == *"\"msg\":\"disk_usage_ok\",\"disk\":\"data\",\"percent\":80"* && $0 != *disk_usage_high* ]]' "${output}" "${status}"
usage 81
run "${disk[@]}"
check "disk: above 80 % pages for each disk" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"msg\":\"disk_usage_high\",\"disk\":\"data\",\"percent\":81"* && $0 == *"\"disk\":\"boot\",\"percent\":81"* ]]' "${output}" "${status}"
run SIM_G_DISK_DATA=/nonexistent-disk SIM_G_DISK_BOOT=/ bash "${bin}/sim-g-disk-usage.sh"
check "disk: an unreadable disk pages" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"msg\":\"disk_usage_high\",\"disk\":\"data\",\"reason\":\"unreadable\""* ]]' "${output}" "${status}"
run SIM_G_DISK_DATA=/tmp SIM_G_DISK_BOOT=/ bash "${bin}/sim-g-disk-usage.sh"
check "disk: the real df reads both disks" \
  bash -c '[[ $0 == *"\"disk\":\"data\",\"percent\":"* && $0 == *"\"disk\":\"boot\",\"percent\":"* ]]' "${output}"

# --- development DNS registration (2026-12-12) ------------------------------
dns=(bash "${bin}/sim-g-dns-register.sh")
dns_calls() { grep -c '^dns ' "${log}" || true; }
rm -f /tmp/stub-dns-zone-read
run "${dns[@]}"
check "dns: no zone attribute (production) does nothing" \
  bash -c '[[ $1 -eq 0 && -z $0 ]] && ! grep -q "^dns " "$2"' "${output}" "${status}" "${log}"
rm -f /tmp/stub-dns-zone-read
run STUB_DNS_ZONE=family-brain-gateway-dev "${dns[@]}"
check "dns: a missing record is created" \
  bash -c '[[ $1 -eq 0 && $0 == *"\"msg\":\"dns_record_updated\",\"action\":\"created\",\"ttl\":60"* ]] && grep -q "^dns POST .*\"rrdatas\":\[\"203.0.113.7\"\]" "$2"' "${output}" "${status}" "${log}"
check "dns: the token reaches curl on stdin, not its arguments" \
  bash -c 'grep -q "Authorization: Bearer synthetic-token" "$0" && ! grep -q synthetic-token "$1"' "${log}.dns-config" "${log}"
run STUB_DNS_ZONE=family-brain-gateway-dev STUB_DNS_RECORD=198.51.100.9 "${dns[@]}"
check "dns: a stale record is patched to the current address" \
  bash -c '[[ $0 == *"\"action\":\"patched\""* ]] && grep -q "^dns PATCH .*\"rrdatas\":\[\"203.0.113.7\"\]" "$1"' "${output}" "${log}"
run STUB_DNS_ZONE=family-brain-gateway-dev STUB_DNS_RECORD=203.0.113.7 "${dns[@]}"
check "dns: a current record is left alone" \
  bash -c '[[ $1 -eq 0 && $0 == *"\"msg\":\"dns_record_current\""* ]] && ! grep -qE "^dns (POST|PATCH)" "$2"' "${output}" "${status}" "${log}"
run STUB_DNS_ZONE='bad zone' "${dns[@]}"
check "dns: an invalid zone name fails without a call" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"reason\":\"dns_zone_invalid\""* ]] && ! grep -q "^dns " "$2"' "${output}" "${status}" "${log}"
run STUB_DNS_ZONE=family-brain-gateway-dev STUB_EXTERNAL_IP=10.0.0.999 "${dns[@]}"
check "dns: an address that is not IPv4 fails without a write" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"reason\":\"dns_address_invalid\""* ]] && ! grep -q "^dns " "$2"' "${output}" "${status}" "${log}"
run STUB_DNS_ZONE=family-brain-gateway-dev STUB_TOKEN_FAIL=1 "${dns[@]}"
check "dns: no token fails" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"reason\":\"dns_token_unavailable\""* ]]' "${output}" "${status}"
run STUB_DNS_ZONE=family-brain-gateway-dev STUB_DNS_ZONE_HTTP=403 "${dns[@]}"
check "dns: a refused zone read fails" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"reason\":\"dns_zone_unreadable\",\"http\":403"* ]]' "${output}" "${status}"
run STUB_DNS_ZONE=family-brain-gateway-dev STUB_DNS_RECORD=198.51.100.9 STUB_DNS_WRITE_HTTP=403 "${dns[@]}"
check "dns: a refused write fails" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"reason\":\"dns_write_failed\",\"http\":403"* ]]' "${output}" "${status}"

# --- development session limit (14f overrun, 2026-11-13; idle 2026-12-13) --
session_uptime=/tmp/stub-session-uptime
session_until=/tmp/stub-session-until
session_use=/tmp/stub-session-use
session=(env "SIM_G_UPTIME_FILE=${session_uptime}" "SIM_G_SESSION_UNTIL=${session_until}"
  "SIM_G_USE_FILE=${session_use}" SIM_G_POWEROFF_DELAY=0 SIM_G_BUSY_PAUSE=0
  bash "${bin}/sim-g-session-limit.sh")
up_for() { printf '%s.25 99.0\n' "$1" >"${session_uptime}"; }
powered_off() { grep -qx 'systemctl poweroff' "${log}"; }
rm -f "${session_until}"
up_for 18000
run "${session[@]}"
check "session: no limit attribute (production) does nothing" \
  bash -c '[[ $1 -eq 0 && -z $0 ]] && ! grep -qx "systemctl poweroff" "$2"' "${output}" "${status}" "${log}"
up_for 10800
run STUB_SESSION_HOURS=4 "${session[@]}"
check "session: inside the limit stays up" \
  bash -c '[[ $1 -eq 0 && $0 == *"\"msg\":\"session_within_limit\",\"remaining_minutes\":60"* ]] && ! grep -qx "systemctl poweroff" "$2"' "${output}" "${status}" "${log}"
up_for 18000
run STUB_SESSION_HOURS=4 "${session[@]}"
check "session: past the limit powers off" \
  bash -c '[[ $0 == *"\"msg\":\"session_limit_reached\",\"limit_hours\":4"* ]]' "${output}"
check "session: power-off is requested" powered_off
check "session: the reason line is shipped before power-off" \
  bash -c '[[ $(grep -nx "systemctl start sim-g-log-ship.service" "$0" | cut -d: -f1) -lt $(grep -nx "systemctl poweroff" "$0" | cut -d: -f1) ]]' "${log}"
date -u -d '+90 minutes' +%Y-%m-%dT%H:%M:%SZ >"${session_until}"
chmod 0644 "${session_until}"
run STUB_SESSION_HOURS=4 "${session[@]}"
check "session: an operator extension keeps it up" \
  bash -c '[[ $0 == *"\"msg\":\"session_extended\""* ]] && ! grep -qx "systemctl poweroff" "$1"' "${output}" "${log}"
chmod 0666 "${session_until}"
run STUB_SESSION_HOURS=4 "${session[@]}"
check "session: a world-writable extension is ignored" powered_off
date -u -d '-5 minutes' +%Y-%m-%dT%H:%M:%SZ >"${session_until}"
chmod 0644 "${session_until}"
run STUB_SESSION_HOURS=4 "${session[@]}"
check "session: an expired extension powers off" powered_off
rm -f "${session_until}"
run STUB_SESSION_HOURS=four "${session[@]}"
check "session: a malformed limit fails without powering off" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"msg\":\"session_limit_invalid\""* ]] && ! grep -qx "systemctl poweroff" "$2"' "${output}" "${status}" "${log}"

# On demand (owner decision 2026-12-13): off after 30 idle minutes, with a
# 12-hour backstop. The clock is fixed so the minutes left are exact.
at="$(date -u +%s)"
ago() { date -u -d "@$((at - $1))" +%Y-%m-%dT%H:%M:%S.000Z; }
request() { # seconds-ago route status [rpc-method]
  printf '{"level":30,"time":"%s","requestId":"req-1","method":"POST","route":"%s","statusCode":%s,%s"durationMs":12,"msg":"request_completed"}' \
    "$(ago "$1")" "$2" "$3" "${4:+\"rpcMethod\":\"$4\",}"
}
tool_call() { request "$1" /mcp 200 tools/call; } # seconds-ago
idle=(env "SIM_G_NOW=${at}" STUB_IDLE_MINUTES=30 STUB_SESSION_HOURS=12 "${session[@]}")
stayed_up() { # minutes-left
  [[ "${status}" -eq 0 && "${output}" == *"\"msg\":\"session_within_limit\",\"remaining_minutes\":$1}"* ]] &&
    ! grep -qx 'systemctl poweroff' "${log}"
}
idled_off() {
  [[ "${output}" == *'"msg":"session_idle_reached","idle_minutes":30'* ]] && powered_off
}
up_for 600
run "${idle[@]}"
check "session: the idle clock starts at boot" stayed_up 20
up_for 7200
run "${idle[@]}"
check "session: 30 minutes without a request powers off" idled_off
run STUB_GATEWAY_LOGS="$(tool_call 600)" "${idle[@]}"
check "session: a tool call keeps it up for 30 minutes after it" stayed_up 20
run STUB_GATEWAY_LOGS="$(printf '%s\n' "$(request 1500 /confirm 200)" "$(tool_call 300)")" "${idle[@]}"
check "session: the latest use counts" stayed_up 25
run STUB_GATEWAY_LOGS="$(printf '%s\n' "$(tool_call 1500)" "$(request 300 /oauth/consent 200)")" "${idle[@]}"
check "session: a sign-in page counts as use" stayed_up 25
check "session: reads only the idle window of the gateway log" called "docker logs --since 30m sim-g-gateway"
run STUB_GATEWAY_LOGS="$(printf '%s\n' "$(request 60 /healthz 200)" "$(request 60 unmatched 404)" "$(request 60 /mcp 401 tools/call)")" "${idle[@]}"
check "session: liveness, unknown routes and 401s do not count as use" idled_off
# ChatGPT renews the sign-in about every 50 minutes on its own, then shakes
# hands and lists the tools (2026-12-14): none of that is use.
run STUB_GATEWAY_LOGS="$(printf '%s\n' "$(request 120 /oauth/token 200)" "$(request 110 /.well-known/oauth-protected-resource/mcp 200)" \
  "$(request 100 /mcp 400 initialize)" "$(request 99 /mcp 200 initialize)" "$(request 98 /mcp 202 notifications/initialized)" \
  "$(request 97 /mcp 200 tools/list)" "$(request 96 /mcp 200)")" "${idle[@]}"
check "session: renewals, discovery, handshakes and tool lists do not count as use" idled_off
run STUB_GATEWAY_LOGS='{"level":30,"route":"/mcp","statusCode":200,"rpcMethod":"tools/call","msg":"request_completed"}' "${idle[@]}"
check "session: a tool call without a readable time counts as now" stayed_up 30
run STUB_GATEWAY_STARTED="$(ago 300)" "${idle[@]}"
check "session: a gateway start (a deploy) restarts the idle clock" stayed_up 25
run STUB_ACTIVE_UNIT=sim-g-deploy-watch.service "${idle[@]}"
check "session: waits for a running deploy" \
  bash -c '[[ $1 -eq 0 && $0 == *"\"msg\":\"session_busy\",\"unit\":\"sim-g-deploy-watch.service\""* ]] && ! grep -qx "systemctl poweroff" "$2"' "${output}" "${status}" "${log}"
run STUB_ACTIVE_UNIT=sim-g-backup.service "${idle[@]}"
check "session: waits for a running backup" \
  bash -c '[[ $0 == *"\"msg\":\"session_busy\""* ]] && ! grep -qx "systemctl poweroff" "$1"' "${output}" "${log}"
rm -f /tmp/stub-busy
up_for 7200
run STUB_BUSY_CHECKS=2 "${idle[@]}"
check "session: work that ends within the minute does not postpone the stop" idled_off
check "session: looked again while the work ran" \
  bash -c '[[ $(grep -c "show --property ActiveState --value sim-g-backup-recent.service" "$0") -eq 3 ]]' "${log}"
rm -f /tmp/stub-busy
run STUB_BUSY_CHECKS=9 "${idle[@]}"
check "session: work still running after the minute waits for the next check" \
  bash -c '[[ $0 == *"\"msg\":\"session_busy\",\"unit\":\"sim-g-backup-recent.service\""* ]] && ! grep -qx "systemctl poweroff" "$1"' "${output}" "${log}"
rm -f /tmp/stub-busy
up_for 600
up_for 43200
run STUB_GATEWAY_LOGS="$(tool_call 60)" "${idle[@]}"
check "session: the backstop powers off even while in use" \
  bash -c '[[ $0 == *"\"msg\":\"session_limit_reached\",\"limit_hours\":12"* ]]' "${output}"
check "session: the backstop requests power-off" powered_off
up_for 42900
run STUB_GATEWAY_LOGS="$(tool_call 60)" "${idle[@]}"
check "session: the nearer limit sets the minutes left" stayed_up 5
up_for 7200
run "SIM_G_NOW=${at}" STUB_IDLE_MINUTES=30 "${session[@]}"
check "session: idle alone works without the backstop" idled_off
midnight="$(date -u -d 'today 00:10' +%s)"
run "SIM_G_NOW=${midnight}" STUB_IDLE_MINUTES=30 "${session[@]}"
check "session: no gateway start time leaves the clock at boot, even just after midnight" idled_off
run "SIM_G_NOW=${at}" STUB_IDLE_MINUTES=half "${session[@]}"
check "session: a malformed idle limit fails without powering off" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"msg\":\"session_limit_invalid\",\"attribute\":\"sim-g-idle-minutes\""* ]] && ! grep -qx "systemctl poweroff" "$2"' "${output}" "${status}" "${log}"

# A wake that nobody uses ends after the shorter limit (owner decision
# 2026-12-15): ChatGPT's background renewals wake development about every 50
# minutes, which otherwise kept it up most of the day.
short=(env "SIM_G_NOW=${at}" STUB_IDLE_MINUTES=30 STUB_IDLE_UNUSED_MINUTES=10 STUB_SESSION_HOURS=12 "${session[@]}")
used_at() { [[ "$(cat "${session_use}" 2>/dev/null)" == "$((at - $1))" ]]; } # seconds-ago
rm -f "${session_use}"
up_for 300
run "${short[@]}"
check "session: an unused wake has the shorter limit" stayed_up 5
check "session: no use, nothing remembered" fails test -e "${session_use}"
up_for 660
run STUB_GATEWAY_LOGS="$(request 120 /oauth/token 200)" "${short[@]}"
check "session: an unused wake powers off after the shorter limit" \
  bash -c '[[ $0 == *"\"msg\":\"session_idle_reached\",\"idle_minutes\":10"* ]]' "${output}"
check "session: the unused wake requests power-off" powered_off
up_for 7200
run STUB_GATEWAY_STARTED="$(ago 300)" "${short[@]}"
check "session: an unused deploy has the shorter limit from the gateway's start" stayed_up 5
rm -f "${session_use}"
up_for 900
run STUB_GATEWAY_LOGS="$(tool_call 600)" "${short[@]}"
check "session: a used wake keeps the full limit" stayed_up 20
check "session: the use is remembered" used_at 600
up_for 7200
run STUB_GATEWAY_STARTED="$(ago 300)" "${short[@]}"
check "session: use before a deploy keeps the full limit after it" stayed_up 25
check "session: the remembered use stays" used_at 600
printf '%s\n' "$((at - 8000))" >"${session_use}"
run STUB_GATEWAY_STARTED="$(ago 300)" "${short[@]}"
check "session: use from before the boot does not count" stayed_up 5
ln -sf /etc/hostname "${session_use}"
run STUB_GATEWAY_STARTED="$(ago 300)" "${short[@]}"
check "session: a linked use file is ignored" stayed_up 5
rm -f "${session_use}"
run "SIM_G_NOW=${at}" STUB_IDLE_MINUTES=30 STUB_IDLE_UNUSED_MINUTES=soon "${session[@]}"
check "session: a malformed unused limit fails without powering off" \
  bash -c '[[ $1 -ne 0 && $0 == *"\"msg\":\"session_limit_invalid\",\"attribute\":\"sim-g-idle-unused-minutes\""* ]] && ! grep -qx "systemctl poweroff" "$2"' "${output}" "${status}" "${log}"

# --- recent backup staleness (recovery point investigation, section 5) -----
uptime_file=/tmp/stub-uptime
stale=(env "SIM_G_UPTIME_FILE=${uptime_file}" bash "${bin}/sim-g-backup-stale.sh")
booted() { printf '%s.42 1234.5\n' "$1" >"${uptime_file}"; }
backed_up() { printf '%s\n' "$(($(date -u +%s) - $1))" >"${marker}"; }
quiet() { [[ "${status}" -eq 0 && "${output}" != *'"msg":"backup_stale"'* ]]; }
stale_because() { [[ "${status}" -ne 0 && "${output}" == *"\"msg\":\"backup_stale\",\"reason\":\"$1\""* ]]; }
booted 86400

backed_up 60
run "${stale[@]}"
check "stale: a fresh backup is quiet" quiet
check "stale: a fresh backup reports its age" \
  matches '^\{"severity":"INFO","msg":"backup_recent_fresh","age_seconds":(5[0-9]|6[0-9])\}$'
backed_up 1200
run "${stale[@]}"
check "stale: one missed run is quiet" quiet
# Two clock reads (here and in the script) can straddle a second, so the
# boundary cases keep a second or two of margin.
backed_up 2098
run "${stale[@]}"
check "stale: just under 35 minutes is quiet" quiet
backed_up 2101
run "${stale[@]}"
check "stale: over 35 minutes is stale" stale_because backup_too_old
backed_up 2400
run "${stale[@]}"
check "stale: two missed runs are stale" stale_because backup_too_old
check "stale: the stale line carries the age" \
  matches '^\{"severity":"ERROR","msg":"backup_stale","reason":"backup_too_old","age_seconds":24[0-9][0-9]\}$'

mkdir -p /run/sim-g
touch /run/sim-g/maintenance
run "${stale[@]}"
check "stale: maintenance never silences it" stale_because backup_too_old
rm -f "${marker}"
run "${stale[@]}"
check "stale: maintenance never silences a missing marker" stale_because marker_missing
rm -f /run/sim-g/maintenance

rm -f "${marker}"
run "${stale[@]}"
check "stale: no marker after the boot grace is stale" stale_because marker_missing
booted 600
run "${stale[@]}"
check "stale: no marker within the boot grace is quiet" quiet
check "stale: the boot grace says so" \
  matches '^\{"severity":"INFO","msg":"backup_stale_check_deferred","reason":"boot_grace"\}$'
backed_up 90000
run "${stale[@]}"
check "stale: an old marker within the boot grace is quiet" quiet
booted 2099
run "${stale[@]}"
check "stale: the last second of the boot grace is quiet" quiet
booted 2100
run "${stale[@]}"
check "stale: the boot grace ends at 35 minutes" stale_because backup_too_old
booted 86400

printf 'soon\n' >"${marker}"
run "${stale[@]}"
check "stale: a malformed marker is stale" stale_because marker_invalid
backed_up -3600
run "${stale[@]}"
check "stale: a marker from the future is stale" stale_because marker_invalid
backed_up -298
run "${stale[@]}"
check "stale: up to 5 minutes of clock skew is tolerated" quiet
check "stale: a skewed marker reports no negative age" \
  matches '^\{"severity":"INFO","msg":"backup_recent_fresh","age_seconds":0\}$'
backed_up -302
run "${stale[@]}"
check "stale: more than 5 minutes ahead is stale" stale_because marker_invalid
printf '08\n' >"${marker}"
run "${stale[@]}"
check "stale: a zero-padded marker is stale, not a shell error" stale_because marker_invalid
printf '0%s\n' "$(($(date -u +%s) - 60))" >"${marker}"
run "${stale[@]}"
check "stale: a zero-padded current time is not read as octal" stale_because marker_invalid
rm -f "${marker}"
mkdir -p "${marker}"
run "${stale[@]}"
check "stale: a marker that is not a file is invalid" stale_because marker_invalid
rmdir "${marker}"
printf '089.5 1.0\n' >"${uptime_file}"
backed_up 2400
run "${stale[@]}"
check "stale: a zero-padded uptime is read as decimal (89 s: within the grace)" \
  matches '^\{"severity":"INFO","msg":"backup_stale_check_deferred","reason":"boot_grace"\}$'
booted 86400
rm -f "${marker}"
backed_up 60
mv "${marker}" /tmp/real-marker
ln -s /tmp/real-marker "${marker}"
run "${stale[@]}"
check "stale: a symlinked marker is stale" stale_because marker_invalid
rm -f "${marker}" /tmp/real-marker

backed_up 2400
rm -f "${uptime_file}"
run "${stale[@]}"
check "stale: an unreadable uptime still checks" stale_because backup_too_old
rm -f "${marker}"

rm -f "${env_file}"
with_settings
check "host settings: a missing file fails" reason host_env_missing
write_settings

# --- daily backup staleness (a missed daily backup pages) -----------------
daily_stale=(env "SIM_G_UPTIME_FILE=${uptime_file}" bash "${bin}/sim-g-backup-stale.sh" daily)
daily_backed_up() { printf '%s\n' "$(($(date -u +%s) - $1))" >"${daily_marker}"; }
daily_stale_because() { [[ "${status}" -ne 0 && "${output}" == *"\"msg\":\"backup_stale\",\"tier\":\"daily\",\"reason\":\"$1\""* ]]; }
booted 200000
rm -f "${marker}"

daily_backed_up 3600
run "${daily_stale[@]}"
check "daily stale: a fresh daily backup is quiet" quiet
check "daily stale: a fresh daily backup reports its age" \
  matches '^\{"severity":"INFO","msg":"backup_daily_fresh","age_seconds":36[0-9][0-9]\}$'
check "daily stale: it never reads the recent marker" quiet
daily_backed_up 88200
run "${daily_stale[@]}"
check "daily stale: the timer's latest normal run (24.5 hours) is quiet" quiet
daily_backed_up 93598
run "${daily_stale[@]}"
check "daily stale: just under 26 hours is quiet" quiet
daily_backed_up 93601
run "${daily_stale[@]}"
check "daily stale: over 26 hours is stale" daily_stale_because backup_too_old
check "daily stale: the stale line names its tier and age" \
  matches '^\{"severity":"ERROR","msg":"backup_stale","tier":"daily","reason":"backup_too_old","age_seconds":936[0-9][0-9]\}$'
mkdir -p /run/sim-g
touch /run/sim-g/maintenance
run "${daily_stale[@]}"
check "daily stale: maintenance never silences it" daily_stale_because backup_too_old
rm -f /run/sim-g/maintenance

rm -f "${daily_marker}"
run "${daily_stale[@]}"
check "daily stale: no marker 26 hours after boot is stale" daily_stale_because marker_missing
booted 90000
run "${daily_stale[@]}"
check "daily stale: no marker within 26 hours of boot is quiet" quiet
check "daily stale: waiting for the first daily backup says so" \
  matches '^\{"severity":"INFO","msg":"backup_stale_check_deferred","tier":"daily","reason":"awaiting_first_daily"\}$'
booted 600
daily_backed_up 200000
run "${daily_stale[@]}"
check "daily stale: an old marker within the boot grace is quiet" quiet
check "daily stale: the boot grace says so" \
  matches '^\{"severity":"INFO","msg":"backup_stale_check_deferred","tier":"daily","reason":"boot_grace"\}$'
booted 2100
run "${daily_stale[@]}"
check "daily stale: an old marker after the boot grace is stale" daily_stale_because backup_too_old
booted 200000

printf 'soon\n' >"${daily_marker}"
run "${daily_stale[@]}"
check "daily stale: a malformed marker is stale" daily_stale_because marker_invalid
daily_backed_up -3600
run "${daily_stale[@]}"
check "daily stale: a marker from the future is stale" daily_stale_because marker_invalid
rm -f "${daily_marker}"
daily_backed_up 60
mv "${daily_marker}" /tmp/real-marker
ln -s /tmp/real-marker "${daily_marker}"
run "${daily_stale[@]}"
check "daily stale: a symlinked marker is stale" daily_stale_because marker_invalid
rm -f "${daily_marker}" /tmp/real-marker
rm -f "${uptime_file}"
run "${daily_stale[@]}"
check "daily stale: an unreadable uptime still checks a missing marker" daily_stale_because marker_missing
booted 200000

run env "SIM_G_UPTIME_FILE=${uptime_file}" bash "${bin}/sim-g-backup-stale.sh" weekly
check "stale: an unknown tier fails" \
  matches '^\{"severity":"ERROR","msg":"backup_stale","reason":"invalid_stale_tier"\}$'
run env "SIM_G_UPTIME_FILE=${uptime_file}" bash "${bin}/sim-g-backup-stale.sh" daily extra
check "stale: extra arguments fail" \
  matches '^\{"severity":"ERROR","msg":"backup_stale","reason":"invalid_stale_tier"\}$'
# --- workloads -----------------------------------------------------------
exported=("SIM_G_GATEWAY_IMAGE=${gateway_image}" "SIM_G_POSTGRES_IMAGE=${postgres_image}")

rm -f /mnt/disks/data/postgres/PG_VERSION
run "${exported[@]}" bash "${bin}/sim-g-postgres.sh"
check "postgres: an unbootstrapped data directory fails" reason postgres_not_bootstrapped
check "postgres: an unbootstrapped data directory never starts a server" not_called "docker run"

echo 17 >/mnt/disks/data/postgres/PG_VERSION
mkdir -p /run/sim-g
touch /run/sim-g/maintenance
run "${exported[@]}" bash "${bin}/sim-g-postgres.sh"
check "postgres: refuses to start during maintenance" reason maintenance_mode
check "postgres: never starts a second server during maintenance" not_called "docker run"
run "${exported[@]}" bash "${bin}/sim-g-gateway.sh"
check "gateway: refuses to start during maintenance" reason maintenance_mode
check "gateway: maintenance exits 3 (not restarted every 5 s)" test "${status}" -eq 3
rm -f /run/sim-g/maintenance

run "${exported[@]}" bash "${bin}/sim-g-postgres.sh"
check "postgres: starts with no network and no TCP listener" \
  bash -c 'grep -F "docker run" "$0" | grep -F -- "--network none" | grep -qF "listen_addresses="' "${log}"
check "postgres: the socket directory belongs to uid 70" \
  bash -c '[[ "$(stat -c "%u" /run/sim-g/postgresql)" == 70 ]]'

run STUB_EXEC_READY=1 SIM_G_READY_ATTEMPTS=3 bash "${bin}/sim-g-postgres-ready.sh"
check "postgres readiness: waits for the socket" succeeded
check "postgres readiness: asks the server itself" \
  called "docker exec sim-g-postgres pg_isready --host=/run/postgresql --quiet"
run SIM_G_READY_ATTEMPTS=3 bash "${bin}/sim-g-postgres-ready.sh"
check "postgres readiness: a server that never answers fails" reason postgres_not_ready
# COS replacement rehearsal: on a new boot disk the image pull took 160 s,
# which must not count against the readiness attempts.
rm -f /tmp/stub-absent
run STUB_EXEC_READY=1 STUB_CONTAINER_ABSENT_CHECKS=2 SIM_G_READY_ATTEMPTS=1 SIM_G_PULL_SECONDS=5 \
  bash "${bin}/sim-g-postgres-ready.sh"
check "postgres readiness: waits for the container while its image is pulled" succeeded
check "postgres readiness: then asks the server" \
  called "docker exec sim-g-postgres pg_isready --host=/run/postgresql --quiet"
rm -f /tmp/stub-absent
run STUB_EXEC_READY=1 STUB_CONTAINER_ABSENT_CHECKS=1000 SIM_G_READY_ATTEMPTS=1 SIM_G_PULL_SECONDS=1 \
  bash "${bin}/sim-g-postgres-ready.sh"
check "postgres readiness: a container that never appears fails" reason postgres_not_started
check "postgres readiness: never asks a server that never started" \
  not_called "docker exec sim-g-postgres pg_isready"
rm -f /tmp/stub-absent
start="${SECONDS}"
run STUB_EXEC_READY=1 STUB_CONTAINER_ABSENT_CHECKS=1000 SIM_G_PULL_SECONDS=30 MAINPID=999999 \
  bash "${bin}/sim-g-postgres-ready.sh"
check "postgres readiness: a start command that already exited fails at once" \
  bash -c '[[ $0 -ne 0 && "$1" == *postgres_not_started* && $2 -lt 5 ]]' "${status}" "${output}" "$((SECONDS - start))"
rm -f /tmp/stub-absent
run STUB_EXEC_READY=1 SIM_G_PULL_SECONDS=10m bash "${bin}/sim-g-postgres-ready.sh"
check "postgres readiness: a malformed pull budget fails" reason invalid_pull_seconds

rm -f /mnt/disks/data/sim-g/config/gateway.json
run "${exported[@]}" bash "${bin}/sim-g-gateway.sh"
check "gateway: a missing configuration document fails" reason gateway_config_missing
check "gateway: a missing configuration document exits 3 (not restarted every 5 s)" test "${status}" -eq 3
check "gateway: a missing configuration document never starts" not_called "docker create"

mkdir -p /mnt/disks/data/sim-g/config
echo '{}' >/mnt/disks/data/sim-g/config/gateway.json
run "${exported[@]}" bash "${bin}/sim-g-gateway.sh"
check "gateway: created on its egress bridge" \
  bash -c 'grep -F "docker create" "$0" | grep -qF -- "--network sim-g-gateway-egress"' "${log}"
check "gateway: publishes no port" \
  bash -c '! grep -F "docker create" "$0" | grep -qE -- "(^| )(-p|--publish)( |=)"' "${log}"
check "gateway: joined to the internal bridge at the ingress's fixed address" \
  called "docker network connect --ip 172.31.250.2 sim-g-internal sim-g-gateway"
check "gateway: listens on the ingress's fixed port" \
  bash -c 'grep -F "docker create" "$0" | grep -qF -- "--env PORT=8080"' "${log}"

# --- ingress (nginx) and its certificate -----------------------------------
edge_env=("SIM_G_EDGE_IMAGE=${edge_image}" "SIM_G_CERTBOT_IMAGE=${certbot_image}" SIM_G_DOMAIN=gateway-dev.sim-g.test)
live=/mnt/disks/data/sim-g/edge/certs/live/gateway-dev.sim-g.test
rm -rf /mnt/disks/data/sim-g/edge /run/sim-g/edge

run SIM_G_DOMAIN=gateway-dev.sim-g.test bash "${bin}/sim-g-edge.sh"
check "edge: without its image setting it fails" reason edge_image_missing

run "${edge_env[@]}" SIM_G_DOMAIN=Bad.sim-g.test bash "${bin}/sim-g-edge.sh"
check "edge: an invalid host name fails" reason invalid_domain
check "edge: an invalid host name never starts nginx" not_called "docker create"

run "${edge_env[@]}" bash "${bin}/sim-g-edge.sh"
check "edge: without a certificate it starts in bootstrap mode" \
  bash -c '[[ $0 == *"\"mode\":\"bootstrap\""* ]]' "${output}"
check "edge: bootstrap includes no TLS site" test ! -s /run/sim-g/edge/conf/site.conf
check "edge: the configuration names the host and the gateway's fixed address" bash -c '
  grep -qF "return 301 https://gateway-dev.sim-g.test\$request_uri;" /run/sim-g/edge/conf/nginx.conf &&
  grep -qF "server 172.31.250.2:8080;" /run/sim-g/edge/conf/nginx.conf &&
  ! grep -q "@DOMAIN@\|@UPSTREAM@" /run/sim-g/edge/conf/nginx.conf'
check "edge: publishes only 443 and 80, on its own bridge" bash -c '
  line="$(grep -F "docker create" "$0")"
  [[ "${line}" == *"--network sim-g-edge-egress"* && "${line}" == *"--publish 443:8443 --publish 80:8080"* ]] &&
  [[ "$(grep -oE -- "--publish [^ ]+" <<<"${line}" | wc -l)" -eq 2 ]]' "${log}"
check "edge: runs unprivileged and read-only" bash -c '
  line="$(grep -F "docker create" "$0")"
  [[ "${line}" == *"--read-only --cap-drop=ALL --security-opt=no-new-privileges --user 101:101"* ]]' "${log}"
check "edge: mounts its configuration, certificates and webroot read-only" bash -c '
  line="$(grep -F "docker create" "$0")"
  [[ "${line}" == *"/run/sim-g/edge/conf:/etc/nginx/sim-g:ro"* &&
    "${line}" == *"/mnt/disks/data/sim-g/edge/certs/live:/etc/sim-g/certs/live:ro"* &&
    "${line}" == *"/mnt/disks/data/sim-g/edge/certs/archive:/etc/sim-g/certs/archive:ro"* &&
    "${line}" == *"/run/sim-g/edge/acme:/var/www/acme:ro"* ]]' "${log}"
check "edge: mounts exactly its configuration, certificates and webroot" bash -c '
  mounts="$(grep -F "docker create" "$0" | grep -oE -- "--volume [^ ]+" | sort | tr "\n" " ")"
  [[ "${mounts}" == "--volume \"\${acme}:/var/www/acme:ro\" --volume \"\${certs}/archive:/etc/sim-g/certs/archive:ro\" --volume \"\${certs}/live:/etc/sim-g/certs/live:ro\" --volume \"\${conf}:/etc/nginx/sim-g:ro\" " ]] ||
  [[ "${mounts}" == "--volume /mnt/disks/data/sim-g/edge/certs/archive:/etc/sim-g/certs/archive:ro --volume /mnt/disks/data/sim-g/edge/certs/live:/etc/sim-g/certs/live:ro --volume /run/sim-g/edge/acme:/var/www/acme:ro --volume /run/sim-g/edge/conf:/etc/nginx/sim-g:ro " ]]' "${log}"
check "edge: joined to the internal bridge at its own fixed address" \
  called "docker network connect --ip 172.31.250.3 sim-g-internal sim-g-edge"
check "edge: the webroot and certificates belong to nginx's uid" bash -c '
  [[ "$(stat -c %u /run/sim-g/edge/acme)" == 101 && "$(stat -c %u /mnt/disks/data/sim-g/edge/certs)" == 101 ]]'

mkdir -p "${live}"
printf 'synthetic chain\n' >"${live}/fullchain.pem"
printf 'synthetic key\n' >"${live}/privkey.pem"
run "${edge_env[@]}" bash "${bin}/sim-g-edge.sh"
check "edge: with a certificate it serves TLS" \
  bash -c '[[ $0 == *"\"mode\":\"serving\""* ]]' "${output}"
check "edge: the TLS site names the host's certificate" \
  grep -qF "ssl_certificate /etc/sim-g/certs/live/gateway-dev.sim-g.test/fullchain.pem;" /run/sim-g/edge/conf/site.conf
rm -rf /mnt/disks/data/sim-g/edge

run "${edge_env[@]}" bash "${bin}/sim-g-certificate.sh"
check "certificate: before the owner accepts the terms it requests nothing, without failing" succeeded
check "certificate: that state is reported, not paged" \
  bash -c '[[ $0 == *"\"msg\":\"certificate_not_requested\",\"reason\":\"acme_terms_not_accepted\""* && $0 != *certificate_renewal_failed* ]]' "${output}"
check "certificate: no certbot without the terms" not_called "docker run"

run "${edge_env[@]}" SIM_G_ACME_TERMS=agreed STUB_DOCKER_RUN_FAIL=1 bash "${bin}/sim-g-certificate.sh"
check "certificate: a certbot failure is reported" reason certbot_failed
check "certificate: a failure logs certificate_renewal_failed" \
  bash -c '[[ $0 == *"\"msg\":\"certificate_renewal_failed\""* ]]' "${output}"

run "${edge_env[@]}" SIM_G_ACME_TERMS=agreed bash "${bin}/sim-g-certificate.sh"
check "certificate: success without a certificate still fails" reason certificate_missing

run "${edge_env[@]}" SIM_G_ACME_TERMS=agreed STUB_CERTBOT_CHAIN=first bash "${bin}/sim-g-certificate.sh"
check "certificate: the first certificate is issued" succeeded
check "certificate: certbot runs unprivileged, read-only, on the edge bridge" bash -c '
  line="$(grep -F "docker run" "$0")"
  [[ "${line}" == *"--network sim-g-edge-egress"* && "${line}" == *"--read-only --cap-drop=ALL --security-opt=no-new-privileges --user 101:101"* ]] &&
  [[ "${line}" == *"certonly --non-interactive --agree-tos"* && "${line}" == *"--webroot --webroot-path /var/www/acme"* ]] &&
  [[ "${line}" == *"--domain gateway-dev.sim-g.test --cert-name gateway-dev.sim-g.test --keep-until-expiring"* ]]' "${log}"
check "certificate: the first certificate restarts the ingress" called "systemctl restart sim-g-edge.service"
check "certificate: the first certificate needs no reload" not_called "docker kill"

run "${edge_env[@]}" SIM_G_ACME_TERMS=agreed STUB_CERTBOT_CHAIN=renewed bash "${bin}/sim-g-certificate.sh"
check "certificate: a renewal reloads nginx" called "docker kill --signal HUP sim-g-edge"
check "certificate: a renewal does not restart the ingress" not_called "systemctl restart"

run "${edge_env[@]}" SIM_G_ACME_TERMS=agreed STUB_CERTBOT_CHAIN=renewed bash "${bin}/sim-g-certificate.sh"
check "certificate: an unchanged certificate is current" \
  bash -c '[[ $0 == *"\"msg\":\"certificate_current\""* ]]' "${output}"
check "certificate: an unchanged certificate reloads nothing" not_called "docker kill"
rm -rf /mnt/disks/data/sim-g/edge /run/sim-g/edge

run "${exported[@]}" STUB_SYSTEMCTL_STATUS=1 bash "${bin}/sim-g-migrate.sh"
check "migrate: a failed backup stops it" reason migrate_backup_failed
check "migrate: a failed backup is retryable (exit 3)" test "${status}" -eq 3
check "migrate: a failed backup runs no migration" not_called "docker run"

run "${exported[@]}" bash "${bin}/sim-g-migrate.sh"
check "migrate: backup, migrations and grants succeed" succeeded
check "migrate: the backup runs through its unit" called "systemctl start sim-g-backup.service"
check "migrate: migrations, then grants" \
  bash -c 'grep -F "docker run" "$0" | head -1 | grep -qF migration-cli.js &&
    grep -F "docker run" "$0" | tail -1 | grep -qF grant-runtime.sql' "${log}"

run "${exported[@]}" STUB_DOCKER_RUN_FAIL=1 bash "${bin}/sim-g-migrate.sh"
check "migrate: a failed migration stops before the grants" reason migrate_migrations_failed
check "migrate: a failed migration never grants" test "$(calls grant-runtime.sql)" -eq 0

# --- deploy-pointer watcher ----------------------------------------------
current_image() { sed -n 's/^SIM_G_GATEWAY_IMAGE=//p' "${env_file}"; }
next_digest="sha256:$(printf '%064d' 1)"
bad_digest="sha256:$(printf '%064d' 2)"
next_image="${gateway_image%@*}@${next_digest}"
state=/mnt/disks/data/sim-g/deploy-pending
rejected=/mnt/disks/data/sim-g/deploy-rejected
watch=(env "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev
  SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 bash "${bin}/sim-g-deploy-watch.sh")
fresh() {
  write_settings
  rm -f "${state}" "${rejected}" /run/sim-g/migrate.lock /run/sim-g/maintenance \
    /tmp/stub-restart-failed /tmp/stub-pg-restart-failed
  printf '%s\n' "${gateway_image}" >/tmp/stub-container
  printf '%s\n' "${postgres_image}" >/tmp/stub-container-sim-g-postgres
  printf '%s\n' "${edge_image}" >/tmp/stub-container-sim-g-edge
  # A bootstrapped PostgreSQL 17 data directory and a rendered ingress.
  mkdir -p /mnt/disks/data/postgres /run/sim-g/edge/conf
  printf '17\n' >/mnt/disks/data/postgres/PG_VERSION
  : >/run/sim-g/edge/conf/nginx.conf
}
fresh

run STUB_POINTER="${digest}" "${watch[@]}"
check "deploy: the running digest changes nothing" succeeded
check "deploy: the running digest pulls nothing" not_called "docker pull"
check "deploy: the token never reaches process arguments" not_called synthetic-token
check "deploy: the token is sent on stdin" \
  grep -qF 'header = "Authorization: Bearer synthetic-token"' "${log}.config"
check "deploy: the pointer is read from this project's deploy bucket" \
  called "synthetic-gateway-dev-sim-g-deploy/o/family-brain-gateway%2Fgateway.digest?alt=media"

for malformed in "latest" "sha256:abc" "${next_image}" "${next_digest} "; do
  run STUB_POINTER="${malformed}" "${watch[@]}"
  check "deploy: a malformed pointer (${malformed:0:24}...) is refused" reason deploy_pointer_malformed
  check "deploy: a malformed pointer pulls nothing" not_called "docker pull"
done

run STUB_POINTER_HTTP=404 "${watch[@]}"
check "deploy: no pointer yet is quiet" bash -c '[[ $0 -eq 0 && -z $1 ]]' "${status}" "${output}"
run STUB_POINTER_HTTP=403 "${watch[@]}"
check "deploy: a refused pointer read fails" reason deploy_pointer_http_403
run STUB_POINTER_FAIL=1 "${watch[@]}"
check "deploy: an unreachable pointer fails" reason deploy_pointer_unavailable
run STUB_POINTER="${next_digest}" STUB_TOKEN_FAIL=1 "${watch[@]}"
check "deploy: no token fails" reason deploy_token_unavailable

run STUB_POINTER="${next_digest}" STUB_POSTGRES_DOWN=1 "${watch[@]}"
check "deploy: waits quietly while PostgreSQL is down" \
  bash -c '[[ $0 -eq 0 && -z $1 ]]' "${status}" "${output}"
check "deploy: PostgreSQL down pulls nothing" not_called "docker pull"

run STUB_POINTER="${next_digest}" STUB_PULL_FAIL=1 "${watch[@]}"
check "deploy: a failed pull fails" reason deploy_pull_failed
check "deploy: a failed pull keeps the running image" test "$(current_image)" == "${gateway_image}"
check "deploy: a failed pull is retried later" test ! -e "${rejected}"

run STUB_POINTER="${next_digest}" "${watch[@]}"
check "deploy: a new digest is deployed" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"msg\":\"deploy_completed\""* ]]' "${status}" "${output}"
check "deploy: only the same repository is pulled" called "docker pull ${next_image}"
check "deploy: the new image's migrations run" \
  bash -c 'grep -F "docker run" "$0" | grep -F migration-cli.js | grep -qF "$1"' "${log}" "${next_image}"
check "deploy: migrations run before the image is recorded and the gateway restarts" \
  bash -c 'grep -nE "migration-cli|restart sim-g-gateway" "$0" | head -1 | grep -qF migration-cli' "${log}"
check "deploy: the new image is recorded" test "$(current_image)" == "${next_image}"
check "deploy: the settings file stays root-only" \
  bash -c '[[ "$(stat -c "%u %a" "$0")" == "0 600" ]]' "${env_file}"
check "deploy: nothing is left pending" test ! -e "${state}"
fresh

old_image="${gateway_image%@*}@sha256:$(printf '%064d' 3)"
images="${old_image} ${gateway_image} ${next_image} ${postgres_image}"
run STUB_POINTER="${next_digest}" STUB_IMAGES="${images}" "${watch[@]}"
check "prune: an older gateway image is removed" called "docker image rm ${old_image}"
check "prune: the previous image is kept for rollback" not_called "docker image rm ${gateway_image}"
check "prune: the new image is kept" not_called "docker image rm ${next_image}"
check "prune: another repository's image is never removed" not_called "docker image rm ${postgres_image}"
check "prune: only this repository is listed" \
  called "docker image ls --digests --format {{.Repository}}@{{.Digest}} ${gateway_image%@*}"
check "prune: it reports what it removed" \
  bash -c '[[ $0 == *"\"msg\":\"deploy_pruned\",\"removed\":1,\"failed\":0"* ]]' "${output}"
check "prune: the deploy is complete before pruning starts" \
  bash -c '[[ $(grep -n deploy_completed <<<"$0" | cut -d: -f1) -lt $(grep -n deploy_pruned <<<"$0" | cut -d: -f1) ]]' "${output}"
fresh

run STUB_POINTER="${next_digest}" STUB_IMAGES="${images}" STUB_RM_FAIL=1 "${watch[@]}"
check "prune: a failed removal never fails the deploy" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"msg\":\"deploy_completed\""* ]]' "${status}" "${output}"
check "prune: a failed removal is reported" \
  bash -c '[[ $0 == *"\"removed\":0,\"failed\":1"* ]]' "${output}"
fresh

run STUB_POINTER="${bad_digest}" STUB_BAD_DIGEST="${bad_digest}" STUB_IMAGES="${images}" "${watch[@]}"
check "prune: a rolled-back deploy removes nothing" not_called "docker image rm"
fresh

run STUB_POINTER="${bad_digest}" STUB_BAD_DIGEST="${bad_digest}" "${watch[@]}"
check "deploy: an unhealthy image is rolled back" reason deploy_rolled_back
check "deploy: the rollback restores the previous image" test "$(current_image)" == "${gateway_image}"
check "deploy: the rollback restarts the gateway twice" test "$(calls "restart sim-g-gateway")" -eq 2
check "deploy: the bad digest is remembered" grep -qxF "${bad_digest}" "${rejected}"
check "deploy: nothing is left pending after a rollback" test ! -e "${state}"

run STUB_POINTER="${bad_digest}" STUB_BAD_DIGEST="${bad_digest}" "${watch[@]}"
check "deploy: a rejected digest is not retried" succeeded
check "deploy: a rejected digest pulls nothing" not_called "docker pull"
fresh

run STUB_POINTER="${next_digest}" STUB_RESTART_FAIL=once "${watch[@]}"
check "deploy: a failed restart is rolled back, not left running" bash -c '[[ $0 -ne 0 ]]' "${status}"
check "deploy: a failed restart restores the previous image" test "$(current_image)" == "${gateway_image}"
check "deploy: a failed restart is reported as such" reason deploy_restart_failed
check "deploy: a failed restart is not the image's fault" test ! -e "${rejected}"
fresh

run STUB_POINTER="${next_digest}" STUB_RESTART_FAIL=always "${watch[@]}"
check "deploy: a rollback that cannot restart is reported" reason deploy_rollback_unhealthy
check "deploy: it still restores the previous image" test "$(current_image)" == "${gateway_image}"
fresh

# A sed failure must never empty the settings file.
printf '#!/usr/bin/env bash\n[[ "$*" == *SIM_G_GATEWAY_IMAGE=* ]] && exit 4\nexec /usr/bin/sed "$@"\n' \
  >"${stubs}/sed"
chmod +x "${stubs}/sed"
run STUB_POINTER="${next_digest}" "${watch[@]}"
rm -f "${stubs}/sed"
check "deploy: a failed settings rewrite fails" reason deploy_settings_write_failed
check "deploy: a failed settings rewrite keeps the file intact" test "$(current_image)" == "${gateway_image}"
check "deploy: a failed settings rewrite never restarts the gateway" not_called "restart sim-g-gateway"
fresh

run STUB_POINTER="${next_digest}" STUB_ALWAYS_UNHEALTHY=1 "${watch[@]}"
check "deploy: an unhealthy rollback is reported" reason deploy_rollback_unhealthy
check "deploy: an unhealthy rollback still restores the previous image" \
  test "$(current_image)" == "${gateway_image}"
fresh

run STUB_POINTER="${next_digest}" STUB_DOCKER_RUN_FAIL=1 "${watch[@]}"
check "deploy: a failed migration fails" reason deploy_migration_failed
check "deploy: a failed migration never records the image" test "$(current_image)" == "${gateway_image}"
check "deploy: a failed migration never restarts the gateway" not_called "restart sim-g-gateway"
check "deploy: a failed migration's digest is remembered" grep -qxF "${next_digest}" "${rejected}"
fresh

run STUB_POINTER="${next_digest}" STUB_DOCKER_RUN_FAIL=125 "${watch[@]}"
check "deploy: a docker daemon error defers it" reason deploy_migration_deferred
check "deploy: a docker daemon error rejects nothing" test ! -e "${rejected}"
fresh

run STUB_POINTER="${next_digest}" STUB_MAINTENANCE_DURING_MIGRATION=1 "${watch[@]}"
check "deploy: maintenance during migrations stops before the switch" succeeded
check "deploy: maintenance during migrations keeps the running image" test "$(current_image)" == "${gateway_image}"
check "deploy: maintenance during migrations rejects nothing" test ! -e "${rejected}"
fresh

run STUB_POINTER="${next_digest}" STUB_MAINTENANCE_DURING_MIGRATION=1 STUB_DOCKER_RUN_FAIL=1 "${watch[@]}"
check "deploy: a migration failing under maintenance rejects nothing" test ! -e "${rejected}"
fresh

run STUB_POINTER="${next_digest}" STUB_SYSTEMCTL_STATUS=1 "${watch[@]}"
check "deploy: a failed backup is retried later" reason deploy_migration_deferred
check "deploy: a failed backup rejects nothing" test ! -e "${rejected}"
check "deploy: a failed backup never records the image" test "$(current_image)" == "${gateway_image}"
fresh

mkdir -p /run/sim-g
exec 9>/run/sim-g/migrate.lock
flock 9
run STUB_POINTER="${next_digest}" "${watch[@]}"
check "deploy: a migration already running defers it" reason deploy_migration_deferred
check "deploy: a migration already running rejects nothing" test ! -e "${rejected}"
check "deploy: a migration already running runs no migration" not_called migration-cli
exec 9>&-
fresh

for marker in "${gateway_image} ${next_image} extra" "${gateway_image%@*}@sha256:&& ${next_image}" \
  "${gateway_image}"; do
  printf '%s\n' "${marker}" >"${state}"
  run STUB_POINTER="${next_digest}" "${watch[@]}"
  check "deploy: a malformed pending marker (${marker: -12}) fails closed" reason deploy_pending_malformed
  check "deploy: a malformed pending marker changes nothing" test "$(current_image)" == "${gateway_image}"
done
fresh

# A run that died before recording the new image: the deploy starts again.
printf '%s %s\n' "${gateway_image}" "${next_image}" >"${state}"
run STUB_POINTER="${next_digest}" "${watch[@]}"
check "deploy: an interrupted deploy that never switched starts again" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"msg\":\"deploy_completed\""* ]]' "${status}" "${output}"
check "deploy: the restarted deploy migrates again" called migration-cli
fresh

# A run that died after recording the new image but before restarting: the
# old container is still running and healthy, which must not count.
printf '%s %s\n' "${gateway_image}" "${next_image}" >"${state}"
settings[0]="SIM_G_GATEWAY_IMAGE=${next_image}"
write_settings
watch=(env "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev
  SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 bash "${bin}/sim-g-deploy-watch.sh")
run STUB_POINTER="${next_digest}" "${watch[@]}"
check "deploy: an interrupted deploy restarts onto the recorded image" called "restart sim-g-gateway"
check "deploy: the interrupted deploy completes on the new container" \
  bash -c '[[ $0 -eq 0 && "$(cat /tmp/stub-container)" == "$1" ]]' "${status}" "${next_image}"
rm -f "${state}"
printf '%s\n' "${gateway_image}" >/tmp/stub-container

# A run that died after recording the new image: the next run checks it.
printf '%s %s\n' "${gateway_image}" "${next_image}" >"${state}"
settings[0]="SIM_G_GATEWAY_IMAGE=${next_image}"
write_settings
watch=(env "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev
  SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 bash "${bin}/sim-g-deploy-watch.sh")
run STUB_POINTER="${next_digest}" STUB_BAD_DIGEST="${next_digest}" "${watch[@]}"
check "deploy: an interrupted deploy that is unhealthy is rolled back" reason deploy_rolled_back
check "deploy: the interrupted deploy restores the previous image" test "$(current_image)" == "${gateway_image}"
check "deploy: the interrupted deploy's digest is remembered" grep -qxF "${next_digest}" "${rejected}"

rm -f "${rejected}"
printf '%s %s\n' "${gateway_image}" "${next_image}" >"${state}"
write_settings
run STUB_POINTER="${next_digest}" STUB_IMAGES="${old_image} ${gateway_image} ${next_image}" "${watch[@]}"
check "prune: a recovered deploy keeps the marker's previous image" \
  not_called "docker image rm ${gateway_image}"
check "prune: a recovered deploy removes older images" called "docker image rm ${old_image}"
check "deploy: an interrupted deploy that is healthy is completed" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"msg\":\"deploy_completed\""* ]]' "${status}" "${output}"
check "deploy: the completed interrupted deploy keeps the new image" test "$(current_image)" == "${next_image}"
check "deploy: the completed interrupted deploy leaves nothing pending" test ! -e "${state}"
settings[0]="SIM_G_GATEWAY_IMAGE=${gateway_image}"
watch=(env "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev
  SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 bash "${bin}/sim-g-deploy-watch.sh")
fresh

touch /run/sim-g/maintenance
run STUB_POINTER="${next_digest}" "${watch[@]}"
check "deploy: does nothing during maintenance" not_called curl
rm -f /run/sim-g/maintenance

run STUB_POINTER="${next_digest}" SIM_G_STORAGE_BASE=https://attacker.example/b "${watch[@]}"
check "deploy: a non-loopback storage override is refused" reason deploy_endpoint_refused
check "deploy: a refused endpoint never gets a token" not_called "token"
run STUB_POINTER="${next_digest}" SIM_G_METADATA_TOKEN_URL=http://attacker.example/token "${watch[@]}"
check "deploy: a non-loopback token override is refused" reason deploy_endpoint_refused
run STUB_POINTER="${digest}" SIM_G_STORAGE_BASE=http://127.0.0.1:18080/b \
  SIM_G_METADATA_TOKEN_URL=http://127.0.0.1:18081/computeMetadata/v1/instance/service-accounts/default/token "${watch[@]}"
check "deploy: loopback overrides are accepted" succeeded

# --- whole-release rollouts (gateway, PostgreSQL, ingress, certbot) -------
image_of() { sed -n "s/^$1=//p" "${env_file}"; }
pg_next="${postgres_image%@*}@${next_digest}"
edge_next="${edge_image%@*}@${next_digest}"
certbot_next="${certbot_image%@*}@${next_digest}"
release_of() { # gateway postgres nginx certbot (digests)
  printf 'family-brain-gateway=%s\nsim-g-postgres=%s\nnginx-unprivileged=%s\ncertbot=%s' "$@"
}
# Runs the watcher with a release pointer.
release() { # gateway postgres nginx certbot [env...]
  local pointer
  pointer="$(release_of "$1" "$2" "$3" "$4")"
  shift 4
  run STUB_RELEASE_HTTP=200 STUB_RELEASE="${pointer}" "$@" "${watch[@]}"
}
# The watcher sees the settings the wrapper exports, so rebuild it after a change.
rewatch() {
  watch=(env "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev
    SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 bash "${bin}/sim-g-deploy-watch.sh")
}
completed() { [[ "${status}" -eq 0 && "${output}" == *'"msg":"deploy_completed"'* ]]; }
before() { # first second: the first call precedes the second
  bash -c '[[ $(grep -nF -- "$1" "$0" | head -1 | cut -d: -f1) -lt $(grep -nF -- "$2" "$0" | head -1 | cut -d: -f1) ]]' \
    "${log}" "$1" "$2"
}
unchanged() {
  [[ "$(image_of SIM_G_GATEWAY_IMAGE)" == "${gateway_image}" && "$(image_of SIM_G_POSTGRES_IMAGE)" == "${postgres_image}" &&
    "$(image_of SIM_G_EDGE_IMAGE)" == "${edge_image}" && "$(image_of SIM_G_CERTBOT_IMAGE)" == "${certbot_image}" ]]
}
fresh

release "${digest}" "${digest}" "${digest}" "${digest}"
check "release: naming the running images changes nothing" bash -c '[[ $0 -eq 0 && -z $1 ]]' "${status}" "${output}"
check "release: naming the running images pulls nothing" not_called "docker pull"
check "release: it is read from this project's deploy bucket" \
  called "synthetic-gateway-dev-sim-g-deploy/o/family-brain-gateway%2Frelease?alt=media"
check "release: once it exists, the gateway-only pointer is not read" not_called "gateway.digest"
check "release: the token is sent on stdin" \
  grep -qF 'header = "Authorization: Bearer synthetic-token"' "${log}.config"

for malformed in \
  "$(printf 'sim-g-postgres=%s\nfamily-brain-gateway=%s\nnginx-unprivileged=%s\ncertbot=%s' "${next_digest}" "${next_digest}" "${next_digest}" "${next_digest}")" \
  "$(release_of "${next_digest}" "${next_digest}" "${next_digest}" "${next_digest}")"$'\nextra=sha256:1' \
  "$(release_of "${next_image}" "${next_digest}" "${next_digest}" "${next_digest}")" \
  "$(release_of "${next_digest}" "${next_digest}" "${next_digest}" "latest")" \
  "family-brain-gateway=${next_digest}"; do
  run STUB_RELEASE_HTTP=200 STUB_RELEASE="${malformed}" "${watch[@]}"
  check "release: a malformed release (${malformed:0:30}...) is refused" reason deploy_pointer_malformed
  check "release: a malformed release pulls nothing" not_called "docker pull"
done
run STUB_RELEASE_HTTP=403 STUB_POINTER="${next_digest}" "${watch[@]}"
check "release: a refused release read fails, never falling back" reason deploy_release_http_403
check "release: a refused release read pulls nothing" not_called "docker pull"
run STUB_POINTER="${digest}" "${watch[@]}"
check "release: without one, the gateway-only pointer is followed" called "gateway.digest"

release "${next_digest}" "${next_digest}" "${next_digest}" "${next_digest}"
check "release: a whole release is deployed" completed
check "release: it names the components it changed" \
  bash -c '[[ $0 == *"\"components\":\"gateway,postgres,edge,certbot\""* ]]' "${output}"
for image in "${next_image}" "${pg_next}" "${edge_next}" "${certbot_next}"; do
  check "release: pulls ${image##*/}" called "docker pull ${image}"
done
check "release: refuses no PostgreSQL major change it cannot see" called "docker image inspect"
check "release: the new certbot image is run once before it is recorded" \
  bash -c 'grep -F "docker run" "$0" | grep -F -- "--version" | grep -qF "$1"' "${log}" "${certbot_next}"
check "release: the new nginx image tests the rendered configuration" \
  bash -c 'grep -F "docker run" "$0" | grep -F -- "-t -q -c /etc/nginx/sim-g/nginx.conf" | grep -qF "$1"' "${log}" "${edge_next}"
check "release: the new nginx image test has no network" \
  bash -c 'grep -F -- "-t -q -c" "$0" | grep -qF -- "--network none"' "${log}"
check "release: migrations run with the new gateway image" \
  bash -c 'grep -F "docker run" "$0" | grep -F migration-cli.js | grep -qF "$1"' "${log}" "${next_image}"
check "release: the grants come from the new PostgreSQL image" \
  bash -c 'grep -F "docker run" "$0" | grep -F grant-runtime.sql | grep -qF "$1"' "${log}" "${pg_next}"
check "release: a fresh backup comes before anything restarts" \
  before "systemctl start sim-g-backup.service" "restart sim-g-postgres.service"
check "release: migrations finish before PostgreSQL restarts" before grant-runtime.sql "restart sim-g-postgres.service"
check "release: PostgreSQL and the gateway restart together" \
  called "systemctl restart sim-g-postgres.service sim-g-gateway.service"
check "release: the gateway is not restarted a second time" test "$(calls "restart sim-g-gateway.service")" -eq 0
check "release: the ingress restarts only after the gateway" \
  before "restart sim-g-postgres.service sim-g-gateway.service" "restart sim-g-edge.service"
check "release: certbot needs no restart" not_called "sim-g-certificate"
check "release: every image is recorded" bash -c '[[ "$(sed -n "s/^SIM_G_GATEWAY_IMAGE=//p;s/^SIM_G_POSTGRES_IMAGE=//p;s/^SIM_G_EDGE_IMAGE=//p;s/^SIM_G_CERTBOT_IMAGE=//p" "$0" | tr "\n" " ")" == "$1 $2 $3 $4 " ]]' \
  "${env_file}" "${next_image}" "${pg_next}" "${edge_next}" "${certbot_next}"
check "release: the settings file stays root-only" bash -c '[[ "$(stat -c "%u %a" "$0")" == "0 600" ]]' "${env_file}"
check "release: nothing is left pending" test ! -e "${state}"
fresh

release "${digest}" "${next_digest}" "${digest}" "${digest}"
check "release: a PostgreSQL-only release is deployed" completed
check "release: a PostgreSQL-only release migrates (the grants ship in that image)" \
  bash -c 'grep -F "docker run" "$0" | grep -F grant-runtime.sql | grep -qF "$1"' "${log}" "${pg_next}"
check "release: a PostgreSQL-only release backs up first" called "systemctl start sim-g-backup.service"
check "release: a PostgreSQL-only release restarts PostgreSQL with the gateway" \
  called "systemctl restart sim-g-postgres.service sim-g-gateway.service"
check "release: a PostgreSQL-only release leaves the ingress running" not_called "restart sim-g-edge"
check "release: a PostgreSQL-only release records only PostgreSQL" \
  bash -c '[[ "$(sed -n "s/^SIM_G_POSTGRES_IMAGE=//p" "$0")" == "$1" && "$(sed -n "s/^SIM_G_GATEWAY_IMAGE=//p" "$0")" == "$2" ]]' \
  "${env_file}" "${pg_next}" "${gateway_image}"
fresh

release "${digest}" "${digest}" "${next_digest}" "${digest}"
check "release: an ingress-only release is deployed" completed
check "release: an ingress-only release takes no backup and runs no migration" \
  bash -c '! grep -qE "sim-g-backup.service|migration-cli" "$0"' "${log}"
check "release: an ingress-only release restarts only the ingress" \
  bash -c '[[ "$(grep -c "systemctl restart" "$0")" -eq 1 ]] && grep -qF "systemctl restart sim-g-edge.service" "$0"' "${log}"
check "release: an ingress-only release records only the ingress" \
  bash -c '[[ "$(sed -n "s/^SIM_G_EDGE_IMAGE=//p" "$0")" == "$1" && "$(sed -n "s/^SIM_G_POSTGRES_IMAGE=//p" "$0")" == "$2" ]]' \
  "${env_file}" "${edge_next}" "${postgres_image}"
fresh

release "${digest}" "${digest}" "${digest}" "${next_digest}"
check "release: a certbot-only release is deployed" completed
check "release: a certbot-only release restarts nothing" not_called "systemctl restart"
check "release: a certbot-only release runs no migration" not_called migration-cli
check "release: a certbot-only release is recorded for the next renewal" \
  test "$(image_of SIM_G_CERTBOT_IMAGE)" == "${certbot_next}"
fresh

release "${digest}" "${next_digest}" "${digest}" "${digest}" STUB_PG_MAJOR=18
check "release: a PostgreSQL major-version change is refused" reason deploy_postgres_major_changed
check "release: a refused major change runs no migration" not_called migration-cli
check "release: a refused major change restarts nothing" not_called "systemctl restart"
check "release: a refused major change records nothing" unchanged
check "release: a refused major change is remembered" grep -qE '^release:sha256:[0-9a-f]{64}$' "${rejected}"
release "${digest}" "${next_digest}" "${digest}" "${digest}" STUB_PG_MAJOR=18
check "release: a rejected release is not retried" bash -c '[[ $0 -eq 0 && -z $1 ]]' "${status}" "${output}"
check "release: a rejected release pulls nothing" not_called "docker pull"
release "${next_digest}" "${next_digest}" "${digest}" "${digest}" STUB_PG_MAJOR=18
check "release: a different release is tried again" called "docker pull"
fresh

release "${digest}" "${next_digest}" "${digest}" "${digest}" STUB_PG_MAJOR=
check "release: a PostgreSQL image that names no major version is refused" reason deploy_postgres_major_changed
fresh

release "${digest}" "${digest}" "${digest}" "${next_digest}" STUB_CERTBOT_CHECK=1
check "release: a certbot image that cannot run is refused" reason deploy_certbot_check_failed
check "release: a refused certbot image is remembered" test -s "${rejected}"
check "release: a refused certbot image records nothing" unchanged
fresh
release "${digest}" "${digest}" "${digest}" "${next_digest}" STUB_CERTBOT_CHECK=125
check "release: a docker daemon error during the checks defers it" reason deploy_check_deferred
check "release: a deferred check rejects nothing" test ! -e "${rejected}"
fresh

release "${digest}" "${digest}" "${next_digest}" "${digest}" STUB_NGINX_TEST=1
check "release: an nginx image that rejects the configuration is refused" reason deploy_edge_config_failed
check "release: a refused nginx image never restarts the ingress" not_called "restart sim-g-edge"
check "release: a refused nginx image records nothing" unchanged
fresh

release "${next_digest}" "${bad_digest}" "${next_digest}" "${next_digest}" STUB_BAD_DIGEST="${bad_digest}"
check "release: PostgreSQL that does not stay up is rolled back" reason deploy_rolled_back
check "release: the rollback restores every image" unchanged
check "release: the rollback restarts PostgreSQL on its previous image" \
  test "$(calls "restart sim-g-postgres.service sim-g-gateway.service")" -eq 2
check "release: PostgreSQL running the previous image after the rollback" \
  test "$(cat /tmp/stub-container-sim-g-postgres)" == "${postgres_image}"
check "release: the failed release is remembered" test -s "${rejected}"
check "release: nothing is left pending after the rollback" test ! -e "${state}"
fresh

release "${next_digest}" "${next_digest}" "${bad_digest}" "${next_digest}" STUB_BAD_DIGEST="${bad_digest}"
check "release: an ingress that does not stay up is rolled back" reason deploy_rolled_back
check "release: an ingress rollback restores every image" unchanged
check "release: an ingress rollback restarts the ingress on its previous image" \
  bash -c '[[ $(grep -c "restart sim-g-edge.service" "$0") -eq 2 && "$(cat /tmp/stub-container-sim-g-edge)" == "$1" ]]' \
  "${log}" "${edge_image}"
check "release: an ingress rollback also returns the gateway and PostgreSQL" \
  bash -c '[[ "$(cat /tmp/stub-container)" == "$0" && "$(cat /tmp/stub-container-sim-g-postgres)" == "$1" ]]' \
  "${gateway_image}" "${postgres_image}"
fresh

release "${bad_digest}" "${next_digest}" "${next_digest}" "${next_digest}" STUB_BAD_DIGEST="${bad_digest}"
check "release: an unhealthy gateway rolls back the whole release" reason deploy_rolled_back
check "release: an unhealthy gateway restores every image" unchanged
fresh

release "${next_digest}" "${next_digest}" "${digest}" "${digest}" STUB_PG_RESTART_FAIL=once
check "release: a failed PostgreSQL restart is reported as such" reason deploy_restart_failed
check "release: a failed PostgreSQL restart restores every image" unchanged
check "release: a failed PostgreSQL restart is not the release's fault" test ! -e "${rejected}"
fresh

release "${digest}" "${next_digest}" "${digest}" "${digest}" STUB_PG_RESTART_FAIL=always
check "release: a rollback that cannot restart PostgreSQL is reported" reason deploy_rollback_unhealthy
check "release: it still restores the previous images" unchanged
fresh

old_pg="${postgres_image%@*}@sha256:$(printf '%064d' 3)"
release "${next_digest}" "${next_digest}" "${digest}" "${digest}" \
  STUB_IMAGES="${old_image} ${gateway_image} ${next_image} ${old_pg} ${postgres_image} ${pg_next} ${edge_image}"
check "prune: a release removes older PostgreSQL images too" called "docker image rm ${old_pg}"
check "prune: the previous PostgreSQL image is kept for rollback" not_called "docker image rm ${postgres_image}"
check "prune: the new PostgreSQL image is kept" not_called "docker image rm ${pg_next}"
check "prune: an unchanged component's images are never touched" not_called "docker image rm ${edge_image}"
check "prune: one line counts every component" \
  bash -c '[[ $0 == *"\"msg\":\"deploy_pruned\",\"removed\":2,\"failed\":0"* ]]' "${output}"
fresh

# Interrupted whole-release runs. The marker names the release, then holds
# one line per component.
rid="release:sha256:$(printf '%064d' 7)"
printf 'release %s\ngateway %s %s\npostgres %s %s\n' "${rid}" "${gateway_image}" "${next_image}" "${postgres_image}" "${pg_next}" >"${state}"
release "${next_digest}" "${next_digest}" "${digest}" "${digest}"
check "release: an interrupted release that never switched starts again" completed
check "release: the restarted release migrates again" called migration-cli
fresh

printf 'release %s\ngateway %s %s\npostgres %s %s\n' "${rid}" "${gateway_image}" "${next_image}" "${postgres_image}" "${pg_next}" >"${state}"
settings[0]="SIM_G_GATEWAY_IMAGE=${next_image}"
settings[1]="SIM_G_POSTGRES_IMAGE=${pg_next}"
write_settings
watch=(env "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev
  SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 bash "${bin}/sim-g-deploy-watch.sh")
release "${next_digest}" "${next_digest}" "${digest}" "${digest}"
check "release: an interrupted switched release restarts PostgreSQL and the gateway" \
  called "systemctl restart sim-g-postgres.service sim-g-gateway.service"
check "release: the interrupted release completes without migrating again" \
  bash -c '[[ $0 -eq 0 ]] && ! grep -qF migration-cli "$1"' "${status}" "${log}"
check "release: the completed interrupted release leaves nothing pending" test ! -e "${state}"

printf 'release %s\ngateway %s %s\npostgres %s %s\n' "${rid}" "${gateway_image}" "${next_image}" "${postgres_image}" "${pg_next}" >"${state}"
write_settings
release "${next_digest}" "${next_digest}" "${digest}" "${digest}" STUB_BAD_DIGEST="${next_digest}"
check "release: an interrupted release that is unhealthy is rolled back" reason deploy_rolled_back
check "release: the interrupted release's own release is remembered" grep -qxF "${rid}" "${rejected}"
check "release: the interrupted release restores both images" \
  bash -c '[[ "$(sed -n "s/^SIM_G_GATEWAY_IMAGE=//p;s/^SIM_G_POSTGRES_IMAGE=//p" "$0" | tr "\n" " ")" == "$1 $2 " ]]' \
  "${env_file}" "${gateway_image}" "${postgres_image}"
settings[0]="SIM_G_GATEWAY_IMAGE=${gateway_image}"
settings[1]="SIM_G_POSTGRES_IMAGE=${postgres_image}"
watch=(env "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev
  SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 bash "${bin}/sim-g-deploy-watch.sh")
fresh

for marker in \
  "$(printf 'release %s\ngateway %s %s\npostgres %s %s' "${rid}" "${gateway_image}" "${next_image}" "${postgres_image}" "${postgres_image}")" \
  "$(printf 'release %s\ngateway %s %s\ngateway %s %s' "${rid}" "${gateway_image}" "${next_image}" "${gateway_image}" "${next_image}")" \
  "$(printf 'release %s\npostgres %s %s' "${rid}" "${gateway_image}" "${next_image}")" \
  "$(printf 'release %s\nkernel %s %s' "${rid}" "${gateway_image}" "${next_image}")" \
  "$(printf 'gateway %s %s\npostgres %s %s' "${gateway_image}" "${next_image}" "${postgres_image}" "${pg_next}")" \
  "$(printf 'release latest\ngateway %s %s' "${gateway_image}" "${next_image}")"; do
  printf '%s\n' "${marker}" >"${state}"
  release "${next_digest}" "${next_digest}" "${digest}" "${digest}"
  check "release: a malformed marker (${marker:0:8}..${marker: -10}) fails closed" reason deploy_pending_malformed
  check "release: a malformed marker changes nothing" unchanged
done
# One component switched and another not: the settings were never written that way.
printf 'release %s\ngateway %s %s\npostgres %s %s\n' "${rid}" "${gateway_image}" "${next_image}" "${postgres_image}" "${pg_next}" >"${state}"
settings[0]="SIM_G_GATEWAY_IMAGE=${next_image}"
write_settings
rewatch
release "${next_digest}" "${next_digest}" "${digest}" "${digest}"
check "release: a half-switched marker fails closed" reason deploy_pending_malformed
settings[0]="SIM_G_GATEWAY_IMAGE=${gateway_image}"
rewatch
fresh
# --- the weekly release window (owner, 2026-12-10) -----------------------
# Promote names each release's timing in release.window; timer runs deploy
# only "now" releases, and the window service deploys the rest.
fresh
win_pointer="$(release_of "${next_digest}" "${digest}" "${digest}" "${digest}")"
win_id="release:sha256:$(printf '%s' "${win_pointer}" | sha256sum | cut -d' ' -f1)"
other_id="release:sha256:$(printf '%064d' 9)"
timed() { # timing [env...]: a run of the watcher with the window release
  local timing="$1"
  shift
  run STUB_RELEASE_HTTP=200 STUB_RELEASE="${win_pointer}" STUB_WINDOW_HTTP=200 \
    STUB_WINDOW="${timing}" "$@" "${watch[@]}"
}
quiet() { [[ "${status}" -eq 0 && -z "${output}" ]]; }

timed "window ${win_id}"
check "window: a timer run holds a window release" quiet
check "window: a held release pulls nothing" not_called "docker pull"
check "window: a held release changes nothing" unchanged
check "window: its timing is read from the deploy bucket" \
  called "synthetic-gateway-dev-sim-g-deploy/o/family-brain-gateway%2Frelease.window?alt=media"
timed "window ${other_id}"
check "window: timing that names another release holds this one" quiet
check "window: it pulls nothing" not_called "docker pull"
timed "hold ${win_id}"
check "window: a cancelled release is never deployed" quiet
timed "hold ${win_id}" SIM_G_DEPLOY_STAGE=window
check "window: not even in the window" quiet
check "window: a cancelled release pulls nothing" not_called "docker pull"
for malformed in "window" "soon ${win_id}" "window ${win_id} extra" "window sha256:abc"; do
  timed "${malformed}"
  check "window: malformed timing (${malformed:0:12}...) fails closed" reason deploy_window_malformed
  check "window: malformed timing pulls nothing" not_called "docker pull"
done
timed "window ${win_id}" STUB_WINDOW_HTTP=500
check "window: an unreadable timing fails" reason deploy_window_http_500

timed "window ${win_id}" SIM_G_DEPLOY_STAGE=preflight
check "preflight: a window release is pulled" called "docker pull ${next_image}"
check "preflight: says what it would release" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"msg\":\"deploy_preflight_ready\",\"release\":\"$2\",\"gateway\":\"$3\",\"components\":\"gateway\""* ]]' \
  "${status}" "${output}" "${win_id}" "${next_image}"
check "preflight: runs no migration" not_called migration-cli
check "preflight: restarts nothing" not_called "systemctl restart"
check "preflight: changes no setting" unchanged
check "preflight: leaves nothing pending" test ! -e "${state}"
timed "now ${win_id}" SIM_G_DEPLOY_STAGE=preflight
check "preflight: a release that is not for the window is not its business" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"reason\":\"not_windowed\""* ]]' "${status}" "${output}"
run STUB_RELEASE_HTTP=200 STUB_RELEASE="$(release_of "${digest}" "${digest}" "${digest}" "${digest}")" \
  SIM_G_DEPLOY_STAGE=preflight "${watch[@]}"
check "preflight: nothing new says so" \
  bash -c '[[ $0 -eq 0 && $1 == *"\"msg\":\"deploy_preflight_idle\",\"reason\":\"no_change\""* ]]' "${status}" "${output}"
run SIM_G_DEPLOY_STAGE=soon "${watch[@]}"
check "window: an unknown stage is refused" reason deploy_stage_invalid

# One run at a time: a timer run leaves a held lock alone.
mkdir -p /run/sim-g
exec 8>/run/sim-g/deploy.lock
flock -n 8
timed "now ${win_id}"
check "lock: a timer run yields to a running deploy" quiet
check "lock: and pulls nothing" not_called "docker pull"
timed "window ${win_id}" SIM_G_DEPLOY_STAGE=window SIM_G_DEPLOY_LOCK_SECONDS=0
check "lock: a stage that cannot get the lock fails" reason deploy_busy
exec 8>&-

timed "now ${win_id}"
check "window: a release for now deploys from the timer (the emergency path)" completed
fresh
timed "window ${win_id}" SIM_G_DEPLOY_STAGE=window
check "window: the window service deploys a window release" completed
check "window: it is the new image" test "$(current_image)" == "${next_image}"

# The window's rollback: back to the recorded images, the release rejected.
rollback_to="$(mktemp)"
printf 'gateway %s\npostgres %s\nedge %s\ncertbot %s\n' "${gateway_image}" "${postgres_image}" "${edge_image}" "${certbot_image}" >"${rollback_to}"
run SIM_G_DEPLOY_STAGE=rollback SIM_G_ROLLBACK_TO="${rollback_to}" SIM_G_ROLLBACK_RELEASE="${win_id}" "${watch[@]}"
check "rollback: reports the rollback" reason deploy_rolled_back
check "rollback: the previous gateway is back" test "$(current_image)" == "${gateway_image}"
check "rollback: and restarted" called "systemctl restart sim-g-gateway.service"
check "rollback: the release is rejected" grep -qxF "${win_id}" "${rejected}"
timed "now ${win_id}"
check "rollback: a rejected release is not retried" quiet
run SIM_G_DEPLOY_STAGE=rollback SIM_G_ROLLBACK_TO="${rollback_to}" SIM_G_ROLLBACK_RELEASE="${win_id}" "${watch[@]}"
check "rollback: nothing to restore says so" \
  bash -c '[[ $0 -eq 0 && $1 == *"deploy_rollback_unneeded"* ]]' "${status}" "${output}"
printf 'gateway %s\n' "${registry}/elsewhere/family-brain-gateway@${digest}" >"${rollback_to}"
run SIM_G_DEPLOY_STAGE=rollback SIM_G_ROLLBACK_TO="${rollback_to}" SIM_G_ROLLBACK_RELEASE="${win_id}" "${watch[@]}"
check "rollback: an image of another repository is refused" reason deploy_rollback_malformed
run SIM_G_DEPLOY_STAGE=rollback SIM_G_ROLLBACK_TO="${rollback_to}" SIM_G_ROLLBACK_RELEASE=latest "${watch[@]}"
check "rollback: a malformed release is refused" reason deploy_rollback_malformed
fresh

# The configuration shipped with a release (overnight releases, part 3).
config_dir=/mnt/disks/data/sim-g/config
mkdir -p "${config_dir}"
old_config='{"environment":"production","synthetic":"old"}'
new_config='{"environment":"production","synthetic":"new"}'
printf '%s' "${old_config}" >"${config_dir}/gateway.json"
chmod 0644 "${config_dir}/gateway.json"
old_hash="sha256:$(printf '%s' "${old_config}" | sha256sum | cut -d' ' -f1)"
new_hash="sha256:$(printf '%s' "${new_config}" | sha256sum | cut -d' ' -f1)"
cfg_pointer="$(release_of "${digest}" "${digest}" "${digest}" "${digest}")"$'\n'"gateway-config=${new_hash}"
cfg_id="release:sha256:$(printf '%s' "${cfg_pointer}" | sha256sum | cut -d' ' -f1)"
served_is() { [[ "$(cat "${config_dir}/gateway.json")" == "$1" ]]; }
cfg_run() { # [env...]
  run STUB_RELEASE_HTTP=200 STUB_RELEASE="${cfg_pointer}" STUB_CONFIG_BODY="${new_config}" "$@" "${watch[@]}"
}

cfg_run STUB_CONFIG_BODY='{"environment":"production","synthetic":"tampered"}'
check "config: a document that does not match its hash is refused" reason deploy_config_mismatch
check "config: and the release is rejected" grep -qxF "${cfg_id}" "${rejected}"
check "config: the served configuration is untouched" served_is "${old_config}"
check "config: nothing restarts" not_called "systemctl restart"
fresh
cfg_run STUB_CONFIG_HTTP=500
check "config: an unreadable document is retried, not rejected" reason deploy_config_http_500
check "config: not rejected" test ! -e "${rejected}"
fresh

cfg_run SIM_G_DEPLOY_STAGE=preflight STUB_WINDOW_HTTP=200 STUB_WINDOW="window ${cfg_id}"
check "config: a preflight names the stored document for the probe" \
  bash -c '[[ $0 == *"\"components\":\"config\",\"config\":\"$1\""* ]]' "${output}" "${config_dir}/releases/${new_hash#sha256:}.json"
check "config: a preflight serves nothing new" served_is "${old_config}"
check "config: the document is fetched from the deploy bucket by its hash" \
  called "synthetic-gateway-dev-sim-g-deploy/o/family-brain-gateway%2Fconfig%2F${new_hash#sha256:}.json?alt=media"
fresh

cfg_run
check "config: a release with only a new configuration deploys" completed
check "config: it names the configuration" bash -c '[[ $0 == *"\"components\":\"config\""* ]]' "${output}"
check "config: the new document is served" served_is "${new_config}"
check "config: root-owned and readable by the gateway" bash -c '[[ "$(stat -c %a "$0")" == 644 ]]' "${config_dir}/gateway.json"
check "config: the gateway restarted for it" called "systemctl restart sim-g-gateway.service"
check "config: the images are unchanged" unchanged
check "config: the previous document is kept for a rollback" test -f "${config_dir}/releases/${old_hash#sha256:}.json"
cfg_run
check "config: the same release again changes nothing" succeeded
check "config: and restarts nothing" not_called "systemctl restart"

# The window's rollback restores the configuration too.
rollback_to="$(mktemp)"
printf 'gateway %s\nconfig %s\n' "${gateway_image}" "${old_hash}" >"${rollback_to}"
run SIM_G_DEPLOY_STAGE=rollback SIM_G_ROLLBACK_TO="${rollback_to}" SIM_G_ROLLBACK_RELEASE="${cfg_id}" "${watch[@]}"
check "config: a rollback restores the previous configuration" served_is "${old_config}"
check "config: reports the rollback" reason deploy_rolled_back
check "config: the release is rejected" grep -qxF "${cfg_id}" "${rejected}"
printf 'config sha256:%064d\n' 7 >"${rollback_to}"
run SIM_G_DEPLOY_STAGE=rollback SIM_G_ROLLBACK_TO="${rollback_to}" SIM_G_ROLLBACK_RELEASE="${cfg_id}" "${watch[@]}"
check "config: a rollback to a document not kept is refused" reason deploy_rollback_malformed
fresh

# An interrupted switch of the configuration is settled like the images.
printf 'release %s\nconfig %s %s\n' "${cfg_id}" "${old_hash}" "${new_hash}" >"${state}"
cp "${config_dir}/releases/${new_hash#sha256:}.json" "${config_dir}/gateway.json"
run "${watch[@]}"
check "config: a switched configuration left pending is restarted onto and kept" completed
check "config: still the new document" served_is "${new_config}"
check "config: the marker is cleared" test ! -e "${state}"
printf 'release %s\nconfig %s sha256:%064d\n' "${cfg_id}" "${old_hash}" 8 >"${state}"
run "${watch[@]}"
check "config: a marker naming a document not kept stops the watcher" reason deploy_pending_malformed
rm -f "${state}"
printf '%s' "${old_config}" >"${config_dir}/gateway.json"
fresh

# The window service itself: preflight at 00:30, switch at 01:00.
window_state=/mnt/disks/data/sim-g/release-window
daily_marker="$(mktemp)"
date -u +%s >"${daily_marker}"
mkdir -p /mnt/disks/data/sim-g/config
: >/mnt/disks/data/sim-g/config/gateway.json
window_run() { # mode [env...]
  local mode="$1"
  shift
  run STUB_RELEASE_HTTP=200 STUB_RELEASE="${win_pointer}" STUB_WINDOW_HTTP=200 STUB_WINDOW="window ${win_id}" \
    "${settings[@]}" SIM_G_PROJECT=synthetic-gateway-dev SIM_G_DOMAIN=brain.example.invalid \
    SIM_G_HEALTH_ATTEMPTS=2 SIM_G_HEALTH_INTERVAL=0 SIM_G_SETTLE_SECONDS=0 \
    SIM_G_SMOKE_INTERVAL=0 SIM_G_BACKUP_DAILY_MARKER="${daily_marker}" "$@" \
    bash "${bin}/sim-g-release-window.sh" "${mode}"
}
said() { [[ "${output}" == *"\"msg\":\"$1\""* ]]; }
said_reason() { [[ "${output}" == *"\"msg\":\"$1\""*"\"reason\":\"$2\""* ]]; }

window_run preflight STUB_WINDOW="now ${win_id}"
check "release window: nothing staged is idle" said_reason release_idle nothing_staged
check "release window: idle exits cleanly" succeeded

printf '%s\n' "$(($(date -u +%s) - 100000))" >"${daily_marker}"
window_run preflight
check "release window: no daily backup in 26 hours aborts" said_reason release_aborted backup_stale
check "release window: an aborted preflight stages nothing" test ! -e "${window_state}/staged"
date -u +%s >"${daily_marker}"

window_run preflight STUB_PROBE_STATUS=1 \
  STUB_PROBE_OUTPUT='{"severity":"ERROR","msg":"probe_failed","reason":"invalid_root_nesting"}'
check "release window: a failed root probe aborts with its reason" said_reason release_aborted invalid_root_nesting
check "release window: the probe runs the new gateway image with the served configuration" \
  bash -c 'grep -F probe-cli.js "$0" | grep -F "$1" | grep -qF "/mnt/disks/data/sim-g/config/gateway.json:/etc/sim-g/gateway.json:ro"' \
  "${log}" "${next_image}"
window_run preflight STUB_PROBE_STATUS=125
check "release window: Docker failing the probe aborts" said_reason release_aborted probe_unavailable

window_run preflight
check "release window: a good preflight passes" said release_preflight_passed
check "release window: and stages the release for the switch" grep -qxF "release ${win_id}" "${window_state}/staged"
check "release window: with the probe's root count" grep -qxF "roots 3" "${window_state}/staged"
check "release window: the preflight changes nothing" unchanged

window_run switch
check "release window: the switch deploys and passes smoke" said release_completed
check "release window: completed exits cleanly" succeeded
check "release window: the new gateway runs" test "$(current_image)" == "${next_image}"
check "release window: the outage is measured" bash -c '[[ $0 == *"\"outage_seconds\":"* ]]' "${output}"
check "release window: the stage is used up" test ! -e "${window_state}/staged"
window_run switch
check "release window: a second switch finds nothing staged" said_reason release_idle nothing_staged
fresh

window_run preflight
window_run switch STUB_SMOKE_BAD_DIGEST="${next_digest}" SIM_G_OUTAGE_LIMIT_SECONDS=0
check "release window: failing smoke at the limit rolls back" said_reason release_rolled_back outage_limit_mcp_route
check "release window: the previous gateway is back" test "$(current_image)" == "${gateway_image}"
check "release window: the release is rejected" grep -qxF "${win_id}" "${rejected}"
check "release window: no maintenance after a good rollback" test ! -e /run/sim-g/maintenance
fresh

window_run preflight
window_run switch STUB_GATEWAY_LOGS='{"msg":"brain_area_report","rootsPerArea":{"notion.family_shared":2},"refused":0,"unresolved":0,"unavailable":0,"suspendedRoots":0}' \
  SIM_G_OUTAGE_LIMIT_SECONDS=0
check "release window: a root missing after the restart rolls back" said_reason release_rolled_back outage_limit_area_report_mismatch
fresh

window_run preflight
window_run switch STUB_BAD_DIGEST="${next_digest}"
check "release window: an unhealthy release the watcher rolled back is reported" \
  said_reason release_rolled_back deploy_rolled_back
check "release window: and the previous gateway serves" test "$(current_image)" == "${gateway_image}"
fresh

window_run preflight
window_run switch STUB_EDGE_HEALTH=502 SIM_G_OUTAGE_LIMIT_SECONDS=0 SIM_G_ROLLBACK_LIMIT_SECONDS=0
check "release window: a rollback that fails smoke is reported" said_reason release_rollback_failed outage_limit_edge_health
check "release window: and holds the server in maintenance" test -e /run/sim-g/maintenance
window_run preflight
check "release window: maintenance skips the window" said_reason release_skipped maintenance
rm -f /run/sim-g/maintenance
fresh

window_run preflight
sed -i "s/^at .*/at $(($(date -u +%s) - 20000))/" "${window_state}/staged"
window_run switch
check "release window: a stale preflight is not trusted" said_reason release_aborted preflight_stale
check "release window: a stale preflight changes nothing" unchanged
window_run sometime
check "release window: an unknown mode is refused" said_reason release_aborted release_mode_invalid
fresh

# The canary reads, in the switch's smoke.
rm -f "${window_state}/completed"
window_run preflight
window_run switch STUB_CANARY_BAD_DIGEST="${next_digest}" SIM_G_OUTAGE_LIMIT_SECONDS=0
check "release window: a failing canary at the limit rolls back, naming the read" \
  said_reason release_rolled_back outage_limit_canary_drive_fetch_missing
check "release window: the canary read the new gateway image with the served configuration" \
  bash -c 'grep -F canary-cli.js "$0" | grep -F "$1" | grep -qF "/mnt/disks/data/sim-g/config/gateway.json:/etc/sim-g/gateway.json:ro"' \
  "${log}" "${next_image}"
check "release window: a rolled-back release is not watched" test ! -e "${window_state}/completed"
fresh
window_run preflight
window_run switch STUB_CANARY_STATUS=125 STUB_CANARY_OUTPUT="" SIM_G_OUTAGE_LIMIT_SECONDS=0 SIM_G_ROLLBACK_LIMIT_SECONDS=0
check "release window: a canary Docker could not run fails smoke" \
  bash -c '[[ $0 == *"\"reason\":\"outage_limit_canary_unavailable\""* ]]' "${output}"
rm -f /run/sim-g/maintenance
fresh

# The watch hour (01:15-02:15) after a completed switch. The clock times are
# given as epoch seconds so one pass of the loop runs.
watch_run() { # [env...]
  window_run watch SIM_G_WATCH_INTERVAL=0 SIM_G_TESTER_FROM_AT=0 SIM_G_TESTER_UNTIL_AT=1 SIM_G_WATCH_UNTIL_AT=0 "$@"
}
report_line='{"msg":"brain_area_report","rootsPerArea":{"notion.family_shared":2,"drive.family_shared":1},"refused":0,"unresolved":0,"unavailable":0,"suspendedRoots":0}'
call_ok='{"msg":"request_completed","route":"/mcp","statusCode":200,"tool":"search_brain","durationMs":900}'
call_bad='{"msg":"request_completed","route":"/mcp","statusCode":200,"errorCode":"internal_error","tool":"fetch_record","durationMs":40}'
call_refused='{"msg":"request_completed","route":"/mcp","statusCode":200,"errorCode":"not_found","tool":"fetch_record","durationMs":40}'
handshake='{"msg":"request_completed","route":"/mcp","statusCode":200,"rpcMethod":"tools/list","durationMs":3}'

rm -f "${window_state}/completed"
watch_run
check "watch: nothing released is idle" said_reason release_idle nothing_released
check "watch: idle exits cleanly" succeeded

window_run preflight
window_run switch
check "watch: a completed switch is handed to the watch" grep -qxF "release ${win_id}" "${window_state}/completed"
watch_run STUB_GATEWAY_LOGS="$(printf '%s\n' "${report_line}" "${call_ok}" "${call_ok}" "${call_refused}" "${handshake}")"
check "watch: a good hour passes" said release_watch_passed
check "watch: Tester's round passed, counting only tool calls" \
  bash -c '[[ $0 == *"\"tester\":\"passed\",\"tester_calls\":3,\"tester_failures\":0"* ]]' "${output}"
check "watch: reads the gateway log of Tester's minutes" called "docker logs --since 1970-01-01T00:00:00Z --until 1970-01-01T00:00:01Z sim-g-gateway"
check "watch: runs the canary" called canary-cli.js
check "watch: the new gateway still runs" test "$(current_image)" == "${next_image}"
watch_run
check "watch: each switch is watched once" said_reason release_idle nothing_released
fresh

window_run preflight
window_run switch
watch_run
check "watch: no calls from Tester is reported, not failed" \
  bash -c '[[ $0 == *"\"msg\":\"release_watch_passed\""*"\"tester\":\"absent\""* ]]' "${output}"
fresh

window_run preflight
window_run switch
watch_run STUB_GATEWAY_LOGS="$(printf '%s\n' "${report_line}" "${call_ok}" "${call_bad}" "${call_bad}")"
check "watch: Tester's calls failing on the server roll back" said_reason release_rolled_back tester_errors
check "watch: the previous gateway is back" test "$(current_image)" == "${gateway_image}"
check "watch: the release is rejected" grep -qxF "${win_id}" "${rejected}"
fresh

window_run preflight
window_run switch
watch_run STUB_GATEWAY_LOGS="$(printf '%s\n' "${report_line}" "${call_ok}" "${call_ok}" "${call_ok}" "${call_ok}" "${call_ok}" "${call_ok}" "${call_ok}" "${call_ok}" "${call_ok}" "${call_bad}" "${call_bad}")"
check "watch: a few failures among many calls do not roll back" said release_watch_passed
fresh

window_run preflight
window_run switch
watch_run STUB_CANARY_BAD_DIGEST="${next_digest}" SIM_G_WATCH_UNTIL_AT="$(($(date -u +%s) + 60))"
check "watch: two failed smoke runs in a row roll back" said_reason release_rolled_back watch_canary_drive_fetch_missing
check "watch: and the previous gateway is back" test "$(current_image)" == "${gateway_image}"
fresh

window_run preflight
window_run switch
sed -i "s/^at .*/at $(($(date -u +%s) - 20000))/" "${window_state}/completed"
watch_run
check "watch: a switch from hours ago is not watched" said_reason release_aborted watch_stale
check "watch: changes nothing" test "$(current_image)" == "${next_image}"
fresh

window_run preflight
window_run switch
rm -f "${window_state}/before"
watch_run
check "watch: without the previous images it does not watch" said_reason release_aborted watch_no_rollback_images
fresh

# A release that ships its configuration: probed with it, then served.
printf '%s' "${old_config}" >"${config_dir}/gateway.json"
rm -f "${window_state}/completed"
cfg_window=(STUB_RELEASE="${cfg_pointer}" STUB_WINDOW="window ${cfg_id}" STUB_CONFIG_BODY="${new_config}")
window_run preflight "${cfg_window[@]}"
check "release window: a shipped configuration passes the preflight" said release_preflight_passed
check "release window: the probe reads the shipped configuration" \
  bash -c 'grep -F probe-cli.js "$0" | grep -qF "$1:/etc/sim-g/gateway.json:ro"' \
  "${log}" "${config_dir}/releases/${new_hash#sha256:}.json"
check "release window: the preflight still serves the old one" served_is "${old_config}"
window_run switch "${cfg_window[@]}"
check "release window: the switch serves the shipped configuration" said release_completed
check "release window: the new document is served" served_is "${new_config}"
check "release window: the previous configuration is recorded for a rollback" \
  grep -qxF "config ${old_hash}" "${window_state}/before"
rm -f "${window_state}/completed"
printf '%s' "${old_config}" >"${config_dir}/gateway.json"
fresh

window_run preflight
window_run switch STUB_CANARY_OUTPUT='{"severity":"INFO","msg":"canary_skipped","reason":"canary_not_configured"}'
check "release window: a configuration without a canary keeps the other checks" said release_completed
rm -f "${window_state}/completed"
fresh

rm -rf /run/sim-g/edge/conf /mnt/disks/data/postgres/PG_VERSION

run bash "${bin}/sim-g-recover.sh"
check "recover: restarts failed workloads" \
  called "systemctl start --no-block sim-g-postgres.service sim-g-gateway.service sim-g-edge.service sim-g-certificate.timer sim-g-backup.timer sim-g-backup-recent.timer sim-g-backup-stale.timer sim-g-backup-daily-stale.timer sim-g-disk-usage.timer sim-g-session-limit.timer sim-g-log-ship.timer"
mkdir -p /run/sim-g
touch /run/sim-g/maintenance
run bash "${bin}/sim-g-recover.sh"
check "recover: does nothing during maintenance" not_called "systemctl start"
rm -f /run/sim-g/maintenance

# --- host log shipping: a real journal, real journalctl and curl -----------
# Journal files are built from journald's export format; the metadata server
# and Cloud Logging are one loopback server that records each request.
ship="$(mktemp -d)"
python3 - "${ship}" <<'EOF' &
import http.server, os, sys
root = sys.argv[1]
metadata = {
    '/computeMetadata/v1/project/project-id': 'synthetic-gateway-dev',
    '/computeMetadata/v1/instance/id': '4815162342',
    '/computeMetadata/v1/instance/zone': 'projects/123456/zones/us-central1-a',
    '/computeMetadata/v1/instance/service-accounts/default/token':
        '{"access_token":"synthetic-token","expires_in":3599,"token_type":"Bearer"}',
}
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass
    def do_GET(self):
        if (os.path.exists(f'{root}/metadata-down') or self.path not in metadata
                or self.headers.get('Metadata-Flavor') != 'Google'):
            self.send_response(503)
            self.end_headers()
            return
        self.send_response(200)
        self.end_headers()
        self.wfile.write(metadata[self.path].encode())
    def do_POST(self):
        body = self.rfile.read(int(self.headers['Content-Length']))
        count = len([name for name in os.listdir(root) if name.endswith('.request')])
        with open(f'{root}/{count:03d}.request', 'wb') as target:
            target.write(body)
        with open(f'{root}/{count:03d}.auth', 'w') as target:
            target.write(f"{self.path} {self.headers.get('Authorization', '')} {self.headers.get('Content-Type', '')}")
        code = 200
        if os.path.exists(f'{root}/status'):
            code = int(open(f'{root}/status').read())
        self.send_response(code)
        self.end_headers()
server = http.server.HTTPServer(('127.0.0.1', 0), Handler)
with open(f'{root}/port.tmp', 'w') as port:
    port.write(str(server.server_port))
os.rename(f'{root}/port.tmp', f'{root}/port')
server.serve_forever()
EOF
ship_server=$!
for _ in $(seq 1 50); do [[ -e "${ship}/port" ]] && break; sleep 0.1; done
ship_url="http://127.0.0.1:$(cat "${ship}/port")"
boot=0123456789abcdef0123456789abcdef
now="$(date -u +%s)"
# One export entry: unit priority seconds-ago micros message.
entry() {
  local when=$(((now - $3) * 1000000 + $4))
  printf '__REALTIME_TIMESTAMP=%s\n__MONOTONIC_TIMESTAMP=%s\n_BOOT_ID=%s\n_SYSTEMD_UNIT=%s\nPRIORITY=%s\nSYSLOG_IDENTIFIER=bash\n_PID=42\n_HOSTNAME=family-brain-gateway\nMESSAGE=%s\n\n' \
    "${when}" "${when}" "${boot}" "$1" "$2" "$5"
}
journal() { # name < export entries
  local name="${1:?}"
  rm -f "${ship:?}/${name}.journal"
  /lib/systemd/systemd-journal-remote --output="${ship}/${name}.journal" - >/dev/null 2>&1
}
clear_requests() { find "${ship:?}" -maxdepth 1 \( -name '*.request' -o -name '*.auth' -o -name position \) -delete; }
{
  entry sim-g-backup-recent.service 6 300 111111 '{"severity":"INFO","msg":"backup_completed","tier":"recent","object":"family-brain-gateway/2026/10/29/20261029T181500Z.dump.age","bytes":41745}'
  entry sim-g-backup-stale.service 6 290 222222 '{"severity":"ERROR","msg":"backup_stale","reason":"backup_too_old","age_seconds":2218}'
  entry sim-g-backup-stale.service 6 280 0 'Starting sim-g-backup-stale.service...'
  entry sim-g-gateway.service 6 270 0 'Error response from daemon: No such container: sim-g-gateway'
  entry sim-g-log-ship.service 3 260 0 '{"severity":"ERROR","msg":"log_ship_failed","reason":"log_ship_http_503"}'
  entry docker.service 6 250 0 '{"severity":"INFO","msg":"not_a_sim_g_unit"}'
  entry sim-g-edge.service 6 240 0 '{"severity":"INFO","msg":"nested","detail":{"a":1}}'
  entry sim-g-edge.service 6 230 0 '{"severity":"INFO","msg":"quoted","reason":"a\"b"}'
  entry sim-g-edge.service 6 220 0 '{"msg":"no_severity","severity":"INFO"}'
  entry sim-g-data-disk.service 6 210 333333 '{"severity":"INFO","msg":"data_disk_ready","formatted":true}'
  entry sim-g-backup-recent.service 6 7200 0 '{"severity":"INFO","msg":"before_this_boot"}'
} | journal first
echo 600.00 600.00 >"${ship}/uptime"
log_ship=(env "SIM_G_JOURNAL_FILE=${ship}/first.journal" "SIM_G_LOG_SHIP_STATE=${ship}/position"
  "SIM_G_METADATA_URL=${ship_url}/computeMetadata/v1" "SIM_G_LOGGING_URL=${ship_url}/v2/entries:write"
  "SIM_G_UPTIME_FILE=${ship}/uptime" "PATH=${real_path}" bash "${bin}/sim-g-log-ship.sh")
requests() { find "${ship}" -maxdepth 1 -name '*.request' | wc -l | tr -d ' '; }
# The shipped request, checked as Cloud Logging would read it.
shipped() { # request-number python-condition
  python3 - "${ship}/$(printf %03d "$1").request" "$2" <<'EOF'
import json, re, sys
body = json.load(open(sys.argv[1]))
entries = body['entries']
msgs = [entry['jsonPayload']['msg'] for entry in entries]
# The condition is a fixed expression written in this file, never request data.
sys.exit(0 if eval(sys.argv[2]) else 1)
EOF
}
first_position="$(((now - 210) * 1000000 + 333333))"

run "${log_ship[@]}"
check "log ship: ships and succeeds quietly" bash -c '[[ $0 -eq 0 && -z "$1" ]]' "${status}" "${output}"
check "log ship: one request" test "$(requests)" -eq 1
check "log ship: only sim-g services' info lines in the host scripts' shape, since boot (even after a clock step)" \
  shipped 0 "msgs == ['backup_completed', 'backup_stale', 'data_disk_ready']"
check "log ship: each line is the jsonPayload unchanged" \
  shipped 0 "entries[0]['jsonPayload'] == {'severity': 'INFO', 'msg': 'backup_completed', 'tier': 'recent', 'object': 'family-brain-gateway/2026/10/29/20261029T181500Z.dump.age', 'bytes': 41745} and entries[2]['jsonPayload']['formatted'] is True"
check "log ship: each keeps its own severity" \
  shipped 0 "[entry['severity'] for entry in entries] == ['INFO', 'ERROR', 'INFO']"
check "log ship: the journal's time, to the microsecond" \
  shipped 0 "all(re.fullmatch(r'\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z', entry['timestamp']) for entry in entries) and entries[0]['timestamp'].endswith('.111111Z')"
check "log ship: a 32-hex insertId per line" \
  shipped 0 "len({entry['insertId'] for entry in entries}) == 3 and all(re.fullmatch('[0-9a-f]{32}', entry['insertId']) for entry in entries)"
check "log ship: as this instance, in the sim-g-host log" \
  shipped 0 "body['logName'] == 'projects/synthetic-gateway-dev/logs/sim-g-host' and body['resource'] == {'type': 'gce_instance', 'labels': {'project_id': 'synthetic-gateway-dev', 'instance_id': '4815162342', 'zone': 'us-central1-a'}}"
check "log ship: the token goes only in the Authorization header" \
  grep -qx '/v2/entries:write Bearer synthetic-token application/json' "${ship}/000.auth"
check "log ship: the position is the last line's time, root-only" \
  bash -c '[[ "$(cat "$0")" == "$1" && "$(stat -c %a "$0")" == 600 ]]' "${ship}/position" "${first_position}"

run "${log_ship[@]}"
check "log ship: nothing new, nothing sent" test "$(requests)" -eq 1

{
  entry sim-g-backup-recent.service 6 300 111111 '{"severity":"INFO","msg":"backup_completed","tier":"recent","object":"family-brain-gateway/2026/10/29/20261029T181500Z.dump.age","bytes":41745}'
  entry sim-g-backup-recent.service 6 60 0 '{"severity":"INFO","msg":"backup_completed","tier":"recent","object":"family-brain-gateway/2026/10/29/20261029T183000Z.dump.age","bytes":41745}'
} | journal second
log_ship[1]="SIM_G_JOURNAL_FILE=${ship}/second.journal"
echo 503 >"${ship}/status"
run "${log_ship[@]}"
check "log ship: a refused request fails at priority err" \
  bash -c '[[ $0 -eq 1 && "$1" == "<3>{\"severity\":\"ERROR\",\"msg\":\"log_ship_failed\",\"reason\":\"log_ship_http_503\"}" ]]' "${status}" "${output}"
check "log ship: a refused request keeps the position" \
  bash -c '[[ "$(cat "$0")" == "$1" ]]' "${ship}/position" "${first_position}"
rm -f "${ship:?}/status"
run "${log_ship[@]}"
check "log ship: the outage is caught up, only after the position" bash -c '[[ $0 -eq 0 ]]' "${status}"
check "log ship: the resent line keeps its insertId" \
  python3 -c 'import json, sys; a, b = (json.load(open(f))["entries"] for f in sys.argv[1:]); sys.exit(0 if len(a) == len(b) == 1 and a[0]["insertId"] == b[0]["insertId"] else 1)' \
  "${ship}/001.request" "${ship}/002.request"

for i in $(seq 1 250); do
  entry sim-g-backup-recent.service 6 50 "${i}" "{\"severity\":\"INFO\",\"msg\":\"backup_completed\",\"tier\":\"recent\",\"bytes\":${i}}"
done | journal many
clear_requests
log_ship[1]="SIM_G_JOURNAL_FILE=${ship}/many.journal"
run "${log_ship[@]}"
check "log ship: a backlog goes in batches of 100, two a run" \
  bash -c '[[ $0 -eq 0 ]] && python3 -c "import json, sys; n = [len(json.load(open(f))[\"entries\"]) for f in sorted(sys.argv[1:])]; sys.exit(0 if n == [100, 100] else 1)" "$1"/*.request' \
  "${status}" "${ship}"
run "${log_ship[@]}"
check "log ship: the next run sends the rest; every line once" \
  bash -c '[[ $0 -eq 0 ]] && python3 -c "import json, sys; b = [e[\"jsonPayload\"][\"bytes\"] for f in sorted(sys.argv[1:]) for e in json.load(open(f))[\"entries\"]]; sys.exit(0 if b == list(range(1, 251)) else 1)" "$1"/*.request' \
  "${status}" "${ship}"

# Lines 100 and 101 share a microsecond, across a batch boundary.
{
  for i in $(seq 1 100); do
    entry sim-g-backup-recent.service 6 40 "${i}" "{\"severity\":\"INFO\",\"msg\":\"backup_completed\",\"bytes\":${i}}"
  done
  entry sim-g-backup-stale.service 6 40 100 '{"severity":"INFO","msg":"backup_recent_fresh","age_seconds":101}'
} | journal tie
clear_requests
log_ship[1]="SIM_G_JOURNAL_FILE=${ship}/tie.journal"
run "${log_ship[@]}"
check "log ship: a line sharing the batch boundary's microsecond still ships" \
  bash -c '[[ $0 -eq 0 ]] && python3 -c "import json, sys; n = sum(len(json.load(open(f))[\"entries\"]) for f in sys.argv[1:]); sys.exit(0 if n == 101 else 1)" "$1"/*.request' \
  "${status}" "${ship}"

# Lines 200 and 201 share a microsecond at the two-batch cut.
{
  for i in $(seq 1 200); do
    entry sim-g-backup-recent.service 6 35 "${i}" "{\"severity\":\"INFO\",\"msg\":\"backup_completed\",\"bytes\":${i}}"
  done
  entry sim-g-backup-stale.service 6 35 200 '{"severity":"INFO","msg":"backup_recent_fresh","age_seconds":201}'
  entry sim-g-backup-stale.service 6 35 300 '{"severity":"INFO","msg":"backup_recent_fresh","age_seconds":202}'
} | journal cut
clear_requests
log_ship[1]="SIM_G_JOURNAL_FILE=${ship}/cut.journal"
run "${log_ship[@]}"
run "${log_ship[@]}"
check "log ship: a line sharing the cut's microsecond ships, then the rest, each once" \
  bash -c '[[ $0 -eq 0 ]] && python3 -c "import json, sys; m = [e[\"jsonPayload\"].get(\"bytes\", e[\"jsonPayload\"].get(\"age_seconds\")) for f in sorted(sys.argv[1:]) for e in json.load(open(f))[\"entries\"]]; sys.exit(0 if m == list(range(1, 201)) + [201, 202] else 1)" "$1"/*.request' \
  "${status}" "${ship}"

# Nothing to ship: an empty result is not a journal failure.
entry sim-g-backup-stale.service 6 30 0 'Starting sim-g-backup-stale.service...' | journal quiet
clear_requests
log_ship[1]="SIM_G_JOURNAL_FILE=${ship}/quiet.journal"
run "${log_ship[@]}"
check "log ship: no host line, no request and no output" \
  bash -c '[[ $0 -eq 0 && -z "$1" && "$2" -eq 0 ]]' "${status}" "${output}" "$(requests)"

log_ship[1]="SIM_G_JOURNAL_FILE=${ship}/second.journal"
clear_requests
run "${log_ship[@]/SIM_G_LOGGING_URL=*/SIM_G_LOGGING_URL=http://127.0.0.1:1/v2/entries:write}"
check "log ship: Cloud Logging unreachable fails at priority err, as status 000" \
  bash -c '[[ $0 -eq 1 && "$1" == "<3>{\"severity\":\"ERROR\",\"msg\":\"log_ship_failed\",\"reason\":\"log_ship_http_000\"}" ]]' "${status}" "${output}"
check "log ship: unreachable keeps no position" test ! -e "${ship}/position"
echo "$(((now + 3600) * 1000000))" >"${ship}/position"
run "${log_ship[@]}"
check "log ship: a position an hour ahead of the clock fails" reason log_ship_position_invalid
check "log ship: a position ahead of the clock sends nothing" test "$(requests)" -eq 0

clear_requests
run "${log_ship[@]/SIM_G_LOGGING_URL=*/SIM_G_LOGGING_URL=https://example.invalid/v2/entries:write}"
check "log ship: another endpoint is refused" reason log_ship_endpoint_refused
check "log ship: a refused endpoint gets nothing" test "$(requests)" -eq 0
touch "${ship}/metadata-down"
run "${log_ship[@]}"
check "log ship: no metadata, no shipping" reason log_ship_metadata_unavailable
rm -f "${ship:?}/metadata-down"
echo 0123 >"${ship}/position"
run "${log_ship[@]}"
check "log ship: a malformed position fails" reason log_ship_position_invalid
check "log ship: a malformed position sends nothing" test "$(requests)" -eq 0
kill "${ship_server}"

# The shape check accepts every JSON line the host scripts printed in the
# cases above, and refuses anything else.
# (Sourced with another $0, so the script defines its functions only.)
check "log ship: every host script line is in the shipped shape" bash -c '
  source "$1"
  grep "^{\"severity\"" "$2" | sort -u >"$2.events"
  [[ "$(wc -l <"$2.events")" -ge 50 ]] || { echo "too few lines: $(wc -l <"$2.events")" >&2; exit 1; }
  while IFS= read -r line; do host_event "${line}" || { echo "not shipped: ${line}" >&2; exit 1; }; done <"$2.events"' \
  shape-check "${bin}/sim-g-log-ship.sh" "${printed}"
check "log ship: the shape check accepts a shipped line" \
  bash -c 'source "$1" && host_event "$2"' shape-check "${bin}/sim-g-log-ship.sh" '{"severity":"INFO","msg":"backup_completed","tier":"recent","bytes":1}'
for line in 'plain text' '{"severity":"INFO","msg":"a","n":{"x":1}}' '{"severity":"INFO","msg":"a","s":"q\"q"}' \
  "$(printf '{"severity":"INFO","msg":"a","s":"tab\there"}')" '{"severity":"INFO","msg":"A"}' '{"severity":"LOUD","msg":"a"}' \
  '{"msg":"a","severity":"INFO"}' '{"severity":"INFO","msg":"a"} trailing' '{"severity":"INFO","msg":"a","n":007}'; do
  check "log ship: not shipped: ${line}" fails bash -c 'source "$1" && host_event "$2"' shape-check "${bin}/sim-g-log-ship.sh" "${line}"
done

if [[ "${failures}" -ne 0 ]]; then
  echo "${failures} host case(s) failed" >&2
  exit 1
fi
echo "all host cases passed"
