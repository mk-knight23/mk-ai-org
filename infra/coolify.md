# Coolify — Install, Harden, Operate

**Owner:** Team B (B3 Coolify)
**Date written:** 2026-08-04

> ## STATUS: UNVALIDATED HERE
>
> Coolify has **not** been installed, started, configured, or reached. Docker is
> not present on the authoring machine and no VPS exists. Nothing in this document
> has been executed. Every command is written from the official documentation
> (sources cited inline, fetched 2026-08-04) and must be verified on the real host
> the first time it runs.
>
> Facts taken from the official docs rather than memory:
> - Install command and minimum requirements:
>   <https://coolify.io/docs/get-started/installation>
> - Required ports: <https://coolify.io/docs/knowledge-base/server/firewall>
>
> Where a detail could not be confirmed from an official source it is marked
> **UNVERIFIED** rather than guessed.

---

## 1. Why Coolify is in this stack, and what it is *not* allowed to do

Coolify gives us Git-triggered deploys, a managed Traefik reverse proxy with
automatic TLS, container logs, and health status — without hand-rolling a CI
pipeline or an nginx config. On a box this small that is a real saving.

What it is **not** allowed to be:

- It is **not** the owner of `infra/docker-compose.yml`'s secrets. Provider API
  keys live in `infra/.env` (mode 0600) which only LiteLLM reads. Do not paste
  provider keys into Coolify's UI environment editor for other services; that
  undoes the least-privilege split the compose file exists to enforce.
- It is **not** a public surface. Its dashboard is an admin surface.
- It is **not** allowed to manage the `mk-internal` network or the `/opt/mk`
  bind-mount volumes. Those are declared in `docker-compose.yml` and owned there.

---

## 2. Prerequisites, in order

Do these first. Installing Coolify onto an unhardened box means its dashboard is
briefly on the public internet.

1. `infra/harden-server.sh` — including `--confirm-ssh-lockdown` and
   `--confirm-firewall`.
2. `infra/tailscale-setup.sh --confirm-join` — you need the tailnet **before**
   Coolify, so that its dashboard has a private path from the first minute.
3. Docker installed. Coolify's installer does this itself; if you install Docker
   separately, re-run `harden-server.sh` afterwards so the admin user is added to
   the `docker` group (the script warns and skips that step when the group does
   not yet exist).
4. `infra/preflight-check.sh` — `resources.*` and `tailnet.*` must be green.

**Resource reality check.** Coolify's documented minimum is **2 cores, 2 GB RAM,
30 GB disk**. Our own stack allocates 3712 MB via `mem_limit`. 2 + 3.7 GB plus the
host kernel does not fit in 4 GB. That is why `infra/DEPLOY.md` sizes for an
8 GB box and `preflight-check.sh` fails below 7000 MB.

---

## 3. Install

```bash
# Official installer. Read it before piping it to a shell — this is the one
# curl|bash in the whole build and it runs as root.
curl -fsSL https://cdn.coollabs.io/coolify/install.sh -o /tmp/coolify-install.sh
less /tmp/coolify-install.sh          # actually read it
sha256sum /tmp/coolify-install.sh     # record the digest in the deploy log
sudo bash /tmp/coolify-install.sh
```

> The docs give this as `curl -fsSL https://cdn.coollabs.io/coolify/install.sh | sudo bash`.
> Downloading first and reading it is the same operation with the review step
> restored. The install script is not version-pinned by the vendor, so **record
> its sha256 in the deploy log** — that digest is the only record of what actually
> ran on the box.

### Verify the install (do not skip)

```bash
docker ps --format '{{.Names}}\t{{.Status}}\t{{.Ports}}' | grep -i coolify
sudo ss -ltnp | grep -E ':(8000|6001|6002)'
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8000/     # expect 200 or 302
```

---

## 4. First-run registration — the 60-second window that matters

The first account created on a fresh Coolify becomes the instance owner. Until
that account exists, **anyone who can reach port 8000 can create it.**

1. Complete registration immediately after install, over the tailnet, using a
   password from a password manager.
2. Then, in Settings, **disable public registration** so no second account can be
   self-created.
3. Enable two-factor authentication on the owner account.

**UNVERIFIED:** the exact label and location of the registration toggle in the
current Coolify UI was not confirmed against a running instance. Find it before
you consider this step done; do not assume it defaulted to closed.

---

## 5. REQUIRED: stop Docker from bypassing UFW

This is the single most important step in this document.

Coolify publishes **8000** (dashboard), **6001** (realtime) and **6002**
(terminal). Docker writes DNAT rules into the `nat` table which are evaluated
**before** UFW's filter rules, so `ufw default deny incoming` **does not block
them**. Straight after install, your admin dashboard and a web terminal are
reachable from the internet.

Confirm the problem first — read-only:

```bash
sudo iptables -t nat -S DOCKER | grep DNAT | grep -v 127.0.0.1
sudo ss -ltnp | grep -E ':(8000|6001|6002)'
```

If either prints a non-loopback address, apply the mitigation. `DOCKER-USER` is
the chain Docker documents as the supported hook for exactly this, and it is
consulted before Docker's own accept rules.

```bash
# Substitute the real public interface name; find it with:  ip route get 1.1.1.1
PUBIF=eth0

for PORT in 8000 6001 6002; do
  sudo iptables -I DOCKER-USER -i "$PUBIF" -p tcp --dport "$PORT" -j DROP
done

# Allow the tailnet back in explicitly (DOCKER-USER is order sensitive: this must
# be INSERTED so it sits ABOVE the DROP rules).
for PORT in 8000 6001 6002; do
  sudo iptables -I DOCKER-USER -i tailscale0 -p tcp --dport "$PORT" -j RETURN
done

# Verify the ORDER, not just the presence. RETURN rules must come first.
sudo iptables -S DOCKER-USER
```

Then verify from **off** the tailnet — from your phone on mobile data, not from
your laptop:

```bash
curl -sS --max-time 5 -o /dev/null -w '%{http_code}\n' http://<ORIGIN_IPV4>:8000/
# expect a timeout or connection refused. A 200 or 302 means you are still exposed.
```

### Persistence — these rules do NOT survive a reboot

```bash
sudo apt-get install -y iptables-persistent   # prompts to save current rules
sudo netfilter-persistent save
sudo netfilter-persistent reload              # confirm it reloads cleanly
```

> **Gated step.** This is a firewall change. `packages/contracts/approval.ts`
> lists `firewall_change` in `ACTIONS_REQUIRING_APPROVAL`. It needs explicit
> operator approval and must be recorded in the deploy log.
>
> **Re-verify after every Coolify upgrade.** An upgrade can recreate containers
> and re-add publish rules. `infra/preflight-check.sh` catches a regression via
> `docker.ufw_bypass` and `ports.admin_*` — run it after every upgrade.

---

## 6. Private admin access over Tailscale only

`infra/tailscale-setup.sh` already runs `tailscale serve --https` for 8000, 6001
and 6002, so the dashboard is reachable at
`https://<hostname>.<tailnet>.ts.net:8000` with a real certificate and no public
DNS record.

**UNVERIFIED:** whether `tailscale serve --https` proxies Coolify's realtime
WebSocket on 6001 cleanly has not been tested. If the dashboard loads but live
logs or the terminal do not update, that is the likely cause. Fallbacks, in order
of preference:

1. Reach the ports directly on the node's tailnet IP (`http://100.x.y.z:8000`),
   with the `DOCKER-USER` RETURN rules from §5 permitting `tailscale0`. No serve
   proxy involved, so no WebSocket question.
2. SSH local forward as a break-glass path — this is why
   `harden-server.sh` deliberately leaves `AllowTcpForwarding yes`:
   ```bash
   ssh -N -L 8000:127.0.0.1:8000 -L 6001:127.0.0.1:6001 -L 6002:127.0.0.1:6002 mk@<host>
   ```

Do **not** solve a WebSocket problem by exposing 6001 publicly.

---

## 7. Git integration

Use a **GitHub App**, not a personal access token. An App is scoped per
repository, its installation can be revoked in one click, and it does not carry
your whole account's authority.

1. Coolify → Sources → GitHub → *Create GitHub App*.
2. Grant access to **only** the deployment repositories. Do not grant
   organisation-wide access.
3. Permissions: `Contents: read`, `Metadata: read`,
   `Pull requests: read` (only if PR previews are wanted),
   `Webhooks: write` (so Coolify can register the deploy hook).
   **No** `Administration`, **no** `Actions`, **no** `Packages`.

`GITHUB_SANDBOX_PAT` in `.env.example` is a *different* credential with a
*different* purpose — it is the fine-grained PAT that OpenClaw uses for sandbox
repositories. Do not reuse it for Coolify, and do not give the Coolify App
sandbox-repo access. Two credentials, two blast radii.

### Deploy webhook

Coolify registers an inbound webhook so GitHub can trigger deploys. That arrives
on 443 through the same public edge as everything else. Verify after setup:

```bash
# In the GitHub repo: Settings → Webhooks → recent deliveries. Expect 2xx.
# Then confirm a push actually triggers a build in the Coolify UI.
```

If deploys must not be automatic (recommended for production), configure the
production resource for **manual deploy only** and let webhooks drive staging
only. `production_deploy` is in `ACTIONS_REQUIRING_APPROVAL`.

---

## 8. Staging vs production separation

Two Coolify **Projects**, and the separation must be real, not cosmetic:

| | `mk-staging` | `mk-production` |
|---|---|---|
| Branch | `develop` (or per-PR) | `main` only |
| Deploy trigger | automatic on push | **manual only**, requires approval |
| `MK_ENV` | `staging` | `production` |
| Database | its **own** database — never the production one | production |
| Public hostname | `hooks-staging.<domain>` or tailnet-only (preferred) | `hooks.<domain>` |
| Telegram bot | a **separate** bot token | the real token |
| `MK_PREMIUM_MODELS_ENABLED` | `false` | `false` (per the frozen contract default) |
| Backups | not backed up | backed up nightly |

**Non-negotiable:** staging must never share `DATABASE_URL` with production. A
staging migration against the production database is a data-loss event with no
warning. Give staging its own database on the same server (cheap) and confirm the
two `DATABASE_URL` values differ before the first staging deploy.

**Recommendation:** keep staging tailnet-only with no public hostname at all.
Nothing about staging needs to be on the internet, and a staging endpoint is a
second attack surface with weaker credentials.

---

## 9. SSL

Coolify manages Traefik, which obtains Let's Encrypt certificates automatically
when a domain is attached to a resource and ports 80/443 are reachable.

1. Attach `hooks.<domain>` to the production `task-service` resource.
2. Coolify/Traefik requests a certificate via HTTP-01 on port 80.
3. Cloudflare must be in **Full (strict)** mode so it validates that certificate.
   See `infra/dns-edge.md` §5.

Verify:

```bash
curl -sSI https://hooks.<domain>/healthz | head -1
openssl s_client -connect hooks.<domain>:443 -servername hooks.<domain> </dev/null 2>/dev/null \
  | openssl x509 -noout -issuer -dates
```

Two traps:

- Running `harden-server.sh --cloudflare-only` blocks direct inbound 80, which
  **breaks HTTP-01**. Use DNS-01 or a Cloudflare Origin Certificate instead
  (`dns-edge.md` §5 Option B).
- Let's Encrypt rate limits are per registered domain and are easy to hit while
  fiddling. Use their staging endpoint while experimenting.

---

## 10. Logs and health

```bash
# Our stack, not Coolify's abstraction over it — this is always available:
docker compose -f /path/to/infra/docker-compose.yml ps
docker compose -f /path/to/infra/docker-compose.yml logs -f --tail=200 task-service
docker inspect --format '{{.State.Health.Status}}' mk-postgres mk-litellm mk-n8n mk-openclaw mk-task-service mk-backup
```

Log rotation is set by `docker-compose.yml`'s `x-logging` anchor (json-file,
10 MB x 3 per service). Coolify-managed containers use **Coolify's** defaults, not
ours, so check them:

```bash
docker inspect --format '{{.Name}} {{.HostConfig.LogConfig}}' $(docker ps -q)
```

Any container showing no `max-size` will grow without bound on a disk shared with
Postgres. Fix it in Coolify's resource settings.

### Health signals that actually mean something

| Signal | Where | Meaning if bad |
|---|---|---|
| `mk-backup` health | `docker inspect` | No successful backup in 36 h. The healthcheck reads `state/last-success`, so this catches a silent cron failure — the failure mode that otherwise goes unnoticed for months. |
| `mk-litellm` health | `/health/readiness` | Gateway cannot reach Postgres; every model call is failing. |
| `mk-postgres` health | `pg_isready` | Authoritative state unavailable. |
| Coolify deploy status | dashboard | A deploy failed; the previous container may still be serving. |

Coolify's dashboard health indicator reflects **container** state. A container can
be "running" with a failing healthcheck and a broken app. Trust the healthchecks
in `docker-compose.yml`, and `infra/preflight-check.sh`, over a green dot.

---

## 11. Upgrades

1. Verify a recent backup exists: `infra/verify-backup.sh` must exit 0.
2. Note the current Coolify version.
3. Upgrade from the dashboard (or the documented CLI path).
4. **Re-run §5's verification.** An upgrade recreates containers and can re-add
   public publish rules.
5. `infra/preflight-check.sh` — `docker.ufw_bypass` and every `ports.admin_*`
   must be PASS.
6. Confirm the deploy pipeline still works by deploying **staging** first.

Rollback: Coolify keeps previous deployments and can redeploy an earlier commit.
For Coolify **itself**, rollback is reinstalling the prior version; treat a
Coolify upgrade as a change that needs a backup taken first.

---

## 12. What is NOT validated in this document

- No Coolify install has been performed. No dashboard has been seen.
- The registration-disable toggle location (§4) is UNVERIFIED.
- WebSocket behaviour of `tailscale serve` on 6001 (§6) is UNVERIFIED.
- No GitHub App has been created; the permission list is derived from the
  principle of least privilege, not from a working installation.
- No certificate has been issued. No deploy has run. No log has been read.
- The `DOCKER-USER` rule ordering in §5 is written from Docker's documented
  behaviour and has not been executed.
