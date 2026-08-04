#!/usr/bin/env bash
# =============================================================================
# preflight-check.sh — READ-ONLY readiness audit of a target host.
# Owner: Team B (B1).
# =============================================================================
# THIS SCRIPT MAKES NO CHANGES. It runs no apt, no systemctl start/stop/enable,
# no ufw mutation, no file write, no docker run. Every command below is a read.
# You can run it on production at any time, including before you trust it.
#
# It prints a PASS / WARN / FAIL / SKIP table and exits:
#   0  everything that ran, passed
#   1  no failures, but warnings and/or skips
#   2  at least one FAIL — the host is not ready
#
# Checks that only make sense on the deployment target degrade to SKIP with an
# explicit reason when run elsewhere (for example on a macOS laptop), rather than
# silently passing. A SKIP is never counted as a pass.
#
# STATUS: this script HAS been executed — on the macOS control machine, where the
# host-agnostic checks run for real and the Linux-specific ones report SKIP.
# Verbatim output is in coordination/status/team-b.md. It has NOT been run
# against an Ubuntu server, because no server exists.
# =============================================================================

set -uo pipefail   # deliberately NOT -e: a failing check must not abort the audit

readonly SCRIPT_NAME="preflight-check.sh"
readonly MIN_RAM_MB=7000        # 8 GB class box; docker-compose.yml allocates 3712 MB
readonly MIN_DISK_GB=35
readonly MIN_CPUS=2
readonly MK_ROOT="/opt/mk"
# Frozen SERVICE_PORTS from packages/contracts/sql.ts.
# 8787/8000/8080 from SERVICE_PORTS; 6001/6002 are Coolify realtime + terminal,
# which are admin surfaces too and must never answer on 0.0.0.0.
readonly ADMIN_PORTS="5432 4000 5678 8787 8000 8080 6001 6002"
readonly PUBLIC_PORTS="80 443"

N_PASS=0; N_WARN=0; N_FAIL=0; N_SKIP=0
IS_LINUX="false"
IS_UBUNTU="false"
UBUNTU_VERSION=""

if [ "$(uname -s)" = "Linux" ]; then IS_LINUX="true"; fi
if [ "$IS_LINUX" = "true" ] && [ -r /etc/os-release ]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  [ "${ID:-}" = "ubuntu" ] && IS_UBUNTU="true"
  UBUNTU_VERSION="${VERSION_ID:-}"
fi

row() {
  # $1 status, $2 check name, $3 detail
  local colour reset="\033[0m"
  case "$1" in
    PASS) colour="\033[32m" ;;
    WARN) colour="\033[33m" ;;
    FAIL) colour="\033[31m" ;;
    SKIP) colour="\033[90m" ;;
    *)    colour="" ;;
  esac
  printf "${colour}%-5s${reset}  %-34s  %s\n" "$1" "$2" "$3"
}
pass() { row PASS "$1" "$2"; N_PASS=$((N_PASS + 1)); }
warn() { row WARN "$1" "$2"; N_WARN=$((N_WARN + 1)); }
fail() { row FAIL "$1" "$2"; N_FAIL=$((N_FAIL + 1)); }
skip() { row SKIP "$1" "$2"; N_SKIP=$((N_SKIP + 1)); }
section() { printf '\n\033[1m-- %s %s\033[0m\n' "$1" "$(printf '%.0s-' $(seq 1 $((58 - ${#1}))))"; }

linux_only() {
  # $1 = check name. Returns 0 if we may run it, 1 after emitting a SKIP.
  if [ "$IS_LINUX" = "true" ]; then return 0; fi
  skip "$1" "not Linux (uname=$(uname -s)); this check only applies to the deployment target"
  return 1
}

# =============================================================================
check_os() {
  section "Operating system"

  if [ "$IS_LINUX" != "true" ]; then
    skip "os.distribution" "host is $(uname -s) $(uname -r); the target must be Ubuntu"
  elif [ "$IS_UBUNTU" = "true" ]; then
    case " 22.04 24.04 26.04 " in
      *" $UBUNTU_VERSION "*) pass "os.distribution" "Ubuntu $UBUNTU_VERSION (supported)" ;;
      *) fail "os.distribution" "Ubuntu $UBUNTU_VERSION is outside the tested set (22.04/24.04/26.04)" ;;
    esac
  else
    fail "os.distribution" "expected Ubuntu, found ID='${ID:-unknown}'"
  fi

  pass "os.kernel" "$(uname -s) $(uname -r) $(uname -m)"

  if [ "$(uname -m)" = "x86_64" ] || [ "$(uname -m)" = "aarch64" ] || [ "$(uname -m)" = "arm64" ]; then
    pass "os.architecture" "$(uname -m) — multi-arch images available"
  else
    fail "os.architecture" "$(uname -m) is not covered by the pinned images"
  fi
}

check_resources() {
  section "Resources"

  local mem_mb=""
  if [ -r /proc/meminfo ]; then
    mem_mb="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"
  elif command -v sysctl >/dev/null 2>&1; then
    mem_mb="$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1048576 ))"
  fi
  if [ -z "$mem_mb" ] || [ "$mem_mb" = "0" ]; then
    skip "resources.ram" "could not read total memory on this platform"
  elif [ "$mem_mb" -ge "$MIN_RAM_MB" ]; then
    pass "resources.ram" "${mem_mb} MB (need >= ${MIN_RAM_MB} MB)"
  else
    fail "resources.ram" "${mem_mb} MB is below ${MIN_RAM_MB} MB; the compose stack allocates 3712 MB and Coolify needs its own"
  fi

  local cpus=""
  if command -v nproc >/dev/null 2>&1; then cpus="$(nproc)"
  elif command -v sysctl >/dev/null 2>&1; then cpus="$(sysctl -n hw.ncpu 2>/dev/null || echo "")"; fi
  if [ -z "$cpus" ]; then
    skip "resources.cpu" "could not determine CPU count"
  elif [ "$cpus" -ge "$MIN_CPUS" ]; then
    pass "resources.cpu" "${cpus} cores (need >= ${MIN_CPUS})"
  else
    fail "resources.cpu" "${cpus} core(s) is below ${MIN_CPUS}"
  fi

  local disk_gb
  disk_gb="$(df -g / 2>/dev/null | awk 'NR==2 {print $4}')"
  if [ -z "$disk_gb" ]; then
    disk_gb="$(df -BG / 2>/dev/null | awk 'NR==2 {gsub(/G/,"",$4); print $4}')"
  fi
  if [ -z "$disk_gb" ]; then
    skip "resources.disk_root" "could not read free space on /"
  elif [ "$disk_gb" -ge "$MIN_DISK_GB" ]; then
    pass "resources.disk_root" "${disk_gb} GB free on / (need >= ${MIN_DISK_GB} GB)"
  else
    fail "resources.disk_root" "${disk_gb} GB free on / is below ${MIN_DISK_GB} GB"
  fi

  if linux_only "resources.swap"; then
    local swap_mb
    swap_mb="$(awk '/SwapTotal/ {printf "%d", $2/1024}' /proc/meminfo 2>/dev/null || echo 0)"
    if [ "${swap_mb:-0}" -gt 0 ]; then
      # docker-compose.yml sets memswap_limit == mem_limit, so containers cannot
      # swap. Host swap is still useful as a safety margin for the kernel.
      pass "resources.swap" "${swap_mb} MB (containers have swap disabled via memswap_limit)"
    else
      warn "resources.swap" "no swap. An OOM here kills a container instead of slowing it down."
    fi
  fi
}

check_docker() {
  section "Container platform"

  if ! command -v docker >/dev/null 2>&1; then
    fail "docker.binary" "docker is NOT installed; the compose topology cannot run"
    skip "docker.compose_v2" "docker absent"
    skip "docker.daemon" "docker absent"
    skip "docker.ufw_bypass" "docker absent"
    return 0
  fi
  pass "docker.binary" "$(docker --version 2>/dev/null | head -1)"

  if docker compose version >/dev/null 2>&1; then
    pass "docker.compose_v2" "$(docker compose version --short 2>/dev/null || docker compose version 2>/dev/null | head -1)"
  else
    fail "docker.compose_v2" "'docker compose' (v2 plugin) not available; docker-compose.yml uses v2-only keys"
  fi

  if docker info >/dev/null 2>&1; then
    local sd lg
    sd="$(docker info --format '{{.Driver}}' 2>/dev/null || echo unknown)"
    lg="$(docker info --format '{{.LoggingDriver}}' 2>/dev/null || echo unknown)"
    pass "docker.daemon" "reachable (storage=$sd logging=$lg)"
  else
    fail "docker.daemon" "docker is installed but the daemon is unreachable (permissions, or not running)"
  fi

  # THE check that catches accidental public exposure of Postgres. Read-only.
  if [ "$IS_LINUX" = "true" ] && command -v iptables >/dev/null 2>&1; then
    local exposed
    exposed="$(iptables -t nat -S DOCKER 2>/dev/null | grep -- '-j DNAT' | grep -cv '127\.0\.0\.1' || true)"
    if [ "${exposed:-0}" -eq 0 ]; then
      pass "docker.ufw_bypass" "no non-loopback Docker DNAT rules (UFW cannot be bypassed)"
    else
      fail "docker.ufw_bypass" "${exposed} Docker DNAT rule(s) publish on a non-loopback address; UFW does NOT filter these"
    fi
  else
    skip "docker.ufw_bypass" "iptables unavailable (needs root on Linux)"
  fi

  if docker network inspect mk-edge >/dev/null 2>&1; then
    pass "docker.network_mk_edge" "exists (docker-compose.yml declares it external)"
  else
    warn "docker.network_mk_edge" "missing. Create it before first deploy: docker network create mk-edge"
  fi
}

check_ports() {
  section "Port bindings"

  local lister=""
  if command -v ss >/dev/null 2>&1; then lister="ss"
  elif command -v lsof >/dev/null 2>&1; then lister="lsof"
  elif command -v netstat >/dev/null 2>&1; then lister="netstat"; fi

  if [ -z "$lister" ]; then
    skip "ports.listeners" "no ss/lsof/netstat available to enumerate listeners"
    return 0
  fi

  # Snapshot every listening TCP local address once, then match against it.
  local listeners
  case "$lister" in
    ss)      listeners="$(ss -H -ltn 2>/dev/null | awk '{print $4}')" ;;
    lsof)    listeners="$(lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | awk 'NR>1 {print $9}')" ;;
    netstat) listeners="$(netstat -an 2>/dev/null | awk '/LISTEN/ {print $4}')" ;;
  esac
  pass "ports.listeners" "enumerated with '$lister' ($(printf '%s\n' "$listeners" | grep -c . ) listening sockets)"

  # Admin ports must be free, or bound ONLY to loopback / the tailnet (100.64/10).
  local p bound public
  for p in $ADMIN_PORTS; do
    bound="$(printf '%s\n' "$listeners" | grep -E "[:.]${p}\$" || true)"
    if [ -z "$bound" ]; then
      pass "ports.admin_${p}" "free"
      continue
    fi
    public="$(printf '%s\n' "$bound" | grep -vE '^(127\.0\.0\.1|\[::1\]|::1|localhost|100\.[0-9]+\.[0-9]+\.[0-9]+)' || true)"
    if [ -z "$public" ]; then
      pass "ports.admin_${p}" "bound loopback/tailnet only: $(printf '%s' "$bound" | tr '\n' ' ')"
    else
      fail "ports.admin_${p}" "bound to a NON-loopback address: $(printf '%s' "$public" | tr '\n' ' ')"
    fi
  done

  for p in $PUBLIC_PORTS; do
    bound="$(printf '%s\n' "$listeners" | grep -E "[:.]${p}\$" || true)"
    if [ -n "$bound" ]; then
      pass "ports.public_${p}" "in use (expected: the reverse proxy): $(printf '%s' "$bound" | tr '\n' ' ')"
    else
      warn "ports.public_${p}" "nothing listening; the public webhook ingress will not answer"
    fi
  done
}

check_time() {
  section "Time"

  if command -v timedatectl >/dev/null 2>&1; then
    local tz ntp synced
    tz="$(timedatectl show -p Timezone --value 2>/dev/null || echo unknown)"
    ntp="$(timedatectl show -p NTP --value 2>/dev/null || echo unknown)"
    synced="$(timedatectl show -p NTPSynchronized --value 2>/dev/null || echo unknown)"
    if [ "$tz" = "Asia/Kolkata" ] || [ "$tz" = "UTC" ]; then
      pass "time.timezone" "$tz"
    else
      warn "time.timezone" "$tz (expected Asia/Kolkata to match TZ in .env, or UTC)"
    fi
    [ "$ntp" = "yes" ]    && pass "time.ntp_enabled" "systemd-timesyncd active" || fail "time.ntp_enabled" "NTP is '$ntp'"
    # Clock skew silently breaks TLS, the 900s approval TTL, and S3 signatures.
    [ "$synced" = "yes" ] && pass "time.ntp_synced"  "clock is synchronised"     || fail "time.ntp_synced" "NTPSynchronized='$synced'; approval TTLs and S3 signing will misbehave"
  else
    skip "time.timezone" "timedatectl not available"
    skip "time.ntp_enabled" "timedatectl not available"
    skip "time.ntp_synced" "timedatectl not available"
  fi
  pass "time.now_utc" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}

check_tailnet() {
  section "Private network"

  if ! command -v tailscale >/dev/null 2>&1; then
    fail "tailnet.binary" "tailscale is NOT installed; admin surfaces would be unreachable"
    skip "tailnet.state" "tailscale absent"
    skip "tailnet.funnel_off" "tailscale absent"
    skip "tailnet.interface" "tailscale absent"
    return 0
  fi
  pass "tailnet.binary" "$(tailscale version 2>/dev/null | head -1)"

  if tailscale status >/dev/null 2>&1; then
    local self
    self="$(tailscale status 2>/dev/null | head -1 | awk '{print $1" "$2}')"
    pass "tailnet.state" "joined and reachable ($self)"
  else
    fail "tailnet.state" "tailscale is installed but not joined/up"
  fi

  # Funnel exposes a served port to the PUBLIC internet. It must be off.
  if tailscale funnel status 2>/dev/null | grep -qi 'https://'; then
    fail "tailnet.funnel_off" "Tailscale Funnel is exposing something PUBLICLY — admin surfaces may be on the internet"
  else
    pass "tailnet.funnel_off" "Funnel is off; nothing served publicly"
  fi

  if [ "$IS_LINUX" = "true" ]; then
    if ip link show tailscale0 >/dev/null 2>&1; then
      pass "tailnet.interface" "tailscale0 is up"
    else
      fail "tailnet.interface" "tailscale0 does not exist; the UFW tailnet rule cannot apply"
    fi
  else
    skip "tailnet.interface" "interface naming check is Linux-specific"
  fi
}

check_firewall() {
  section "Firewall and intrusion prevention"

  if ! linux_only "firewall.ufw_active"; then
    skip "firewall.ufw_default_deny" "not Linux"
    skip "firewall.fail2ban" "not Linux"
    return 0
  fi

  if ! command -v ufw >/dev/null 2>&1; then
    fail "firewall.ufw_active" "ufw is not installed"
    skip "firewall.ufw_default_deny" "ufw absent"
  else
    local st
    st="$(ufw status verbose 2>/dev/null || echo "")"
    if [ -z "$st" ]; then
      skip "firewall.ufw_active" "'ufw status' returned nothing (needs root)"
      skip "firewall.ufw_default_deny" "needs root"
    else
      printf '%s' "$st" | head -1 | grep -q 'Status: active' \
        && pass "firewall.ufw_active" "active" \
        || fail "firewall.ufw_active" "UFW is INACTIVE"
      printf '%s' "$st" | grep -q 'deny (incoming)' \
        && pass "firewall.ufw_default_deny" "default deny incoming" \
        || fail "firewall.ufw_default_deny" "default incoming policy is not deny"
    fi
  fi

  if command -v fail2ban-client >/dev/null 2>&1; then
    if fail2ban-client status sshd >/dev/null 2>&1; then
      local banned
      banned="$(fail2ban-client status sshd 2>/dev/null | awk -F':' '/Currently banned/ {gsub(/ /,"",$2); print $2}')"
      pass "firewall.fail2ban" "sshd jail active (currently banned: ${banned:-0})"
    else
      fail "firewall.fail2ban" "fail2ban present but the sshd jail is NOT loaded"
    fi
  else
    fail "firewall.fail2ban" "fail2ban is not installed"
  fi
}

check_sshd() {
  section "SSH"

  if ! command -v sshd >/dev/null 2>&1; then
    skip "ssh.config_valid" "sshd binary not on PATH"
    skip "ssh.root_login" "sshd binary not on PATH"
    skip "ssh.password_auth" "sshd binary not on PATH"
    return 0
  fi

  # `sshd -T` prints the EFFECTIVE config, which is the only reliable way to read
  # it: grepping sshd_config misses drop-ins and Match blocks.
  local effective
  effective="$(sshd -T 2>/dev/null || echo "")"
  if [ -z "$effective" ]; then
    skip "ssh.config_valid" "'sshd -T' produced nothing (needs root)"
    skip "ssh.root_login" "needs root"
    skip "ssh.password_auth" "needs root"
    return 0
  fi
  pass "ssh.config_valid" "'sshd -T' parsed the effective configuration"

  printf '%s\n' "$effective" | grep -qi '^permitrootlogin no$' \
    && pass "ssh.root_login" "PermitRootLogin no" \
    || fail "ssh.root_login" "PermitRootLogin is '$(printf '%s\n' "$effective" | awk '/^permitrootlogin/ {print $2}')'"

  printf '%s\n' "$effective" | grep -qi '^passwordauthentication no$' \
    && pass "ssh.password_auth" "PasswordAuthentication no" \
    || fail "ssh.password_auth" "PasswordAuthentication is '$(printf '%s\n' "$effective" | awk '/^passwordauthentication/ {print $2}')'"
}

check_updates_and_logs() {
  section "Patching and log limits"

  if ! linux_only "updates.unattended"; then
    skip "logs.journald_cap" "not Linux"
    return 0
  fi

  if systemctl is-enabled unattended-upgrades >/dev/null 2>&1; then
    pass "updates.unattended" "unattended-upgrades enabled"
  else
    fail "updates.unattended" "unattended-upgrades is not enabled; security patches will not apply"
  fi

  if [ -f /var/run/reboot-required ]; then
    warn "updates.reboot_pending" "a reboot is required to finish applying updates"
  else
    pass "updates.reboot_pending" "no pending reboot"
  fi

  local cap
  cap="$(journalctl --disk-usage 2>/dev/null || echo "")"
  if grep -rqs 'SystemMaxUse' /etc/systemd/journald.conf.d/ /etc/systemd/journald.conf 2>/dev/null; then
    pass "logs.journald_cap" "SystemMaxUse is set. ${cap}"
  else
    fail "logs.journald_cap" "no SystemMaxUse cap; journald will grow to 10% of the filesystem. ${cap}"
  fi
}

check_directories() {
  section "Filesystem layout"

  if [ ! -d "$MK_ROOT" ]; then
    fail "fs.mk_root" "$MK_ROOT does not exist; run infra/harden-server.sh"
    skip "fs.data_dirs" "$MK_ROOT absent"
    skip "fs.backup_dir_mode" "$MK_ROOT absent"
    return 0
  fi
  pass "fs.mk_root" "$MK_ROOT exists"

  local d missing=""
  for d in config config/litellm config/gateway data data/postgres data/n8n \
           data/openclaw data/hermes data/events backups backups/state restore logs; do
    [ -d "${MK_ROOT}/${d}" ] || missing="$missing $d"
  done
  if [ -z "$missing" ]; then
    pass "fs.data_dirs" "all bind-mount targets present"
  else
    fail "fs.data_dirs" "missing:$missing — Docker will fail to start the affected services"
  fi

  # Backups are a full copy of production. 0700 or it is a data leak.
  if [ -d "${MK_ROOT}/backups" ]; then
    local mode
    mode="$(stat -c '%a' "${MK_ROOT}/backups" 2>/dev/null || stat -f '%Lp' "${MK_ROOT}/backups" 2>/dev/null || echo "")"
    if [ "$mode" = "700" ]; then
      pass "fs.backup_dir_mode" "${MK_ROOT}/backups is 0700"
    else
      fail "fs.backup_dir_mode" "${MK_ROOT}/backups is 0${mode}; it holds a full copy of production and must be 0700"
    fi
  else
    skip "fs.backup_dir_mode" "backups directory absent"
  fi
}

check_env_file() {
  section "Runtime environment file"
  # Mode only. This script NEVER reads the contents of .env.
  local candidate found=""
  for candidate in ./infra/.env ./.env /opt/mk/infra/.env; do
    if [ -f "$candidate" ]; then found="$candidate"; break; fi
  done
  if [ -z "$found" ]; then
    warn "env.present" "no .env found at ./infra/.env, ./.env or /opt/mk/infra/.env; compose will fail on \${VAR:?} guards"
    skip "env.mode" "no .env found"
    return 0
  fi
  pass "env.present" "$found"
  local mode
  mode="$(stat -c '%a' "$found" 2>/dev/null || stat -f '%Lp' "$found" 2>/dev/null || echo "")"
  case "$mode" in
    600|400) pass "env.mode" "0${mode} (secrets not group/world readable)" ;;
    *)       fail "env.mode" "0${mode}; every provider API key in it is readable by other users. chmod 600." ;;
  esac
}

check_backup_tooling() {
  section "Backup tooling"
  local have_enc=""
  command -v age >/dev/null 2>&1 && have_enc="age"
  [ -z "$have_enc" ] && command -v gpg >/dev/null 2>&1 && have_enc="gpg"
  if [ -n "$have_enc" ]; then
    pass "backup.encryption_tool" "$have_enc present"
  else
    fail "backup.encryption_tool" "neither 'age' nor 'gpg' found; backup.sh will refuse to run (by design)"
  fi

  command -v pg_dump >/dev/null 2>&1 \
    && pass "backup.pg_dump" "$(pg_dump --version 2>/dev/null | head -1)" \
    || fail "backup.pg_dump" "pg_dump not found on the host (the backup container carries its own)"

  command -v aws >/dev/null 2>&1 \
    && pass "backup.s3_client" "$(aws --version 2>&1 | head -1)" \
    || fail "backup.s3_client" "aws CLI not found; nothing can be uploaded off-host"

  if [ -f "${MK_ROOT}/backups/state/last-success" ]; then
    pass "backup.last_success" "$(cat "${MK_ROOT}/backups/state/last-success" 2>/dev/null)"
  else
    warn "backup.last_success" "no successful backup recorded yet at ${MK_ROOT}/backups/state/last-success"
  fi
}

# =============================================================================
main() {
  printf '\n\033[1m%s\033[0m — READ-ONLY host readiness audit\n' "$SCRIPT_NAME"
  printf 'host: %s   at: %s\n' "$(hostname 2>/dev/null || echo unknown)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf 'This script changes nothing.\n'

  check_os
  check_resources
  check_docker
  check_ports
  check_time
  check_tailnet
  check_firewall
  check_sshd
  check_updates_and_logs
  check_directories
  check_env_file
  check_backup_tooling

  printf '\n\033[1m-- SUMMARY %s\033[0m\n' "$(printf '%.0s-' $(seq 1 48))"
  printf '  PASS %3d\n  WARN %3d\n  FAIL %3d\n  SKIP %3d\n\n' "$N_PASS" "$N_WARN" "$N_FAIL" "$N_SKIP"

  if [ "$N_FAIL" -gt 0 ]; then
    printf '  \033[31mNOT READY\033[0m — %d check(s) failed. Fix them before deploying.\n\n' "$N_FAIL"
    return 2
  fi
  if [ "$N_WARN" -gt 0 ] || [ "$N_SKIP" -gt 0 ]; then
    printf '  \033[33mREADY WITH CAVEATS\033[0m — %d warning(s), %d skipped. A SKIP is not a PASS:\n' "$N_WARN" "$N_SKIP"
    printf '  re-run this on the actual target host to convert skips into real results.\n\n'
    return 1
  fi
  printf '  \033[32mREADY\033[0m — every check passed.\n\n'
  return 0
}

main
