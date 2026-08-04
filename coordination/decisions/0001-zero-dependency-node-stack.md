# D-0001 — Zero-dependency Node stack for the Phase 1 core

Date: 2026-08-04 · Status: accepted · Owner: Agent 01 Chief Architect

## Context

The Phase 1 core had to be verifiable on the control machine before any server exists. The
machine has Node v26.5.0 and pnpm, but no Docker, no Postgres client, and no Python tooling
(`uv` absent, system Python 3.9).

## Decision

The core packages take **zero npm dependencies**. Node 26 executes TypeScript directly via type
stripping, ships a test runner (`node --test`), and ships `node:sqlite`, which together cover
types, tests, and a real database without an install step.

## Consequences

- The whole suite runs with one command and no lockfile, so a reviewer can reproduce every claim
  immediately and offline.
- No third-party supply-chain surface in the component that owns task state and approvals.
- Constraint on all teams: only **erasable** TypeScript syntax works. No `enum`, `namespace`,
  parameter properties, or decorators, because type stripping cannot compile them.
- The production Postgres adapter needs `pg`, which is therefore explicitly marked unverified and
  excluded from the tested path until it is installed on the host.
- Node 24+ becomes a hard runtime floor.
