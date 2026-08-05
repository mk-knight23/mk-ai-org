# D-0010 — The typed `/approve` path is an automation fallback, not the operator path

Date: 2026-08-05 · Status: accepted · Owner: Agent 00 Program Director

## Context

Closing B-17 required `ControlRequest` to carry approval evidence, so Team E made it a discriminated
union: `approve`/`reject` require `{approvalId, token}`, while `cancel`/`emergency-stop`/`resume`
carry none because they spend no token. That makes a token-less approval **unrepresentable** rather
than merely discouraged, which is the right shape — the task service had already refused to expose a
token-less decision path, correctly calling it a bypass around the approval contract.

Team E then surfaced the consequence rather than leaving it implicit, and it is worth deciding
explicitly:

1. **Core stores only `sha256(token)` and returns the raw token exactly once.** Nothing in the
   Telegram layer can reconstruct a token from a task id. There is no source to quietly draw on —
   which is exactly the property that makes the approval binding trustworthy.
2. **The approval card deliberately never prints a token.** It carries the token inside the inline
   button's `callback_data`, where it is not visible as message text.
3. Therefore a human operator has **no way to obtain a token to type**. The typed grammar
   `/approve <task-id> <token>` is unusable by a human by construction.
4. **A typed token would persist in Telegram chat history. The button's does not.** Chat history is
   synced across devices, backed up, and searchable — a poor place for a credential, even a
   short-lived one.

## Decision

The inline button is **the** operator path. The typed `/approve` and `/reject` grammar exists as a
fallback for a caller that already holds a token — automation, or a future worker acting on an
approval it was issued — and is documented as such rather than presented to operators as an
alternative.

The card will **not** be changed to print a token in message text. That would move a live credential
into chat history to solve a problem no human currently has.

## Consequences

- The refusal message when a typed decision arrives without a usable token points the operator at
  the card button, which is the correct and only human path.
- The exposure window if a token ever does reach chat history is bounded but not zero: single-use,
  15-minute TTL, bound to one payload hash, and useless once consumed. Bounded is not the same as
  safe, which is why the button stays primary.
- **Open and deliberately unresolved:** no operator has ever typed `/approve`, and nobody has tested
  whether pasting a 43-character token is workable in practice. If a human path outside the button is
  ever genuinely needed — a button that fails to render, an old client — that is a UX design task,
  not a code change, and it must not be solved by printing tokens into messages.
- Recorded as risk R-22. Revisit if and when a real operator hits a case the button cannot serve.
