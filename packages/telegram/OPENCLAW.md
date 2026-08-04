# OpenClaw integration — INTERFACE ONLY, NOT VERIFIED

**Status: UI/interface only. NOT verified against a running OpenClaw.**

OpenClaw is **not installed** in the environment this package was built in. Verified during
this build:

```
$ which openclaw docker
openclaw not found
docker not found
```

No OpenClaw gateway was started, no session was created, no prompt was ever sent to
OpenClaw, and no OpenClaw response was ever received. `openclaw-adapter.ts` is a typed
boundary plus an in-process fake. Its tests prove the **contract of the boundary** and
nothing whatsoever about OpenClaw itself.

`describeOpenClawReadiness()` returns `ready: false` unconditionally — even when every
environment variable is present — because configuration is not evidence. Flip that only
after a real health check has succeeded against a real gateway, and record the evidence in
`coordination/evidence/`.

Classification for the integration matrix: **not implemented — interface only, blocked on
OpenClaw not being installed.**

---

## What an operator must install and configure

### 1. The OpenClaw gateway

Install the OpenClaw gateway on the VPS (not on the MacBook) and bind it to loopback or the
Tailscale interface only. It must never be exposed to the public internet: the only client
is this package, running on the same host.

Set `OPENCLAW_GATEWAY_TOKEN` to a freshly generated random value. The adapter refuses to
construct without it. This package reads no environment variable itself — the process entry
point injects the value into `createHttpOpenClawClient({ gatewayToken })`.

Confirm reachability before anything else:

```
POST http://127.0.0.1:<gateway-port>/health
Authorization: Bearer $OPENCLAW_GATEWAY_TOKEN
```

`client.health()` must return `reachable: true` and a real version string. Until that
happens, treat every claim in this file as unproven.

### 2. Model gateway connection — alias endpoint only

OpenClaw must be pointed at the **LiteLLM alias endpoint**, never at a provider API and
never at a raw model id:

- `LITELLM_BASE_URL` — the LiteLLM base URL (e.g. `http://127.0.0.1:4000`)
- `LITELLM_VKEY_TELEGRAM` — the scoped virtual key issued to this channel

`createSession()` forwards `model_gateway_base_url` and a `model_alias` from
`MODEL_ALIASES` (`mk-fast`, `mk-routine`, `mk-research`, `mk-code`, `mk-code-fallback`,
`mk-reasoning`, `mk-vision`, `mk-voice`, `mk-local`). OpenClaw's own configuration must
contain **no provider credentials at all** — only the LiteLLM base URL and virtual key.
Provider keys live exclusively in LiteLLM. If a provider key appears in an OpenClaw config
file, the deployment is wrong.

The approved-provider policy is enforced upstream in `packages/contracts/models.ts`. Do not
add a provider override anywhere in OpenClaw's config.

### 3. Sessions and the isolated workspace

Every task gets its own session bound to one workspace directory:

- `HERMES_WORKSPACE_DIR` — root for research/content sessions
- `OPENCODE_WORKSPACE_DIR` — root for engineering sessions

Requirements:

- The workspace must be a dedicated directory, not a home directory and not a client repo
  checkout that also holds credentials.
- The gateway process must run as a non-root user that can read and write **only** that
  directory tree.
- Nothing in the workspace may contain a `.env` file, an SSH key, or a browser profile.
- Sessions must be closed (`closeSession`) when a task reaches a terminal state; a leaked
  session is a leaked filesystem handle.

Path arguments are never resolved by this package — no module in `packages/telegram/`
imports `node:fs` or `node:path`, and a test enforces that. Path confinement is therefore
entirely the gateway's responsibility, and it must be configured explicitly.

### 4. Safe-tool allowlist

`SAFE_TOOL_ALLOWLIST` in `openclaw-adapter.ts` is enforced **locally**, before a request
leaves this process:

```
read_file, write_file, list_directory, search_text, http_get, summarize
```

Anything else throws `tool_not_allowlisted` and never reaches the network. Shell, process
execution, credential access, and network-write tools are deliberately absent.

The gateway must be configured with the **same** allowlist, server side. A local allowlist
alone is a client-side check; the gateway is the enforcement point. If OpenClaw exposes a
shell tool by default, disable it in the gateway config and verify by calling
`client.listTools()` and comparing the result against `SAFE_TOOL_ALLOWLIST`.

### 5. Telegram channel

Do not connect OpenClaw to Telegram directly. All operator traffic flows through this
package's webhook (`webhook-server.ts`), which owns the allowlist, the shared-secret check,
update de-duplication, routing, and the approval gate. An OpenClaw session must never hold
a Telegram bot token, and OpenClaw must never be able to send an operator message on its
own — replies go out through the injected `TelegramTransport` only.

### 6. Health check and go-live order

1. Start the gateway; confirm `client.health().reachable === true`.
2. Confirm `client.listTools()` matches `SAFE_TOOL_ALLOWLIST` exactly.
3. Create one session against a scratch workspace with a single low-risk goal.
4. Confirm the model call appears in LiteLLM's logs against an **alias**, with an approved
   provider, and that the cost is recorded.
5. Attempt a denied tool and confirm the **gateway** refuses it (not just this client).
6. Attempt to read a path outside the workspace and confirm the gateway refuses it.
7. Only then change the integration-matrix status, and attach the transcript as evidence.

## Environment variables (NAMES only)

| Name | Purpose |
| --- | --- |
| `OPENCLAW_GATEWAY_TOKEN` | Bearer token for the local gateway |
| `LITELLM_BASE_URL` | Model gateway base URL (alias endpoint) |
| `LITELLM_VKEY_TELEGRAM` | Scoped virtual key for this channel |
| `HERMES_WORKSPACE_DIR` | Isolated workspace for research/content sessions |
| `OPENCODE_WORKSPACE_DIR` | Isolated workspace for engineering sessions |

No value for any of these existed in this environment. None is read by this package
directly; all are injected by the process entry point.

## What is NOT done

- No OpenClaw gateway was installed, started, or contacted.
- No session, prompt, tool call, or health check has ever run against real OpenClaw.
- The server-side tool allowlist has never been verified.
- Workspace path confinement has never been verified.
- The LiteLLM alias wiring has never been exercised from OpenClaw.
