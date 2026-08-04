# Team B — Status

**Team:** B (B1 Server Hardening, B2 Container Platform, B3 Coolify, B4 Private
Networking, B5 DNS/Edge, B6 Backup Infrastructure)
**Owned directory:** `infra/` (plus this file)
**Date:** 2026-08-04
**Status:** `partial`

---

## 1. Assignment

Produce the Phase 1 deployment artifacts for the MK AI Organization: production
container topology, Ubuntu host hardening, Tailscale admin plane, Coolify runbook,
DNS/edge plan, encrypted backup/restore/verify tooling, an ordered deploy runbook
with real costs, and a read-only host readiness checker.

Constraint that shaped everything: **there is no VPS in this environment**, and
`docker`, `docker compose`, `tailscale`, `age`, `gpg`, `aws`, `psql` and `pg_dump`
are all absent from the control machine. No provider account, DNS zone credential,
or backup destination exists. So the deliverable is artifacts that are *correct,
reviewable, pinned, and validated as far as they can be locally* — plus an honest
account of what remains unexecuted.

---

## 2. Artifacts produced

| Path | Sub-team | What it is |
|---|---|---|
| `infra/docker-compose.yml` | B2 | 6-service production topology. Every image digest-pinned. Two networks per the frozen `NETWORKS` contract. |
| `infra/docker/task-service.Dockerfile` | B2 | First-party image; base `node:24.19.0-alpine3.24` digest-pinned. |
| `infra/docker/backup.Dockerfile` | B6 | Built **from the same pinned Postgres image** so `pg_dump`/`pg_restore` major versions cannot skew. Asserts every required binary at build time. |
| `infra/harden-server.sh` | B1 | Idempotent Ubuntu hardening. Pre-flight refuses to run without proof of key-based SSH. |
| `infra/tailscale-setup.sh` | B4 | Tailnet join + `tailscale serve` for loopback admin surfaces + UFW coordination. |
| `infra/dns-edge.md` | B5 | DNS records and Cloudflare settings as an **unapplied proposal** requiring approval. |
| `infra/coolify.md` | B3 | Install/harden/operate. Includes the Docker-bypasses-UFW mitigation. |
| `infra/backup.sh` | B6 | collect → sha256 → tar → encrypt → manifest → S3 → prune → event. |
| `infra/restore.sh` | B6 | Restores to an **isolated scratch** target by default. Production requires two agreeing confirmations plus a successful safety dump. |
| `infra/verify-backup.sh` | B6 | Re-downloads, decrypts, checksums, restores to scratch, asserts per-table row counts against the manifest. |
| `infra/DEPLOY.md` | B1–B6 | Ordered runbook: what to buy, credential scopes, per-step verify + rollback, irreversible steps flagged, real cost analysis. |
| `infra/preflight-check.sh` | B1 | Read-only PASS/WARN/FAIL/SKIP host audit. Makes zero changes. |

Nothing outside `infra/` and this file was created or modified. Root
`package.json`, `.env.example`, `.gitignore` and `packages/**` were **read only**.

---

## 3. Key design decisions

1. **Exactly one service on `mk-edge`** (`task-service`). It is the single public
   ingress for both the Telegram webhook and n8n production webhooks; n8n is
   reached inward over `mk-internal`. One choke point for secret-header validation
   and rate limiting.
2. **`env_file: .env` only on `litellm`.** LiteLLM is the one process that
   legitimately needs the provider API keys. `env_file` injects the whole file, so
   using it everywhere would hand `DEEPSEEK_API_KEY` to `task-service` and defeat
   the scoped `LITELLM_VKEY_*` design. Other services use explicit `${NAME}`
   interpolation. Documented in the compose header.
3. **`${VAR:?message}` everywhere**, so a missing name is a loud parse-time failure
   rather than a silent empty string.
4. **Admin surfaces bind `127.0.0.1`, reached over the tailnet via
   `tailscale serve`.** No invented env var for a bind address, and a UFW mistake
   cannot expose them. `openclaw` gets no host binding at all.
5. **Named volumes bound to known `/opt/mk` paths** (`driver_opts` bind). Still
   named volumes per the requirement, but `backup.sh` can read them without root
   and without a helper container.
6. **`mk-edge` declared `external: true`** so a missing network fails loudly
   instead of silently creating an isolated network Traefik cannot see.
7. **Backup tier is decided at creation time and baked into the filename**
   (`mk-<UTCSTAMP>-<tier>.tar.enc`). Filenames sort chronologically, so pruning is
   a lexical sort with no date parsing and no locale surprises.
8. **Per-table row counts recorded in the manifest at backup time.** This is what
   turns `verify-backup.sh` from "the restore did not error" into "the restored
   data matches the source".

---

## 4. Validations actually run — VERBATIM OUTPUT

### 4.1 `bash -n` on every script

```
$ for f in infra/harden-server.sh infra/tailscale-setup.sh infra/backup.sh \
           infra/restore.sh infra/verify-backup.sh infra/preflight-check.sh; do
    out=$(bash -n "$f" 2>&1); rc=$?
    printf '%-32s exit=%d %s\n' "$(basename "$f")" "$rc" "${out:-(no output)}"
  done

harden-server.sh                 exit=0 (no output)
tailscale-setup.sh               exit=0 (no output)
backup.sh                        exit=0 (no output)
restore.sh                       exit=0 (no output)
verify-backup.sh                 exit=0 (no output)
preflight-check.sh               exit=0 (no output)
```

Caveat worth stating: the local shell is `GNU bash 3.2.57(1)-release
(arm64-apple-darwin25)` (macOS system bash), while the target is Ubuntu with bash
5.x. Scripts were deliberately written without bash-4-only syntax (no `${var,,}`,
no associative arrays) so that a 3.2 parse is a meaningful check. `shellcheck` is
not installed on this machine, so **no shellcheck lint was performed.**

### 4.2 `docker-compose.yml` — YAML parse + hardening invariants

`docker` is not installed, so `docker compose config` could **not** be run. As the
closest available substitute the file was parsed with Ruby's Psych YAML library
(aliases resolved) and asserted against the invariants the requirement specifies.

```
$ ruby -ryaml -e '...'   # full assertion script in the session transcript

YAML PARSE: OK (psych 3.1.0, aliases resolved)
top-level keys : networks, services, volumes, x-hardening, x-logging
services       : postgres, litellm, n8n, openclaw, task-service, backup
networks       : mk-edge, mk-internal
volumes        : mk_pg_data, mk_n8n_data, mk_openclaw_config, mk_hermes_workspace, mk_litellm_config, mk_gateway_config, mk_events, mk_backup_staging

-- per-service assertions --
postgres      mem=768m   cpus=0.75  hc=true  log=true  restart=unless-stopped nets=mk-internal            digest_pinned=true  ports=127.0.0.1:5432:5432
litellm       mem=640m   cpus=0.6   hc=true  log=true  restart=unless-stopped nets=mk-internal            digest_pinned=true  ports=127.0.0.1:4000:4000
n8n           mem=896m   cpus=0.75  hc=true  log=true  restart=unless-stopped nets=mk-internal            digest_pinned=true  ports=127.0.0.1:5678:5678
openclaw      mem=640m   cpus=0.6   hc=true  log=true  restart=unless-stopped nets=mk-internal            digest_pinned=true  ports=(none)
task-service  mem=448m   cpus=0.5   hc=true  log=true  restart=unless-stopped nets=mk-internal+mk-edge    digest_pinned=true  ports=(none)
backup        mem=320m   cpus=0.4   hc=true  log=true  restart=unless-stopped nets=mk-internal            digest_pinned=true  ports=(none)

total mem_limit allocated : 3712 MB
services on mk-edge       : task-service
images using :latest/none : NONE
mk-edge external          : true

ASSERTIONS: all passed (0 problems)
EXIT=0
```

Asserted: every image digest-pinned; no `:latest`; every service has a
healthcheck, a logging config and `restart: unless-stopped`; every published port
carries an explicit interface (two colons); only `task-service` is on `mk-edge`.

### 4.3 Prohibited-provider scan (P0)

Run by **importing the frozen `PROHIBITED_PROVIDER_PATTERNS` from
`packages/contracts/models.ts`** rather than reimplementing them.

```
$ node scan-infra.mjs
scanned 12 file(s) against 17 frozen patterns
RESULT: CLEAN — 0 prohibited provider matches
EXIT=0
```

### 4.4 Secret-literal scan

```
$ grep -rnoE '(TOKEN|SECRET|KEY|PASSWORD|PAT|CREDENTIAL)[A-Z_]*[:=][[:space:]]*["'"'"']?[A-Za-z0-9/+_.-]{12,}' infra/ \
    | grep -vE '\$\{|<REDACTED>|sha256:|placeholder|tskey-auth-\*|example'

infra/tailscale-setup.sh:36:KEYRING="/usr/share/keyrings/tailscale-archive-keyring.gpg
infra/docker/backup.Dockerfile:56:PATH=/usr/local/sbin
infra/docker-compose.yml:329:PATH: /home/node/.openclaw/openclaw.json
```

All three are false positives (a keyring file path, a `PATH` env var, a config
file path). **No secret value is written in any file.**

### 4.5 `backup.sh --dry-run` — real end-to-end run against fake data

Fixture: `/tmp/.../cap/src/{n8n,openclaw,hermes,litellm,gateway,events}` populated
with plausible files, plus deliberate noise (`n8n.sock`, `n8n.pid`,
`hermes/node_modules/junk/big.js`) that the tar exclusions must drop.

```
[ backup.sh ] starting

=== PRE-FLIGHT ===
  ..       mode: DRY RUN (no encrypt, no upload)
  ..       stamp: 20260804T172320Z   tier: daily   archive base: mk-20260804T172320Z-daily
  ok       core tooling present (tar, gzip, sha256)
  ok       staging ready: /private/tmp/.../cap/stg
  SKIPPED  env var validation relaxed for --dry-run
  SKIPPED  encryption tool requirement relaxed for --dry-run

=== 1. Collect ===
  SKIPPED  pg_dump (no database available in --dry-run)
  ..       collected n8n -> n8n.tar.gz (579 bytes)
  ..       collected openclaw -> openclaw.tar.gz (464 bytes)
  ..       collected hermes -> hermes.tar.gz (672 bytes)
  ..       collected litellm-config -> litellm-config.tar.gz (455 bytes)
  ..       collected gateway-config -> gateway-config.tar.gz (475 bytes)
  ..       collected events -> events.tar.gz (466 bytes)
  ok       6 component file(s) collected

=== 2. Archive and checksum ===
  ok       mk-20260804T172320Z-daily.tar  23040 bytes
  ok       sha256 029620ce3a50885293931ab09171f60af82b659b2b1f4fbcd557d28c2b02b75b

=== 3. Encrypt ===
  SKIPPED  encryption (no 'age'/'gpg' and no recipient in --dry-run)
  SKIPPED  the plaintext archive stays in the work dir and is DELETED on exit

=== 4. Manifest ===
  ok       mk-20260804T172320Z-daily.manifest.json  sha256 8dfad7b42436a7fdb1a6ac8453beaaf6ca8665fd750b23f8388a874093f1c133

=== 5. Upload ===
  SKIPPED  upload REFUSED in --dry-run (would have gone to s3://$BACKUP_S3_BUCKET/mk-ai-org/daily/)

=== 6. Retain locally ===
  ok       copied artifacts into /private/tmp/.../cap/stg/archive

=== 7. Retention prune (daily=7 weekly=4 monthly=6) ===
  ok       monthly: 0 present, keep 6 -> nothing to prune
  ok       weekly: 0 present, keep 4 -> nothing to prune
  ok       daily: 1 present, keep 7 -> nothing to prune
  SKIPPED  remote prune (no bucket in --dry-run)

=== 8. Finalise ===
  SKIPPED  state/last-success NOT touched in --dry-run (would falsely satisfy the compose healthcheck)
  ok       emitted backup.completed to the event outbox

=== RESULT ===
  archive base : mk-20260804T172320Z-daily
  tier         : daily
  stored as    : mk-20260804T172320Z-daily.tar (23040 bytes)
  sha256       : 029620ce3a50885293931ab09171f60af82b659b2b1f4fbcd557d28c2b02b75b
  encrypted    : false
  warnings     : 0

  DRY RUN: nothing was encrypted, nothing was uploaded, last-success untouched.
```

Post-run assertions, all verified separately:

```
$ jq -e . *.manifest.json >/dev/null && echo "jq: VALID JSON"
jq: VALID JSON

$ shasum -a 256 -c *.manifest.json.sha256
mk-20260804T170235Z-daily.manifest.json: OK

$ tar -tzf n8n.tar.gz | sort
./
./credentials.db
./workflow-1.json
PASS: no .sock/.pid in n8n component

$ tar -tzf hermes.tar.gz | sort
./
./memory.md
./skills/
./skills/approved/
./skills/approved/summarise.md
PASS: no node_modules in hermes component

$ jq -e . events/backup.jsonl >/dev/null && echo "jq: VALID JSON event"
jq: VALID JSON event
{"type":"backup.completed","idempotency_key":"backup:mk-20260804T170235Z-daily","task_id":null,"actor":"infra/backup.sh","occurred_at":"2026-08-04T17:02:35Z","payload":{"tier":"daily","bytes":23040,"sha256":"6efc84ec…","encrypted":false,"dry_run":true}}
```

`backup.completed` is a real `EventType` in `packages/contracts/events.ts`, and the
idempotency key is the archive base, so replaying the line is a contract-level
no-op.

### 4.6 Retention pruning — seeded backlog, real deletions

Seeded 13 daily / 6 weekly / 9 monthly archives with 28 manifests, then ran with
`--retain-daily 5 --retain-weekly 3 --retain-monthly 4`.

```
BEFORE: daily=13 weekly=6 monthly=9 manifests=28
=== 7. Retention prune (daily=5 weekly=3 monthly=4) ===
  ..       monthly: 9 present, keep 4 -> pruning 5 oldest
  ..         prune mk-20250901T020000Z-monthly.tar (+ manifest)
  ..         prune mk-20260101T020000Z-monthly.tar (+ manifest)
  ..         prune mk-20260201T020000Z-monthly.tar (+ manifest)
  ..         prune mk-20260301T020000Z-monthly.tar (+ manifest)
  ..         prune mk-20260401T020000Z-monthly.tar (+ manifest)
  ..       weekly: 6 present, keep 3 -> pruning 3 oldest
  ..         prune mk-20260507T020000Z-weekly.tar (+ manifest)
  ..         prune mk-20260514T020000Z-weekly.tar (+ manifest)
  ..         prune mk-20260521T020000Z-weekly.tar (+ manifest)
  ..       daily: 13 present, keep 5 -> pruning 8 oldest
  ..         prune mk-20260601T020000Z-daily.tar (+ manifest)
  ..         prune mk-20260602T020000Z-daily.tar (+ manifest)
  ..         prune mk-20260603T020000Z-daily.tar (+ manifest)
  ..         prune mk-20260604T020000Z-daily.tar (+ manifest)
  ..         prune mk-20260605T020000Z-daily.tar (+ manifest)
  ..         prune mk-20260606T020000Z-daily.tar (+ manifest)
  ..         prune mk-20260607T020000Z-daily.tar (+ manifest)
  ..         prune mk-20260608T020000Z-daily.tar (+ manifest)
  SKIPPED  remote prune (no bucket in --dry-run)

=== 8. Finalise ===
AFTER:  daily=5 weekly=3 monthly=4 manifests=12
```

Survivors were confirmed to be the **newest** in each tier, and manifests were
deleted alongside their archives (28 → 12, matching the 12 surviving archives).

### 4.7 `backup.sh` failure paths

```
$ bash infra/backup.sh --dry-run --source-root /tmp/empty ...
  FATAL    dry run collected ZERO components. Point --source-root at a directory containing n8n/ openclaw/ hermes/ litellm/ gateway/ events/.

$ bash infra/backup.sh --dry-run --retain-daily seven
  FATAL    retention counts must be non-negative integers; got 'seven'

$ bash infra/backup.sh --nope
  FATAL    unknown argument: --nope

$ env -u DATABASE_URL -u BACKUP_S3_BUCKET bash infra/backup.sh --source-root ...
  FATAL    DATABASE_URL is not set. Refusing to produce an unencrypted or unstored backup.
```

Confirms: an empty backup is never uploaded, a real run cannot proceed without
encryption and a destination, and bad input fails loudly.

### 4.8 `verify-backup.sh` — integrity path, real run

```
[ verify-backup.sh ] starting (stamp=20260804T172321Z, tier=daily)

=== 0. Prepare ===
  ..       work dir: /private/tmp/.../cap/verify_r/20260804T172321Z (0700 — will contain production data)

=== 1. Re-download from the backup destination ===
  SKIP     download from the bucket (--archive given; a local file does not prove the remote copy is intact)

=== 2-3. Manifest and artifact integrity ===
  PASS     manifest is valid JSON
  PASS     manifest sha256 matches its sidecar
  PASS     artifact size matches the manifest (23552 bytes)
  PASS     artifact sha256 matches the manifest
  SKIP     artifact is UNENCRYPTED because it came from a --dry-run backup; this is not a real recovery point

=== 4. Decrypt and authenticate the plaintext ===
  SKIP     decryption (artifact is not encrypted)

=== 5. Per-component checksums ===
  PASS     component 'n8n' sha256 matches
  PASS     component 'openclaw' sha256 matches
  PASS     component 'hermes' sha256 matches
  PASS     component 'litellm-config' sha256 matches
  PASS     component 'gateway-config' sha256 matches
  PASS     component 'events' sha256 matches

=== 6-7. Isolated restore and row-count assertions ===
  SKIP     isolated database restore (--skip-db-restore)
  SKIP     row-count assertions (require a restored database)

=== 8. Emit restore.tested ===
  SKIP     event outbox not writable at '/opt/mk/data/events'; no restore.tested emitted

=== VERDICT ===
  passed : 10
  failed : 0
  skipped: 6

  PARTIAL — no failures, but 6 check(s) did not run. This is NOT a
  verified recovery point until the skipped checks pass too.

EXIT=1
```

Note: 23552 bytes here vs 23040 in §4.5 because this verifies the artifact from
the *second* dry-run — the first run appended a `backup.completed` line to the
events outbox, which grew `events.tar.gz`. Internally consistent within each run.

**The script never reports PASS for work it did not do.** Exit 1 = PARTIAL.

### 4.9 Tamper detection — the test that proves the checksums mean something

A single byte was flipped inside the archive (`dd seek=9000 conv=notrunc`):

```
  PASS     manifest sha256 matches its sidecar
  PASS     artifact size matches the manifest (23552 bytes)
  FAIL     artifact sha256 MISMATCH (manifest eb8eab25a08806e9c86b510acd67659b129ac7f6b0f026b961a5162464ec2934, actual 1936695a0038df9eff36dde6fce961431b20788c04ff3747049207e647c94336)
  ...
  FAIL     component 'gateway-config' sha256 MISMATCH (want a504ab87440c2ea467a6df6d53a82aaa4bed11d992a5d45bf011b7aafa55b493, got 69bdbcc10ee2c85cc76d7f496bb110a0c5b921201138dea18032adfee0b773af)

=== VERDICT ===
  passed : 8
  failed : 2
  skipped: 6

  FAIL — this recovery point is NOT trustworthy. Do not rely on it.
EXIT=2
```

Both layers fire: the archive-level digest **and** the component-level digest.
A separate run flipping a byte that landed in tar padding was caught by the
archive digest alone, with all component digests still passing — confirming the
two layers cover different corruption.

Second tamper test — editing the manifest to change an expected value:

```
  FAIL     manifest sha256 MISMATCH (want 2291fab2…, got ba3bbbec…)
  FAIL     artifact size MISMATCH (manifest 23041, actual 23040)
  FAIL — this recovery point is NOT trustworthy. Do not rely on it.
```

The sidecar digest catches manifest tampering.

### 4.10 `preflight-check.sh` — executed on this machine (macOS)

Host-agnostic checks ran for real; Linux-specific ones report SKIP with a reason.
Full output truncated to the summary; the complete run is in the session
transcript.

```
preflight-check.sh — READ-ONLY host readiness audit
host: Unknown_c2:a7:10:ca:87:00   at: 2026-08-04T17:14:51Z
This script changes nothing.

-- Operating system ------------------------------------------
SKIP   os.distribution                     host is Darwin 25.6.0; the target must be Ubuntu
PASS   os.kernel                           Darwin 25.6.0 arm64
PASS   os.architecture                     arm64 — multi-arch images available

-- Resources -------------------------------------------------
PASS   resources.ram                       16384 MB (need >= 7000 MB)
PASS   resources.cpu                       10 cores (need >= 2)
PASS   resources.disk_root                 98 GB free on / (need >= 35 GB)
SKIP   resources.swap                      not Linux (uname=Darwin); this check only applies to the deployment target

-- Container platform ----------------------------------------
FAIL   docker.binary                       docker is NOT installed; the compose topology cannot run
SKIP   docker.compose_v2                   docker absent
SKIP   docker.daemon                       docker absent
SKIP   docker.ufw_bypass                   docker absent

-- Port bindings ---------------------------------------------
PASS   ports.listeners                     enumerated with 'lsof' (10 listening sockets)
PASS   ports.admin_5432                    free
PASS   ports.admin_4000                    free
PASS   ports.admin_5678                    free
PASS   ports.admin_8787                    free
PASS   ports.admin_8000                    free
PASS   ports.admin_8080                    free
WARN   ports.public_80                     nothing listening; the public webhook ingress will not answer
WARN   ports.public_443                    nothing listening; the public webhook ingress will not answer

-- Private network -------------------------------------------
FAIL   tailnet.binary                      tailscale is NOT installed; admin surfaces would be unreachable
...
-- Backup tooling --------------------------------------------
FAIL   backup.encryption_tool              neither 'age' nor 'gpg' found; backup.sh will refuse to run (by design)
FAIL   backup.pg_dump                      pg_dump not found on the host (the backup container carries its own)
FAIL   backup.s3_client                    aws CLI not found; nothing can be uploaded off-host
WARN   backup.last_success                 no successful backup recorded yet at /opt/mk/backups/state/last-success

-- SUMMARY ------------------------------------------------
  PASS  13
  WARN   4
  FAIL   6
  SKIP  23

  NOT READY — 6 check(s) failed. Fix them before deploying.

EXIT=2
```

The script correctly refuses to call this machine ready. It made no changes (it
runs no mutating command; every call is a read).

### 4.11 `restore.sh` — safety gate + a real isolated files-only restore

The production gate was exercised for real. Every refusal below is actual output.

```
$ bash infra/restore.sh --archive /nonexistent.tar --from-s3 --skip-db
  FATAL    --archive and --from-s3 are mutually exclusive

$ bash infra/restore.sh --from-s3 --skip-db
  FATAL    --from-s3 needs either --latest or --archive-base NAME

$ bash infra/restore.sh --archive /tmp/x.tar --tier hourly --skip-db
  FATAL    --tier must be daily, weekly or monthly; got 'hourly'

$ bash infra/restore.sh --nope
  FATAL    unknown argument: --nope

$ DATABASE_URL='postgres://u:p@h:5432/mk_prod' bash infra/restore.sh \
    --archive /tmp/x.tar --confirm-production --skip-db
  FATAL    --confirm-production also requires --expect-production-db NAME. Two independent confirmations, by design.

$ DATABASE_URL='postgres://u:p@h:5432/mk_prod' bash infra/restore.sh \
    --archive /tmp/x.tar --confirm-production --expect-production-db wrong_name --skip-db
  FATAL    refusing to overwrite: --expect-production-db 'wrong_name' does not match the database in DATABASE_URL ('mk_prod'). If you meant that database, name it exactly.

$ ... --confirm-production --expect-production-db mk_prod   # names agree -> gate opens
  WARN     PRODUCTION OVERWRITE ARMED. Target database: 'mk_prod'. Existing data WILL be replaced.
```

The gate cannot be opened by one flag, and cannot be opened by naming the wrong
database. `dbname_from_url` parses the name without ever printing the URL (which
contains the password).

Then a **real isolated restore** of the dry-run artifact, files only:

```
=== 2. Verify manifest integrity ===
  ok       manifest sha256 matches its sidecar
  ok       manifest schema 1, tier daily, created 2026-08-04T17:23:21Z
  WARN     this artifact was produced by a --dry-run backup. It has no database in it. Useful for exercising this script; NOT a real recovery point.
  ok       stored artifact sha256 matches the manifest

=== 3. Decrypt ===
  WARN     manifest says encrypted: false — nothing to decrypt. A real production backup must never be unencrypted.

=== 4. Unpack and verify every component ===
  ok       n8n verified (n8n.tar.gz)
  ok       openclaw verified (openclaw.tar.gz)
  ok       hermes verified (hermes.tar.gz)
  ok       litellm-config verified (litellm-config.tar.gz)
  ok       gateway-config verified (gateway-config.tar.gz)
  ok       events verified (events.tar.gz)
  ok       6 component(s) verified against the manifest

=== 5. Restore files ===
  ..       restored n8n -> scratch .../cap/rr2/20260804T172717Z/n8n
  ..       restored openclaw -> scratch .../cap/rr2/20260804T172717Z/openclaw
  ..       restored hermes -> scratch .../cap/rr2/20260804T172717Z/hermes
  ..       restored litellm-config -> scratch .../cap/rr2/20260804T172717Z/litellm-config
  ..       restored gateway-config -> scratch .../cap/rr2/20260804T172717Z/gateway-config
  ..       restored events -> scratch .../cap/rr2/20260804T172717Z/events
  ok       file components restored

=== 6. Restore database ===
  SKIPPED  --skip-db given

=== RESULT ===
  target        : ISOLATED. Production untouched.
  scratch files : .../cap/rr2/20260804T172717Z
  scratch db    : mk_restore_20260804T172717Z (dropped on exit)
  warnings      : 2
```

Every restored file confirmed byte-for-byte present in the isolated target, and
production paths provably untouched:

```
$ find .../cap/rr2 -type f
20260804T172717Z/events/backup.jsonl
20260804T172717Z/events/existing.jsonl
20260804T172717Z/gateway-config/policy.json
20260804T172717Z/hermes/memory.md
20260804T172717Z/hermes/skills/approved/summarise.md
20260804T172717Z/litellm-config/config.yaml
20260804T172717Z/n8n/credentials.db
20260804T172717Z/n8n/workflow-1.json
20260804T172717Z/openclaw/openclaw.json

$ ls -d /opt/mk
ls: /opt/mk: No such file or directory     # nothing production-shaped was written
```

The database half of `restore.sh` (`pg_restore`, scratch DB creation, the
pre-restore safety dump) remains **unexecuted** — see §5.

**Two real bugs were found by running this and have been fixed:**

1. `restore.sh` failed on an unwritable `--restore-root` with a bare
   `mkdir: /opt/mk: Permission denied` and no explanation. Now it validates and
   dies with the reason plus the fix (`--restore-root DIR`). A missing `--archive`
   is also now caught in pre-flight rather than after directory creation.
2. `verify-backup.sh` deliberately runs **without** `set -e` so one failing check
   does not abort the audit — which made its unchecked `mkdir` dangerous: an
   unwritable work root produced a misleading list of SKIPs instead of the real
   error. It now hard-exits 2 with an explanation.

Both re-tested; the happy path is unchanged (`verify-backup.sh` still exits 1 =
PARTIAL, `restore.sh` still completes the isolated restore).

### 4.12 Image tag resolution — live registry queries

Every tag was resolved against the live registry on 2026-08-04, not recalled.

```
$ curl .../pgvector/pgvector/manifests/0.8.6-pg17     -> 200|sha256:7ae6051efd0e6044…
$ curl .../n8nio/n8n/manifests/2.33.3                 -> 200|sha256:769d3a6245 34ff8b…
$ curl .../library/node/manifests/24.19.0-alpine3.24   -> 200|sha256:d32cdf619f63fe04…
$ curl .../library/alpine/manifests/3.24.1             -> 200|sha256:28bd5fe8b56d1bd0…
$ curl .../berriai/litellm/manifests/v1.94.1           -> 200|sha256:28b10a6352967300…
$ curl .../berriai/litellm/manifests/v1.95.0           -> 200|sha256:af806882b7a6ced4…  (== main-stable)
$ curl .../openclaw/openclaw/manifests/2026.7.1-slim   -> 200|sha256:6a31d44b2944e7ad…
```

Guesses that were **checked and found wrong** (which is why they are not in the
compose file): `main-v1.94.1-stable`, `main-v1.95.0-stable`, `main-v1.94.1` and
`main-v1.94.0` on `berriai/litellm` all return **404**. LiteLLM's tag naming is now
bare semver. Establishing this required paging all 2437 GHCR tags.

Debian package availability for the backup image verified via
`sources.debian.org`: `age` 1.1.1-1 (bookworm), `awscli` 2.9.19-1 (bookworm).

---

## 5. NOT VERIFIED — explicit

Stated plainly so nothing here can be mistaken for a deployment.

- **No server was provisioned.** No VPS exists. No host was created, resized, or
  logged into. No SSH connection was attempted to any host.
- **No container was ever started.** `docker` and `docker compose` are not
  installed. `docker compose config` was **not** run. `docker build` was **not**
  run. No image was pulled. The digests above come from HTTP HEAD-equivalent
  registry manifest requests, not from a local pull.
- **No firewall change was applied.** No `ufw` command, no `iptables` command, and
  no `DOCKER-USER` rule was executed anywhere.
- **No DNS change was applied.** No Cloudflare account was accessed. No zone, no
  record, no setting, no rate-limiting rule was created or modified. Every record
  in `dns-edge.md` is an unapplied proposal.
- **No restore was performed against real data.** No Postgres server exists here;
  `pg_dump`, `pg_restore` and `psql` are absent. `restore.sh`'s **file** path and
  production safety gate HAVE been executed (§4.11), but only against fake fixture
  data. **No scratch database was ever created**, `pg_restore` never ran, the
  pre-restore safety dump path never ran, and **no row-count assertion has ever
  executed against a real table.** The `--confirm-production` branch has only been
  exercised up to the point where the gate opens — it has never actually
  overwritten anything.
- **No encryption was performed.** `age` and `gpg` are absent. No artifact has
  ever been encrypted or decrypted. The encryption and decryption code paths are
  unexecuted.
- **No upload or download occurred.** `aws` is absent and no bucket exists. The S3
  code paths are unexecuted.
- **Tailscale was never run.** Not installed here. No tailnet was joined, no
  `tailscale serve` was configured, no ACL was written.
- **Coolify was never installed.** Its dashboard has never been seen. The GitHub
  App does not exist. No deploy has run. No certificate has been issued.
- **No Telegram webhook was registered.** `setWebhook` was not called.
- **No `shellcheck` lint was performed** (not installed).
- **Cost figures for compute are PARTIALLY VERIFIED only.** Hetzner's own pages
  render prices client-side and could not be read; the figures come from a
  secondary source (`costgoat.com/pricing/hetzner`, "Last Updated: AUGUST 2,
  2026"). Storage, Cloudflare and Tailscale pricing IS from the vendors' own docs.
- **First-party image entrypoints are UNVERIFIED.** `packages/gateway/server.ts`
  did not exist when `task-service.Dockerfile` was written. The container will exit
  non-zero if the path is wrong — a loud failure, but unverified.
- Items marked **UNVERIFIED** inline in `coolify.md` (§4 registration toggle, §6
  WebSocket-over-`tailscale serve`) and `dns-edge.md` (§2 CAA issuer, §4 header
  expression syntax) are exactly that. They are not assumptions dressed as facts.

---

## 6. Blockers

| # | Blocker | Owner | Impact |
|---|---|---|---|
| 1 | **No VPS.** No `VPS_HOST`, no SSH key path, no provider account. | Operator | Nothing in `infra/` can be executed or verified end to end. |
| 2 | **No Docker locally.** | Environment | `docker compose config` and `docker build` cannot validate the compose file or either Dockerfile. |
| 3 | **No DNS/Cloudflare credentials.** `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ZONE_ID` empty; no domain named. | Operator | `dns-edge.md` cannot move past proposal. |
| 4 | **No backup destination.** `BACKUP_S3_*` and `BACKUP_ENCRYPTION_RECIPIENT` empty. | Operator | Encryption and upload paths unexecuted. |
| 5 | **`POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` missing from `.env.example`.** | Owner of `.env.example` | `docker compose config` **fails by design** until added. Postgres cannot initialise, and n8n's `DB_POSTGRESDB_*` needs the same three. Team B did not edit `.env.example`. |
| 6 | **OpenClaw port mismatch.** Contract says 8787; the image's default gateway port is 18789, settable only via the config file key `gateway.port`. | Owner of the OpenClaw config | The mounted `openclaw.json` must set `gateway.port: 8787` or nothing on `mk-internal` can reach it and the healthcheck fails. |

### Contract notes for other teams (not blockers, but wrong if left alone)

- **`N8N_BASIC_AUTH_USER` / `N8N_BASIC_AUTH_PASSWORD` are vestigial.** n8n removed
  basic auth and JWT in version 1.0 (n8n user-management docs, fetched
  2026-08-04); we pin 2.33.3. Setting them does nothing. Deliberately not wired.
- **Cost envelope conflict.** `BUDGET.MONTHLY_HARD_STOP_USD` is 15. Infrastructure
  lands at ~$10–11/mo. The stated $10–20 total envelope therefore only holds while
  model spend stays at or below roughly $9/mo — *below* the $10 warning threshold.
  At the hard stop the true total is ~$26/mo. Three resolutions and a
  recommendation are written up in `DEPLOY.md` §16. Needs a decision from whoever
  owns `budget.ts`.
- **`mk-internal` allows container egress** (LiteLLM, n8n and backup all need it).
  Docker cannot express per-service egress on a shared network, so Postgres has
  more egress than it needs. Subnet fixed at `172.28.0.0/24` so host firewall
  rules can name it. Recorded as an accepted risk in `DEPLOY.md` §17.

---

## 7. Handoff — what the operator must do next, in order

1. Add `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` to `.env.example`
   (blocker 5), then confirm `docker compose -f infra/docker-compose.yml config`
   exits 0.
2. Set `gateway.port: 8787` in the OpenClaw config (blocker 6).
3. Confirm the `packages/gateway/server.ts` entrypoint path in
   `infra/docker/task-service.Dockerfile`.
4. Decide the cost envelope question in `DEPLOY.md` §16.
5. Then work `infra/DEPLOY.md` from §3 in order, keeping a deploy log, running the
   verification command at every step, and treating every 🔒 step as needing
   explicit approval.

First real validations to run once a host exists, in this order:
`docker compose config` → `preflight-check.sh` on the bare host →
`harden-server.sh --check` → `docker build` for both Dockerfiles →
`backup.sh --dry-run` on the host → `backup.sh` → `verify-backup.sh` (must exit 0).
