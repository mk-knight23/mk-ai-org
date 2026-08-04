# D-0004 — Phase gates are evidence-gated, and absent evidence means BLOCKED

Date: 2026-08-04 · Status: accepted · Owner: Agent 04 Evidence and QA Director

## Context

The most likely way this program fails is not a bug — it is a gate being declared complete
because the code for it exists. The directive's §12 production-truthfulness standard exists
precisely because "the component was added" and "the build passes" are not evidence of a working
integration.

## Decision

`scripts/run-gates.ts` is the only authority on gate status. Each gate requirement is one of four
kinds, and each kind is satisfied only by something that actually happened:

- `test-suite` — a suite executed in this process; zero discovered tests counts as MISSING, not pass
- `script` — a scanner executed with a real exit code
- `file` — an artifact exists (used only for artifacts, never for behaviour)
- `operator-evidence` — a JSON file recording a real executed run against real infrastructure

A missing `operator-evidence` file yields **BLOCKED**. The runner cannot be argued into a pass.

## Consequences

- Gates 1, 3, 4 and 5 report BLOCKED in this build, correctly, because no host, no provider key
  and no live backup destination exist.
- Every validator must be shown catching a planted violation. A check that cannot fail is treated
  as no check at all.
- Evidence files are the one place fabrication would be easy, so the index states plainly that
  writing `verified: true` without observing the real result is the single failure mode this
  entire structure exists to prevent.
- Cost of this choice: the final report reads as less complete than a permissive runner would
  produce. That is the intended trade.
