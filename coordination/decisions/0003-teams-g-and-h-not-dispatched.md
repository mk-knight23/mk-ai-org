# D-0003 — Teams G and H were not dispatched

Date: 2026-08-04 · Status: accepted · Owner: Agent 00 Program Director

## Context

The directive defines Team G (Hermes knowledge and content workers) and Team H (the coding
organization: OpenCode plus per-provider coding adapters, repository sandboxing, and coding
safety rails). It also forbids "fake agents that only write reports" and forbids presenting
proposed work as completed work.

Verified environment facts: Hermes is not installed as a running service (only a `~/.hermes`
directory of prior local state exists), no approved lightweight coding agent is installed,
`GITHUB_SANDBOX_PAT` is unset, and the model gateway has no credentials, so neither team could
call a model or execute a delegated task.

## Decision

Do not dispatch Teams G and H. Record the gap as blockers B-05 and B-06 and classify both
components `not_implemented` in the integration manifest.

## Consequences

- Two of the directive's §19 completion criteria — "Hermes completes a delegated task" and
  "coding worker completes a sandboxed branch task" — are honestly **NOT MET** rather than
  represented by interface stubs described as working.
- Phase 1 cannot be declared COMPLETE. It is PARTIALLY COMPLETE, which is the accurate answer.
- Rejected alternative: dispatching them to produce architecture documents and stub adapters.
  That would have added files and the appearance of coverage while adding zero executable
  capability, which is exactly the failure mode the directive prohibits.
- When credentials and a host exist, these teams are the natural first Wave-2 additions, and the
  worker boundary interfaces already defined by Team E give them a contract to build against.
