# D-0006 — Prohibited-provider patterns use explicit boundaries, not `\b`

Date: 2026-08-04 · Status: accepted · Owner: Agent 02 Security and Governance Director

> Vendor names are written as `<VENDOR>` placeholders throughout this record. Spelling them out
> would make this file itself a P0 violation — and the correct fix for that is to not write the
> literal, not to add the file to the exclusion list. Every exclusion is a blind spot, and the
> scanner already had to be stopped from excusing its own source once during this build.

## Context

`PROHIBITED_PROVIDER_PATTERNS` was frozen at Gate 0 using `\b` word boundaries, e.g.
`/\b<vendor>\b/`. Team D, while building the P0 scanner, tested the frozen helper directly and
found that **underscore is a word character**, so `\b` never fires between `_` and a letter.

Reproduced against the frozen helper before the fix — every one of these returned no match:

```
<VENDOR>_API_KEY=abc       -> []      for each of the four major western vendors
```

That is the exact shape a leaked credential takes in a `.env` file or a Docker Compose
`environment:` block — the highest-value thing the P0 gate exists to catch. The gate would have
reported PASS on a repository containing a western provider's key.

Team D mitigated it inside its own scanner by scanning each line twice — once raw, once with
`_ . - / \` flattened to spaces — and pinned the underlying flaw with a test asserting the *bad*
behaviour, deliberately designed to fail when the contract was fixed. That is the right way to
report a defect you do not own: mitigate locally, keep the flaw visible, and do not silently patch
someone else's frozen contract.

## Decision

Replace `\b` with explicit character-class boundaries in every pattern:
`(?<![a-z0-9])<vendor>(?![a-z0-9])`. This treats `_`, `-` and `.` as boundaries while still
refusing to match a vendor name embedded inside a longer word.

Verified after the fix:

| Input shape | Result |
|---|---|
| `<VENDOR>_API_KEY=abc`, for each western vendor | matched — the vendor token is returned |
| `<VENDOR>_<SERVICE>_ENDPOINT=x` | matched twice — both the vendor and the compound form |
| `DEEPSEEK_API_KEY=abc`, `MOONSHOT_API_KEY=abc` | correctly ignored — approved providers |
| a longer word containing a vendor substring | correctly ignored — no false positive |
| `deepseek-v4-flash`, `glm-4.7`, `qwen-long-latest` | correctly ignored |

## Consequences

- The P0 gate now catches the credential shape it was blind to. Repo-wide result after the fix:
  `scanned 144 file(s), excluded 6 path(s) by policy, skipped 0 / PASS`, exit 0.
- Team D's fail-on-fix canary fired immediately, as designed, and was updated to assert the fixed
  behaviour while keeping a named regression test for the underscore case.
- Two related defects were fixed at the same time, both the Program Director's own: the program
  board quoted a harness env-var name containing a vendor token (it now describes the names
  instead), and the secrets scanner's own test file contained a literal NUL byte, which made the
  scanner classify it as binary and skip it — an unscanned file inside the security test suite.
  The byte is now composed at runtime with `String.fromCharCode(0)`.
- Lesson worth keeping: several of this build's real defects were **the gate failing to police
  itself** — a scanner that skipped its own source, a test file silently excluded by an authoring
  artifact, a pattern set blind to its most important input shape, and this very document. Test the
  detector against its adversary, not only against the code it guards.
