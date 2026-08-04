#!/usr/bin/env bash
# =============================================================================
# restore.sh — restore an MK AI Organization backup. Defaults to an ISOLATED
# scratch target. Overwriting production requires two independent confirmations.
# Owner: Team B (B6 Backup Infrastructure).
# =============================================================================
# STATUS
#   NOT EXECUTED against real data. No Postgres, no `age`/`gpg`, no bucket and no
#   server exist in the authoring environment. `bash -n` is clean (verbatim
#   output in coordination/status/team-b.md). The integrity-verification portion
#   of this pipeline IS exercised locally through infra/verify-backup.sh.
#
# SAFETY MODEL — the default can never hurt you
#   DEFAULT TARGET (no flags):
#     database   -> a NEW scratch database named mk_restore_<STAMP>
#     files      -> <restore-root>/<STAMP>/<component>/
#     production -> untouched, not even opened for write
#
#   PRODUCTION TARGET requires ALL of:
#     1. --confirm-production
#     2. --expect-production-db NAME where NAME equals the dbname actually
#        parsed out of DATABASE_URL. You cannot fat-finger a different database
#        into oblivion, because the two must agree.
#     3. A successful pre-restore safety dump. If that dump fails, the restore
#        aborts. There is no path to "overwrite production with no way back".
#
# USAGE
#   # safe, isolated: what you will run 99% of the time
#   restore.sh --archive /srv/backups/archive/mk-...-daily.tar.enc \
#              --identity-file /root/.age/backup-identity.txt
#
#   # from the bucket, newest daily
#   restore.sh --from-s3 --tier daily --latest --identity-file ...
#
#   # DESTRUCTIVE, gated
#   restore.sh --archive ... --identity-file ... \
#              --confirm-production --expect-production-db mk_prod
# =============================================================================

set -euo pipefail

readonly SCRIPT_NAME="restore.sh"

ARCHIVE_PATH_IN=""
MANIFEST_PATH_IN=""
IDENTITY_FILE=""
FROM_S3="false"
TIER="daily"
WANT_LATEST="false"
ARCHIVE_BASE_IN=""
RESTORE_ROOT="/opt/mk/restore"
DECRYPT_TOOL=""
CONFIRM_PRODUCTION="false"
EXPECT_PRODUCTION_DB=""
KEEP_SCRATCH_DB="false"
SKIP_DB="false"
WARNINGS=0

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"

log()   { printf '[ %s ] %s\n' "$SCRIPT_NAME" "$*"; }
ok()    { printf '  \033[32mok\033[0m       %s\n' "$*"; }
info()  { printf '  \033[36m..\033[0m       %s\n' "$*"; }
skipd() { printf '  \033[90mSKIPPED\033[0m  %s\n' "$*"; }
warn()  { printf '  \033[33mWARN\033[0m     %s\n' "$*" >&2; WARNINGS=$((WARNINGS + 1)); }
die()   { printf '\n  \033[31mFATAL\033[0m    %s\n\n' "$*" >&2; exit 1; }
head1() { printf '\n=== %s ===\n' "$*"; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  else die "no sha256 tool available; cannot verify anything"; fi
}

# Extracts the database name from a postgres URL without printing the URL, which
# contains the password. Handles a trailing ?query string.
dbname_from_url() {
  local url="$1" tail_part
  tail_part="${url##*/}"
  printf '%s' "${tail_part%%\?*}"
}

usage() {
  cat <<'USAGE'
Usage: restore.sh (--archive PATH | --from-s3 ...) [options]

Source (pick one):
  --archive PATH            Local encrypted artifact (.tar.enc) or plain .tar.
  --from-s3                 Download from the backup bucket.
    --tier TIER             daily | weekly | monthly. Default: daily
    --latest                Newest artifact in that tier.
    --archive-base NAME     Specific base, e.g. mk-20260804T023000Z-daily

Decryption:
  --identity-file PATH      age identity (private key) file, or the gpg
                            secret keyring is used for gpg artifacts. Required
                            whenever the manifest says encrypted: true.
  --decrypt-tool TOOL       Force 'age' or 'gpg'. Default: read from the manifest.

Target:
  --manifest PATH           Manifest. Default: sibling <base>.manifest.json
  --restore-root DIR        Scratch root. Default /opt/mk/restore
  --keep-scratch-db         Do not drop the scratch database at the end.
  --skip-db                 Restore files only; do not touch any database.

DESTRUCTIVE (both required together):
  --confirm-production          Arm production overwrite.
  --expect-production-db NAME   Must equal the dbname inside DATABASE_URL.

  -h, --help
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --archive)               ARCHIVE_PATH_IN="${2:-}"; shift 2 ;;
    --manifest)              MANIFEST_PATH_IN="${2:-}"; shift 2 ;;
    --identity-file)         IDENTITY_FILE="${2:-}"; shift 2 ;;
    --from-s3)               FROM_S3="true"; shift ;;
    --tier)                  TIER="${2:-}"; shift 2 ;;
    --latest)                WANT_LATEST="true"; shift ;;
    --archive-base)          ARCHIVE_BASE_IN="${2:-}"; shift 2 ;;
    --restore-root)          RESTORE_ROOT="${2:-}"; shift 2 ;;
    --decrypt-tool)          DECRYPT_TOOL="${2:-}"; shift 2 ;;
    --keep-scratch-db)       KEEP_SCRATCH_DB="true"; shift ;;
    --skip-db)               SKIP_DB="true"; shift ;;
    --confirm-production)    CONFIRM_PRODUCTION="true"; shift ;;
    --expect-production-db)  EXPECT_PRODUCTION_DB="${2:-}"; shift 2 ;;
    -h|--help)               usage; exit 0 ;;
    *)                       usage >&2; die "unknown argument: $1" ;;
  esac
done

SCRATCH_DB="mk_restore_${STAMP}"
SCRATCH_DIR="${RESTORE_ROOT}/${STAMP}"
WORK_DIR="${SCRATCH_DIR}/.work"

cleanup() {
  local rc=$?
  if [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
  # Never leave a scratch database lying around holding a full copy of prod.
  if [ "$KEEP_SCRATCH_DB" != "true" ] && [ "${SCRATCH_DB_CREATED:-false}" = "true" ]; then
    info "dropping scratch database $SCRATCH_DB"
    psql --dbname="${ADMIN_DB_URL:-}" --quiet \
         --command="DROP DATABASE IF EXISTS \"$SCRATCH_DB\";" >/dev/null 2>&1 \
      || warn "could not drop scratch database $SCRATCH_DB — drop it by hand, it holds a full copy of production"
  fi
  exit $rc
}
trap cleanup EXIT

# =============================================================================
preflight() {
  head1 "PRE-FLIGHT"

  if [ "$FROM_S3" = "true" ] && [ -n "$ARCHIVE_PATH_IN" ]; then
    die "--archive and --from-s3 are mutually exclusive"
  fi
  if [ "$FROM_S3" != "true" ] && [ -z "$ARCHIVE_PATH_IN" ]; then
    usage >&2; die "one of --archive or --from-s3 is required"
  fi
  if [ "$FROM_S3" = "true" ] && [ "$WANT_LATEST" != "true" ] && [ -z "$ARCHIVE_BASE_IN" ]; then
    die "--from-s3 needs either --latest or --archive-base NAME"
  fi
  case "$TIER" in
    daily|weekly|monthly) ;;
    *) die "--tier must be daily, weekly or monthly; got '$TIER'" ;;
  esac

  local t
  for t in tar awk sed; do
    command -v "$t" >/dev/null 2>&1 || die "required tool '$t' not found"
  done
  command -v jq >/dev/null 2>&1 || die "jq is required to read the manifest safely"
  ok "core tooling present"

  # ---------------------------------------------------------------------------
  # THE GATE. Everything above is bookkeeping; this is the part that matters.
  # ---------------------------------------------------------------------------
  if [ "$CONFIRM_PRODUCTION" = "true" ]; then
    [ -n "${DATABASE_URL:-}" ] || die "--confirm-production requires DATABASE_URL so the target can be identified"
    [ -n "$EXPECT_PRODUCTION_DB" ] || die "--confirm-production also requires --expect-production-db NAME. Two independent confirmations, by design."
    local actual
    actual="$(dbname_from_url "$DATABASE_URL")"
    if [ "$actual" != "$EXPECT_PRODUCTION_DB" ]; then
      die "refusing to overwrite: --expect-production-db '$EXPECT_PRODUCTION_DB' does not match the database in DATABASE_URL ('$actual'). If you meant that database, name it exactly."
    fi
    warn "PRODUCTION OVERWRITE ARMED. Target database: '$actual'. Existing data WILL be replaced."
    warn "A pre-restore safety dump will be taken first; if it fails, this run aborts."
  else
    ok "production is NOT armed. Restoring into scratch DB '$SCRATCH_DB' and '$SCRATCH_DIR'."
    if [ -n "$EXPECT_PRODUCTION_DB" ]; then
      warn "--expect-production-db was given without --confirm-production; it is ignored."
    fi
  fi

  if [ "$SKIP_DB" != "true" ]; then
    command -v pg_restore >/dev/null 2>&1 || die "pg_restore not found"
    command -v psql >/dev/null 2>&1       || die "psql not found"
    [ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL is required to create/reach the target database (use --skip-db for a files-only restore)"
    # Scratch databases are created against the `postgres` maintenance database
    # on the same server, so DATABASE_URL's credentials need CREATEDB.
    ADMIN_DB_URL="${DATABASE_URL%/*}/postgres"
  else
    skipd "database restore (--skip-db)"
  fi

  # Validate the source EARLY, before creating directories. Discovering a missing
  # archive after mkdir has run is a worse error message for no benefit.
  if [ -n "$ARCHIVE_PATH_IN" ] && [ ! -f "$ARCHIVE_PATH_IN" ]; then
    die "--archive '$ARCHIVE_PATH_IN' does not exist"
  fi

  # Explicit, explained failure. A bare 'mkdir: Permission denied' from set -e
  # tells the operator nothing about which directory or why it matters.
  if ! mkdir -p "$WORK_DIR" "$SCRATCH_DIR" 2>/dev/null; then
    die "cannot create the scratch directory '$SCRATCH_DIR'. Either run as a user who can write to '$RESTORE_ROOT', or pass --restore-root DIR pointing somewhere writable."
  fi
  chmod 0700 "$SCRATCH_DIR" \
    || die "created '$SCRATCH_DIR' but could not chmod it to 0700. It will hold a full copy of production; refusing to continue with looser permissions."
  ok "scratch prepared: $SCRATCH_DIR (mode 0700 — it will hold production data)"
}

# =============================================================================
step_acquire() {
  head1 "1. Acquire artifact"

  if [ "$FROM_S3" = "true" ]; then
    local v
    for v in BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
      eval "val=\${$v:-}"
      # shellcheck disable=SC2154
      [ -n "$val" ] || die "$v is required for --from-s3"
    done
    command -v aws >/dev/null 2>&1 || die "aws CLI not found"

    local base="$ARCHIVE_BASE_IN"
    if [ "$WANT_LATEST" = "true" ]; then
      base="$(AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
              AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
              aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
                  s3 ls "s3://${BACKUP_S3_BUCKET}/mk-ai-org/${TIER}/" 2>/dev/null \
              | awk '{print $4}' | grep -E "^mk-[0-9]{8}T[0-9]{6}Z-${TIER}\.tar(\.enc)?$" \
              | sort | tail -1 || true)"
      [ -n "$base" ] || die "no artifact found in s3://${BACKUP_S3_BUCKET}/mk-ai-org/${TIER}/"
      base="${base%.tar.enc}"; base="${base%.tar}"
      info "newest $TIER artifact: $base"
    fi

    local remote_obj found=""
    for remote_obj in "${base}.tar.enc" "${base}.tar"; do
      if AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
         AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
         aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
             s3 cp "s3://${BACKUP_S3_BUCKET}/mk-ai-org/${TIER}/${remote_obj}" \
                   "${WORK_DIR}/${remote_obj}" --only-show-errors 2>/dev/null; then
        found="${WORK_DIR}/${remote_obj}"
        break
      fi
    done
    [ -n "$found" ] || die "could not download ${base}.tar.enc or ${base}.tar"
    ARCHIVE_PATH="$found"

    AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
    AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
    aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
        s3 cp "s3://${BACKUP_S3_BUCKET}/mk-ai-org/${TIER}/${base}.manifest.json" \
              "${WORK_DIR}/${base}.manifest.json" --only-show-errors \
      || die "artifact downloaded but its manifest is missing. An artifact without a manifest cannot be verified, so it will not be restored."
    MANIFEST_PATH="${WORK_DIR}/${base}.manifest.json"

    # Sidecar is best-effort: its absence is a warning, a MISMATCH is fatal.
    if AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
       AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
       aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
           s3 cp "s3://${BACKUP_S3_BUCKET}/mk-ai-org/${TIER}/${base}.manifest.json.sha256" \
                 "${MANIFEST_PATH}.sha256" --only-show-errors 2>/dev/null; then
      :
    else
      warn "manifest sidecar digest not present in the bucket"
    fi
  else
    [ -f "$ARCHIVE_PATH_IN" ] || die "--archive '$ARCHIVE_PATH_IN' not found"
    ARCHIVE_PATH="$ARCHIVE_PATH_IN"
    if [ -n "$MANIFEST_PATH_IN" ]; then
      MANIFEST_PATH="$MANIFEST_PATH_IN"
    else
      local b="${ARCHIVE_PATH%.enc}"; b="${b%.tar}"
      MANIFEST_PATH="${b}.manifest.json"
    fi
    [ -f "$MANIFEST_PATH" ] || die "manifest '$MANIFEST_PATH' not found. Refusing an unverifiable restore."
  fi

  ok "artifact:  $ARCHIVE_PATH"
  ok "manifest:  $MANIFEST_PATH"
}

step_verify_manifest() {
  head1 "2. Verify manifest integrity"

  if [ -f "${MANIFEST_PATH}.sha256" ]; then
    local want got
    want="$(awk '{print $1}' "${MANIFEST_PATH}.sha256")"
    got="$(sha256_of "$MANIFEST_PATH")"
    [ "$want" = "$got" ] || die "manifest sha256 MISMATCH (want $want, got $got). The manifest has been altered or corrupted; stopping."
    ok "manifest sha256 matches its sidecar"
  else
    warn "no manifest sidecar digest; manifest integrity unverified"
  fi

  jq -e . "$MANIFEST_PATH" >/dev/null || die "manifest is not valid JSON"
  MANIFEST_ENCRYPTED="$(jq -r '.encrypted' "$MANIFEST_PATH")"
  MANIFEST_TOOL="$(jq -r '.encrypt_tool' "$MANIFEST_PATH")"
  MANIFEST_ARTIFACT_SHA="$(jq -r '.stored_artifact.sha256' "$MANIFEST_PATH")"
  MANIFEST_PLAIN_SHA="$(jq -r '.plaintext_archive.sha256' "$MANIFEST_PATH")"
  MANIFEST_DRY_RUN="$(jq -r '.dry_run' "$MANIFEST_PATH")"
  ok "manifest schema $(jq -r '.schema_version' "$MANIFEST_PATH"), tier $(jq -r '.tier' "$MANIFEST_PATH"), created $(jq -r '.created_at_utc' "$MANIFEST_PATH")"

  if [ "$MANIFEST_DRY_RUN" = "true" ]; then
    warn "this artifact was produced by a --dry-run backup. It has no database in it. Useful for exercising this script; NOT a real recovery point."
  fi

  local got
  got="$(sha256_of "$ARCHIVE_PATH")"
  if [ "$got" != "$MANIFEST_ARTIFACT_SHA" ]; then
    die "stored artifact sha256 MISMATCH. manifest=$MANIFEST_ARTIFACT_SHA actual=$got. The file is corrupt or truncated; refusing to restore from it."
  fi
  ok "stored artifact sha256 matches the manifest"
}

step_decrypt() {
  head1 "3. Decrypt"

  if [ "$MANIFEST_ENCRYPTED" != "true" ]; then
    warn "manifest says encrypted: false — nothing to decrypt. A real production backup must never be unencrypted."
    PLAIN_ARCHIVE="$ARCHIVE_PATH"
    return 0
  fi

  local tool="${DECRYPT_TOOL:-$MANIFEST_TOOL}"
  PLAIN_ARCHIVE="${WORK_DIR}/decrypted.tar"

  case "$tool" in
    age)
      [ -n "$IDENTITY_FILE" ] || die "--identity-file is required to decrypt an age artifact. The private key is deliberately not on the server that writes backups."
      [ -f "$IDENTITY_FILE" ] || die "--identity-file '$IDENTITY_FILE' not found"
      command -v age >/dev/null 2>&1 || die "'age' not installed"
      age -d -i "$IDENTITY_FILE" -o "$PLAIN_ARCHIVE" "$ARCHIVE_PATH" \
        || die "age decryption failed. Wrong identity, or the artifact is corrupt."
      ;;
    gpg)
      command -v gpg >/dev/null 2>&1 || die "'gpg' not installed"
      gpg --batch --yes --output "$PLAIN_ARCHIVE" --decrypt "$ARCHIVE_PATH" \
        || die "gpg decryption failed. Is the secret key in this keyring?"
      ;;
    *) die "manifest names an unknown encrypt_tool '$tool'" ;;
  esac

  [ -s "$PLAIN_ARCHIVE" ] || die "decryption produced an empty file"
  local got
  got="$(sha256_of "$PLAIN_ARCHIVE")"
  # This is the check that proves the ciphertext really was OUR plaintext, not
  # merely something that happened to decrypt without error.
  if [ "$got" != "$MANIFEST_PLAIN_SHA" ]; then
    die "decrypted plaintext sha256 MISMATCH. manifest=$MANIFEST_PLAIN_SHA actual=$got. Refusing to restore data we cannot authenticate."
  fi
  ok "decrypted with $tool; plaintext sha256 matches the manifest"
}

step_unpack() {
  head1 "4. Unpack and verify every component"
  local comp_dir="${WORK_DIR}/components"
  mkdir -p "$comp_dir"
  tar -xf "$PLAIN_ARCHIVE" -C "$comp_dir" || die "could not unpack the archive"
  COMPONENT_DIR="$comp_dir"

  local n=0 bad=0 name file want got
  # Read name/file/sha256 triples out of the manifest and check each one.
  while IFS=$'\t' read -r name file want; do
    [ -n "$name" ] || continue
    [ "$file" = "none" ] && { skipd "$name (absent/skipped in this backup)"; continue; }
    if [ ! -f "${comp_dir}/${file}" ] && [ -f "${comp_dir}/./${file}" ]; then
      file="./${file}"
    fi
    if [ ! -f "${comp_dir}/${file}" ]; then
      warn "component '$name' listed in the manifest but missing from the archive"
      bad=$((bad + 1)); continue
    fi
    got="$(sha256_of "${comp_dir}/${file}")"
    if [ "$got" != "$want" ]; then
      warn "component '$name' sha256 MISMATCH (want $want, got $got)"
      bad=$((bad + 1)); continue
    fi
    ok "$name verified ($(basename "$file"))"
    n=$((n + 1))
  done <<EOF
$(jq -r '.components[] | select(.status=="present") | [.name, .file, .sha256] | @tsv' "$MANIFEST_PATH")
EOF

  [ "$bad" -eq 0 ] || die "$bad component(s) failed verification. This backup is not trustworthy; do not restore it."
  [ "$n" -gt 0 ]   || die "zero components verified. Nothing to restore."
  ok "$n component(s) verified against the manifest"
}

step_restore_files() {
  head1 "5. Restore files"
  local target_desc name file dest
  for name in n8n openclaw hermes litellm-config gateway-config events; do
    file="$(jq -r --arg n "$name" '.components[] | select(.name==$n and .status=="present") | .file' "$MANIFEST_PATH")"
    if [ -z "$file" ] || [ "$file" = "null" ]; then
      skipd "$name not present in this backup"
      continue
    fi
    [ -f "${COMPONENT_DIR}/${file}" ] || file="./${file}"

    if [ "$CONFIRM_PRODUCTION" = "true" ]; then
      case "$name" in
        n8n)            dest="/opt/mk/data/n8n" ;;
        openclaw)       dest="/opt/mk/data/openclaw" ;;
        hermes)         dest="/opt/mk/data/hermes" ;;
        events)         dest="/opt/mk/data/events" ;;
        litellm-config) dest="/opt/mk/config/litellm" ;;
        gateway-config) dest="/opt/mk/config/gateway" ;;
        *)              warn "no production destination mapped for '$name'"; continue ;;
      esac
      target_desc="PRODUCTION $dest"
      # Move the existing directory aside rather than deleting it. If the restore
      # turns out to be the wrong one, the previous state is still on disk.
      if [ -d "$dest" ]; then
        local aside="${dest}.pre-restore-${STAMP}"
        info "moving existing $dest aside to $aside"
        mv "$dest" "$aside" || die "could not move $dest aside; aborting before any data is lost"
      fi
      mkdir -p "$dest"
    else
      dest="${SCRATCH_DIR}/${name}"
      target_desc="scratch $dest"
      mkdir -p "$dest"
    fi

    tar -xzf "${COMPONENT_DIR}/${file}" -C "$dest" \
      || die "failed to extract '$name' into $dest"
    info "restored $name -> $target_desc"
  done
  ok "file components restored"
}

step_restore_db() {
  head1 "6. Restore database"

  if [ "$SKIP_DB" = "true" ]; then
    skipd "--skip-db given"
    return 0
  fi

  local dumpfile
  dumpfile="$(jq -r '.components[] | select(.name=="postgres" and .status=="present") | .file' "$MANIFEST_PATH")"
  if [ -z "$dumpfile" ] || [ "$dumpfile" = "null" ]; then
    warn "this backup contains no Postgres dump; skipping database restore"
    return 0
  fi
  [ -f "${COMPONENT_DIR}/${dumpfile}" ] || dumpfile="./${dumpfile}"

  if [ "$CONFIRM_PRODUCTION" = "true" ]; then
    # ------------------------------------------------------------------
    # Pre-restore safety dump. If we cannot take one, we do not proceed.
    # "Overwrite production with no way back" must not be reachable.
    # ------------------------------------------------------------------
    local safety="${SCRATCH_DIR}/pre-restore-safety.dump"
    info "taking a pre-restore safety dump of production -> $safety"
    pg_dump --dbname="$DATABASE_URL" --format=custom --no-owner --no-privileges \
            --file="$safety" \
      || die "pre-restore safety dump FAILED. Aborting: production will not be overwritten without a way back."
    [ -s "$safety" ] || die "pre-restore safety dump is empty. Aborting."
    ok "safety dump taken ($(sha256_of "$safety"))"

    warn "restoring into PRODUCTION database now (--clean --if-exists)"
    pg_restore --dbname="$DATABASE_URL" --clean --if-exists --no-owner --no-privileges \
               --exit-on-error "${COMPONENT_DIR}/${dumpfile}" \
      || die "pg_restore into production FAILED. Roll back with: pg_restore --dbname=\"\$DATABASE_URL\" --clean --if-exists $safety"
    ok "production database restored"
    printf '\n  ROLLBACK COMMAND, keep this:\n    pg_restore --dbname="$DATABASE_URL" --clean --if-exists %s\n\n' "$safety"
    return 0
  fi

  # --- isolated path -------------------------------------------------------
  info "creating scratch database '$SCRATCH_DB'"
  psql --dbname="$ADMIN_DB_URL" --quiet \
       --command="CREATE DATABASE \"$SCRATCH_DB\";" >/dev/null \
    || die "could not create scratch database '$SCRATCH_DB' (does the role have CREATEDB?)"
  SCRATCH_DB_CREATED="true"

  local scratch_url="${DATABASE_URL%/*}/${SCRATCH_DB}"
  # pgvector objects in the dump need the extension present first.
  psql --dbname="$scratch_url" --quiet \
       --command="CREATE EXTENSION IF NOT EXISTS vector;" >/dev/null 2>&1 \
    || warn "could not create the 'vector' extension in the scratch database; pgvector objects may fail to restore"

  # NOT --exit-on-error here: an isolated verification restore should surface
  # every problem at once rather than stopping at the first one.
  pg_restore --dbname="$scratch_url" --no-owner --no-privileges \
             "${COMPONENT_DIR}/${dumpfile}" \
    || warn "pg_restore reported errors restoring into the scratch database; inspect the output above"
  ok "database restored into scratch '$SCRATCH_DB'"
  RESTORED_SCRATCH_URL="$scratch_url"
}

# =============================================================================
main() {
  log "starting (stamp=$STAMP)"
  preflight
  step_acquire
  step_verify_manifest
  step_decrypt
  step_unpack
  step_restore_files
  step_restore_db

  head1 "RESULT"
  if [ "$CONFIRM_PRODUCTION" = "true" ]; then
    printf '  target        : PRODUCTION (overwritten)\n'
    printf '  safety dump   : %s/pre-restore-safety.dump\n' "$SCRATCH_DIR"
    printf '  moved aside   : /opt/mk/{data,config}/*.pre-restore-%s\n' "$STAMP"
  else
    printf '  target        : ISOLATED. Production untouched.\n'
    printf '  scratch files : %s\n' "$SCRATCH_DIR"
    printf '  scratch db    : %s%s\n' "$SCRATCH_DB" \
      "$([ "$KEEP_SCRATCH_DB" = "true" ] && echo ' (kept)' || echo ' (dropped on exit)')"
  fi
  printf '  warnings      : %d\n\n' "$WARNINGS"
  if [ "$WARNINGS" -gt 0 ]; then
    return 1
  fi
  return 0
}

main
