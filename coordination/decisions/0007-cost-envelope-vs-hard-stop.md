# D-0007 — The $10–20 envelope is the expected cost, not the worst case

Date: 2026-08-04 · Status: accepted · Owner: Agent 00 Program Director

## Context

Team B costed the infrastructure and found that two numbers in the Phase 1 specification cannot
both be ceilings:

- The budget policy sets a **model** monthly hard stop of **$15**.
- The completion criteria require expected monthly cost of roughly **$10–20 total**.
- The infrastructure topology costs approximately **$10–11/month** (VPS, storage, Cloudflare,
  Tailscale). Compute pricing is **partially verified only** — the vendor's own pages render
  prices client-side and could not be read, so the compute figure comes from a secondary source
  dated 2026-08-02; storage, Cloudflare and Tailscale pricing is from the vendors' own docs.

If model spend ever reaches its hard stop, the true total is about **$26/month**, which is outside
the stated envelope. The two figures are not compatible as worst-case bounds.

## Decision

Read the $10–20 figure as the **expected** monthly cost under normal operation, and the $15 model
hard stop as a **worst-case ceiling** that normal operation should never approach. Both numbers
stay exactly as specified. `BUDGET` is not altered.

Rationale: the hard stop exists to prevent a runaway loop from producing a surprise bill. Its value
is deliberately far above expected spend, because a ceiling set at the expected value would trip
constantly during ordinary use and get raised or disabled — which is how budget guards die. An
event-driven system that is idle most of the time, with routine tasks targeted at $0.05 and heavy
tasks at $0.50, should land in the low single digits of dollars per month, giving an expected total
of roughly $11–16. That is inside the envelope.

## Consequences

- **Expected total: ~$11–16/month. Worst case at the hard stop: ~$26/month.** Both figures are
  stated in the final report. Quoting only the first would be the kind of convenient omission this
  program is built to avoid.
- The completion criterion "expected monthly cost remains approximately $10–20" is met **as an
  expectation only**. It has not been measured, because nothing is deployed and nothing has been
  billed — see the acceptance matrix, where this is recorded as `blocked`, not met.
- If the operator wants $20 to be a genuine hard ceiling on the total, the model hard stop must
  come down to roughly $8–9 and `BUDGET.MONTHLY_HARD_STOP_USD` must change. That is an operator
  decision about risk appetite, not an engineering one, so it is surfaced rather than made here.
  Team B wrote three resolution options into `infra/DEPLOY.md` §16.
- I did not unilaterally change an operator-specified number to make a criterion appear satisfied.
  Adjusting the budget contract so the arithmetic worked would have hidden a real conflict behind a
  passing checkbox.
