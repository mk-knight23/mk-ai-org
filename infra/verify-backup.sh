#!/usr/bin/env bash
# =============================================================================
# verify-backup.sh — proves a backup can actually be restored.
# Owner: Team B (B6 Backup Infrastructure).
# =============================================================================
# A backup that has never been restored is a hypothesis. This script converts it
# into a fact, or fails loudly. It runs weekly from cron inside the backup
# container (see infra/docker/backup.Dockerfile).
#
# WHAT IT DOES
#   1. Re-DOWNLOADS the newest artifact from the bucket (not the local copy — a
#      local copy proves nothing about what is actually stored off-host)
#   2. Verifies the manifest against its sidecar digest
#   3. Verifies the stored artifact's sha256 against the manifest
#   4. DECRYPTS it and verifies the plaintext sha256 against the manifest
#   5. Verifies every component's sha256
#   6. Restores into an ISOLATED scratch database (never production)
#   7. Asserts the restored row counts match what the manifest recorded at backup
#      time, table by table. This is the assertion that catches a dump which
#      "restores fine" but is missing data.
#   8. Emits restore.tested, drops the scratch database, exits non-zero on any
#      failure so the cron mail / container log is the alarm.
#
# STATUS
#   Steps 2, 3, 5 and the report have been EXECUTED locally against a real
#   artifact produced by `backup.sh --dry-run` (verbatim output in
#   coordination/status/team-b.md). Steps 1, 4, 6 and 7 have NOT been executed:
#   there is no bucket, no `age`/`gpg`, and no Postgres in the authoring
#   environment. Those steps are labelled SKIPPED at run time and the overall
#   verdict downgrades to PARTIAL — it never reports PASS for work it did not do.
#
# USAGE
#   verify-backup.sh --identity-file /root/.age/backup-identity.txt       # real
#   verify-backup.sh --archive /path/mk-...tar --skip-db-restore          # local
# =============================================================================

set -euo pipefail

readonly SCRIPT_NAME="verify-backup.sh"
# n_live_tup from pg_stat_user_tables is an ESTIMATE maintained by autovacuum, so
# an exact match against COUNT(*) is not a correct assertion. 10% is tight enough
# to catch a truncated table and loose enough not to cry wolf.
readonly ROWCOUNT_TOLERANCE_PCT="10"

TIER="daily"
ARCHIVE_IN=""
IDENTITY_FILE=""
WORK_ROOT="/opt/mk/restore/verify"
SKIP_DB_RESTORE="false"
KEEP="false"
DECRYPT_TOOL=""

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
CHECKS_PASS=0
CHECKS_FAIL=0
CHECKS_SKIP=0

log()   { printf '[ %s ] %s\n' "$SCRIPT_NAME" "$*"; }
head1() { printf '\n=== %s ===\n' "$*"; }
pass()  { printf '  \033[32mPASS\033[0m     %s\n' "$*"; CHECKS_PASS=$((CHECKS_PASS + 1)); }
fail()  { printf '  \033[31mFAIL\033[0m     %s\n' "$*" >&2; CHECKS_FAIL=$((CHECKS_FAIL + 1)); }
skipd() { printf '  \033[90mSKIP\033[0m     %s\n' "$*"; CHECKS_SKIP=$((CHECKS_SKIP + 1)); }
info()  { printf '  \033[36m..\033[0m       %s\n' "$*"; }
die()   { printf '\n  \033[31mFATAL\033[0m    %s\n\n' "$*" >&2; exit 2; }

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | awk '{print $1}'
  else die "no sha256 tool available"; fi
}

usage() {
  cat <<'USAGE'
Usage: verify-backup.sh [options]

Options:
  --tier TIER            daily | weekly | monthly. Default: daily
  --archive PATH         Verify this local artifact instead of downloading.
                         The download step is then reported as SKIPPED, because
                         a local file proves nothing about the bucket.
  --identity-file PATH   age identity for decryption. Required for an encrypted
                         artifact.
  --decrypt-tool TOOL    Force 'age' or 'gpg'. Default: read from the manifest.
  --work-root DIR        Scratch root. Default /opt/mk/restore/verify
  --skip-db-restore      Integrity checks only. Verdict downgrades to PARTIAL.
  --keep                 Do not delete the scratch working directory.
  -h, --help

Exit codes:
  0  PASS     every check that ran, passed, and none were skipped
  1  PARTIAL  no failures, but some checks were skipped
  2  FAIL     at least one check failed, or a fatal precondition was unmet
USAGE
}

while [ $# -gt 0 ]; do
  case "$1" in
    --tier)             TIER="${2:-}"; shift 2 ;;
    --archive)          ARCHIVE_IN="${2:-}"; shift 2 ;;
    --identity-file)    IDENTITY_FILE="${2:-}"; shift 2 ;;
    --decrypt-tool)     DECRYPT_TOOL="${2:-}"; shift 2 ;;
    --work-root)        WORK_ROOT="${2:-}"; shift 2 ;;
    --skip-db-restore)  SKIP_DB_RESTORE="true"; shift ;;
    --keep)             KEEP="true"; shift ;;
    -h|--help)          usage; exit 0 ;;
    *)                  usage >&2; die "unknown argument: $1" ;;
  esac
done

case "$TIER" in
  daily|weekly|monthly) ;;
  *) die "--tier must be daily, weekly or monthly; got '$TIER'" ;;
esac

WORK_DIR="${WORK_ROOT}/${STAMP}"
SCRATCH_DB="mk_verify_${STAMP}"
SCRATCH_DB_CREATED="false"
ADMIN_DB_URL=""

cleanup() {
  local rc=$?
  if [ "$SCRATCH_DB_CREATED" = "true" ]; then
    info "dropping scratch database $SCRATCH_DB"
    psql --dbname="$ADMIN_DB_URL" --quiet \
         --command="DROP DATABASE IF EXISTS \"$SCRATCH_DB\";" >/dev/null 2>&1 \
      || printf '  \033[33mWARN\033[0m     could not drop %s — it holds a full copy of production, drop it by hand\n' "$SCRATCH_DB" >&2
  fi
  if [ "$KEEP" != "true" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
  exit $rc
}
trap cleanup EXIT

# =============================================================================
step_prepare() {
  head1 "0. Prepare"
  local t
  for t in tar awk sed jq; do
    command -v "$t" >/dev/null 2>&1 || die "required tool '$t' not found"
  done
  # NOTE: this script runs without `set -e` on purpose, so that one failing check
  # does not abort the whole audit. That makes an unchecked mkdir genuinely
  # dangerous here — it would continue and report a misleading pile of SKIPs
  # instead of the real problem. Hence the explicit test and the hard exit.
  if ! mkdir -p "$WORK_DIR" 2>/dev/null; then
    die "cannot create the work directory '$WORK_DIR'. Either run as a user who can write to '$WORK_ROOT', or pass --work-root DIR pointing somewhere writable."
  fi
  chmod 0700 "$WORK_DIR" \
    || die "created '$WORK_DIR' but could not chmod it to 0700. It will hold a decrypted copy of production; refusing to continue."
  info "work dir: $WORK_DIR (0700 — will contain production data)"
}

step_download() {
  head1 "1. Re-download from the backup destination"

  if [ -n "$ARCHIVE_IN" ]; then
    [ -f "$ARCHIVE_IN" ] || die "--archive '$ARCHIVE_IN' not found"
    ARTIFACT="$ARCHIVE_IN"
    local b="${ARTIFACT%.enc}"; b="${b%.tar}"
    MANIFEST="${b}.manifest.json"
    [ -f "$MANIFEST" ] || die "manifest '$MANIFEST' not found beside the artifact"
    skipd "download from the bucket (--archive given; a local file does not prove the remote copy is intact)"
    return 0
  fi

  local v
  for v in BACKUP_S3_ENDPOINT BACKUP_S3_BUCKET BACKUP_S3_ACCESS_KEY_ID BACKUP_S3_SECRET_ACCESS_KEY; do
    eval "val=\${$v:-}"
    # shellcheck disable=SC2154
    [ -n "$val" ] || die "$v is required to re-download. Pass --archive to verify a local file instead."
  done
  command -v aws >/dev/null 2>&1 || die "aws CLI not found"

  local prefix="s3://${BACKUP_S3_BUCKET}/mk-ai-org/${TIER}"
  local newest
  newest="$(AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
            AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
            aws --endpoint-url "$BACKUP_S3_ENDPOINT" s3 ls "${prefix}/" 2>/dev/null \
            | awk '{print $4}' | grep -E "^mk-[0-9]{8}T[0-9]{6}Z-${TIER}\.tar(\.enc)?$" \
            | sort | tail -1 || true)"
  [ -n "$newest" ] || { fail "no $TIER artifact found at ${prefix}/ — there is nothing to restore"; return 0; }

  local base="${newest%.tar.enc}"; base="${base%.tar}"
  info "newest $TIER artifact: $newest"

  local f
  for f in "$newest" "${base}.manifest.json" "${base}.manifest.json.sha256"; do
    AWS_ACCESS_KEY_ID="$BACKUP_S3_ACCESS_KEY_ID" \
    AWS_SECRET_ACCESS_KEY="$BACKUP_S3_SECRET_ACCESS_KEY" \
    aws --endpoint-url "$BACKUP_S3_ENDPOINT" \
        s3 cp "${prefix}/${f}" "${WORK_DIR}/${f}" --only-show-errors 2>/dev/null \
      || { [ "$f" = "${base}.manifest.json.sha256" ] && skipd "sidecar digest not in the bucket" && continue
           fail "could not download ${f}"; return 0; }
  done

  ARTIFACT="${WORK_DIR}/${newest}"
  MANIFEST="${WORK_DIR}/${base}.manifest.json"
  pass "re-downloaded $newest and its manifest from the bucket"

  # Freshness: a nightly backup that is three days old is a failure even if every
  # checksum is perfect.
  local created age_h now_s then_s
  created="$(jq -r '.created_at_utc' "$MANIFEST")"
  now_s="$(date -u +%s)"
  then_s="$(date -u -d "$created" +%s 2>/dev/null || date -u -j -f '%Y-%m-%dT%H:%M:%SZ' "$created" +%s 2>/dev/null || echo "")"
  if [ -n "$then_s" ]; then
    age_h=$(( (now_s - then_s) / 3600 ))
    if [ "$TIER" = "daily" ] && [ "$age_h" -gt 36 ]; then
      fail "newest daily artifact is ${age_h}h old (>36h). The scheduled backup is not running."
    else
      pass "newest $TIER artifact is ${age_h}h old"
    fi
  else
    skipd "could not parse created_at_utc '$created' for a freshness check"
  fi
}

step_verify_integrity() {
  head1 "2-3. Manifest and artifact integrity"

  jq -e . "$MANIFEST" >/dev/null || die "manifest is not valid JSON"
  pass "manifest is valid JSON"

  if [ -f "${MANIFEST}.sha256" ]; then
    local want got
    want="$(awk '{print $1}' "${MANIFEST}.sha256")"
    got="$(sha256_of "$MANIFEST")"
    if [ "$want" = "$got" ]; then
      pass "manifest sha256 matches its sidecar"
    else
      fail "manifest sha256 MISMATCH (want $want, got $got)"
    fi
  else
    skipd "no manifest sidecar digest to check"
  fi

  M_ENCRYPTED="$(jq -r '.encrypted' "$MANIFEST")"
  M_TOOL="$(jq -r '.encrypt_tool' "$MANIFEST")"
  M_ARTIFACT_SHA="$(jq -r '.stored_artifact.sha256' "$MANIFEST")"
  M_ARTIFACT_BYTES="$(jq -r '.stored_artifact.bytes' "$MANIFEST")"
  M_PLAIN_SHA="$(jq -r '.plaintext_archive.sha256' "$MANIFEST")"
  M_DRY_RUN="$(jq -r '.dry_run' "$MANIFEST")"

  local got_sha got_bytes
  got_sha="$(sha256_of "$ARTIFACT")"
  if stat -c %s "$ARTIFACT" >/dev/null 2>&1; then got_bytes="$(stat -c %s "$ARTIFACT")"; else got_bytes="$(stat -f %z "$ARTIFACT")"; fi

  if [ "$got_bytes" = "$M_ARTIFACT_BYTES" ]; then
    pass "artifact size matches the manifest (${got_bytes} bytes)"
  else
    fail "artifact size MISMATCH (manifest ${M_ARTIFACT_BYTES}, actual ${got_bytes})"
  fi
  if [ "$got_sha" = "$M_ARTIFACT_SHA" ]; then
    pass "artifact sha256 matches the manifest"
  else
    fail "artifact sha256 MISMATCH (manifest $M_ARTIFACT_SHA, actual $got_sha)"
  fi

  # A production backup MUST be encrypted at rest. Say so out loud.
  if [ "$M_ENCRYPTED" = "true" ]; then
    pass "artifact is encrypted at rest (tool: $M_TOOL)"
  else
    if [ "$M_DRY_RUN" = "true" ]; then
      skipd "artifact is UNENCRYPTED because it came from a --dry-run backup; this is not a real recovery point"
    else
      fail "artifact is NOT encrypted but was not a dry run. Backups must never leave the host in plaintext."
    fi
  fi
}

step_decrypt() {
  head1 "4. Decrypt and authenticate the plaintext"

  if [ "$M_ENCRYPTED" != "true" ]; then
    PLAIN="$ARTIFACT"
    skipd "decryption (artifact is not encrypted)"
    return 0
  fi

  local tool="${DECRYPT_TOOL:-$M_TOOL}"
  PLAIN="${WORK_DIR}/decrypted.tar"
  case "$tool" in
    age)
      if [ -z "$IDENTITY_FILE" ] || [ ! -f "$IDENTITY_FILE" ]; then
        fail "no usable --identity-file, so the artifact cannot be decrypted. An undecryptable backup is a failed backup."
        return 0
      fi
      command -v age >/dev/null 2>&1 || { fail "'age' is not installed; cannot decrypt"; return 0; }
      age -d -i "$IDENTITY_FILE" -o "$PLAIN" "$ARTIFACT" \
        || { fail "age decryption failed — wrong identity, or the artifact is corrupt"; return 0; }
      ;;
    gpg)
      command -v gpg >/dev/null 2>&1 || { fail "'gpg' is not installed; cannot decrypt"; return 0; }
      gpg --batch --yes --output "$PLAIN" --decrypt "$ARTIFACT" \
        || { fail "gpg decryption failed"; return 0; }
      ;;
    *) fail "manifest names an unknown encrypt_tool '$tool'"; return 0 ;;
  esac

  pass "decrypted with $tool"
  local got
  got="$(sha256_of "$PLAIN")"
  if [ "$got" = "$M_PLAIN_SHA" ]; then
    pass "decrypted plaintext sha256 matches the manifest"
  else
    fail "decrypted plaintext sha256 MISMATCH (manifest $M_PLAIN_SHA, actual $got)"
  fi
}

step_verify_components() {
  head1 "5. Per-component checksums"

  if [ ! -f "${PLAIN:-}" ]; then
    skipd "component verification (no plaintext archive available)"
    return 0
  fi

  COMPONENT_DIR="${WORK_DIR}/components"
  mkdir -p "$COMPONENT_DIR"
  tar -xf "$PLAIN" -C "$COMPONENT_DIR" || { fail "could not unpack the archive"; return 0; }

  local name file want got resolved
  while IFS=$'\t' read -r name file want; do
    [ -n "$name" ] || continue
    resolved="${COMPONENT_DIR}/${file}"
    [ -f "$resolved" ] || resolved="${COMPONENT_DIR}/./${file}"
    if [ ! -f "$resolved" ]; then
      fail "component '$name' is in the manifest but missing from the archive"
      continue
    fi
    got="$(sha256_of "$resolved")"
    if [ "$got" = "$want" ]; then
      pass "component '$name' sha256 matches"
    else
      fail "component '$name' sha256 MISMATCH (want $want, got $got)"
    fi
  done <<EOF
$(jq -r '.components[] | select(.status=="present") | [.name, .file, .sha256] | @tsv' "$MANIFEST")
EOF

  # Every component the manifest says should exist must exist. Silent omission is
  # the failure mode this catches.
  local absent
  absent="$(jq -r '.components[] | select(.status=="absent" or .status=="failed") | .name' "$MANIFEST")"
  if [ -n "$absent" ]; then
    local a
    for a in $absent; do
      fail "component '$a' was recorded as absent/failed AT BACKUP TIME — it is not in this recovery point at all"
    done
  fi
}

step_restore_and_assert() {
  head1 "6-7. Isolated restore and row-count assertions"

  if [ "$SKIP_DB_RESTORE" = "true" ]; then
    skipd "isolated database restore (--skip-db-restore)"
    skipd "row-count assertions (require a restored database)"
    return 0
  fi

  local dumpfile
  dumpfile="$(jq -r '.components[] | select(.name=="postgres" and .status=="present") | .file' "$MANIFEST")"
  if [ -z "$dumpfile" ] || [ "$dumpfile" = "null" ]; then
    if [ "$M_DRY_RUN" = "true" ]; then
      skipd "no Postgres dump in this artifact (dry-run backup)"
    else
      fail "no Postgres dump in this artifact. The authoritative state is not backed up."
    fi
    skipd "row-count assertions (no database in the artifact)"
    return 0
  fi

  if ! command -v pg_restore >/dev/null 2>&1 || ! command -v psql >/dev/null 2>&1; then
    skipd "isolated restore (pg_restore/psql not available here)"
    skipd "row-count assertions"
    return 0
  fi
  if [ -z "${DATABASE_URL:-}" ]; then
    skipd "isolated restore (DATABASE_URL not set, so no server to create a scratch database on)"
    skipd "row-count assertions"
    return 0
  fi

  local resolved="${COMPONENT_DIR}/${dumpfile}"
  [ -f "$resolved" ] || resolved="${COMPONENT_DIR}/./${dumpfile}"

  ADMIN_DB_URL="${DATABASE_URL%/*}/postgres"
  info "creating scratch database '$SCRATCH_DB' (production is never touched)"
  psql --dbname="$ADMIN_DB_URL" --quiet --command="CREATE DATABASE \"$SCRATCH_DB\";" >/dev/null \
    || { fail "could not create scratch database '$SCRATCH_DB'"; return 0; }
  SCRATCH_DB_CREATED="true"

  local scratch_url="${DATABASE_URL%/*}/${SCRATCH_DB}"
  psql --dbname="$scratch_url" --quiet --command="CREATE EXTENSION IF NOT EXISTS vector;" >/dev/null 2>&1 \
    || info "note: 'vector' extension not pre-created in the scratch database"

  if pg_restore --dbname="$scratch_url" --no-owner --no-privileges "$resolved"; then
    pass "pg_restore into the scratch database completed"
  else
    fail "pg_restore into the scratch database reported errors"
  fi

  # -------------------------------------------------------------------------
  # THE REAL ASSERTION. Restoring without error is necessary but not
  # sufficient: a dump can restore cleanly and still be missing rows. Compare
  # each table's actual COUNT(*) in the restored database against the estimate
  # the manifest captured from the live database at backup time.
  # -------------------------------------------------------------------------
  local table expected actual diff limit tables_checked=0
  while IFS=$'\t' read -r table expected; do
    [ -n "$table" ] || continue
    actual="$(psql --dbname="$scratch_url" --no-align --tuples-only \
                   --command="SELECT count(*) FROM ${table};" 2>/dev/null || echo "")"
    if [ -z "$actual" ]; then
      fail "table '$table' is in the manifest but does not exist (or is unreadable) in the restored database"
      continue
    fi
    tables_checked=$((tables_checked + 1))
    if [ "$expected" -eq 0 ]; then
      # Source was empty; anything non-negative is consistent.
      pass "table '$table': source estimate 0, restored $actual"
      continue
    fi
    diff=$(( actual > expected ? actual - expected : expected - actual ))
    limit=$(( expected * ROWCOUNT_TOLERANCE_PCT / 100 ))
    [ "$limit" -lt 1 ] && limit=1
    if [ "$diff" -le "$limit" ]; then
      pass "table '$table': restored $actual vs source estimate $expected (within ${ROWCOUNT_TOLERANCE_PCT}%)"
    else
      fail "table '$table': restored $actual but source estimate was $expected (drift $diff > tolerance $limit). DATA MAY BE MISSING."
    fi
  done <<EOF
$(jq -r '.db_row_counts | to_entries[] | [.key, (.value|tostring)] | @tsv' "$MANIFEST")
EOF

  if [ "$tables_checked" -eq 0 ]; then
    if [ "$M_DRY_RUN" = "true" ]; then
      skipd "row-count assertions (dry-run artifact has no recorded counts)"
    else
      fail "the manifest recorded ZERO table row counts, so the restore could not be asserted against anything"
    fi
  else
    pass "asserted row counts for $tables_checked table(s)"
  fi
}

step_emit_event() {
  head1 "8. Emit restore.tested"
  local outbox="/srv/source/events"
  [ -d "$outbox" ] || outbox="/opt/mk/data/events"

  local verdict="pass"
  [ "$CHECKS_FAIL" -gt 0 ] && verdict="fail"
  [ "$CHECKS_FAIL" -eq 0 ] && [ "$CHECKS_SKIP" -gt 0 ] && verdict="partial"

  if [ -d "$outbox" ] && [ -w "$outbox" ]; then
    printf '%s\n' "{\"type\":\"restore.tested\",\"idempotency_key\":\"restore-test:${STAMP}\",\"task_id\":null,\"actor\":\"infra/verify-backup.sh\",\"occurred_at\":\"$(date -u +%Y-%m-%dT%H:%M:%SZ)\",\"payload\":{\"verdict\":\"$verdict\",\"tier\":\"$TIER\",\"checks_pass\":$CHECKS_PASS,\"checks_fail\":$CHECKS_FAIL,\"checks_skip\":$CHECKS_SKIP}}" \
      >> "${outbox}/restore-test.jsonl" \
      && pass "emitted restore.tested (verdict=$verdict)" \
      || fail "could not append restore.tested to the event outbox"
  else
    skipd "event outbox not writable at '$outbox'; no restore.tested emitted"
  fi
}

# =============================================================================
main() {
  log "starting (stamp=$STAMP, tier=$TIER)"
  step_prepare
  step_download
  # A failed download means there is nothing to verify; stop rather than emit a
  # long list of misleading SKIPs.
  if [ -z "${ARTIFACT:-}" ]; then
    head1 "VERDICT"
    printf '  \033[31mFAIL\033[0m — no artifact could be obtained. pass=%d fail=%d skip=%d\n\n' \
      "$CHECKS_PASS" "$CHECKS_FAIL" "$CHECKS_SKIP"
    return 2
  fi
  step_verify_integrity
  step_decrypt
  step_verify_components
  step_restore_and_assert
  step_emit_event

  head1 "VERDICT"
  printf '  passed : %d\n' "$CHECKS_PASS"
  printf '  failed : %d\n' "$CHECKS_FAIL"
  printf '  skipped: %d\n\n' "$CHECKS_SKIP"

  if [ "$CHECKS_FAIL" -gt 0 ]; then
    printf '  \033[31mFAIL\033[0m — this recovery point is NOT trustworthy. Do not rely on it.\n\n'
    return 2
  fi
  if [ "$CHECKS_SKIP" -gt 0 ]; then
    printf '  \033[33mPARTIAL\033[0m — no failures, but %d check(s) did not run. This is NOT a\n' "$CHECKS_SKIP"
    printf '  verified recovery point until the skipped checks pass too.\n\n'
    return 1
  fi
  printf '  \033[32mPASS\033[0m — downloaded, decrypted, checksummed, restored and row-count\n'
  printf '  asserted. This recovery point is verified.\n\n'
  return 0
}

main
