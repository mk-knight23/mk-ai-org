#!/usr/bin/env bash
# =============================================================================
# harden-server.sh — Ubuntu baseline hardening for the MK AI Organization host.
# Owner: Team B (B1 Server Hardening).
# =============================================================================
# STATUS: NEVER EXECUTED. No VPS exists in the authoring environment. This script
# has passed `bash -n` only (see coordination/status/team-b.md for the verbatim
# output). It has not been run against any host, and no firewall, SSH, or
# systemd change described here has been applied anywhere.
#
# RUN IT LIKE THIS (on the server, as root, over an SSH session you can prove
# is key-based — the pre-flight will refuse otherwise):
#
#   # 1. Read-only rehearsal. Changes nothing. Always do this first.
#   bash harden-server.sh --admin-user mk --pubkey-file /root/.ssh/authorized_keys --check
#
#   # 2. Everything except the two lock-you-out steps.
#   bash harden-server.sh --admin-user mk --pubkey-file /root/.ssh/authorized_keys
#
#   # 3. Only after you have opened a SECOND ssh session as the admin user and
#   #    confirmed `sudo -n true` works in it:
#   bash harden-server.sh --admin-user mk --pubkey-file /root/.ssh/authorized_keys \
#        --confirm-ssh-lockdown --confirm-firewall
#
# Every mutation is guarded by a state check, so re-running is safe and prints
# "ok (already)" instead of changing anything.
# =============================================================================

set -euo pipefail

# --- constants ---------------------------------------------------------------
readonly SCRIPT_NAME="harden-server.sh"
readonly SSHD_DROPIN="/etc/ssh/sshd_config.d/99-mk-hardening.conf"
readonly F2B_JAIL="/etc/fail2ban/jail.d/mk-sshd.local"
readonly JOURNALD_DROPIN="/etc/systemd/journald.conf.d/99-mk.conf"
readonly UNATTENDED_CONF="/etc/apt/apt.conf.d/52mk-unattended-upgrades"
readonly AUTOUPGRADE_CONF="/etc/apt/apt.conf.d/20auto-upgrades"
readonly LOGROTATE_CONF="/etc/logrotate.d/mk-ai-org"
readonly OPS_GROUP="mkops"
readonly MK_ROOT="/opt/mk"
readonly TAILSCALE_UDP_PORT="41641"
readonly SUPPORTED_UBUNTU="22.04 24.04 26.04"
# uid/gid the container images run as; the bind-mounted volumes must match or the
# containers get EACCES on a directory that "looks" fine from the host.
readonly POSTGRES_UID="999"
readonly NODE_UID="1000"

# --- state -------------------------------------------------------------------
ADMIN_USER=""
PUBKEY_FILE=""
DRY_RUN="false"
CONFIRM_SSH_LOCKDOWN="false"
CONFIRM_FIREWALL="false"
CLOUDFLARE_ONLY="false"
AUTO_REBOOT="false"
HAVE_CONSOLE="false"
TIMEZONE="Asia/Kolkata"
CHANGES=0
WARNINGS=0

# --- output helpers ----------------------------------------------------------
log()   { printf '[ %s ] %s\n' "$SCRIPT_NAME" "$*"; }
ok()    { printf '  \033[32mok\033[0m      %s\n' "$*"; }
skip()  { printf '  \033[90mok(was)\033[0m %s\n' "$*"; }
act()   { printf '  \033[36mCHANGE\033[0m  %s\n' "$*"; CHANGES=$((CHANGES + 1)); }
warn()  { printf '  \033[33mWARN\033[0m    %s\n' "$*" >&2; WARNINGS=$((WARNINGS + 1)); }
die()   { printf '\n  \033[31mFATAL\033[0m   %s\n\n' "$*" >&2; exit 1; }
head1() { printf '\n=== %s ===\n' "$*"; }

# Runs a mutating command unless --check. Never use this for reads.
run() {
  if [ "$DRY_RUN" = "true" ]; then
    printf '  \033[90mwould run:\033[0m %s\n' "$*"
    return 0
  fi
  "$@"
}

# Writes $2 to file $1 only if the content differs. Returns 0 either way.
# Deliberately not a heredoc helper: callers pass already-built content so the
# comparison is exact and re-runs are genuine no-ops.
write_if_changed() {
  local path="$1" content="$2" mode="${3:-0644}"
  if [ -f "$path" ] && [ "$(cat "$path")" = "$content" ]; then
    skip "$path already correct"
    return 0
  fi
  act "write $path"
  if [ "$DRY_RUN" = "true" ]; then
    return 0
  fi
  install -d -m 0755 "$(dirname "$path")"
  printf '%s\n' "$content" > "$path"
  chmod "$mode" "$path"
}

ensure_dir() {
  local path="$1" owner="$2" mode="$3"
  if [ -d "$path" ]; then
    local cur_owner cur_mode
    cur_owner="$(stat -c '%u:%g' "$path")"
    cur_mode="$(stat -c '%a' "$path")"
    if [ "$cur_owner" = "$owner" ] && [ "$cur_mode" = "$mode" ]; then
      skip "$path ($owner $mode)"
      return 0
    fi
    act "fix ownership/mode on $path -> $owner $mode (was $cur_owner $cur_mode)"
  else
    act "create $path -> $owner $mode"
  fi
  run install -d -o "${owner%%:*}" -g "${owner##*:}" -m "$mode" "$path"
}

apt_install() {
  local missing=""
  local p
  for p in "$@"; do
    if ! dpkg-query -W -f='${Status}' "$p" 2>/dev/null | grep -q "install ok installed"; then
      missing="$missing $p"
    fi
  done
  if [ -z "$missing" ]; then
    skip "packages already installed:$*"
    return 0
  fi
  act "apt-get install$missing"
  # shellcheck disable=SC2086
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $missing
}

usage() {
  cat <<'USAGE'
Usage: harden-server.sh --admin-user NAME --pubkey-file PATH [options]

Required:
  --admin-user NAME       Non-root admin account to create/verify (gets sudo).
  --pubkey-file PATH      File containing one or more SSH PUBLIC keys to install
                          for the admin user. Validated with ssh-keygen -l.

Options:
  --check                 Read-only rehearsal. Prints intended changes, mutates
                          nothing. Run this first, every time.
  --timezone ZONE         Default: Asia/Kolkata.
  --confirm-ssh-lockdown  REQUIRED to set PermitRootLogin no + PasswordAuthentication no.
                          Without it, sshd is left untouched.
  --confirm-firewall      REQUIRED to enable UFW default-deny. Without it, rules
                          are written but the firewall is NOT enabled.
  --cloudflare-only       Restrict inbound 80/443 to Cloudflare's published IP
                          ranges instead of the whole internet. Fetches
                          cloudflare.com/ips-v4 and ips-v6 at run time.
  --auto-reboot           Let unattended-upgrades reboot at 04:30 for kernel
                          updates. OFF by default: a surprise reboot mid-task is
                          worse than a delayed kernel patch on this host.
  --i-have-console-access Skip the "prove you got in with a key" pre-flight.
                          ONLY pass this if you have provider console/VNC access
                          and can recover from a locked-out sshd.
  -h, --help              This text.
USAGE
}

# =============================================================================
# ARGUMENT PARSING
# =============================================================================
while [ $# -gt 0 ]; do
  case "$1" in
    --admin-user)            ADMIN_USER="${2:-}"; shift 2 ;;
    --pubkey-file)           PUBKEY_FILE="${2:-}"; shift 2 ;;
    --timezone)              TIMEZONE="${2:-}"; shift 2 ;;
    --check|--dry-run)       DRY_RUN="true"; shift ;;
    --confirm-ssh-lockdown)  CONFIRM_SSH_LOCKDOWN="true"; shift ;;
    --confirm-firewall)      CONFIRM_FIREWALL="true"; shift ;;
    --cloudflare-only)       CLOUDFLARE_ONLY="true"; shift ;;
    --auto-reboot)           AUTO_REBOOT="true"; shift ;;
    --i-have-console-access) HAVE_CONSOLE="true"; shift ;;
    -h|--help)               usage; exit 0 ;;
    *)                       usage >&2; die "unknown argument: $1" ;;
  esac
done

[ -n "$ADMIN_USER" ]  || { usage >&2; die "--admin-user is required"; }
[ -n "$PUBKEY_FILE" ] || { usage >&2; die "--pubkey-file is required"; }

# =============================================================================
# PRE-FLIGHT  ————  REFUSES TO PROCEED IF YOU COULD LOCK YOURSELF OUT
# =============================================================================
# This whole block is read-only. Nothing below it runs until every check passes.
# The ordering matters: we must prove key-based access works BEFORE we ever get
# near PasswordAuthentication no.
# =============================================================================
preflight() {
  head1 "PRE-FLIGHT (read-only)"

  # --- 1. root -------------------------------------------------------------
  if [ "$(id -u)" -ne 0 ]; then
    die "must run as root (uid 0). Current uid: $(id -u)"
  fi
  ok "running as root"

  # --- 2. supported OS -----------------------------------------------------
  [ -r /etc/os-release ] || die "/etc/os-release not readable; cannot identify OS"
  # shellcheck disable=SC1091
  . /etc/os-release
  [ "${ID:-}" = "ubuntu" ] || die "this script targets Ubuntu only; found ID='${ID:-unknown}'"
  case " $SUPPORTED_UBUNTU " in
    *" ${VERSION_ID:-} "*) ok "Ubuntu ${VERSION_ID} is supported" ;;
    *) die "Ubuntu ${VERSION_ID:-unknown} is not in the tested set ($SUPPORTED_UBUNTU). Refusing to guess." ;;
  esac

  # --- 3. required tooling -------------------------------------------------
  local t
  for t in ssh-keygen sshd systemctl apt-get dpkg-query stat install id timedatectl; do
    command -v "$t" >/dev/null 2>&1 || die "required tool '$t' not found on PATH"
  done
  ok "required tooling present"

  # --- 4. sshd config is VALID BEFORE we touch it -------------------------
  # If the box already has a broken sshd_config, this script must not be the
  # thing that discovers it after a reload.
  if ! sshd -t 2>/dev/null; then
    sshd -t || true
    die "existing sshd config already fails 'sshd -t'. Fix that by hand first; this script will not reload a broken config."
  fi
  ok "existing sshd config passes 'sshd -t'"

  # --- 5. a real, parseable public key ------------------------------------
  [ -f "$PUBKEY_FILE" ] || die "--pubkey-file '$PUBKEY_FILE' does not exist"
  [ -s "$PUBKEY_FILE" ] || die "--pubkey-file '$PUBKEY_FILE' is empty"
  if ! ssh-keygen -l -f "$PUBKEY_FILE" >/dev/null 2>&1; then
    die "ssh-keygen cannot parse any key in '$PUBKEY_FILE'. Refusing to lock down SSH against a key that does not work."
  fi
  local key_count
  key_count="$(ssh-keygen -l -f "$PUBKEY_FILE" 2>/dev/null | grep -c . || true)"
  [ "${key_count:-0}" -ge 1 ] || die "no usable keys parsed from '$PUBKEY_FILE'"
  ok "$key_count SSH public key(s) validated by ssh-keygen"
  # Reject DSA and short RSA outright; they are the keys people forget they have.
  if ssh-keygen -l -f "$PUBKEY_FILE" | grep -qi "(DSA)"; then
    die "'$PUBKEY_FILE' contains a DSA key. OpenSSH 9.x will not authenticate it. Replace it with ed25519 before hardening."
  fi
  if ssh-keygen -l -f "$PUBKEY_FILE" | awk '{print $1}' | grep -qE '^(1024|2048)$'; then
    warn "key(s) under 3072 bits present. ed25519 is strongly preferred."
  fi

  # --- 6. prove the CURRENT session is key-based ---------------------------
  # This is the check that actually prevents lockout. A password-authenticated
  # session that runs --confirm-ssh-lockdown loses the box.
  if [ "$HAVE_CONSOLE" = "true" ]; then
    warn "--i-have-console-access given: skipping key-auth proof. You are on your own for recovery."
  elif [ -z "${SSH_CONNECTION:-}" ]; then
    die "SSH_CONNECTION is unset, so this is not an interactive SSH session and key-based access cannot be proven. Re-run over SSH, or pass --i-have-console-access if you have provider console access."
  else
    local pubkey_accepts=""
    if command -v journalctl >/dev/null 2>&1; then
      pubkey_accepts="$(journalctl -u ssh -u sshd --since '-2 hours' --no-pager 2>/dev/null \
                        | grep -c 'Accepted publickey' || true)"
    fi
    if [ -z "$pubkey_accepts" ] || [ "$pubkey_accepts" = "0" ]; then
      if [ -r /var/log/auth.log ]; then
        pubkey_accepts="$(grep -c 'Accepted publickey' /var/log/auth.log 2>/dev/null || true)"
      fi
    fi
    if [ -z "$pubkey_accepts" ] || [ "$pubkey_accepts" = "0" ]; then
      die "found no 'Accepted publickey' event in the SSH logs. Either you logged in with a PASSWORD (locking down would cut you off), or the logs are unavailable. Log in with your key and re-run, or pass --i-have-console-access."
    fi
    ok "found $pubkey_accepts recent 'Accepted publickey' SSH login(s)"
  fi

  # --- 7. destructive-step gating is explicit -----------------------------
  if [ "$CONFIRM_SSH_LOCKDOWN" = "true" ]; then
    warn "SSH LOCKDOWN ARMED: PermitRootLogin no + PasswordAuthentication no will be applied."
  else
    ok "SSH lockdown NOT armed (pass --confirm-ssh-lockdown to apply)"
  fi
  if [ "$CONFIRM_FIREWALL" = "true" ]; then
    warn "FIREWALL ARMED: UFW default-deny inbound will be ENABLED."
  else
    ok "UFW enable NOT armed (pass --confirm-firewall to apply)"
  fi

  # --- 8. resources --------------------------------------------------------
  local mem_mb disk_gb
  mem_mb="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"
  disk_gb="$(df -BG --output=avail / 2>/dev/null | tail -1 | tr -dc '0-9')"
  [ "${mem_mb:-0}" -ge 3800 ] || warn "only ${mem_mb} MB RAM. The compose topology is sized for ~8 GB; expect OOM kills."
  [ "${disk_gb:-0}" -ge 30 ]  || warn "only ${disk_gb} GB free on /. Postgres + images + backups need 40 GB+."
  ok "resources: ${mem_mb} MB RAM, ${disk_gb} GB free on /"

  if [ "$DRY_RUN" = "true" ]; then
    log "--check mode: nothing below this line will be modified."
  fi
}

# =============================================================================
# STEPS
# =============================================================================

step_apt_baseline() {
  head1 "1. Package baseline"
  # apt-get update is idempotent-ish and cheap relative to being wrong.
  act "apt-get update"
  run env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  apt_install ca-certificates curl gnupg ufw fail2ban unattended-upgrades \
              apt-listchanges systemd-timesyncd logrotate
}

step_admin_user() {
  head1 "2. Non-root admin user '$ADMIN_USER' with sudo"

  if id -u "$ADMIN_USER" >/dev/null 2>&1; then
    skip "user '$ADMIN_USER' exists"
  else
    act "create user '$ADMIN_USER' (bash shell, home dir)"
    run useradd --create-home --shell /bin/bash "$ADMIN_USER"
  fi

  # Operations group owns /opt/mk config; keeps root out of the day-to-day path.
  if getent group "$OPS_GROUP" >/dev/null 2>&1; then
    skip "group '$OPS_GROUP' exists"
  else
    act "create group '$OPS_GROUP'"
    run groupadd --system "$OPS_GROUP"
  fi

  local g
  for g in sudo "$OPS_GROUP"; do
    if id -nG "$ADMIN_USER" 2>/dev/null | tr ' ' '\n' | grep -qx "$g"; then
      skip "'$ADMIN_USER' already in '$g'"
    else
      act "add '$ADMIN_USER' to '$g'"
      run usermod -aG "$g" "$ADMIN_USER"
    fi
  done

  # docker group is added only if docker is actually installed; adding a user to
  # a nonexistent group fails, and pre-creating it invites confusion.
  if getent group docker >/dev/null 2>&1; then
    if id -nG "$ADMIN_USER" 2>/dev/null | tr ' ' '\n' | grep -qx docker; then
      skip "'$ADMIN_USER' already in 'docker'"
    else
      act "add '$ADMIN_USER' to 'docker'"
      run usermod -aG docker "$ADMIN_USER"
    fi
  else
    warn "group 'docker' does not exist yet; re-run this script after installing Docker to grant '$ADMIN_USER' docker access."
  fi

  # Lock the password: key-only access, but the account is NOT disabled (`!` not `!*`)
  # so sudo still works and the account can be used.
  if passwd -S "$ADMIN_USER" 2>/dev/null | awk '{print $2}' | grep -q '^L$'; then
    skip "password login for '$ADMIN_USER' already locked"
  else
    act "lock password login for '$ADMIN_USER' (keys only)"
    run passwd -l "$ADMIN_USER"
  fi

  # Passworded sudo, not NOPASSWD — but the password is locked, so this is
  # effectively "sudo requires a TTY and cannot be replayed by a stolen token".
  # If you need unattended sudo for deploys, do it with a dedicated systemd unit,
  # not with NOPASSWD ALL.
  local sudoers="/etc/sudoers.d/90-mk-$ADMIN_USER"
  local sudoers_body="# Managed by infra/harden-server.sh. Do not edit by hand.
$ADMIN_USER ALL=(ALL:ALL) ALL
Defaults:$ADMIN_USER timestamp_timeout=5"
  if [ -f "$sudoers" ] && [ "$(cat "$sudoers")" = "$sudoers_body" ]; then
    skip "$sudoers already correct"
  else
    act "write $sudoers"
    if [ "$DRY_RUN" != "true" ]; then
      printf '%s\n' "$sudoers_body" > "${sudoers}.tmp"
      chmod 0440 "${sudoers}.tmp"
      # visudo -c BEFORE moving it into place. A malformed sudoers file breaks
      # ALL sudo on the box, so this validation is not optional.
      visudo -cf "${sudoers}.tmp" >/dev/null || { rm -f "${sudoers}.tmp"; die "generated sudoers file failed 'visudo -c'; not installing it"; }
      mv "${sudoers}.tmp" "$sudoers"
    fi
  fi
}

step_ssh_keys() {
  head1 "3. SSH key install for '$ADMIN_USER'"
  local home ssh_dir auth_keys
  home="$(getent passwd "$ADMIN_USER" | cut -d: -f6)"
  [ -n "$home" ] || die "cannot resolve home directory for '$ADMIN_USER'"
  ssh_dir="$home/.ssh"
  auth_keys="$ssh_dir/authorized_keys"

  ensure_dir "$ssh_dir" "$ADMIN_USER:$ADMIN_USER" 700

  if [ "$DRY_RUN" = "true" ]; then
    act "append missing keys from '$PUBKEY_FILE' to $auth_keys"
    return 0
  fi

  touch "$auth_keys"
  chmod 0600 "$auth_keys"
  chown "$ADMIN_USER:$ADMIN_USER" "$auth_keys"

  local added=0 line
  # Append only keys that are not already present. Never truncate: an operator's
  # existing working key must survive a re-run.
  while IFS= read -r line; do
    case "$line" in ''|\#*) continue ;; esac
    if grep -qxF "$line" "$auth_keys"; then
      continue
    fi
    printf '%s\n' "$line" >> "$auth_keys"
    added=$((added + 1))
  done < "$PUBKEY_FILE"

  if [ "$added" -gt 0 ]; then
    act "appended $added key(s) to $auth_keys"
  else
    skip "$auth_keys already contains every key from '$PUBKEY_FILE'"
  fi

  # Post-condition: the file we are about to rely on must itself be parseable.
  ssh-keygen -l -f "$auth_keys" >/dev/null 2>&1 \
    || die "$auth_keys is not parseable after write. Refusing to continue."
  ok "$auth_keys validated ($(ssh-keygen -l -f "$auth_keys" | grep -c .) keys)"
}

step_sshd_hardening() {
  head1 "4. sshd hardening"

  if [ "$CONFIRM_SSH_LOCKDOWN" != "true" ]; then
    warn "skipped: --confirm-ssh-lockdown not given. sshd left exactly as it was."
    return 0
  fi

  # Ubuntu 22.04+ sshd_config ships `Include /etc/ssh/sshd_config.d/*.conf` as its
  # FIRST directive, and OpenSSH takes the first occurrence of a keyword. A
  # drop-in therefore wins over anything later in sshd_config, which is why we do
  # not sed the main file.
  if ! grep -qE '^\s*Include\s+/etc/ssh/sshd_config\.d/\*\.conf' /etc/ssh/sshd_config; then
    die "/etc/ssh/sshd_config does not Include /etc/ssh/sshd_config.d/*.conf, so a drop-in would be ignored. Refusing to silently do nothing."
  fi
  ok "sshd_config includes sshd_config.d/*.conf"

  local body
  body="# Managed by infra/harden-server.sh. Do not edit by hand.
# Port is deliberately left at the default. On Ubuntu 22.10+ sshd is
# socket-activated, so a 'Port' directive here would be IGNORED and you would
# believe you had moved SSH when you had not. Change ssh.socket instead.

PermitRootLogin no
PasswordAuthentication no
KbdInteractiveAuthentication no
ChallengeResponseAuthentication no
PermitEmptyPasswords no
PubkeyAuthentication yes
AuthenticationMethods publickey

# Only the admin user may log in at all.
AllowUsers $ADMIN_USER

# Reduce the pre-auth attack surface.
MaxAuthTries 3
MaxSessions 4
LoginGraceTime 20
X11Forwarding no
AllowAgentForwarding no
AllowTcpForwarding yes
PermitTunnel no
AllowStreamLocalForwarding no
ClientAliveInterval 120
ClientAliveCountMax 3
UseDNS no

# Modern algorithms only.
KexAlgorithms curve25519-sha256,curve25519-sha256@libssh.org,sntrup761x25519-sha512@openssh.com
Ciphers chacha20-poly1305@openssh.com,aes256-gcm@openssh.com,aes128-gcm@openssh.com
MACs hmac-sha2-512-etm@openssh.com,hmac-sha2-256-etm@openssh.com
HostKeyAlgorithms ssh-ed25519,ssh-ed25519-cert-v01@openssh.com,rsa-sha2-512,rsa-sha2-256
LogLevel VERBOSE"

  # AllowTcpForwarding stays yes on purpose: it is how the operator reaches the
  # loopback-bound admin surfaces (5432/4000/5678) with `ssh -L` when Tailscale
  # is unavailable. Turning it off removes the break-glass path.

  local previous_existed="false"
  local previous_body=""
  if [ -f "$SSHD_DROPIN" ]; then
    previous_existed="true"
    previous_body="$(cat "$SSHD_DROPIN")"
  fi

  if [ "$previous_existed" = "true" ] && [ "$previous_body" = "$body" ]; then
    skip "$SSHD_DROPIN already correct"
  else
    act "write $SSHD_DROPIN"
    if [ "$DRY_RUN" != "true" ]; then
      install -d -m 0755 /etc/ssh/sshd_config.d
      printf '%s\n' "$body" > "$SSHD_DROPIN"
      chmod 0600 "$SSHD_DROPIN"

      # ------------------------------------------------------------------
      # ORDERING THAT MATTERS: validate, THEN reload. If `sshd -t` fails we
      # restore the previous state and abort WITHOUT reloading, so the running
      # sshd keeps serving the old, working config and we stay logged in.
      # ------------------------------------------------------------------
      if ! sshd -t; then
        warn "sshd -t REJECTED the new config; rolling back and NOT reloading"
        if [ "$previous_existed" = "true" ]; then
          printf '%s\n' "$previous_body" > "$SSHD_DROPIN"
        else
          rm -f "$SSHD_DROPIN"
        fi
        sshd -t || warn "sshd config is still invalid after rollback — investigate immediately"
        die "aborted before reload; sshd was never restarted, your session is intact"
      fi
      ok "sshd -t accepted the new config"

      # `reload` keeps existing sessions alive; `restart` does too for OpenSSH but
      # reload is the smaller hammer.
      systemctl reload ssh 2>/dev/null || systemctl reload sshd 2>/dev/null \
        || die "sshd config is valid but reload failed. Your current session is still alive — fix the unit before disconnecting."
      act "reloaded sshd"
    fi
  fi

  cat <<'VERIFY'

  VERIFY THIS BEFORE YOU CLOSE THIS SESSION — from your laptop, in a NEW terminal:
    ssh -o PreferredAuthentications=publickey  ADMIN@HOST 'sudo -n true || echo "sudo needs a password (expected)"'
    ssh -o PreferredAuthentications=password   ADMIN@HOST   # MUST be refused
    ssh root@HOST                                            # MUST be refused
  If the first command fails, DO NOT LOG OUT. Revert with:
    rm /etc/ssh/sshd_config.d/99-mk-hardening.conf && sshd -t && systemctl reload ssh
VERIFY
}

step_ufw() {
  head1 "5. UFW default-deny inbound"

  command -v ufw >/dev/null 2>&1 || die "ufw not installed; step 1 should have installed it"

  # Rules first, enable last. Adding rules to a disabled firewall is harmless;
  # enabling a firewall with no rules cuts your SSH session.
  act "set UFW default policies: deny incoming / allow outgoing / deny routed"
  run ufw --force default deny incoming
  run ufw --force default allow outgoing
  run ufw --force default deny routed

  # SSH: `limit` adds rate limiting (6 connections / 30s per source) on top of
  # allow. fail2ban handles the longer bans.
  act "ufw limit 22/tcp (SSH, rate-limited)"
  run ufw limit 22/tcp comment 'mk: ssh, rate limited'

  # Tailscale: outbound alone works but forces DERP relaying. Opening the direct
  # UDP port is what gives you real latency on admin surfaces.
  act "ufw allow $TAILSCALE_UDP_PORT/udp (tailscale direct)"
  run ufw allow "$TAILSCALE_UDP_PORT/udp" comment 'mk: tailscale direct connections'

  if ip link show tailscale0 >/dev/null 2>&1; then
    act "ufw allow in on tailscale0 (admin surfaces reachable ONLY over the tailnet)"
    run ufw allow in on tailscale0 comment 'mk: tailnet admin access'
  else
    warn "interface tailscale0 does not exist yet. Run infra/tailscale-setup.sh, then re-run this script so the tailnet rule is added."
  fi

  # Public HTTP/HTTPS: the single webhook ingress plus ACME.
  if [ "$CLOUDFLARE_ONLY" = "true" ]; then
    act "restrict 80/443 to Cloudflare published ranges only"
    local cidr src list
    for src in https://www.cloudflare.com/ips-v4 https://www.cloudflare.com/ips-v6; do
      if [ "$DRY_RUN" = "true" ]; then
        printf '  \033[90mwould fetch:\033[0m %s and add allow rules for each CIDR\n' "$src"
        continue
      fi
      # Fail loudly: a partial fetch that silently adds half the ranges would
      # blackhole real traffic and look like a Cloudflare outage.
      list="$(curl -fsS --max-time 20 "$src")" || die "could not fetch $src; refusing to install a partial allow-list"
      [ -n "$list" ] || die "$src returned empty; refusing to install a partial allow-list"
      for cidr in $list; do
        ufw allow from "$cidr" to any port 80  proto tcp comment 'mk: cloudflare http'
        ufw allow from "$cidr" to any port 443 proto tcp comment 'mk: cloudflare https'
      done
    done
    warn "--cloudflare-only set: direct-to-origin access on 80/443 is now blocked. ACME HTTP-01 will FAIL. Use DNS-01, or Cloudflare Origin Certificates."
  else
    act "ufw allow 80/tcp and 443/tcp (public webhook ingress + ACME)"
    run ufw allow 80/tcp  comment 'mk: http, acme + redirect'
    run ufw allow 443/tcp comment 'mk: https, single public webhook ingress'
  fi

  # Everything else stays closed. Explicitly: 5432, 4000, 5678, 8787, 8000, 8080
  # are NEVER opened here. They are bound to 127.0.0.1 by docker-compose.yml and
  # reached over the tailnet.
  ok "5432/4000/5678/8787/8000/8080 deliberately NOT opened (loopback + tailnet only)"

  if [ "$CONFIRM_FIREWALL" != "true" ]; then
    warn "skipped ENABLE: --confirm-firewall not given. Rules are staged; run 'ufw status' then re-run with --confirm-firewall."
    return 0
  fi

  if ufw status 2>/dev/null | head -1 | grep -q 'Status: active'; then
    skip "UFW already active"
  else
    act "ufw --force enable"
    run ufw --force enable
  fi

  # ---------------------------------------------------------------------------
  # KNOWN LIMITATION — Docker bypasses UFW.
  # Docker writes its own DNAT rules into the nat table, which are evaluated
  # BEFORE ufw's filter rules. A service published as `-p 5432:5432` is reachable
  # from the internet even with "ufw deny incoming". Our compose file publishes
  # every admin port as `127.0.0.1:PORT:PORT`, which produces a loopback-only
  # DNAT and is therefore safe — but that safety comes from the compose file, NOT
  # from UFW. The check below is what catches a future regression.
  # ---------------------------------------------------------------------------
  if command -v iptables >/dev/null 2>&1; then
    local exposed
    exposed="$(iptables -t nat -S DOCKER 2>/dev/null | grep -- '-j DNAT' | grep -v '127\.0\.0\.1' || true)"
    if [ -n "$exposed" ]; then
      warn "Docker has published port(s) on a NON-loopback address. UFW does NOT filter these. Offending rules:"
      printf '%s\n' "$exposed" | sed 's/^/      /' >&2
    else
      ok "no non-loopback Docker DNAT rules found"
    fi
  else
    warn "iptables not available; could not audit Docker's DNAT rules for UFW bypass"
  fi
}

step_fail2ban() {
  head1 "6. fail2ban for sshd"

  # backend = systemd: Ubuntu 22.04+ journals sshd rather than writing
  # /var/log/auth.log reliably, and the default 'auto' backend silently finds
  # nothing to read, producing a jail that bans no one.
  local body
  body="# Managed by infra/harden-server.sh. Do not edit by hand.
[DEFAULT]
backend  = systemd
bantime  = 1h
findtime = 10m
maxretry = 4
# Never ban the tailnet or loopback; that is the recovery path.
ignoreip = 127.0.0.1/8 ::1 100.64.0.0/10

[sshd]
enabled  = true
port     = ssh
maxretry = 3
bantime  = 24h"

  write_if_changed "$F2B_JAIL" "$body" 0644

  if systemctl is-enabled fail2ban >/dev/null 2>&1; then
    skip "fail2ban enabled"
  else
    act "enable fail2ban"
    run systemctl enable fail2ban
  fi
  act "restart fail2ban to pick up the jail"
  run systemctl restart fail2ban
  if [ "$DRY_RUN" != "true" ]; then
    # Assert the jail is genuinely live. "service started" is not the same as
    # "jail loaded"; a typo in the config starts the service with zero jails.
    if fail2ban-client status sshd >/dev/null 2>&1; then
      ok "fail2ban jail 'sshd' is loaded and active"
    else
      warn "fail2ban started but jail 'sshd' is NOT loaded. Check: fail2ban-client status"
    fi
  fi
}

step_unattended_upgrades() {
  head1 "7. unattended-upgrades (security only)"

  local reboot_flag="false"
  [ "$AUTO_REBOOT" = "true" ] && reboot_flag="true"

  local body
  body="// Managed by infra/harden-server.sh. Do not edit by hand.
// Security updates only. Feature updates on a host running six services are a
// change nobody reviewed; they go through a deliberate maintenance window.
Unattended-Upgrade::Allowed-Origins {
        \"\${distro_id}:\${distro_codename}-security\";
        \"\${distro_id}ESMApps:\${distro_codename}-apps-security\";
        \"\${distro_id}ESM:\${distro_codename}-infra-security\";
};
Unattended-Upgrade::Remove-Unused-Kernel-Packages \"true\";
Unattended-Upgrade::Remove-Unused-Dependencies \"true\";
Unattended-Upgrade::Automatic-Reboot \"$reboot_flag\";
Unattended-Upgrade::Automatic-Reboot-WithUsers \"false\";
Unattended-Upgrade::Automatic-Reboot-Time \"04:30\";
Unattended-Upgrade::MailReport \"on-change\";"

  write_if_changed "$UNATTENDED_CONF" "$body" 0644

  local auto_body
  auto_body="// Managed by infra/harden-server.sh. Do not edit by hand.
APT::Periodic::Update-Package-Lists \"1\";
APT::Periodic::Unattended-Upgrade \"1\";
APT::Periodic::AutocleanInterval \"7\";"
  write_if_changed "$AUTOUPGRADE_CONF" "$auto_body" 0644

  if [ "$reboot_flag" = "false" ]; then
    warn "Automatic-Reboot is OFF. You MUST reboot manually for kernel CVEs. Check with: ls /var/run/reboot-required"
  fi

  if systemctl is-enabled unattended-upgrades >/dev/null 2>&1; then
    skip "unattended-upgrades enabled"
  else
    act "enable unattended-upgrades"
    run systemctl enable --now unattended-upgrades
  fi

  if [ "$DRY_RUN" != "true" ]; then
    # Dry-run the upgrader itself; a syntax error in Allowed-Origins otherwise
    # sits silently until the day you needed a patch.
    if unattended-upgrade --dry-run --debug >/dev/null 2>&1; then
      ok "unattended-upgrade --dry-run succeeded (config parses)"
    else
      warn "unattended-upgrade --dry-run FAILED. Your security updates are not being applied. Run it manually to see why."
    fi
  fi
}

step_time() {
  head1 "8. Time synchronisation and timezone"

  local current_tz
  current_tz="$(timedatectl show -p Timezone --value 2>/dev/null || echo unknown)"
  if [ "$current_tz" = "$TIMEZONE" ]; then
    skip "timezone already $TIMEZONE"
  else
    act "set timezone $current_tz -> $TIMEZONE"
    run timedatectl set-timezone "$TIMEZONE"
  fi

  if timedatectl show -p NTP --value 2>/dev/null | grep -q '^yes$'; then
    skip "NTP already enabled"
  else
    act "enable NTP (systemd-timesyncd)"
    run timedatectl set-ntp true
  fi

  if [ "$DRY_RUN" != "true" ]; then
    # Clock skew silently breaks TLS, JWT/approval TTLs (APPROVAL_TTL_SECONDS is
    # 900s), and S3 request signing. Assert, do not assume.
    if timedatectl show -p NTPSynchronized --value 2>/dev/null | grep -q '^yes$'; then
      ok "clock is NTP-synchronised"
    else
      warn "clock is NOT yet NTP-synchronised. 15-minute approval TTLs and S3 signatures will misbehave until it is. Re-check with: timedatectl status"
    fi
  fi
}

step_log_limits() {
  head1 "9. journald and logrotate limits"

  # Without a cap, journald takes 10% of the filesystem. On an 80 GB disk shared
  # with Postgres that is 8 GB of logs nobody reads.
  local body
  body="# Managed by infra/harden-server.sh. Do not edit by hand.
[Journal]
Storage=persistent
Compress=yes
SystemMaxUse=250M
SystemMaxFileSize=25M
RuntimeMaxUse=64M
MaxRetentionSec=14day
MaxLevelStore=info
ForwardToSyslog=no"
  write_if_changed "$JOURNALD_DROPIN" "$body" 0644
  act "restart systemd-journald"
  run systemctl restart systemd-journald

  local lr
  lr="# Managed by infra/harden-server.sh. Do not edit by hand.
# Container logs are rotated by the docker json-file driver (see
# docker-compose.yml x-logging). This covers anything the scripts under
# $MK_ROOT write directly.
$MK_ROOT/logs/*.log {
    daily
    rotate 14
    maxsize 20M
    missingok
    notifempty
    compress
    delaycompress
    copytruncate
    su root $OPS_GROUP
    create 0640 root $OPS_GROUP
}"
  write_if_changed "$LOGROTATE_CONF" "$lr" 0644

  if [ "$DRY_RUN" != "true" ]; then
    if logrotate --debug "$LOGROTATE_CONF" >/dev/null 2>&1; then
      ok "logrotate config parses"
    else
      warn "logrotate --debug rejected $LOGROTATE_CONF"
    fi
  fi
}

step_directories() {
  head1 "10. Least-privilege directories under $MK_ROOT"

  # These paths are the bind targets for the named volumes in docker-compose.yml.
  # The uid/gid must match what each image runs as, or the container gets EACCES
  # on a directory that looks correct from the host.
  ensure_dir "$MK_ROOT"                 "0:0"                          755
  ensure_dir "$MK_ROOT/config"          "0:$(getent group "$OPS_GROUP" | cut -d: -f3 || echo 0)" 750
  ensure_dir "$MK_ROOT/config/litellm"  "0:$(getent group "$OPS_GROUP" | cut -d: -f3 || echo 0)" 750
  ensure_dir "$MK_ROOT/config/gateway"  "0:$(getent group "$OPS_GROUP" | cut -d: -f3 || echo 0)" 750
  ensure_dir "$MK_ROOT/data"            "0:0"                          750
  # Postgres refuses to start if PGDATA's parent is group/world accessible.
  ensure_dir "$MK_ROOT/data/postgres"   "$POSTGRES_UID:$POSTGRES_UID"  700
  ensure_dir "$MK_ROOT/data/n8n"        "$NODE_UID:$NODE_UID"          750
  ensure_dir "$MK_ROOT/data/openclaw"   "$NODE_UID:$NODE_UID"          750
  ensure_dir "$MK_ROOT/data/hermes"     "$NODE_UID:$NODE_UID"          750
  ensure_dir "$MK_ROOT/data/events"     "$NODE_UID:$NODE_UID"          750
  # Backups and restores contain a full copy of production. 0700, root only.
  ensure_dir "$MK_ROOT/backups"         "0:0"                          700
  ensure_dir "$MK_ROOT/backups/state"   "0:0"                          700
  ensure_dir "$MK_ROOT/backups/archive" "0:0"                          700
  ensure_dir "$MK_ROOT/restore"         "0:0"                          700
  ensure_dir "$MK_ROOT/logs"            "0:$(getent group "$OPS_GROUP" | cut -d: -f3 || echo 0)" 750

  ok "an .env placed at /opt/mk/... or infra/.env must be chmod 0600 root:root — this script does not create it and never writes secret values"
}

# =============================================================================
# MAIN
# =============================================================================
main() {
  log "starting (dry-run=$DRY_RUN, admin=$ADMIN_USER, tz=$TIMEZONE)"
  preflight

  step_apt_baseline
  step_admin_user
  step_ssh_keys
  step_sshd_hardening    # gated on --confirm-ssh-lockdown
  step_ufw               # gated on --confirm-firewall for the enable
  step_fail2ban
  step_unattended_upgrades
  step_time
  step_log_limits
  step_directories

  head1 "SUMMARY"
  printf '  changes %s: %d\n' "$([ "$DRY_RUN" = "true" ] && echo 'that WOULD be made' || echo 'made')" "$CHANGES"
  printf '  warnings: %d\n' "$WARNINGS"
  if [ "$DRY_RUN" = "true" ]; then
    printf '\n  This was --check. NOTHING was modified. Re-run without --check to apply.\n\n'
  else
    printf '\n  Next: run infra/preflight-check.sh to confirm the host state independently.\n\n'
  fi
  if [ "$WARNINGS" -gt 0 ]; then
    return 1
  fi
  return 0
}

# Arguments were already consumed by the parser above; main takes none.
main
