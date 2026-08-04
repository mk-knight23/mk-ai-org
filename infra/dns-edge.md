# DNS and Edge Plan — MK AI Organization

**Owner:** Team B (B5 DNS / Edge)
**Date written:** 2026-08-04

> ## STATUS: PLAN ONLY — NOTHING HERE HAS BEEN APPLIED
>
> No DNS record in this document exists. No Cloudflare setting in this document
> has been changed. No zone has been touched. `CLOUDFLARE_API_TOKEN` and
> `CLOUDFLARE_ZONE_ID` are empty in this environment and no Cloudflare account
> was accessed while writing this.
>
> **Every record below is a proposal requiring explicit operator approval before
> it is created.** DNS changes are externally visible and, for a live domain, are
> effectively irreversible within the TTL window — a wrong record can bounce
> Telegram webhooks and inbound mail for as long as resolvers cache it.
>
> Apply them by hand in the Cloudflare dashboard, one at a time, verifying each
> with the command given. Do not bulk-apply with a script on the first pass.

---

## 1. The exposure decision this document encodes

The whole architecture has **one** public entry point. Everything else is
private. That is not a stylistic preference; it is what makes the rest of the
security model tractable — one hostname to rate-limit, one TLS chain to verify,
one place that validates the Telegram secret header.

| Surface | Reachability | How |
|---|---|---|
| `hooks.<domain>` — Telegram + n8n production webhooks | **PUBLIC** | Cloudflare proxied → Traefik → `task-service:8080` on `mk-edge` |
| n8n editor UI (5678) | private | `127.0.0.1` + `tailscale serve` |
| LiteLLM admin/API (4000) | private | `127.0.0.1` + `tailscale serve` |
| Postgres (5432) | private | `127.0.0.1` + `tailscale serve --tcp` |
| OpenClaw gateway (8787) | private | no host binding at all; `mk-internal` only |
| Coolify dashboard (8000, 6001, 6002) | private | `127.0.0.1`/tailnet — see the warning in §6 |
| SSH (22) | public but rate-limited | UFW `limit` + fail2ban + key-only |

### Surfaces that must NEVER get a public DNS record

`n8n.<domain>`, `litellm.<domain>`, `db.<domain>`, `coolify.<domain>`,
`openclaw.<domain>`, `admin.<domain>`, or any wildcard `*.<domain>` pointing at
the origin. A DNS record is a discovery aid for attackers even when the port is
firewalled. There is no operational need for any of them: the tailnet provides
MagicDNS names.

---

## 2. Records to be applied (PROPOSAL — REQUIRES APPROVAL)

Replace `<domain>` with the real apex domain and `<ORIGIN_IPV4>` /
`<ORIGIN_IPV6>` with the VPS addresses. `<ORIGIN_IPV6>` is omitted if the
provider gives no IPv6.

| # | Type | Name | Content | Proxy | TTL | Purpose |
|---|---|---|---|---|---|---|
| 1 | A | `hooks` | `<ORIGIN_IPV4>` | **Proxied (orange)** | Auto | The single public ingress |
| 2 | AAAA | `hooks` | `<ORIGIN_IPV6>` | **Proxied (orange)** | Auto | Same, over IPv6 |
| 3 | CAA | `@` | `0 issue "letsencrypt.org"` | n/a | Auto | Only Let's Encrypt may issue for this zone |
| 4 | CAA | `@` | `0 issue "pki.goog"` | n/a | Auto | Required if Cloudflare Universal SSL is left on — see note |
| 5 | TXT | `_dmarc` | `v=DMARC1; p=reject; rua=mailto:<report-addr>` | n/a | Auto | This zone sends no mail from the apex; reject spoofing |
| 6 | TXT | `@` | `v=spf1 -all` | n/a | Auto | Same reason. Adjust ONLY if the apex genuinely sends mail |
| 7 | TXT | `_dmarc.hooks` | `v=DMARC1; p=reject;` | n/a | Auto | Subdomain policy |

**Records 5–7 caveat:** if `<domain>` already sends transactional mail (the
`EMAIL_SMTP_HOST` / `EMAIL_FROM_ADDRESS` names exist in `.env.example`), then
`v=spf1 -all` **will break outbound mail delivery**. Confirm the existing SPF and
DMARC records first and merge rather than replace. This is exactly the kind of
change that must not be applied unreviewed.

**Record 4 caveat — UNVERIFIED:** whether Cloudflare Universal SSL currently
issues via Let's Encrypt, Google Trust Services (`pki.goog`), or SSL.com varies
by account and changes over time. This was not verified against a live account.
**Confirm the issuing CA in the Cloudflare SSL/TLS panel before adding any CAA
record**, because an incomplete CAA set silently blocks certificate renewal and
the failure appears weeks later as an expired certificate.

### Records deliberately NOT created

- No `A`/`AAAA` for `@` (apex). Nothing should reach the origin at the apex.
- No wildcard.
- No `_acme-challenge` CNAME unless DNS-01 is chosen in §5.

---

## 3. Cloudflare zone settings (PROPOSAL — REQUIRES APPROVAL)

| Setting | Value | Why |
|---|---|---|
| SSL/TLS encryption mode | **Full (strict)** | `Flexible` leaves origin traffic in plaintext; `Full` accepts any cert including a self-signed one, so a MITM between Cloudflare and the origin is undetected. Strict is the only mode that actually validates. |
| Always Use HTTPS | On | |
| Minimum TLS Version | 1.2 | 1.3 preferred; 1.2 is the floor. Telegram's webhook client supports 1.2+. |
| Opportunistic Encryption | On | |
| Automatic HTTPS Rewrites | Off | The ingress serves JSON, not HTML. Nothing to rewrite. |
| HSTS | On, `max-age=31536000`, includeSubDomains **OFF** | `includeSubDomains` on the apex would force HTTPS on subdomains that do not exist yet and cannot be undone within the max-age. Turn it on later, deliberately. |
| Browser Integrity Check | On | |
| Bot Fight Mode | **Off** | It challenges non-browser clients. Telegram's webhook POSTs are non-browser clients; this would break the bot. This is a real, commonly-hit trap. |
| Security Level | Medium | |
| Caching for `hooks.<domain>` | **Bypass** | Webhooks are POSTs with side effects. A cached webhook response is a correctness bug. |
| Development Mode | Off | |
| WebSockets | Off | Not needed by the ingress. |

### Cloudflare plan reality check

On the **Free** plan you get **1 rate limiting rule** and the counting period is
**10 s only** — verified at
<https://developers.cloudflare.com/waf/rate-limiting-rules/> (fetched
2026-08-04); Pro gets 2 rules and periods up to 1 min, Business 5 rules. That
single rule must therefore be spent on the highest-value target.

---

## 4. Rate limiting (PROPOSAL — REQUIRES APPROVAL)

**Spend the one free rule on the Telegram webhook path**, because it is the only
path an attacker can discover from outside and every request costs model tokens
against `MK_EMERGENCY_STOP` / the `$15` monthly hard stop in
`packages/contracts/budget.ts`.

```
Rule name : hooks-telegram-flood
Expression: (http.host eq "hooks.<domain>" and starts_with(http.request.uri.path, "/telegram"))
Period    : 10 s            # the only period available on Free
Requests  : 20
Action    : Block
Duration  : 60 s
```

Rationale for 20/10s: a real Telegram webhook delivers one update per message.
A human operator cannot exceed a couple per second. 20 per 10 s is roughly 10x
headroom over any legitimate burst while still capping a flood at ~120
requests/minute.

Additional protection that costs nothing on Free (use the 5 custom firewall
rules rather than rate limiting):

```
Rule : block-non-post-on-telegram
Expr : (http.host eq "hooks.<domain>"
        and starts_with(http.request.uri.path, "/telegram")
        and http.request.method ne "POST")
Action: Block
```

```
Rule : block-missing-telegram-secret-header
Expr : (http.host eq "hooks.<domain>"
        and starts_with(http.request.uri.path, "/telegram")
        and not any(http.request.headers.names[*] eq "x-telegram-bot-api-secret-token"))
Action: Block
```

> The header rule is **defence in depth, not the control.** `task-service` MUST
> still validate `X-Telegram-Bot-Api-Secret-Token` against
> `TELEGRAM_WEBHOOK_SECRET` in constant time, and MUST still check the sender
> against `TELEGRAM_ALLOWED_USER_IDS`. An edge rule that can be reconfigured in a
> dashboard is not an authentication boundary.
>
> **UNVERIFIED:** the exact expression syntax for testing header presence differs
> across Cloudflare's ruleset engine versions. Validate it in the Cloudflare
> expression editor's preview before enabling. Do not enable a rule you have not
> seen match a test request.

### Origin-side rate limiting is still required

Cloudflare can be bypassed by anyone who learns `<ORIGIN_IPV4>` (historical DNS
records, certificate transparency logs, a leaked error page). Therefore:

- `task-service` implements its own per-chat-id rate limit. Not optional.
- Optionally run `harden-server.sh --cloudflare-only`, which restricts inbound
  80/443 to Cloudflare's published ranges. **Read the warning:** it breaks
  ACME HTTP-01 validation, so you must switch to DNS-01 or Cloudflare Origin
  Certificates first. Applying it without that is a self-inflicted outage.

---

## 5. TLS chain

```
Telegram / caller
   │  TLS 1.2+, cert issued for hooks.<domain> by Cloudflare Universal SSL
   ▼
Cloudflare edge  (proxied, orange cloud)
   │  TLS, "Full (strict)" — Cloudflare validates the ORIGIN certificate
   ▼
Traefik on the VPS (managed by Coolify), port 443
   │  plain HTTP over the private mk-edge Docker network
   ▼
task-service:8080
```

Two viable options for the origin certificate. Pick one and record the choice:

**Option A — Let's Encrypt via Traefik/Coolify (default).** Needs inbound 80
reachable for HTTP-01. Simple, auto-renewing. Incompatible with
`--cloudflare-only` unless you move to DNS-01.

**Option B — Cloudflare Origin CA certificate.** A 15-year certificate that only
Cloudflare trusts. Works with `--cloudflare-only`, removes the ACME dependency
entirely, and means a direct-to-origin request gets a certificate error. Trade-off:
manual installation, and it is useless if you ever need to serve traffic without
Cloudflare in front.

Verification once applied:

```bash
# 1. The name resolves and is proxied (should return Cloudflare addresses, not the origin)
dig +short hooks.<domain> A

# 2. TLS terminates correctly and the chain is valid
curl -sS -o /dev/null -w 'http=%{http_code} tls=%{ssl_verify_result}\n' https://hooks.<domain>/healthz

# 3. Origin cert is what Cloudflare will accept in Full (strict)
openssl s_client -connect <ORIGIN_IPV4>:443 -servername hooks.<domain> </dev/null 2>/dev/null \
  | openssl x509 -noout -subject -issuer -dates

# 4. Telegram accepts the endpoint. This is the only test that actually matters.
#    Run it from a machine that has TELEGRAM_BOT_TOKEN in its environment.
curl -sS "https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/getWebhookInfo" | jq .
#    Expect: url == TELEGRAM_WEBHOOK_URL, last_error_message absent,
#    pending_update_count small and not growing.
```

> `setWebhook` is a **state-changing call against a third party** and it is what
> makes the bot live. It requires explicit operator approval and is listed as a
> gated step in `infra/DEPLOY.md`.

---

## 6. The Docker-bypasses-UFW problem — read this before opening anything

Docker inserts its own DNAT rules into the `nat` table, which are evaluated
**before** UFW's filter rules. A container published as `-p 8000:8000` is
reachable from the internet **even with `ufw default deny incoming`**.

This is not hypothetical here: **Coolify's installer publishes 8000, 6001 and
6002**, and by default it does so on all interfaces. If you install Coolify and
trust UFW, your admin dashboard is on the public internet.

`docker-compose.yml` avoids this for our own services by publishing every admin
port as `127.0.0.1:PORT:PORT`, which produces a loopback-only DNAT. Coolify is
not our compose file, so it needs the explicit mitigation in
`infra/coolify.md` §5 (`DOCKER-USER` chain rules).

Detection, any time, read-only:

```bash
sudo iptables -t nat -S DOCKER | grep DNAT | grep -v 127.0.0.1   # must print NOTHING
sudo ss -ltnp | grep -E ':(5432|4000|5678|8787|8000|8080|6001|6002)'  # all 127.0.0.1
```

`infra/preflight-check.sh` runs both of these as `docker.ufw_bypass` and
`ports.admin_*`.

---

## 7. Rollback

| Change | Rollback | Time to take effect |
|---|---|---|
| A/AAAA `hooks` | Delete the record | Up to the TTL; "Auto" on a proxied record is 300 s |
| Proxy on → off | Toggle the cloud grey | ~immediate, but exposes `<ORIGIN_IPV4>` permanently to anyone watching |
| SSL mode → Full (strict) | Revert to previous mode | Immediate |
| Rate limiting rule | Disable the rule | Immediate |
| CAA records | Delete | Up to TTL. **A wrong CAA blocks renewal silently**; the outage surfaces at expiry, not at apply time |
| HSTS | Setting off + `max-age=0` | **Not really reversible.** Browsers honour the cached max-age. Treat enabling HSTS as one-way. |
| SPF / DMARC | Restore the previous value | Up to TTL. A wrong SPF bounces mail immediately |
| Telegram `setWebhook` | `deleteWebhook`, then `setWebhook` to the old URL | Immediate |

**Irreversible or effectively irreversible:** HSTS `max-age`, and the disclosure
of `<ORIGIN_IPV4>` once the proxy has been off (it is archived by passive-DNS
services). Both require explicit approval.

---

## 8. Open questions the operator must answer before anything is applied

1. What is the actual apex domain? Does it already carry live mail (SPF/DMARC) or
   a website?
2. Cloudflare plan: Free, Pro, or Business? This determines how many rate
   limiting rules exist.
3. Origin certificate: Option A or Option B in §5?
4. Is `--cloudflare-only` wanted? If yes, §5 must be Option B.
5. Which report address for DMARC `rua`?
