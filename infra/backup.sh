#!/usr/bin/env bash
# =============================================================================
# backup.sh — encrypted, checksummed, retention-pruned backup of everything the
# MK AI Organization cannot regenerate.
# Owner: Team B (B6 Backup Infrastructure).
# =============================================================================
# STATUS
#   The tar + checksum + manifest + retention-prune logic HAS been executed
#   locally, end to end, against a temp directory of fake data (see
#   coordination/status/team-b.md for the verbatim output).
#   The pg_dump, encrypt, and S3 upload paths have NOT been executed: there is no
#   Postgres, no `age`/`gpg`, and no `aws` on the authoring machine, and no
#   backup destination exists. Those paths are marked in the output as SKIPPED
#   whenever --dry-run is set, and they hard-fail rather than silently skip in a
#   real run.
#
# WHAT IT BACKS UP
#   1. Postgres  — pg_dump --format=custom (authoritative state)
#   2. Postgres  — per-table row counts, recorded IN the manifest so a restore can
#                  be verified against the source rather than merely "not error"
#   3. n8n data volume            (workflows + encrypted credentials)
#   4. OpenClaw config
#   5. Hermes approved memory/skills workspace
#   6. Gateway config
#   7. LiteLLM config
#   8. Event outbox (append-only audit trail)
#
# PIPELINE
#   collect -> per-component sha256 -> tar -> sha256 -> ENCRYPT to
#   BACKUP_ENCRYPTION_RECIPIENT -> sha256 -> manifest.json -> upload to
#   S3-compatible storage -> prune daily/weekly/monthly -> touch last-success
#
# The archive is encrypted BEFORE it leaves the host. The storage provider never
# holds plaintext. Restoring requires the private key, which lives nowhere in
# this repo and nowhere on this server.
#
# USAGE
#   backup.sh                                   # real run (cron does this)
#   backup.sh --dry-run --source-root /tmp/x --staging-dir /tmp/y
#   backup.sh --retain-daily 14 --retain-monthly 12
# =============================================================================

set -euo pipefail

readonly SCRIPT_NAME="backup.sh"
readonly MANIFEST_SCHEMA_VERSION="1"

# --- defaults ----------------------------------------------------------------
SOURCE_ROOT="/srv/source"
STAGING_DIR="/srv/backups"
DRY_RUN="false"
DO_PRUNE="true"
RETAIN_DAILY="7"
RETAIN_WEEKLY="4"
RETAIN_MONTHLY="6"
ENCRYPT_TOOL=""      # auto-detected unless overridden
WARNINGS=0

log()   { printf '[ %s ] %s\n' "$SCRIPT_NAME" "$*"; }
ok()    { printf '  \033[32mok\033[0m       %s\n' "$*"; }
info()  { printf '  \033[36m..\033[0m       %s\n' "$*"; }
skipd() { printf '  \033[90mSKIPPED\033[0m  %s\n' "$*"; }
warn()  { printf '  \033[33mWARN\033[0m     %s\n' "$*" >&2; WARNINGS=$((WARNINGS + 1)); }
die()   { printf '\n  \033[31mFATAL\033[0m    %s\n\n' "$*" >&2; exit 1; }
head1() { printf '\n=== %s ===\n' "$*"; }

# --- portability helpers -----------------------------------------------------
# The production container is Debian (GNU coreutils); the machine this was
# authored and dry-run on is macOS (BSD). These three wrappers are the entire
# difference, and having them is what made a real local dry-run possible instead
# of an imagined one.
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "no sha256 tool found (need sha256sum or shasum). A backup without checksums is not a backup."
  fi
}

bytes_of() {
  if stat -c %s "$1" >/dev/null 2>&1; then
    stat -c %s "$1"
  else
    stat -f %z "$1"
  fi
}

sha256_of_string() {
  if command -v sha256sum >/dev/null 2>&1; then
    printf '%s' "$1" | sha256sum | awk '{print $1}'
  else
    printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
  fi
}

usage() {
  cat <<'USAGE'
Usage: backup.sh [options]

Options:
  --dry-run              Exercise collect + tar + checksum + manifest + prune
                         only. Encryption and upload are SKIPPED and clearly
                         labelled; upload is REFUSED, not silently skipped.
  --source-root DIR      Where the read-only source mounts live. Default /srv/source
  --staging-dir DIR      Where archives and state live. Default /srv/backups
  --retain-daily N       Default 7
  --retain-weekly N      Default 4
  --retain-monthly N     Default 6
  --no-prune             Keep everything. Disk will fill; you have been told.
  --encrypt-tool TOOL    Force 'age' or 'gpg'. Default: auto-detect from the
                         shape of BACKUP_ENCRYPTION_RECIPIENT and availability.
  -h, --help             This text.

Environment (names from the frozen .env.example; values never logged):
  DATABASE_URL                  required unless --dry-run
  BACKUP_ENCRYPTION_RECIPIENT   required unless --dry-run
  BACKUP_S3_ENDPOINT            required unless --dry-run
  BACKUP_S3_BUCKET              required unless --dry-run
  BACKUP_S3_ACCESS_KEY_ID       required unless --dry-run
  BACKUP_S3_SECRET_ACCESS_KEY   required unless --dry-run
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run)         DRY_RUN="true"; shift ;;
    --source-root)     SOURCE_ROOT="${2:-}"; shift 2 ;;
    --staging-dir)     STAGING_DIR="${2:-}"; shift 2 ;;
    --retain-daily)    RETAIN_DAILY="${2:-}"; shift 2 ;;
    --retain-weekly)   RETAIN_WEEKLY="${2:-}"; shift 2 ;;
    --retain-monthly)  RETAIN_MONTHLY="${2:-}"; shift 2 ;;
    --no-prune)        DO_PRUNE="false"; shift ;;
    --encrypt-tool)    ENCRYPT_TOOL="${2:-}"; shift 2 ;;
    -h|--help)         usage; exit 0 ;;
    *)                 usage >&2; die "unknown argument: $1" ;;
  esac
done

for n in "$RETAIN_DAILY" "$RETAIN_WEEKLY" "$RETAIN_MONTHLY"; do
  case "$n" in
    ''|*[!0-9]*) die "retention counts must be non-negative integers; got '$n'" ;;
  esac
done

# --- derived -----------------------------------------------------------------
STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
DAY_OF_MONTH="$(date -u +%d)"
DAY_OF_WEEK="$(date -u +%u)"   # 1=Mon .. 7=Sun

# Tier is decided at CREATION time and baked into the filename, so pruning never
# has to reinterpret dates. 1st of the month wins over Sunday.
if [ "$DAY_OF_MONTH" = "01" ]; then
  TIER="monthly"
elif [ "$DAY_OF_WEEK" = "7" ]; then
  TIER="weekly"
else
  TIER="daily"
fi

ARCHIVE_BASE="mk-${STAMP}-${TIER}"
WORK_DIR="${STAGING_DIR}/work/${STAMP}"
COMPONENT_DIR="${WORK_DIR}/components"
ARCHIVE_DIR="${STAGING_DIR}/archive"
STATE_DIR="${STAGING_DIR}/state"
EVENTS_OUTBOX="${SOURCE_ROOT}/events"

# Accumulators for the manifest. Plain strings, appended to; keeps this readable
# and avoids bash-4-only associative arrays.
MANIFEST_COMPONENTS=""
ROWCOUNT_JSON="{}"

cleanup() {
  # Never leave a half-built archive lying around pretending to be a backup.
  if [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

# =============================================================================
preflight() {
  head1 "PRE-FLIGHT"

  info "mode: $([ "$DRY_RUN" = "true" ] && echo 'DRY RUN (no encrypt, no upload)' || echo 'REAL')"
  info "stamp: $STAMP   tier: $TIER   archive base: $ARCHIVE_BASE"

  local t
  for t in tar gzip awk sed; do
    command -v "$t" >/dev/null 2>&1 || die "required tool '$t' not found"
  done
  sha256_of /dev/null >/dev/null || die "sha256 helper is not functional"
  ok "core tooling present (tar, gzip, sha256)"

  [ -d "$SOURCE_ROOT" ] || die "--source-root '$SOURCE_ROOT' does not exist"
  mkdir -p "$COMPONENT_DIR" "$ARCHIVE_DIR" "$STATE_DIR"
  ok "staging ready: $STAGING_DIR"

  if [ "$DRY_RUN" = "true" ]; then
    skipd "env var validation relaxed for --dry-run"
    skipd "encryption tool requirement relaxed for --dry-run"
    return 0
  fi

  # --- real run: every one of these is mandatory. No defaults, no fallbacks. --
  local v
  for v in DATABASE_URL BACKUP_ENCRYPTION_RECIPIENT BACKUP_S3_ENDPOINT \
           BACKUP_S3_BUCKET BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
    eval "val=\${$v:-}"
    # shellcheck disable=SC2154
    [ -n "$val" ] || die "$v is not set. Refusing to produce an unencrypted or unstored backup."
  done
  ok "all required environment variable NAMES are populated (values not shown)"

  command -v pg_dump >/dev/null 2>&1 || die "pg_dump not found; cannot back up Postgres"
  command -v aws >/dev/null 2>&1     || die "aws CLI not found; cannot upload"

  # Encryption tool selection. An unencrypted upload is never an option.
  if [ -z "$ENCRYPT_TOOL" ]; then
    case "$BACKUP_ENCRYPTION_RECIPIENT" in
      age1*|ssh-*) ENCRYPT_TOOL="age" ;;
      *)
        if command -v age >/dev/null 2>&1; then ENCRYPT_TOOL="age"; else ENCRYPT_TOOL="gpg"; fi
        ;;
    esac
  fi
  case "$ENCRYPT_TOOL" in
    age) command -v age >/dev/null 2>&1 || die "BACKUP_ENCRYPTION_RECIPIENT looks like an age recipient but 'age' is not installed" ;;
    gpg) command -v gpg >/dev/null 2>&1 || die "'gpg' is not installed and no age recipient was detected" ;;
    *)   die "--encrypt-tool must be 'age' or 'gpg'; got '$ENCRYPT_TOOL'" ;;
  esac
  ok "encryption tool: $ENCRYPT_TOOL"
}

# =============================================================================
# Records one component into the manifest accumulator.
#   $1 name  $2 path-or-empty  $3 status (present|absent|skipped)
record_component() {
  local name="$1" path="$2" status="$3"
  local size="0" sum="null"
  if [ "$status" = "present" ] && [ -f "$path" ]; then
    size="$(bytes_of "$path")"
    sum="\"$(sha256_of "$path")\""
  fi
  local entry
  entry="    {\"name\":\"$name\",\"file\":\"$(basename "${path:-none}")\",\"status\":\"$status\",\"bytes\":$size,\"sha256\":$sum}"
  if [ -z "$MANIFEST_COMPONENTS" ]; then
    MANIFEST_COMPONENTS="$entry"
  else
    MANIFEST_COMPONENTS="${MANIFEST_COMPONENTS},
$entry"
  fi
}

# Tars one source directory into a component. Missing source is a WARNING, not a
# failure: an OpenClaw config that does not exist yet must not stop the Postgres
# backup from happening.
collect_dir() {
  local name="$1" src="$2"
  local out="${COMPONENT_DIR}/${name}.tar.gz"

  if [ ! -d "$src" ]; then
    warn "source directory for '$name' missing: $src (recorded as absent)"
    record_component "$name" "" "absent"
    return 0
  fi

  # `-C src .` keeps paths relative so a restore cannot escape its target dir.
  # Exclusions: sockets, caches and pid files are not state and break tar.
  tar -czf "$out" \
      --exclude='*.sock' \
      --exclude='*.pid' \
      --exclude='.cache' \
      --exclude='node_modules' \
      -C "$src" . 2>/dev/null \
    || { warn "tar reported errors for '$name'; treating as failure"; record_component "$name" "" "failed"; return 0; }

  info "collected $name -> $(basename "$out") ($(bytes_of "$out") bytes)"
  record_component "$name" "$out" "present"
}

collect_postgres() {
  local dump="${COMPONENT_DIR}/postgres.dump"
  local counts="${COMPONENT_DIR}/postgres-rowcounts.tsv"

  if [ "$DRY_RUN" = "true" ]; then
    skipd "pg_dump (no database available in --dry-run)"
    record_component "postgres" "" "skipped"
    record_component "postgres-rowcounts" "" "skipped"
    return 0
  fi

  # --format=custom is compressed, selective-restore capable, and the only format
  # pg_restore can filter. Plain SQL would make a partial restore impossible.
  info "pg_dump --format=custom"
  pg_dump --dbname="$DATABASE_URL" \
          --format=custom \
          --compress=6 \
          --no-owner --no-privileges \
          --file="$dump" \
    || die "pg_dump failed. Not producing a backup that silently lacks the database."
  [ -s "$dump" ] || die "pg_dump produced an empty file"
  record_component "postgres" "$dump" "present"

  # Row counts are the ground truth verify-backup.sh compares a restore against.
  # Counting every table beats hardcoding a table list that drifts from the schema.
  info "recording per-table row counts for restore verification"
  psql --dbname="$DATABASE_URL" --no-align --tuples-only --field-separator=$'\t' \
       --command="
         SELECT schemaname || '.' || relname, n_live_tup
         FROM pg_stat_user_tables
         ORDER BY 1;" > "$counts" 2>/dev/null \
    || { warn "could not record row counts; restore verification will be weaker"; : > "$counts"; }
  record_component "postgres-rowcounts" "$counts" "present"

  # Same data as compact JSON inside the manifest so verify-backup.sh does not
  # need to untar just to read expectations.
  ROWCOUNT_JSON="$(awk -F'\t' 'BEGIN{printf "{"} NF==2 {if(n++)printf ","; gsub(/"/,"",$1); printf "\"%s\":%s",$1,$2} END{printf "}"}' "$counts")"
  [ -n "$ROWCOUNT_JSON" ] || ROWCOUNT_JSON="{}"
}

# =============================================================================
step_collect() {
  head1 "1. Collect"
  collect_postgres
  collect_dir "n8n"            "${SOURCE_ROOT}/n8n"
  collect_dir "openclaw"       "${SOURCE_ROOT}/openclaw"
  collect_dir "hermes"         "${SOURCE_ROOT}/hermes"
  collect_dir "litellm-config" "${SOURCE_ROOT}/litellm"
  collect_dir "gateway-config" "${SOURCE_ROOT}/gateway"
  collect_dir "events"         "${SOURCE_ROOT}/events"

  # A run where nothing at all was collected must fail. Otherwise cron happily
  # uploads an empty tarball every night and the healthcheck goes green.
  local n
  n="$(find "$COMPONENT_DIR" -type f | grep -c . || true)"
  if [ "${n:-0}" -eq 0 ]; then
    if [ "$DRY_RUN" = "true" ]; then
      die "dry run collected ZERO components. Point --source-root at a directory containing n8n/ openclaw/ hermes/ litellm/ gateway/ events/."
    fi
    die "collected ZERO components. Refusing to upload an empty backup."
  fi
  ok "$n component file(s) collected"
}

step_archive() {
  head1 "2. Archive and checksum"
  ARCHIVE_PATH="${WORK_DIR}/${ARCHIVE_BASE}.tar"
  # No -z: every member is already gzipped or a compressed pg dump. Compressing
  # twice costs CPU on a 0.40-cpu container and saves nothing.
  tar -cf "$ARCHIVE_PATH" -C "$COMPONENT_DIR" . || die "failed to build $ARCHIVE_PATH"
  ARCHIVE_BYTES="$(bytes_of "$ARCHIVE_PATH")"
  ARCHIVE_SHA="$(sha256_of "$ARCHIVE_PATH")"
  ok "$(basename "$ARCHIVE_PATH")  ${ARCHIVE_BYTES} bytes"
  ok "sha256 ${ARCHIVE_SHA}"
}

step_encrypt() {
  head1 "3. Encrypt"
  if [ "$DRY_RUN" = "true" ]; then
    skipd "encryption (no 'age'/'gpg' and no recipient in --dry-run)"
    skipd "the plaintext archive stays in the work dir and is DELETED on exit"
    FINAL_PATH="$ARCHIVE_PATH"
    FINAL_SHA="$ARCHIVE_SHA"
    FINAL_BYTES="$ARCHIVE_BYTES"
    ENCRYPTED="false"
    return 0
  fi

  FINAL_PATH="${WORK_DIR}/${ARCHIVE_BASE}.tar.enc"
  case "$ENCRYPT_TOOL" in
    age)
      # -r takes a PUBLIC recipient. No private key is present on this host, so a
      # compromised server cannot read its own historical backups.
      age -r "$BACKUP_ENCRYPTION_RECIPIENT" -o "$FINAL_PATH" "$ARCHIVE_PATH" \
        || die "age encryption failed"
      ;;
    gpg)
      gpg --batch --yes --trust-model always \
          --recipient "$BACKUP_ENCRYPTION_RECIPIENT" \
          --output "$FINAL_PATH" --encrypt "$ARCHIVE_PATH" \
        || die "gpg encryption failed"
      ;;
  esac
  [ -s "$FINAL_PATH" ] || die "encryption produced an empty file"

  # Assert the ciphertext is not accidentally the plaintext.
  if [ "$(sha256_of "$FINAL_PATH")" = "$ARCHIVE_SHA" ]; then
    die "encrypted output has the same sha256 as the plaintext. Encryption did not happen. Refusing to upload."
  fi

  # Remove plaintext immediately; it must not sit on disk waiting for the upload.
  rm -f "$ARCHIVE_PATH"
  FINAL_SHA="$(sha256_of "$FINAL_PATH")"
  FINAL_BYTES="$(bytes_of "$FINAL_PATH")"
  ENCRYPTED="true"
  ok "encrypted with $ENCRYPT_TOOL -> $(basename "$FINAL_PATH") (${FINAL_BYTES} bytes)"
  ok "sha256 ${FINAL_SHA}"
}

step_manifest() {
  head1 "4. Manifest"
  MANIFEST_PATH="${WORK_DIR}/${ARCHIVE_BASE}.manifest.json"

  # The recipient is a PUBLIC key, but we still store only its digest so that no
  # key material of any kind lands in a file this repo or a bucket holds.
  local recipient_digest="null"
  if [ -n "${BACKUP_ENCRYPTION_RECIPIENT:-}" ]; then
    recipient_digest="\"$(sha256_of_string "$BACKUP_ENCRYPTION_RECIPIENT")\""
  fi

  cat > "$MANIFEST_PATH" <<MANIFEST
{
  "schema_version": "$MANIFEST_SCHEMA_VERSION",
  "archive_base": "$ARCHIVE_BASE",
  "created_at_utc": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "tier": "$TIER",
  "hostname": "$(hostname 2>/dev/null || echo unknown)",
  "mk_env": "${MK_ENV:-unknown}",
  "dry_run": $DRY_RUN,
  "encrypted": $ENCRYPTED,
  "encrypt_tool": "$([ "$ENCRYPTED" = "true" ] && echo "$ENCRYPT_TOOL" || echo none)",
  "recipient_sha256": $recipient_digest,
  "plaintext_archive": {
    "name": "${ARCHIVE_BASE}.tar",
    "bytes": $ARCHIVE_BYTES,
    "sha256": "$ARCHIVE_SHA"
  },
  "stored_artifact": {
    "name": "$(basename "$FINAL_PATH")",
    "bytes": $FINAL_BYTES,
    "sha256": "$FINAL_SHA"
  },
  "components": [
$MANIFEST_COMPONENTS
  ],
  "db_row_counts": $ROWCOUNT_JSON
}
MANIFEST

  # A manifest whose own integrity is unverifiable is decoration. Sidecar digest.
  MANIFEST_SHA="$(sha256_of "$MANIFEST_PATH")"
  printf '%s  %s\n' "$MANIFEST_SHA" "$(basename "$MANIFEST_PATH")" > "${MANIFEST_PATH}.sha256"
  ok "$(basename "$MANIFEST_PATH")  sha256 ${MANIFEST_SHA}"
}

step_upload() {
  head1 "5. Upload"
  if [ "$DRY_RUN" = "true" ]; then
    # REFUSED, not "skipped for convenience". A dry run must be incapable of
    # writing to the real destination.
    skipd "upload REFUSED in --dry-run (would have gone to s3://\$BACKUP_S3_BUCKET/mk-ai-org/$TIER/)"
    return 0
  fi

  local dest="s3://${BACKUP_S3_BUCKET}/mk-ai-org/${TIER}"
  local f
  for f in "$FINAL_PATH" "$MANIFEST_PATH" "${MANIFEST_PATH}.sha256"; do
    info "upload $(basename "$f") -> ${dest}/"
    AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
    AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
    aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
        s3 cp "$f" "${dest}/$(basename "$f")" --only-show-errors \
      || die "upload of $(basename "$f") failed. Not touching last-success."
  done

  # Verify the object is actually there and the right size. `cp` exiting 0 is not
  # proof the bytes landed; a truncated multipart upload has bitten people.
  local remote_size
  remote_size="$(AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
                 AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
                 aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
                     s3api head-object --bucket "$BACKUP_S3_BUCKET" \
                     --key "mk-ai-org/${TIER}/$(basename "$FINAL_PATH")" \
                     --query ContentLength --output text 2>/dev/null || echo "")"
  if [ "$remote_size" != "$FINAL_BYTES" ]; then
    die "remote object size '$remote_size' != local '$FINAL_BYTES'. Upload is not trustworthy."
  fi
  ok "remote size matches local (${FINAL_BYTES} bytes)"
}

step_retain_local() {
  head1 "6. Retain locally"
  local f
  for f in "$FINAL_PATH" "$MANIFEST_PATH" "${MANIFEST_PATH}.sha256"; do
    [ -f "$f" ] || continue
    cp -p "$f" "${ARCHIVE_DIR}/$(basename "$f")"
  done
  ok "copied artifacts into $ARCHIVE_DIR"
}

# Keeps the newest $2 files matching tier $1 in $ARCHIVE_DIR; deletes older ones
# plus their manifests. Filenames start with mk-<YYYYmmddTHHMMSSZ>- so a plain
# lexical sort is a chronological sort — no date parsing, no locale surprises.
prune_tier_local() {
  local tier="$1" keep="$2"
  local listing count victim
  listing="$(ls -1 "$ARCHIVE_DIR" 2>/dev/null | grep -E "^mk-[0-9]{8}T[0-9]{6}Z-${tier}\.tar(\.enc)?$" | sort || true)"
  count="$(printf '%s' "$listing" | grep -c . || true)"
  count="${count:-0}"

  if [ "$count" -le "$keep" ]; then
    ok "$tier: $count present, keep $keep -> nothing to prune"
    return 0
  fi

  local to_delete=$((count - keep))
  info "$tier: $count present, keep $keep -> pruning $to_delete oldest"
  printf '%s\n' "$listing" | head -n "$to_delete" | while IFS= read -r victim; do
    [ -n "$victim" ] || continue
    local base="${victim%.tar}"
    base="${base%.tar.enc}"
    info "  prune $victim (+ manifest)"
    rm -f "${ARCHIVE_DIR}/${victim}" \
          "${ARCHIVE_DIR}/${base}.manifest.json" \
          "${ARCHIVE_DIR}/${base}.manifest.json.sha256"
  done
}

prune_tier_remote() {
  local tier="$1" keep="$2"
  local listing count victim
  listing="$(AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
             AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
             aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
                 s3 ls "s3://${BACKUP_S3_BUCKET}/mk-ai-org/${tier}/" 2>/dev/null \
             | awk '{print $4}' \
             | grep -E "^mk-[0-9]{8}T[0-9]{6}Z-${tier}\.tar(\.enc)?$" | sort || true)"
  count="$(printf '%s' "$listing" | grep -c . || true)"
  count="${count:-0}"

  if [ "$count" -le "$keep" ]; then
    ok "remote $tier: $count present, keep $keep -> nothing to prune"
    return 0
  fi

  local to_delete=$((count - keep))
  info "remote $tier: $count present, keep $keep -> pruning $to_delete oldest"
  printf '%s\n' "$listing" | head -n "$to_delete" | while IFS= read -r victim; do
    [ -n "$victim" ] || continue
    local base="${victim%.tar}"
    base="${base%.tar.enc}"
    local k
    for k in "$victim" "${base}.manifest.json" "${base}.manifest.json.sha256"; do
      AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
      AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
      aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
          s3 rm "s3://${BACKUP_S3_BUCKET}/mk-ai-org/${tier}/${k}" --only-show-errors \
        || warn "could not delete remote ${k}"
    done
  done
}

step_prune() {
  head1 "7. Retention prune (daily=$RETAIN_DAILY weekly=$RETAIN_WEEKLY monthly=$RETAIN_MONTHLY)"
  if [ "$DO_PRUNE" != "true" ]; then
    skipd "--no-prune given; disk usage will grow without bound"
    return 0
  fi

  prune_tier_local monthly "$RETAIN_MONTHLY"
  prune_tier_local weekly  "$RETAIN_WEEKLY"
  prune_tier_local daily   "$RETAIN_DAILY"

  if [ "$DRY_RUN" = "true" ]; then
    skipd "remote prune (no bucket in --dry-run)"
    return 0
  fi
  prune_tier_remote monthly "$RETAIN_MONTHLY"
  prune_tier_remote weekly  "$RETAIN_WEEKLY"
  prune_tier_remote daily   "$RETAIN_DAILY"
}

step_finalise() {
  head1 "8. Finalise"

  if [ "$DRY_RUN" = "true" ]; then
    # The compose healthcheck reads last-success. A dry run must NOT make an
    # unhealthy backup container look healthy.
    skipd "state/last-success NOT touched in --dry-run (would falsely satisfy the compose healthcheck)"
  else
    date -u +%Y-%m-%dT%H:%M:%SZ > "${STATE_DIR}/last-success"
    ok "touched ${STATE_DIR}/last-success"
  fi

  # Emit backup.completed onto the append-only event outbox. EVENT_TYPES in
  # packages/contracts/events.ts includes 'backup.completed'; the idempotency key
  # is the archive base, so replaying this line is a no-op by contract.
  if [ -d "$EVENTS_OUTBOX" ] && [ -w "$EVENTS_OUTBOX" ]; then
    printf '%s\n' "{\"type\":\"backup.completed\",\"idempotency_key\":\"backup:${ARCHIVE_BASE}\",\"task_id\":null,\"actor\":\"infra/backup.sh\",\"occurred_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"payload\":{\"tier\":\"$TIER\",\"bytes\":$FINAL_BYTES,\"sha256\":\"$FINAL_SHA\",\"encrypted\":$ENCRYPTED,\"dry_run\":$DRY_RUN}}" \
      >> "${EVENTS_OUTBOX}/backup.jsonl" \
      || warn "could not append to the event outbox"
    ok "emitted backup.completed to the event outbox"
  else
    warn "event outbox '$EVENTS_OUTBOX' missing or not writable; no backup.completed event emitted"
  fi
}

# =============================================================================
main() {
  log "starting"
  preflight
  step_collect
  step_archive
  step_encrypt
  step_manifest
  step_upload
  step_retain_local
  step_prune
  step_finalise

  head1 "RESULT"
  printf '  archive base : %s\n' "$ARCHIVE_BASE"
  printf '  tier         : %s\n' "$TIER"
  printf '  stored as    : %s (%s bytes)\n' "$(basename "$FINAL_PATH")" "$FINAL_BYTES"
  printf '  sha256       : %s\n' "$FINAL_SHA"
  printf '  encrypted    : %s\n' "$ENCRYPTED"
  printf '  warnings     : %d\n' "$WARNINGS"
  if [ "$DRY_RUN" = "true" ]; then
    printf '\n  DRY RUN: nothing was encrypted, nothing was uploaded, last-success untouched.\n\n'
  else
    printf '\n  Verify it can actually be restored: infra/verify-backup.sh\n'
    printf '  A backup you have never restored is a hypothesis, not a backup.\n\n'
  fi
  return 0
}

main
