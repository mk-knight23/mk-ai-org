#!/usr/bin/env bash
# Seed the OpenClaw config into the mk_openclaw_config volume before first start.
#
# Closes blocker B-12. The compose file mounts a NAMED VOLUME at /home/node/.openclaw rather
# than bind-mounting a repo file, so the config cannot be shipped by the repository alone —
# something has to place it inside the volume. That is this script.
#
# Why it matters: the image defaults its gateway to port 18789, the frozen SERVICE_PORTS
# contract says 8787, and the port is settable only via the config key gateway.port. Skip this
# and OpenClaw starts, binds the wrong port, becomes unreachable on mk-internal, and fails its
# healthcheck — with nothing in the logs naming the cause.
#
# Idempotent: refuses to clobber an existing config unless --force is given.
#
#   bash infra/openclaw/seed-config.sh                 # seed if absent
#   bash infra/openclaw/seed-config.sh --check         # report only, change nothing
#   bash infra/openclaw/seed-config.sh --force         # overwrite (backs up first)
set -euo pipefail

VOLUME="${OPENCLAW_CONFIG_VOLUME:-mk_openclaw_config}"
TEMPLATE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/openclaw.template.json"
TARGET_IN_VOLUME="openclaw.json"
MODE="seed"

die()  { printf 'ERROR: %s\n' "$1" >&2; exit 1; }
info() { printf '  %s\n' "$1"; }
ok()   { printf 'OK    %s\n' "$1"; }

for arg in "$@"; do
  case "$arg" in
    --check) MODE="check" ;;
    --force) MODE="force" ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) die "unknown flag: $arg" ;;
  esac
done

command -v docker >/dev/null 2>&1 || die "docker not found; run this on the host that owns the volume"
[ -f "$TEMPLATE" ] || die "template missing: $TEMPLATE"

# Validate the template before it can ever reach the volume. A malformed config would
# leave OpenClaw on its default port with no obvious reason why.
if command -v jq >/dev/null 2>&1; then
  jq -e . "$TEMPLATE" >/dev/null || die "template is not valid JSON: $TEMPLATE"
  port="$(jq -r '.gateway.port' "$TEMPLATE")"
  [ "$port" = "8787" ] || die "template gateway.port is '$port'; SERVICE_PORTS requires 8787"
  ok "template is valid JSON and sets gateway.port=8787"
else
  info "jq not found — skipping template validation (install jq to enable it)"
fi

if ! docker volume inspect "$VOLUME" >/dev/null 2>&1; then
  if [ "$MODE" = "check" ]; then
    printf 'FAIL  volume %s does not exist yet; run docker compose up once, then re-run this\n' "$VOLUME"
    exit 2
  fi
  info "creating volume $VOLUME"
  docker volume create "$VOLUME" >/dev/null
fi

# A tiny helper container is the only way to read or write a named volume without a running
# service. Pinned to the same base image family used elsewhere rather than :latest.
helper() { docker run --rm -v "$VOLUME":/cfg -v "$TEMPLATE":/tmp/openclaw.template.json:ro alpine:3.22 "$@"; }

existing="$(helper sh -c "[ -f /cfg/$TARGET_IN_VOLUME ] && echo yes || echo no")"

if [ "$MODE" = "check" ]; then
  if [ "$existing" = "yes" ]; then
    current_port="$(helper sh -c "grep -o '\"port\"[^,}]*' /cfg/$TARGET_IN_VOLUME | head -1" || true)"
    ok "config present in $VOLUME"
    info "gateway port line: ${current_port:-<not found>}"
    case "$current_port" in
      *8787*) ok "gateway.port is 8787" ; exit 0 ;;
      *) printf 'FAIL  gateway.port is not 8787 — OpenClaw will be unreachable on mk-internal\n'; exit 2 ;;
    esac
  fi
  printf 'FAIL  no config in %s; run this script without --check to seed it\n' "$VOLUME"
  exit 2
fi

if [ "$existing" = "yes" ] && [ "$MODE" != "force" ]; then
  ok "config already present in $VOLUME — nothing to do"
  info "re-run with --force to overwrite (a timestamped backup is kept)"
  exit 0
fi

if [ "$existing" = "yes" ]; then
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  info "backing up existing config to openclaw.json.bak.$stamp"
  helper sh -c "cp /cfg/$TARGET_IN_VOLUME /cfg/$TARGET_IN_VOLUME.bak.$stamp"
fi

helper sh -c "cp /tmp/openclaw.template.json /cfg/$TARGET_IN_VOLUME && chmod 600 /cfg/$TARGET_IN_VOLUME"
ok "seeded $TARGET_IN_VOLUME into $VOLUME with gateway.port=8787"

cat <<'NEXT'

NEXT STEPS — the template sets only the one verified key.
  1. Read OpenClaw's configuration reference for the pinned version and add, explicitly:
     workspace confinement, the tool allowlist, the model-gateway alias endpoint, and
     session/iteration limits. The template lists these in its _README.
  2. Confirm no provider API key appears anywhere in the config. Keys live only in LiteLLM.
  3. Start the stack, then verify the gateway answers on 8787 from inside mk-internal:
       docker compose exec task-service sh -c 'wget -qO- http://openclaw:8787/health || echo UNREACHABLE'
  4. Only after that health check succeeds may OpenClaw be described as anything other than
     "not implemented — interface only". Configuration is not evidence.
NEXT
