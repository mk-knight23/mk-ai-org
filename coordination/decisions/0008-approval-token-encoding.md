# D-0008 — Approval tokens are base64url, not hex

Date: 2026-08-04 · Status: accepted · Owner: Agent 01 Chief Architect

## Context

Found by the Task Service engineer while wiring core's `ApprovalService` to the Telegram layer, and
independently reproduced before deciding:

- Core mints the one-time approval token as **64 hex characters** (32 random bytes, hex-encoded).
- Telegram's `callback_data` is limited to **64 bytes total**, and the callback payload also needs an
  action prefix.
- Result, verified directly against `packages/telegram/approval-card.ts`:

```
core hex (64)     -> REJECTED: callback_data exceeds the Telegram 64-byte limit
base64url (43)    -> callback_data bytes = 47   FITS
```

So a core-issued token **cannot travel in an inline-keyboard button**. The approval flow is complete
on both sides and cannot be joined. Both packages are individually correct and fully tested; the
defect lives only in the seam, which is exactly where a parallel build hides its integration bugs.

## Decision

Core encodes the token as **base64url** rather than hex. `TOKEN_BYTES` stays 32.

This is purely an encoding change: 32 random bytes is 256 bits of entropy in either encoding, so
nothing about the security properties moves. Hex simply spends 64 characters to carry what base64url
carries in 43, and the 21 characters saved are what make it fit inside Telegram's limit.

## Alternatives rejected

- **Truncate the hex token to fit.** Would silently cut entropy — 51 characters of hex is 204 bits,
  and worse, it invites the same "just trim it" reasoning next time. Never trade entropy for a
  formatting constraint.
- **Send a short opaque id in the callback and look the token up server-side.** Workable, but it
  makes the button a *bearer of identity* rather than a bearer of the secret, so any allowlisted user
  who can guess or replay an id becomes a candidate approver. The current design deliberately puts
  the secret in the button and the identity check alongside it.
- **Keep hex and give Telegram a different token.** Two token formats for one approval doubles the
  surface where they can diverge, and the hashing, storage and comparison paths would need to handle
  both.

## Consequences

- `packages/core/approval-service.ts` changes its encoding; storage still holds only
  `sha256(token)`, and the comparison stays constant-time.
- The change is caught by tests on both sides, and it was pinned by a test rather than worked around
  when it was found — so a regression to hex will fail the build rather than reappearing as a runtime
  "approval button does nothing".
- Lesson matching D-0005: both defects were **contract seams**, not implementations. A frozen
  contract that specifies a byte count but not an encoding leaves exactly this gap, and freezing
  interfaces before any two components have actually been joined is what produces it.
