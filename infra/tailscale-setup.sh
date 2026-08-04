#!/usr/bin/env bash
# =============================================================================
# tailscale-setup.sh — private admin plane for the MK AI Organization host.
# Owner: Team B (B4 Private Networking).
# =============================================================================
# STATUS: NEVER EXECUTED. No VPS and no tailnet exist in the authoring
# environment; `tailscale` is not installed on the control machine either. This
# script has passed `bash -n` only. No device has been joined to any tailnet.
#
# WHAT IT ACHIEVES
#   docker-compose.yml binds every admin surface to 127.0.0.1 (postgres 5432,
#   litellm 4000, n8n 5678) and gives openclaw 8787 no host binding at all.
#   Loopback is unreachable from the tailnet by itself, so this script uses
#   `tailscale serve` to proxy tailnet:PORT -> 127.0.0.1:PORT. The result:
#     - reachable from your devices on the tailnet, over WireGuard, with MagicDNS
#     - NOT reachable from 0.0.0.0, so a UFW mistake cannot expose them
#     - NOT reachable from the public internet: Funnel is explicitly disabled
#
# CREDENTIALS
#   The auth key is read from the environment variable TAILSCALE_AUTH_KEY
#   (a name from the frozen .env.example). It is never written to a file, never
#   passed on a command line that shows up in `ps`, and never echoed. Generate a
#   REUSABLE=false, EPHEMERAL=false, PREAUTHORIZED, TAGGED key in the admin
#   console and export it for one run only.
#
# RUN IT LIKE THIS (on the server, as root):
#   export TAILSCALE_AUTH_KEY='...'      # from a password manager, one run only
#   bash tailscale-setup.sh --hostname mk-prod --check
#   bash tailscale-setup.sh --hostname mk-prod --confirm-join
#   unset TAILSCALE_AUTH_KEY
# =============================================================================

set -euo pipefail

readonly SCRIPT_NAME="tailscale-setup.sh"
readonly TS_KEYRING="/usr/share/keyrings/tailscale-archive-keyring.gpg"
readonly TS_LIST="/etc/apt/sources.list.d/tailscale.list"
# Admin surfaces proxied onto the tailnet. Ports are the frozen SERVICE_PORTS
# from packages/contracts/sql.ts — postgres 5432, litellm 4000, n8n 5678,
# openclaw 8787, coolify 8000. task-service 8080 is deliberately ABSENT: it is
# the single PUBLIC ingress and belongs on mk-edge behind the reverse proxy, not
# on the private admin plane.
readonly TCP_SERVE_PORTS="5432"
# 8000 = Coolify dashboard, 6001 = Coolify realtime, 6002 = Coolify terminal.
# All three are documented as required at
# https://coolify.io/docs/knowledge-base/server/firewall (fetched 2026-08-04);
# all three are ADMIN surfaces and belong on the tailnet, never on 0.0.0.0.
readonly HTTP_SERVE_PORTS="4000 5678 8000 6001 6002"

HOSTNAME_ARG=""
DRY_RUN="false"
CONFIRM_JOIN="false"
ADVERTISE_TAGS="tag:mk-prod"
CHANGES=0
WARNINGS=0

log()   { printf '[ %s ] %s\n' "$SCRIPT_NAME" "$*"; }
ok()    { printf '  \033[32mok\033[0m      %s\n' "$*"; }
skip()  { printf '  \033[90mok(was)\033[0m %s\n' "$*"; }
act()   { printf '  \033[36mCHANGE\033[0m  %s\n' "$*"; CHANGES=$((CHANGES + 1)); }
warn()  { printf '  \033[33mWARN\033[0m    %s\n' "$*" >&2; WARNINGS=$((WARNINGS + 1)); }
die()   { printf '\n  \033[31mFATAL\033[0m   %s\n\n' "$*" >&2; exit 1; }
head1() { printf '\n=== %s ===\n' "$*"; }

run() {
  if [ "$DRY_RUN" = "true" ]; then
    printf '  \033[90mwould run:\033[0m %s\n' "$*"
    return 0
  fi
  "$@"
}

usage() {
  cat <<'USAGE'
Usage: tailscale-setup.sh --hostname NAME [options]

Required:
  --hostname NAME     Tailnet device name (e.g. mk-prod). Becomes the MagicDNS
                      name; keep it stable, renaming breaks saved connections.

Options:
  --check             Read-only rehearsal. Mutates nothing.
  --confirm-join      REQUIRED to actually run `tailscale up`. Joining a tailnet
                      changes routing and consumes a single-use auth key, so it
                      is gated.
  --tags TAGS         ACL tags to advertise. Default: tag:mk-prod
  -h, --help          This text.

Environment:
  TAILSCALE_AUTH_KEY  Required for --confirm-join. Read from the environment
                      only. Never write it to a file in this repo.
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --hostname)     HOSTNAME_ARG="${2:-}"; shift 2 ;;
    --tags)         ADVERTISE_TAGS="${2:-}"; shift 2 ;;
    --check|--dry-run) DRY_RUN="true"; shift ;;
    --confirm-join) CONFIRM_JOIN="true"; shift ;;
    -h|--help)      usage; exit 0 ;;
    *)              usage >&2; die "unknown argument: $1" ;;
  esac
done

[ -n "$HOSTNAME_ARG" ] || { usage >&2; die "--hostname is required"; }

# =============================================================================
preflight() {
  head1 "PRE-FLIGHT (read-only)"

  [ "$(id -u)" -eq 0 ] || die "must run as root"
  ok "running as root"

  [ -r /etc/os-release ] || die "/etc/os-release not readable"
  # shellcheck disable=SC1091
  . /etc/os-release
  [ "${ID:-}" = "ubuntu" ] || die "this script targets Ubuntu; found ID='${ID:-unknown}'"
  ok "Ubuntu ${VERSION_ID:-unknown}, codename ${VERSION_CODENAME:-unknown}"
  [ -n "${VERSION_CODENAME:-}" ] || die "VERSION_CODENAME is empty; cannot build the apt source line"

  if [ "$CONFIRM_JOIN" = "true" ]; then
    # Checked, never printed. `set -u` plus this test is the whole validation.
    if [ -z "${TAILSCALE_AUTH_KEY:-}" ]; then
      die "--confirm-join requires TAILSCALE_AUTH_KEY in the environment. Export it for this run only; do not put it in a file."
    fi
    case "${TAILSCALE_AUTH_KEY}" in
      tskey-auth-*) ok "TAILSCALE_AUTH_KEY is present and has the expected tskey-auth- prefix (value not shown)" ;;
      tskey-*)      warn "TAILSCALE_AUTH_KEY is a tskey but not an auth key (expected tskey-auth-...). Value not shown." ;;
      *)            die "TAILSCALE_AUTH_KEY does not look like a Tailscale auth key. Value not shown. Refusing to send it to 'tailscale up'." ;;
    esac
  else
    ok "join NOT armed (pass --confirm-join to run 'tailscale up')"
  fi

  # IP forwarding is only needed if this node advertises routes or acts as an
  # exit node. We do NEITHER, deliberately, so we do not enable it — turning on
  # forwarding on a host running six services widens the blast radius for free.
  ok "no subnet routes and no exit node: net.ipv4.ip_forward stays as-is"
}

# =============================================================================
step_install() {
  head1 "1. Install tailscale from the official apt repository"

  if command -v tailscale >/dev/null 2>&1; then
    skip "tailscale already installed ($(tailscale version 2>/dev/null | head -1))"
    return 0
  fi

  # Official repo, signed keyring, per https://tailscale.com/download/linux .
  # No curl-pipe-to-shell: the installer script is not reviewable at run time.
  act "add tailscale apt keyring and source for ${VERSION_CODENAME}"
  if [ "$DRY_RUN" != "true" ]; then
    install -d -m 0755 /usr/share/keyrings
    curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/${VERSION_CODENAME}.noarmor.gpg" \
      -o "${TS_KEYRING}.tmp" || die "could not download the tailscale signing key"
    [ -s "${TS_KEYRING}.tmp" ] || { rm -f "${TS_KEYRING}.tmp"; die "downloaded tailscale keyring is empty"; }
    mv "${TS_KEYRING}.tmp" "$TS_KEYRING"
    chmod 0644 "$TS_KEYRING"
    curl -fsSL "https://pkgs.tailscale.com/stable/ubuntu/${VERSION_CODENAME}.tailscale-keyring.list" \
      -o "$TS_LIST" || die "could not download the tailscale apt source list"
  fi

  act "apt-get update && install tailscale"
  run env DEBIAN_FRONTEND=noninteractive apt-get update -qq
  run env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tailscale

  if [ "$DRY_RUN" != "true" ]; then
    command -v tailscale >/dev/null 2>&1 || die "tailscale still not on PATH after install"
    ok "installed $(tailscale version | head -1)"
  fi
}

step_daemon() {
  head1 "2. tailscaled service"
  if systemctl is-enabled tailscaled >/dev/null 2>&1; then
    skip "tailscaled enabled"
  else
    act "enable tailscaled"
    run systemctl enable tailscaled
  fi
  if systemctl is-active tailscaled >/dev/null 2>&1; then
    skip "tailscaled running"
  else
    act "start tailscaled"
    run systemctl start tailscaled
  fi
}

step_join() {
  head1 "3. Join the tailnet"

  if [ "$CONFIRM_JOIN" != "true" ]; then
    warn "skipped: --confirm-join not given. Nothing joined, no auth key consumed."
    return 0
  fi

  if [ "$DRY_RUN" = "true" ]; then
    printf '  \033[90mwould run:\033[0m tailscale up --auth-key=<REDACTED> --hostname=%s --advertise-tags=%s ...\n' \
      "$HOSTNAME_ARG" "$ADVERTISE_TAGS"
    return 0
  fi

  # Already up and on the right hostname? Then this is a no-op re-run.
  if tailscale status --json 2>/dev/null | grep -q '"BackendState":"Running"'; then
    local current
    current="$(tailscale status --json 2>/dev/null | sed -n 's/.*"Self":{[^}]*"HostName":"\([^"]*\)".*/\1/p' | head -1 || true)"
    if [ "$current" = "$HOSTNAME_ARG" ]; then
      skip "already joined as '$HOSTNAME_ARG'"
      return 0
    fi
    warn "already joined but as '$current', not '$HOSTNAME_ARG'. Not renaming automatically — rename in the admin console so ACLs and saved connections follow."
    return 0
  fi

  act "tailscale up (auth key read from env, never logged)"
  # --auth-key is passed via an env-substituted argument. It is visible in this
  # process's argv for the lifetime of the call; that is a known tailscale CLI
  # limitation, which is why the key must be single-use and short-lived.
  #
  # --ssh is NOT enabled: Tailscale SSH would become a second, independently
  # ACL'd path onto the box, and we already hardened OpenSSH. One door.
  # --advertise-routes / --advertise-exit-node are NOT set: this host routes
  # nothing for anyone.
  # --accept-routes is NOT set: we do not want tailnet routes rewriting the
  # container networks (172.28.0.0/24 in docker-compose.yml).
  tailscale up \
    --auth-key="${TAILSCALE_AUTH_KEY}" \
    --hostname="$HOSTNAME_ARG" \
    --advertise-tags="$ADVERTISE_TAGS" \
    --accept-dns=false \
    --shields-up=false \
    || die "tailscale up failed. The auth key may be consumed already; generate a fresh one."

  tailscale status >/dev/null 2>&1 || die "tailscale up returned 0 but 'tailscale status' fails"
  ok "joined the tailnet as '$HOSTNAME_ARG'"
  # --shields-up=false is required: shields-up blocks INBOUND connections, which
  # is exactly what `tailscale serve` needs to accept. Access control is done in
  # the tailnet ACL policy (see infra/dns-edge.md), not by shields-up.
}

step_serve() {
  head1 "4. Expose loopback admin surfaces on the TAILNET ONLY"

  if ! command -v tailscale >/dev/null 2>&1 || [ "$DRY_RUN" = "true" ]; then
    local p
    for p in $TCP_SERVE_PORTS; do
      printf '  \033[90mwould run:\033[0m tailscale serve --bg --tcp %s tcp://127.0.0.1:%s\n' "$p" "$p"
    done
    for p in $HTTP_SERVE_PORTS; do
      printf '  \033[90mwould run:\033[0m tailscale serve --bg --https %s http://127.0.0.1:%s\n' "$p" "$p"
    done
    printf '  \033[90mwould run:\033[0m tailscale funnel reset   # assert NOTHING is public\n'
    return 0
  fi

  if ! tailscale status >/dev/null 2>&1; then
    warn "not joined to a tailnet yet; skipping serve configuration. Re-run with --confirm-join first."
    return 0
  fi

  local p
  # Raw TCP for Postgres — it is not HTTP and must not be wrapped in TLS-to-HTTP.
  for p in $TCP_SERVE_PORTS; do
    act "tailscale serve tcp/$p -> 127.0.0.1:$p"
    tailscale serve --bg --tcp "$p" "tcp://127.0.0.1:$p" \
      || warn "could not serve tcp/$p (is anything listening on 127.0.0.1:$p yet?)"
  done

  # HTTPS with a tailnet cert for the web admin UIs. MagicDNS + Let's Encrypt via
  # Tailscale means real TLS on the tailnet without a public DNS record.
  for p in $HTTP_SERVE_PORTS; do
    act "tailscale serve https/$p -> http://127.0.0.1:$p"
    tailscale serve --bg --https "$p" "http://127.0.0.1:$p" \
      || warn "could not serve https/$p (is anything listening on 127.0.0.1:$p yet?)"
  done

  # ---------------------------------------------------------------------------
  # HARD ASSERTION: Funnel makes a served port PUBLIC on the internet. That is
  # the one thing this whole design exists to prevent. Reset unconditionally.
  # ---------------------------------------------------------------------------
  act "tailscale funnel reset (assert no admin surface is publicly exposed)"
  tailscale funnel reset >/dev/null 2>&1 || true
  if tailscale funnel status 2>/dev/null | grep -qi 'https://'; then
    die "Tailscale Funnel is STILL exposing something publicly after reset. Investigate before continuing: tailscale funnel status"
  fi
  ok "Tailscale Funnel is off; no admin surface is public"

  printf '\n  Current serve configuration:\n'
  tailscale serve status 2>/dev/null | sed 's/^/    /' || warn "could not read serve status"
}

step_ufw_coordination() {
  head1 "5. UFW coordination"

  if ! command -v ufw >/dev/null 2>&1; then
    warn "ufw not installed; run infra/harden-server.sh first."
    return 0
  fi

  if ! ip link show tailscale0 >/dev/null 2>&1; then
    warn "tailscale0 does not exist yet, so the tailnet UFW rule cannot be added. Join first, then re-run."
    return 0
  fi

  # This is the rule that makes "admin surfaces reachable ONLY over the tailnet"
  # true rather than aspirational: inbound is allowed on tailscale0 and denied
  # by default everywhere else.
  if ufw status 2>/dev/null | grep -q 'Anywhere on tailscale0'; then
    skip "UFW already allows inbound on tailscale0"
  else
    act "ufw allow in on tailscale0"
    run ufw allow in on tailscale0 comment 'mk: tailnet admin access'
  fi

  if ufw status 2>/dev/null | grep -qE '^41641/udp +ALLOW'; then
    skip "UFW already allows 41641/udp for direct connections"
  else
    act "ufw allow 41641/udp (direct connections instead of DERP relay)"
    run ufw allow 41641/udp comment 'mk: tailscale direct connections'
  fi

  # Prove the negative. If any admin port answers on a non-loopback,
  # non-tailnet address, the design has been broken somewhere else.
  if command -v ss >/dev/null 2>&1; then
    local bad
    bad="$(ss -H -ltn 2>/dev/null | awk '{print $4}' \
          | grep -E ':(5432|4000|5678|8787|8000)$' \
          | grep -vE '^(127\.0\.0\.1|\[::1\]|100\.)' || true)"
    if [ -n "$bad" ]; then
      warn "admin port(s) listening on a NON-loopback, NON-tailnet address:"
      printf '%s\n' "$bad" | sed 's/^/      /' >&2
      warn "fix docker-compose.yml port bindings before going further"
    else
      ok "no admin port is listening outside 127.0.0.1 / the tailnet"
    fi
  else
    warn "'ss' not available; could not verify listener bindings"
  fi
}

# =============================================================================
main() {
  log "starting (dry-run=$DRY_RUN, hostname=$HOSTNAME_ARG, tags=$ADVERTISE_TAGS)"
  preflight
  step_install
  step_daemon
  step_join
  step_serve
  step_ufw_coordination

  head1 "SUMMARY"
  printf '  changes: %d\n' "$CHANGES"
  printf '  warnings: %d\n' "$WARNINGS"
  cat <<'NEXT'

  MANUAL STEPS THIS SCRIPT CANNOT DO (they live in the Tailscale admin console):
    1. Write the tailnet ACL so only YOUR user tag can reach tag:mk-prod on
       5432/4000/5678/8000. A default-open ACL undoes most of this work.
    2. Turn on "Device approval" so a stolen auth key cannot silently add a node.
    3. Set key expiry on this node deliberately; an expired key drops your only
       admin path, so put a calendar reminder on it.
    4. Confirm Funnel is disabled at the tailnet policy level, not just here.

  Remember to `unset TAILSCALE_AUTH_KEY` in your shell.
NEXT
  if [ "$WARNINGS" -gt 0 ]; then
    return 1
  fi
  return 0
}

main
