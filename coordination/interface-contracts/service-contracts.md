# Internal Service Contracts

Owner: Agent 01 Chief Architect. Status: **specified, not implemented as HTTP endpoints in Phase 1.**

The TypeScript files in `packages/contracts/` are authoritative for *shapes*. This document is
authoritative for *who may call whom*, and it exists because no single team owns the seams between
services. Nothing here has been exercised over a network — in Phase 1 these boundaries are
in-process function calls plus n8n nodes, and the HTTP surface is the Phase 2 lift.

## Trust topology

```
Telegram (public internet)
  │  only path in: HTTPS webhook, secret-token header, allowlisted sender
  ▼
OpenClaw gateway ──▶ Policy / Task / Approval Router
                          │
        ┌─────────────────┼──────────────────┬─────────────────┐
        ▼                 ▼                  ▼                 ▼
   n8n automation   Hermes worker     OpenCode worker   Reliability worker
        │                 │                  │                 │
        └─────────────────┴──────────────────┴─────────────────┘
                          ▼
              Chinese Model Gateway (LiteLLM)
                          ▼
        DeepSeek · Qwen · GLM · Kimi · MiniMax · Qianfan · local Qwen

   Authoritative state: Postgres + pgvector (reachable ONLY from the router and n8n)
```

Rules that follow from this topology:

1. **Only the router may write task state.** Workers report outcomes; they never transition a task
   themselves. This is what makes the state machine trustworthy.
2. **No worker holds a provider key.** Workers receive a LiteLLM *virtual key* scoped to a budget
   (`LITELLM_VKEY_HERMES`, `LITELLM_VKEY_OPENCODE`, `LITELLM_VKEY_N8N`). Provider keys exist only in
   the gateway's environment.
3. **No worker reaches Postgres directly.** Coding and content workers get no database credential
   at all — they cannot read the audit log, approvals, or memory.
4. **Only the router and n8n may create approvals**, and neither may decide one. Decisions arrive
   only from an allowlisted Telegram user.
5. **Nothing but the webhook is publicly reachable.** Admin surfaces (n8n UI, LiteLLM admin,
   Postgres, Coolify) are tailnet-only.

## Contract 1 — Task intake (Telegram/OpenClaw → Router)

Caller supplies an `EventEnvelope<TaskIntake>` (`packages/contracts/events.ts`) with type
`task.received`. The `idempotency_key` MUST be derived from the source event — for Telegram, from
the `update_id` — so that a Telegram retry cannot create a second task.

Router responsibilities, in order: validate the envelope → check emergency-stop → check budget →
classify intent/risk/worker/alias → create the task (idempotent) → create an approval if required
→ enqueue. Response is `{task_id, state, requires_approval}`.

Failure semantics: the webhook layer always answers Telegram with 200 even on internal failure,
because a non-200 triggers a Telegram retry and a retry that is not deduped becomes duplicate work.
Internal failures are recorded and dead-lettered, never surfaced as a non-200.

## Contract 2 — Worker dispatch (Router → any worker)

Worker receives `{task_id, goal, model_alias, budget_usd, max_iterations, deadline_seconds, workspace_dir}`.
It receives **no** credential beyond its scoped virtual key, and **no** infrastructure secret.

Worker returns `{task_id, outcome: 'success'|'failure'|'needs_approval', result, tokens_in, tokens_out, real_model, usd}`.
The router — not the worker — writes the cost ledger row and performs the transition. A worker
claiming `success` does not make a task complete; the router validates first.

## Contract 3 — Model call (any worker → LiteLLM)

Workers call **aliases** (`mk-fast`, `mk-routine`, `mk-research`, `mk-code`, `mk-code-fallback`,
`mk-reasoning`, `mk-vision`, `mk-voice`, `mk-local`) at `LITELLM_BASE_URL`. A raw provider model id
or a direct provider hostname appearing in worker code is a P0 policy violation, caught by
`scripts/scan-prohibited-providers.ts` for western providers and by the gateway's own alias tests
for approved-but-raw ids. Fallbacks are resolved inside the gateway, and every fallback target must
be in `ALLOWED_PROVIDERS`.

## Contract 4 — Approval round trip

`requestApproval` returns a raw one-time token **exactly once**; only `sha256(token)` is stored. The
approval binds a canonical-JSON `payload_hash`, so approving one payload approves nothing else. At
decision time the router re-hashes the payload it is about to execute and compares — a mismatch is
`payload_mismatch` and the action does not run. `decided_by` must differ from `requested_by`.

The card shown to the operator carries the **full** hash, not a truncation, because a truncated hash
is a hash an attacker can collide against cheaply.

## Contract 5 — Emergency stop

The stop flag is durable state, not process memory, so it survives a restart. While stopped: task
intake is refused, risky in-flight work is marked for safe cancellation, and read-only commands
(`/status`, `/health`, `/cost`, `/tasks`) continue to answer — an operator who has stopped the
system still needs to see it. `resume` is an explicit operator action and emits `emergency.resume`.

## Contract 6 — Audit

Every state change, approval decision, model call, cost record, policy violation and incident writes
an append-only `audit_log` row in the **same transaction** as the change it describes, so there is no
window in which a change exists without its audit record. The app role holds INSERT and SELECT only;
UPDATE and DELETE are revoked. **These grants have never been executed against a real Postgres —
see blocker B-09.**
