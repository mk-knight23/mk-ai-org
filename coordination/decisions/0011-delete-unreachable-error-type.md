# D-0011 — Delete `RetryExhaustedError` rather than adopt it

Date: 2026-08-05 · Status: accepted · Owner: Agent 00 Program Director

## Context

A type-check pass revealed that `RetryExhaustedError` in `packages/reliability/retry.ts` had no test
coverage. I asked Team I to cover it, describing it as "the public throw-path of the retry module —
the thing every caller catches when retries are exhausted."

**That description was wrong, and Team I checked rather than accepting it.** A grep showed nothing in
the repository constructs the class. `runWithRetry` returns a `RetryOutcome`, and every caller —
including `supervisor.ts`, the only in-repo consumer — inspects `outcome.ok`. The class is an
exported convenience that no caller has ever adopted: unreachable code.

Team I wrote the six tests, then reported the finding and explicitly declined to add a throwing
helper to make my description true, on the grounds that new public API is not a test-coverage
decision. It escalated the choice instead.

## Decision

Delete the class and its tests. Do not add `unwrapOrThrow`.

## Reasoning

- The result-type pattern (`RetryOutcome` + `outcome.ok`) is the module's established idiom and every
  caller uses it consistently.
- A throwing helper would introduce a **second** error-handling idiom for the same operation. Every
  future caller would then face a choice with no principle behind it, and the two paths would drift
  apart in behaviour and coverage.
- Nothing wanted the throwing form across the entire build. That is the strongest available evidence
  it is not needed.
- This is a monorepo with no external consumers, so there is no compatibility argument for keeping a
  dead export.
- **Dead exported code is worse than absent code.** It looks like intended API, so eventually someone
  adopts it, and at that point a second idiom becomes load-bearing without anyone having decided it
  should be.

## Consequences

- The reliability suite's test count drops. That reduction is **correct** and is recorded in the
  status file so it is not later misread as lost coverage. Preserving tests by keeping dead code
  alive would be the tail wagging the dog.
- The five `TimeoutError` tests stay. That type is genuinely used, and Team I found something real
  while writing them: `isTimeoutError` is stricter than the `{name: 'TimeoutError'}` shape-match that
  `circuit-breaker.test.ts` relies on, so a look-alike error would satisfy one and be rejected by the
  other.
- `RestartFailedError` stays module-private and unexported. Its `failure_class = 'retryable'` field is
  load-bearing — it is what makes a failed restart retryable and therefore what makes bounded restart
  work — but it will be pinned **behaviourally** rather than by exporting a private type to observe
  it. Exporting something to suit a test changes the public surface for the convenience of the test,
  which is backwards.

## The generalisable point

Two agents this session were asked to do work premised on a claim about the code, and both checked
the claim first. Team I found this class was unreachable; earlier, Team D measured whether its own
defensive second scan pass still earned its keep and deleted it on finding zero gain. Coverage and
defensive code are both easy to add and socially awkward to remove, which is precisely why removing
them needs to be an explicit, recorded decision rather than something nobody gets around to.
