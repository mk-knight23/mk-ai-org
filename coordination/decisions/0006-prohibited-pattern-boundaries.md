# D-0006 — Prohibited-provider patterns use explicit boundaries, not `\b`

Date: 2026-08-04 · Status: accepted · Owner: Agent 02 Security and Governance Director

## Context

`PROHIBITED_PROVIDER_PATTERNS` was frozen at Gate 0 using `\b` word boundaries, e.g.
`/\bopenai\b/`. Team D, while building the P0 scanner, tested the frozen helper directly and
found that **underscore is a word character**, so `\b` never fires between `_` and a letter.

Reproduced against the frozen helper before the fix:

```
ANTHROPIC_API_KEY=abc  -> []
OPENAI_API_KEY=abc     -> []
GEMINI_API_KEY=abc     -> []
```

That is the exact shape a leaked credential takes in a `.env` file or a Docker Compose
`environment:` block — the highest-value thing the P0 gate exists to catch. The gate would have
reported PASS on a repo containing a western provider's key.

Team D mitigated it inside its own scanner by scanning each line twice — once raw, once with
`_ . - / \` flattened to spaces — and pinned the underlying flaw with a test asserting the *bad*
behaviour, deliberately designed to fail when the contract was fixed. That is the right way to
report a defect you do not own: mitigate locally, keep the flaw visible, do not silently patch
someone else's contract.

## Decision

Replace `\b` with explicit character-class boundaries in every pattern:
`(?<![a-z0-9])vendor(?![a-z0-9])`. This treats `_`, `-` and `.` as boundaries while still
refusing to match a vendor name embedded inside a longer word.

Verified after the fix:

```
ANTHROPIC_API_KEY=abc    -> ["anthropic"]
OPENAI_API_KEY=abc       -> ["openai"]
AZURE_OPENAI_ENDPOINT=x  -> ["openai","azure_openai"]
mistral_api_key=x        -> ["mistral"]
DEEPSEEK_API_KEY=abc     -> []          (approved provider, correctly ignored)
MOONSHOT_API_KEY=abc     -> []          (approved provider, correctly ignored)
openaid-tooling          -> []          (no false positive inside a longer word)
deepseek-v4-flash        -> []
glm-4.7                  -> []
```

## Consequences

- The P0 gate now catches the credential shape it was blind to. Repo-wide result after the fix:
  `scanned 144 file(s), excluded 6 path(s) by policy, skipped 0 / PASS`, exit 0.
- Team D's fail-on-fix canary fired immediately, as designed, and is being updated to assert the
  fixed behaviour while keeping a named regression test for the underscore case.
- Two related defects were fixed at the same time, both mine: the program board quoted a harness
  env-var name containing a vendor token (it now describes the names instead), and my scanner's
  own test file contained a literal NUL byte, which made the scanner classify it as binary and
  skip it entirely — an unscanned file in the security test suite. The byte is now composed at
  runtime with `String.fromCharCode(0)`.
- Lesson: three of this build's real defects were *the gate failing to police itself* — a scanner
  that skipped its own source, a test file excluded by an authoring artifact, and a pattern set
  blind to the most important input shape. Test the detector against its adversary, not only the
  code it guards.
