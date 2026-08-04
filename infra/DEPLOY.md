# DEPLOY.md — MK AI Organization Phase 1 Deployment Runbook

**Owner:** Team B (B1–B6)
**Date written:** 2026-08-04

> ## STATUS: NOT DEPLOYED. NOT ONE STEP OF THIS HAS BEEN EXECUTED.
>
> There is no VPS. Docker, `tailscale`, `age`, `gpg`, `aws`, `psql` and `pg_dump`
> are all absent from the authoring machine. No provider account, no DNS zone
> credential and no backup destination exists here. `VPS_HOST`,
> `TAILSCALE_AUTH_KEY`, `CLOUDFLARE_API_TOKEN` and `BACKUP_S3_*` are all empty.
>
> Consequently: **no server was provisioned, no container was ever started, no
> firewall rule was applied, no DNS record was created, no backup was uploaded and
> no restore was performed against real data.**
>
> What HAS been validated locally is listed in
> `coordination/status/team-b.md`, with verbatim command output. Everything else in
> this file is a plan.

---

## 0. Read first

**Steps marked 🔒 are irreversible or externally visible and require explicit
operator approval before execution.** They correspond to entries in
`packages/contracts/approval.ts` `ACTIONS_REQUIRING_APPROVAL`
(`firewall_change`, `credential_change`, `production_deploy`, `destructive_db`).

Keep a deploy log. For every step record: timestamp, the exact command, its exit
code, and the output of the verification command. When something breaks at
step 11, the log is what tells you whether step 6 actually succeeded.

**Do not batch steps.** Each one has a verification command. Run it. A step is not
done because a script exited 0; it is done when the verification proves the
intended state exists.

---

## 1. What to buy or create, and in what order

Order matters: each item is needed by the step after it.

| # | Thing | Why now | Notes |
|---|---|---|---|
| 1 | Domain (or a subdomain of one you own) | DNS is needed for TLS and the webhook | Can be an existing domain |
| 2 | VPS | Everything runs here | See §2 for sizing, §12 for cost |
| 3 | SSH keypair (ed25519) | Created **locally**, before the VPS | See §3 |
| 4 | Tailscale account + tailnet | Admin plane must exist before Coolify | Free Personal plan is sufficient |
| 5 | Cloudflare account, domain added as a zone | Edge, TLS, rate limiting | Free plan works, with caveats — see `dns-edge.md` §3 |
| 6 | S3-compatible bucket for backups | A stack with no off-host backup is not production | See §12 for options |
| 7 | `age` keypair for backup encryption | Created **locally**; the private key never touches the server | See §9 |
| 8 | Telegram bot via BotFather | The control surface | See §11 |
| 9 | GitHub App for Coolify | Deploys | `coolify.md` §7 |
| 10 | Chinese model provider accounts | `ALLOWED_PROVIDERS` in `packages/contracts/models.ts` | Not Team B's scope |

---

## 2. Credentials and their scopes

Create each with the **narrowest** scope that works. Record where each one lives.
Never put a value in this repository.

| Env var name (frozen in `.env.example`) | What to create | Required scope — and what to refuse |
|---|---|---|
| `VPS_SSH_KEY_PATH` | ed25519 keypair, passphrase-protected | Private key stays on the laptop. Never on the server, never in the repo. |
| `TAILSCALE_AUTH_KEY` | Tailscale auth key | **Reusable: NO. Ephemeral: NO. Pre-authorized: yes. Tags: `tag:mk-prod`.** Expiry: shortest that lets you finish. Single use means a leaked key is already spent. |
| `CLOUDFLARE_API_TOKEN` | Custom API token | **Zone → DNS → Edit**, scoped to the ONE zone. Refuse: Account-level anything, Zone → Zone → Edit, Workers, R2 admin. A DNS-edit token cannot change your billing. |
| `CLOUDFLARE_ZONE_ID` | Read from the zone overview | Not a secret, but keep it out of logs anyway. |
| `BACKUP_S3_ACCESS_KEY_ID` / `BACKUP_S3_SECRET_ACCESS_KEY` | Bucket-scoped application key | `PutObject`, `GetObject`, `ListBucket`, `DeleteObject` on **that one bucket prefix only**. Refuse: account-wide keys, `DeleteBucket`, IAM/key-management. |
| `BACKUP_ENCRYPTION_RECIPIENT` | `age` **public** key | Public key on the server. **Private key NEVER on the server** — that is what makes a compromised host unable to read its own backup history. |
| `TELEGRAM_BOT_TOKEN` | BotFather token | One bot for production, a **separate** bot for staging. |
| `TELEGRAM_WEBHOOK_SECRET` | 32+ random bytes you generate | `openssl rand -hex 32`. Compared in constant time by `task-service`. |
| `TELEGRAM_ALLOWED_USER_IDS` | Your numeric Telegram id(s) | Empty = the bot answers nobody. That is the correct default; populate deliberately. |
| `GITHUB_SANDBOX_PAT` | Fine-grained PAT | Sandbox repos only. Refuse: `workflow` scope, org admin, `delete_repo`. **Not** the same credential as the Coolify GitHub App. |
| `LITELLM_MASTER_KEY` / `LITELLM_SALT_KEY` | Generated random strings | `LITELLM_SALT_KEY` **cannot be rotated after keys are issued** without invalidating stored credentials. Generate once, back it up, never regenerate casually. |
| `LITELLM_VKEY_*` | Virtual keys issued **by** LiteLLM | One per worker, each budget-scoped. Workers must never see a provider key. |
| `POSTGRES_DB` / `POSTGRES_USER` / `POSTGRES_PASSWORD` | ⚠️ **NOT YET IN `.env.example`** | **BLOCKER — see §4.** |

🔒 Every row in this table is a `credential_change`. Creating them is fine;
**rotating** one after the system is live requires approval and a rollback plan.

---

## 3. Step 1 — SSH key, before the VPS exists

Do this first. Then the VPS can be created with the key already installed, and
there is never a moment where password login is possible.

```bash
ssh-keygen -t ed25519 -a 100 -C "mk-ai-org $(date -u +%Y-%m)" -f ~/.ssh/mk-ai-org
ssh-keygen -l -f ~/.ssh/mk-ai-org.pub          # record the fingerprint in the deploy log
```

**Verify:** `ssh-keygen -l -f ~/.ssh/mk-ai-org.pub` prints a `256 SHA256:... (ED25519)` line.
**Rollback:** delete the pair; nothing depends on it yet.
**Irreversible:** no.

---

## 4. Step 2 — 🔒 BLOCKER: resolve the `POSTGRES_*` contract gap

`docker-compose.yml` **will not parse** until this is resolved, and that is
deliberate.

The frozen `.env.example` defines `DATABASE_URL` and `DATABASE_APP_ROLE` but not
`POSTGRES_DB`, `POSTGRES_USER` or `POSTGRES_PASSWORD`. The official Postgres
entrypoint cannot initialise a cluster without at least `POSTGRES_PASSWORD`, and
n8n needs the same three for `DB_POSTGRESDB_*`.

Team B does not own `.env.example` and did not edit it. The owner must add those
three names. `docker-compose.yml` uses `${POSTGRES_DB:?CONTRACT GAP...}` so the
failure is a loud parse error naming the problem, not a container that boots with
an empty password.

Related contract note, same file: `N8N_BASIC_AUTH_USER` and
`N8N_BASIC_AUTH_PASSWORD` are **vestigial**. n8n removed basic auth and JWT in
version 1.0 (n8n user-management docs, fetched 2026-08-04) and we pin 2.33.3, so
setting them does nothing. They are deliberately not wired. n8n admin access is
protected by the loopback bind, the tailnet, and n8n's own owner account.

**Verify:** `docker compose -f infra/docker-compose.yml config >/dev/null` exits 0.
**Rollback:** n/a — this is a prerequisite, not a change.
**Irreversible:** no.

---

## 5. Step 3 — Provision the VPS

Sizing (see §12 for the cost consequences):

- **Recommended:** 4 vCPU / 8 GB / 80 GB NVMe. `docker-compose.yml` allocates
  3712 MB via `mem_limit`; Coolify's documented minimum is another 2 GB; the host
  kernel and `tailscaled` need the rest.
- **4 GB is NOT viable with Coolify.** 3712 + 2048 exceeds 4 GB before the kernel.
  If cost forces 4 GB, drop Coolify and deploy with plain `docker compose`, and
  lower the `mem_limit` values.

At creation time: paste the **public** key from step 1, choose the region closest
to Asia/Kolkata that the provider offers, enable IPv6 if free, and take **no**
provider snapshots yet.

```bash
ssh -i ~/.ssh/mk-ai-org root@<ORIGIN_IPV4> 'hostnamectl; free -m; df -h /; nproc'
```

**Verify:** you log in with the key and never see a password prompt.
**Rollback:** destroy the VPS. Nothing of value exists on it yet.
**Irreversible:** no (a fresh VPS is disposable; this stops being true at step 7).

---

## 6. Step 4 — Read-only audit of the bare host

```bash
scp -i ~/.ssh/mk-ai-org infra/preflight-check.sh root@<ORIGIN_IPV4>:/root/
ssh -i ~/.ssh/mk-ai-org root@<ORIGIN_IPV4> 'bash /root/preflight-check.sh'
```

Expect FAILs for docker, tailscale, `/opt/mk` and the backup tooling — none of it
exists yet. What must already be green: `os.distribution`, `resources.ram`,
`resources.cpu`, `resources.disk_root`. If RAM or disk fails here, resize the VPS
now rather than discovering it at step 10.

**Verify:** the four `os.*`/`resources.*` checks are PASS.
**Rollback:** none needed; the script changes nothing.
**Irreversible:** no.

---

## 7. Step 5 — 🔒 Harden the host

Three passes, deliberately. Do not shortcut to the third.

```bash
# 5a. Rehearsal. Changes nothing. Read every CHANGE line.
ssh root@<host> 'bash harden-server.sh --admin-user mk \
  --pubkey-file /root/.ssh/authorized_keys --check'

# 5b. Everything except the two steps that can lock you out.
ssh root@<host> 'bash harden-server.sh --admin-user mk \
  --pubkey-file /root/.ssh/authorized_keys'
```

Now **open a second terminal** and prove the new account works before you lock
anything:

```bash
ssh -i ~/.ssh/mk-ai-org mk@<host> 'id; sudo -n true || echo "sudo wants a password (expected)"'
```

Only if that succeeds:

```bash
# 5c. 🔒 Lock down SSH and enable the firewall.
ssh root@<host> 'bash harden-server.sh --admin-user mk \
  --pubkey-file /root/.ssh/authorized_keys \
  --confirm-ssh-lockdown --confirm-firewall'
```

**KEEP THE ROOT SESSION OPEN** until the verification below passes.

```bash
ssh -o PreferredAuthentications=publickey mk@<host> 'echo key-auth-works'   # must succeed
ssh -o PreferredAuthentications=password  mk@<host> 'true'                  # must be REFUSED
ssh root@<host> 'true'                                                       # must be REFUSED
ssh mk@<host> 'sudo ufw status verbose | head -5; sudo fail2ban-client status sshd'
```

**Rollback (from the still-open root session):**
```bash
rm /etc/ssh/sshd_config.d/99-mk-hardening.conf && sshd -t && systemctl reload ssh
ufw disable
```
The script validates with `sshd -t` **before** reloading and rolls the drop-in back
itself if validation fails, so a config error cannot cut your session. The
lock-out risk is a *valid* config that excludes your key — which is why the
pre-flight refuses to run without proving key-based auth first, and why 5b/5c are
separate.

**Irreversible:** 🔒 yes, in practice. If you lose access you need provider
console access to recover. Confirm you have console/VNC access **before** 5c.

---

## 8. Step 6 — 🔒 Tailnet

```bash
# In the Tailscale admin console, FIRST: write the ACL policy (see below), then
# generate a single-use, pre-authorized, tagged auth key.
ssh mk@<host>
export TAILSCALE_AUTH_KEY='...'          # paste from the password manager
sudo -E bash tailscale-setup.sh --hostname mk-prod --check
sudo -E bash tailscale-setup.sh --hostname mk-prod --confirm-join
unset TAILSCALE_AUTH_KEY
```

Then re-run the hardening script so the `tailscale0` UFW rule is added (it is
skipped on the first pass because the interface did not exist):

```bash
ssh mk@<host> 'sudo bash harden-server.sh --admin-user mk \
  --pubkey-file /home/mk/.ssh/authorized_keys --confirm-firewall'
```

**Write the ACL before joining.** A default-open tailnet ACL undoes most of this:

```jsonc
// Tailscale admin console → Access Controls. Illustrative; adapt to your tailnet.
{
  "tagOwners": { "tag:mk-prod": ["autogroup:admin"] },
  "acls": [
    { "action": "accept", "src": ["autogroup:admin"],
      "dst": ["tag:mk-prod:22,4000,5432,5678,6001,6002,8000"] }
    // No other src. Nothing reaches tag:mk-prod except an admin.
  ]
}
```

Also in the console: enable **device approval**, and set this node's key expiry
deliberately — an expired key silently removes your only private admin path.

**Verify:**
```bash
ssh mk@<host> 'tailscale status; tailscale funnel status'   # funnel must show nothing public
ssh mk@<host> 'sudo ufw status | grep tailscale0'
tailscale ping mk-prod                                       # from your laptop
```
**Rollback:** `sudo tailscale down`, then remove the device in the admin console.
**Irreversible:** no, but the auth key is consumed — a rollback means generating a
new one.

---

## 9. Step 7 — Backup destination and encryption keypair

Generate the keypair **on your laptop**. The private half must never reach the
server.

```bash
# On the laptop:
age-keygen -o ~/.age/mk-backup-identity.txt      # chmod 600. BACK THIS UP OFFLINE.
grep 'public key' ~/.age/mk-backup-identity.txt  # -> this value is BACKUP_ENCRYPTION_RECIPIENT
```

> **Store the identity file somewhere that survives losing both the laptop and the
> server.** Without it, every backup ever taken is permanently unreadable. A
> printed copy in a safe is a legitimate answer. This is the single highest-value
> secret in the system.

Create the bucket (§12 compares the options), then a bucket-scoped key with only
`Put/Get/List/Delete` on the `mk-ai-org/` prefix.

**Verify** (from the server, once `aws` is present):
```bash
AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
  aws --endpoint-url "$BACKUP_S3_ENDPOINT" s3 ls "s3://$BACKUP_S3_BUCKET/"
```
**Rollback:** delete the key and the bucket.
**Irreversible:** 🔒 **losing the age identity is irreversible.** Nothing else here is.

---

## 10. Step 8 — 🔒 Coolify

Follow `infra/coolify.md` in order. The step that must not be skipped is §5:
**Docker publishes ports past UFW**, and Coolify's installer publishes 8000, 6001
and 6002. Immediately after install, verify from your phone on mobile data:

```bash
curl -sS --max-time 5 -o /dev/null -w '%{http_code}\n' http://<ORIGIN_IPV4>:8000/
# a timeout or refusal is correct. A 200 or 302 means your admin dashboard is public.
```

**Verify:** `preflight-check.sh` shows `docker.ufw_bypass` PASS and every
`ports.admin_*` PASS.
**Rollback:** `iptables -D DOCKER-USER ...` for the rules added; Coolify itself is
removable by stopping and deleting its containers and `/data/coolify`.
**Irreversible:** 🔒 the `DOCKER-USER` rules are a `firewall_change`. The exposure
window between install and mitigation is not reversible — assume anything reachable
in that window was seen. Keep the window to seconds.

---

## 11. Step 9 — Directories, env file, first bring-up

```bash
# The bind-mount targets must exist with the right uid/gid or Docker fails loudly.
ssh mk@<host> 'sudo bash harden-server.sh --admin-user mk \
  --pubkey-file /home/mk/.ssh/authorized_keys'   # step 10 of that script
ssh mk@<host> 'ls -la /opt/mk /opt/mk/data /opt/mk/config'

# Place the runtime env file. NEVER commit it. Mode 0600.
ssh mk@<host> 'install -m 0600 /dev/null /opt/mk/infra/.env'
# ...populate it from your password manager, then symlink or copy it beside the
# compose file so Docker Compose finds it for BOTH interpolation and env_file:
ssh mk@<host> 'ls -l <repo>/infra/.env && stat -c %a <repo>/infra/.env'   # must be 600

# Create the external edge network. docker-compose.yml declares it external so a
# missing network is a loud error, not a silently isolated stack.
ssh mk@<host> 'docker network create mk-edge || true'

# Parse-only. This is where the POSTGRES_* gap surfaces if step 2 was skipped.
ssh mk@<host> 'cd <repo>/infra && docker compose config >/dev/null && echo CONFIG-OK'

# Bring up the data layer alone, first.
ssh mk@<host> 'cd <repo>/infra && docker compose up -d postgres'
ssh mk@<host> 'docker inspect --format "{{.State.Health.Status}}" mk-postgres'   # healthy

# Then the rest.
ssh mk@<host> 'cd <repo>/infra && docker compose up -d'
ssh mk@<host> 'cd <repo>/infra && docker compose ps'
```

**Verify:**
```bash
ssh mk@<host> 'sudo ss -ltnp | grep -E ":(5432|4000|5678)"'   # ALL must be 127.0.0.1
ssh mk@<host> 'docker inspect --format "{{.Name}} {{.State.Health.Status}}" \
  mk-postgres mk-litellm mk-n8n mk-openclaw mk-task-service mk-backup'
ssh mk@<host> 'bash preflight-check.sh'
```
**Rollback:** `docker compose down` (keeps volumes). `docker compose down -v`
**destroys data** — that is a `destructive_db` action and needs approval.
**Irreversible:** no, provided you never pass `-v`.

---

## 12. Step 10 — 🔒 DNS and the public edge

Follow `infra/dns-edge.md`. Every record there is a proposal requiring approval.
Apply them **one at a time**, verifying each.

**Irreversible or effectively irreversible:** 🔒 HSTS `max-age` (browsers cache
it); 🔒 disclosure of `<ORIGIN_IPV4>` once the Cloudflare proxy has been off
(passive-DNS services archive it); a wrong CAA record blocks certificate renewal
**silently** and surfaces weeks later at expiry.

---

## 13. Step 11 — 🔒 Point Telegram at the endpoint

This is the step that makes the system live. It is a state-changing call against
a third party.

```bash
curl -sS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/setWebhook" \
  -d "url=${TELEGRAM_WEBHOOK_URL}" \
  -d "secret_token=${TELEGRAM_WEBHOOK_SECRET}" \
  -d "max_connections=4" \
  -d 'allowed_updates=["message","callback_query"]' | jq .
```

`allowed_updates` is a real control, not decoration: it stops Telegram delivering
update types nothing handles.

**Verify:**
```bash
curl -sS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo" | jq .
# url matches; last_error_message absent; pending_update_count small and not growing.
```
Then send one message from an id in `TELEGRAM_ALLOWED_USER_IDS`, and one from an
id that is **not**. The second must be ignored. Confirm both in
`docker compose logs task-service`.

**Rollback:**
```bash
curl -sS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteWebhook"
```
**Irreversible:** 🔒 no, but the bot is live between `setWebhook` and
`deleteWebhook`. Have `MK_EMERGENCY_STOP=true` ready.

---

## 14. Step 12 — Prove the backup works before you need it

An untested backup is a hypothesis.

```bash
# 12a. Dry run first: exercises tar + checksum + manifest + prune, uploads nothing.
ssh mk@<host> 'docker compose exec backup /usr/local/bin/backup.sh --dry-run'

# 12b. Real run.
ssh mk@<host> 'docker compose exec backup /usr/local/bin/backup.sh'

# 12c. THE step that actually matters. Re-downloads, decrypts, checksums,
#      restores into an isolated scratch database, and asserts row counts
#      table-by-table against what the manifest recorded at backup time.
#      Needs the age identity, so run it where the identity file is.
ssh mk@<host> 'docker compose exec backup /usr/local/bin/verify-backup.sh \
  --identity-file /run/secrets/age-identity'
```

> **Note the tension, and decide deliberately:** `verify-backup.sh` needs the age
> **private** key, but §9 says the private key must never live on the server.
> Both are right. Resolve it one of two ways, and record which:
>
> - **(A) Preferred.** Run `verify-backup.sh` from your laptop (or a separate
>   verification host) with the identity file local. The server keeps only the
>   public key and can never read its own backups.
> - **(B) Weaker.** Mount the identity into the backup container as a read-only
>   secret so the weekly cron can self-verify. A host compromise then reads all
>   backup history. Only acceptable if the alternative is never verifying at all.
>
> A never-verified backup is worse than option B. Choose consciously; do not drift
> into B by accident.

**Verify:** `verify-backup.sh` exits **0** (PASS). Exit 1 is PARTIAL — checks were
skipped and it is **not** a verified recovery point. Exit 2 is FAIL.
**Rollback:** `backup.sh` only adds objects. `verify-backup.sh` drops its scratch
database on exit.
**Irreversible:** no. `restore.sh` without `--confirm-production` cannot touch
production; 🔒 `restore.sh --confirm-production` is `destructive_db` and requires
approval plus a matching `--expect-production-db`.

---

## 15. Step 13 — Post-deployment monitoring, first 48 hours

| When | Check | Command |
|---|---|---|
| +15 min | every container healthy | `docker compose ps` |
| +15 min | no admin port on 0.0.0.0 | `sudo ss -ltnp \| grep -E ':(5432\|4000\|5678\|8787\|8000)'` |
| +1 h | webhook backlog not growing | `getWebhookInfo` → `pending_update_count` |
| +1 h | no OOM kills | `dmesg -T \| grep -i 'killed process'` |
| +1 h | memory headroom | `free -m; docker stats --no-stream` |
| +6 h | log growth is bounded | `du -sh /var/lib/docker/containers /var/log/journal` |
| +24 h | first scheduled backup ran | `docker inspect --format '{{.State.Health.Status}}' mk-backup` |
| +24 h | model spend inside budget | LiteLLM spend vs `BUDGET.DAILY_WARNING_USD` (0.5) |
| +48 h | fail2ban is seeing traffic | `sudo fail2ban-client status sshd` |
| +48 h | full audit | `bash preflight-check.sh` |
| +7 d | weekly restore verification passed | `docker compose logs backup \| grep restore.tested` |

---

## 16. Cost of this topology

**Every figure below carries its source and the date it was read. Currency
conversion is deliberately NOT applied** — no FX rate was verified, so EUR figures
stay in EUR. Confirm all of it in the provider consoles before committing; prices
change and a secondary source can be stale.

### Compute

| Plan | vCPU | RAM | Disk | Price/mo | Verdict |
|---|---|---|---|---|---|
| Hetzner CX23 | 2 | 4 GB | 40 GB | **€5.49** | Too small **with** Coolify |
| Hetzner CX33 | 4 | 8 GB | 80 GB | **€8.49** | **Recommended** |
| Hetzner CX43 | 8 | 16 GB | 160 GB | €15.99 | Over-provisioned for Phase 1 |

Plus **€0.50/mo** per instance for an IPv4 address.

Source: <https://costgoat.com/pricing/hetzner>, page states "Last Updated: AUGUST
2, 2026"; excludes VAT; Germany/Finland pricing. **This is a SECONDARY source.**
Hetzner's own pages (`hetzner.com/cloud/`, `/cloud/regular-performance/`,
`/cloud/#pricing`) render prices client-side and could not be read
programmatically, and `hetzner.com/news/new-cx-plans/` returned HTTP 429. A search
result also quoted CX32 at €6.80 and vpsbenchmarks.com quoted CX32 at €6.30 — but
CX32 is a *different, deprecated* plan generation than CX33. **Treat compute
pricing as PARTIALLY VERIFIED and confirm in the Hetzner console.**

> Hetzner's CX line is the cheapest option that meets the requirement. Any
> equivalent 4 vCPU / 8 GB provider works; the compose `mem_limit` values are
> what matter, not the vendor.

### Backup storage

Realistic Phase 1 volume: a compressed `pg_dump` plus config tarballs is well
under 1 GB per run. Retention 7 daily + 4 weekly + 6 monthly = 17 objects.
Assume **≤ 20 GB** stored.

| Option | Storage | Egress | Free tier | 20 GB/mo |
|---|---|---|---|---|
| **Cloudflare R2** | $0.015/GB-mo | **free** | 10 GB-mo, 1M Class A, 10M Class B | ~**$0.15** |
| **Backblaze B2** | $6.95/TB-mo (≈$0.00695/GB-mo) | free up to 3x stored, then $0.01/GB | first 10 GB free | ~**$0.07** |

Sources: <https://developers.cloudflare.com/r2/pricing/> and
<https://www.backblaze.com/cloud-storage/pricing>, both fetched 2026-08-04.
Both are VERIFIED from the vendor's own documentation.

**Recommendation: Cloudflare R2.** B2 is marginally cheaper at this size, but R2's
zero egress means `verify-backup.sh` re-downloading the full artifact every week
is free, forever. A restore test you are charged for is a restore test you will
eventually skip. That is worth ~$0.08/month.

### Everything else

| Item | Cost | Source |
|---|---|---|
| Cloudflare DNS + proxy + TLS + 1 rate-limiting rule | **$0** (Free plan) | <https://developers.cloudflare.com/waf/rate-limiting-rules/> — Free = 1 rule, 10 s period only |
| Tailscale | **$0** — Personal plan: up to 6 users, unlimited devices | <https://tailscale.com/pricing> (fetched 2026-08-04) |
| Coolify (self-hosted) | **$0** | <https://coolify.io/docs/get-started/installation> |
| Domain | ~$10–15/**year**, i.e. ~$1/mo | **UNVERIFIED** — registrar-dependent, not looked up |
| Model spend | governed by `packages/contracts/budget.ts` | warning $10/mo, **hard stop $15/mo** |

### The envelope, honestly

Target was roughly **$10–20/month total including models**.

```
Hetzner CX33 + IPv4        €8.99 / mo   (≈ mid-$9s USD; FX rate NOT verified)
Cloudflare R2 (20 GB)      $0.15 / mo
Cloudflare Free            $0
Tailscale Free             $0
Coolify                    $0
Domain amortised           ~$1 / mo     UNVERIFIED
                           ------------
Infrastructure subtotal    ~$10–11 / mo
Model spend                $0 .. $15    (hard stop, per the frozen budget contract)
                           ------------
TOTAL                      ~$10 .. ~$26 / mo
```

**The $10–20 envelope holds only while model spend stays at or below roughly
$9/month.** That is *below* `BUDGET.MONTHLY_WARNING_USD` ($10) and well below the
$15 hard stop. If model spend reaches the hard stop, the true total is ~$26/mo —
**30% over the stated envelope.**

This is a genuine conflict between two requirements, not a rounding error. Three
honest resolutions:

1. **Restate the envelope as ~$10–26/mo** and accept that the $15 model hard stop
   is the real driver. Cheapest change: none.
2. **Drop Coolify** and deploy with plain `docker compose` + Caddy. A 4 GB CX23
   then fits (€5.49 + €0.50 = €5.99), taking infrastructure to ~$7/mo and the
   total to ~$7–22. Cost: you hand-roll deploys and TLS, and lose the dashboard.
3. **Lower `MONTHLY_HARD_STOP_USD` to 10** in `packages/contracts/budget.ts`,
   making the arithmetic close at ~$21. That is a frozen contract owned by Agent 00,
   not by Team B.

Team B's recommendation: **option 1** for Phase 1 — keep Coolify, restate the
envelope. Deploy tooling on an 8 GB box is worth more than $6/month, and option 2
trades real operational safety for a small saving. Flag this to whoever owns the
budget contract.

### Costs deliberately not incurred

No managed Postgres (self-hosted with pgvector, $0 extra). No managed Redis
(nothing needs it in Phase 1). No paid monitoring (healthchecks plus
`preflight-check.sh`). No CDN beyond Cloudflare Free. No load balancer (one
origin). No Cloudflare Pro (the one free rate-limiting rule is enough for a single
webhook path).

---

## 17. Accepted risks

Recorded here rather than hidden, because each is a deliberate trade-off.

| Risk | Why accepted | Mitigation |
|---|---|---|
| `mk-internal` allows container egress | LiteLLM, n8n and backup all need outbound; Docker cannot express per-service egress on a shared network | Fixed subnet `172.28.0.0/24` so host firewall rules can name it; documented in the compose file |
| The backup container runs as root | It reads `:ro` mounts owned by uids 999 and 1000 | No published ports; no inbound path; image built from a pinned base |
| SSH port 22 stays public | Break-glass path if the tailnet fails | Key-only, `ufw limit`, fail2ban 24 h ban, `AllowUsers` single account |
| `AllowTcpForwarding yes` | It is how you reach loopback admin surfaces when Tailscale is down | Only one account can log in at all |
| Coolify install is a `curl \| bash` | No vendor-pinned installer exists | Download, read, and record the sha256 in the deploy log |
| First-party image entrypoints unverified | `packages/gateway` is owned by another team and did not exist at authoring time | Container exits non-zero immediately if the path is wrong — a loud failure |
| `verify-backup.sh` needs the private key | See §14 | Preferred option A: verify from the laptop, not the server |

---

## 18. Image provenance

Every tag was resolved against the live registry on **2026-08-04** and pinned by
digest, so an upstream retag cannot change what runs.

| Service | Image | Digest resolved | Basis for the choice |
|---|---|---|---|
| postgres | `pgvector/pgvector:0.8.6-pg17` | `sha256:7ae6051e…` | Docker Hub tag list; 0.8.6 newest (2026-07-29). pg17 over the available pg18 for maturity. |
| litellm | `ghcr.io/berriai/litellm:v1.94.1` | `sha256:28b10a63…` | GHCR tag list paged (2437 tags). Naming is bare semver now — the older `main-v…-stable` form 404s, so it was not guessed. v1.95.0 is current stable (digest == `main-stable`); pinned one release back for soak time. |
| n8n | `n8nio/n8n:2.33.3` | `sha256:769d3a62…` | 2.34.0 shipped the same morning — too fresh. 2.33.3 published 2026-07-31. |
| openclaw | `ghcr.io/openclaw/openclaw:2026.7.1-slim` | `sha256:6a31d44b…` | Official registry per the vendor's Docker docs, which warn off mirrors. Newest release tag of 1741. `-slim` over `-browser` to fit the RAM budget. |
| task-service | built from `infra/docker/task-service.Dockerfile` | base `node:24.19.0-alpine3.24` `sha256:d32cdf61…` | First-party; no registry tag exists to pin. Node 24 per root `engines.node`. |
| backup | built from `infra/docker/backup.Dockerfile` | base = the postgres digest above | Built FROM the database image so `pg_dump`/`pg_restore` major versions cannot skew. |

Debian package availability for the backup image (`age` 1.1.1-1, `awscli`
2.9.19-1, both in bookworm) verified via <https://sources.debian.org>, 2026-08-04.
Package versions are not hard-pinned in the Dockerfile because Debian point
releases move; instead the build **asserts** every required binary exists and fails
if not.

---

## 19. Full rollback — abandon the deployment

In this order, worst case:

```bash
curl -sS -X POST "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/deleteWebhook"  # stop traffic
ssh mk@<host> 'cd <repo>/infra && docker compose down'                              # stop services (keeps data)
ssh mk@<host> 'docker compose exec backup /usr/local/bin/backup.sh'                 # final backup FIRST
# Cloudflare: delete the hooks A/AAAA records
ssh mk@<host> 'sudo tailscale down'                                                 # then remove the device in the console
# Provider: destroy the VPS
# Revoke, in this order: Tailscale key, Cloudflare token, S3 key, GitHub App, bot token
```

**Take the final backup before destroying anything**, and keep the age identity —
without it, the backup you just took is noise. Do not delete the bucket until a
`verify-backup.sh` run against that final artifact exits 0.
