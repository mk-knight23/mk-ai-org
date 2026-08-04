# Risk Register — Phase 1

Owner: Agent 02 Security and Governance Director + Agent 00 Program Director.

| ID | Risk | Severity | Status | Mitigation in this build | Residual |
|---|---|---|---|---|---|
| R-01 | A western model gets configured as a fallback and nobody notices | P0 | Mitigated in repo | `PROHIBITED_PROVIDER_PATTERNS` + `scripts/scan-prohibited-providers.ts` exits non-zero on any hit; tests prove it catches a planted violation | Scanner must be wired into CI on the host; not yet running anywhere but locally |
| R-02 | An agent approves its own consequential action | P0 | Mitigated in code | `approval-service` rejects `decidedBy === requested_by`; red-team test asserts it | Never exercised against a real Telegram user |
| R-03 | Approval replay — a captured token reused later | P0 | Mitigated in code | One-time token, only `sha256(token)` stored, constant-time compare, single-use state, TTL from contract | Untested against a live webhook |
| R-04 | Payload swapped after approval (approve cheap, execute expensive) | P0 | Mitigated in code | Canonical-JSON `payload_hash` bound into the approval and re-verified at decision time | — |
| R-05 | Prompt injection in a task goal escalates privilege | High | Mitigated in code | Router is deterministic, not LLM-driven; goal text is inert data; red-team suite covers override/admin-mode/pre-approved phrasings | LLM-facing workers (Hermes/OpenClaw) not built — injection surface there is untested |
| R-06 | Runaway model loop burns the monthly budget | High | Mitigated in code | Iteration cap, execution timeout, context cap, monthly hard stop that blocks, max 1 concurrent expensive job, loop detection → quarantine | Real spend never observed; pricing for several models is `unverified` |
| R-07 | Fabricated pricing produces a false budget guarantee | High | Mitigated by design | Cost estimator **refuses to estimate** when a model's pricing is `unverified` instead of guessing | Budget confidence is only as good as the doc-verified subset |
| R-08 | Secret committed to the repo | High | Mitigated | `scripts/scan-secrets.ts` exits non-zero on findings, reports shape not value; `.env.example` holds names only; `.gitignore` excludes `.env*` | Needs a pre-commit hook on the host |
| R-09 | Admin dashboards exposed to the public internet | High | Designed, not applied | Compose keeps admin surfaces off `0.0.0.0`; two networks; Tailscale-only admin access | Nothing deployed — the real firewall state is unverified |
| R-10 | Postgres DDL, RLS and audit-immutability never executed | High | **Open** | Single-source DDL + dialect translator, drift test; SQLite used for logic tests | The production DDL has never been applied — first Gate 2 action (B-09) |
| R-11 | Lock-out during SSH hardening | High | Mitigated in script | `sshd -t` validation before reload, pre-flight refusal without a working key, idempotent guards | Script never executed against a host |
| R-12 | Restore path silently overwrites production | High | Mitigated in script | `restore.sh` targets an isolated scratch name by default; production requires `--confirm-production` | Never executed against real data |
| R-13 | Auto-update deploys a floating tag and breaks prod | Medium | Mitigated in code | Update pipeline rejects `latest`/floating tags; staging + parallel checks + operator promotion + auto-rollback | No real deploy ever performed |
| R-14 | Duplicate external action after a crash or webhook retry | High | Mitigated in code | Idempotency keys on tasks and events, dedupe on Telegram `update_id`, webhook always 200s, DLQ idempotent on event key | Exactly-once for real email send is unproven |
| R-15 | A "visual integration" is mistaken for a live one | High | Mitigated by process | `integrations` table + this repo's honesty rules classify every component; acceptance matrix caps every claim by evidence class | Requires discipline on every future report |
| R-16 | Single-operator bus factor on approvals | Medium | Accepted | Allowlist fails closed; empty list authorizes nobody | If the sole operator is unavailable, nothing consequential can proceed — intentional for Phase 1 |
| R-17 | 16 GB Mac cannot host the stack locally | Low | Accepted | Target is a VPS; local Docker absent anyway | Local rehearsal unavailable until Docker is installed |
