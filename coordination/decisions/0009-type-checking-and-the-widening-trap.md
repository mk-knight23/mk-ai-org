# D-0009 — Type checking is a gate, and the inferred-union widening trap is a standard

Date: 2026-08-05 · Status: accepted · Owner: Agent 01 Chief Architect

## Context

This repository ran for its entire Phase 1 build with **no type checking whatsoever**. Node 24+
executes `.ts` files by *stripping* types, which never checks them, so every type here was
documentation rather than enforcement. Nothing noticed, because 900+ tests passed.

Team I surfaced it in passing while closing B-18: it made `HealthDeps.endpoints` required, which
broke a call site in another package, and observed that `tsc` would have flagged it but "this repo
has no type-check step." That was the prompt to add one.

The first run found **8 real errors**, including:

- `packages/task-service/control.ts:173` — the exact missing-property break Team I predicted
- `packages/task-service/telegram-adapter.test.ts` — a fixture constructing an approve control with
  no approval token, which the B-17 work had just made impossible; the compiler found a caller that
  could previously have approved without a token
- `packages/reliability/retry.ts` — a member overriding `Error` without `override`
- fixtures whose declared shape did not match the scenario they claimed to exercise

None of these were visible to the test suite.

## Decision

1. `tsconfig.json` exists for **checking only** (`noEmit`). The project never compiles; Node runs the
   sources directly.
2. TypeScript is deliberately **not** a project dependency. CI installs it outside the workspace, so
   the zero-dependency invariant (no `node_modules`, no lockfile in the repo) still holds and is
   still asserted by its own CI step.
3. `erasableSyntaxOnly` is enabled. The no-`enum` / no-`namespace` / no-parameter-properties rule
   that every team was asked to honour by hand — and that I had been verifying with grep — is now
   machine-enforced. A convention a machine checks is a rule; one a human checks is a hope.
4. The type check is a **blocking CI step**, positioned before the test suite so a shape error is
   caught in seconds rather than after a full run.

## Standard: do not let object literals widen into a union

Two independent agents hit the identical trap in unrelated files — Team D in
`packages/gateway/eval-tasks.ts` and Team J in a webhook header fixture. That makes it a standard,
not two isolated fixes.

**The trap.** An array or union of object literals with *differing keys* makes TypeScript infer a
union in which the absent keys appear as `?: undefined`. The value type then includes `undefined`,
and the whole thing stops satisfying a `Record<string, T>` or a discriminated union it was meant to
match. The error surfaces far from the cause and reads as a wall of expanded types.

**The rule.** Annotate the literal at its definition so it is checked against the intended type
immediately, rather than inferred and widened:

```ts
// Trap: inferred union; absent keys become `?: undefined`
const tasks = [ { kind: 'a', x: 1 }, { kind: 'b', y: 2 } ];

// Rule: annotate at the definition, so the error lands where the mistake is
const tasks: readonly Task[] = [ { kind: 'a', x: 1 }, { kind: 'b', y: 2 } ];
```

**Corollary for test fixtures, which is where this bites hardest.** Model "absent" by *omitting the
key*, never by setting it to `undefined`. Team J's case was a webhook fixture representing "secret
header missing" as a present key with an undefined value — in a test whose entire subject was the
difference between those two states. Fixing the type exposed two genuinely untested branches,
including one where duplicate headers could smuggle a value past a check.

## Consequences

- A green test run is no longer sufficient evidence. Both gates must pass.
- Before trusting a clean type-check verdict, validate that the checker fires — Team J planted
  `const x: string = 42` and confirmed `TS2322` before reporting clean. That habit came directly
  from the NUL incident, where a detector nobody had watched fail reported success unconditionally.
- One suppression is permitted and justified: `packages/core/sql/pg-client.ts` cannot resolve `pg`,
  which is deliberately not installed. It uses `@ts-expect-error` rather than `@ts-ignore`, so if
  `pg` is ever installed the suppression itself becomes an error and asks to be removed.
- The checker only runs where CI runs, sees nothing at runtime, and a green type check says nothing
  whatsoever about behaviour.
