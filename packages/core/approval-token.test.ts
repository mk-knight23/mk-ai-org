/**
 * Approval token encoding, shape, and the Telegram transport seam.
 *
 * Split out of approval-service.test.ts, which covers the decision lifecycle. These
 * tests pin decision record D-0008: the token is base64url, not hex, because a 64-hex
 * token cannot fit Telegram's 64-byte callback_data alongside an action prefix.
 *
 * The encoding is the only thing that changed. Entropy, hashing and storage are asserted
 * here to be unaffected, because "we shortened the token" is exactly the kind of claim
 * that deserves a test rather than a comment.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { randomBytes } from 'node:crypto';
import { TOKEN_BYTES } from '../contracts/approval.ts';
import {
  APPROVAL_TOKEN_ALPHABET,
  APPROVAL_TOKEN_CHARS,
  APPROVAL_TOKEN_MAX_BYTES,
  CALLBACK_ACTION_PREFIX_RESERVE_BYTES,
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  digestsMatch,
  isWellFormedApprovalToken,
  mintApprovalToken,
} from './approval-service.ts';
import { sha256Hex } from './canonical-json.ts';
import { createApprovalFixture, requestFixtureApproval } from './test-support.ts';

test('requestApproval returns a base64url token and stores only its sha256', async () => {
  // Arrange
  const fixture = await createApprovalFixture();

  // Act
  const { approval, token } = await requestFixtureApproval(fixture);

  // Assert: length and alphabet, never a literal token (D-0008).
  assert.equal(token.length, APPROVAL_TOKEN_CHARS);
  assert.equal(APPROVAL_TOKEN_CHARS, 43, '32 bytes is 43 unpadded base64url characters');
  assert.match(token, APPROVAL_TOKEN_ALPHABET);
  assert.ok(!token.includes('='), 'base64url must carry no padding');
  assert.ok(
    !token.includes('+') && !token.includes('/'),
    'base64url must not use the standard alphabet',
  );
  assert.equal(isWellFormedApprovalToken(token), true);
  assert.equal(approval.token_hash, sha256Hex(token));
  assert.notEqual(approval.token_hash, token);

  // The raw token must appear in no column of the stored row.
  const rawRow = await fixture.harness.client.get<Record<string, unknown>>(
    'SELECT * FROM approvals WHERE id = ?',
    [approval.id],
  );
  assert.ok(!Object.values(rawRow ?? {}).some((value) => value === token));
  await fixture.harness.dispose();
});

test('a minted token fits a Telegram callback payload, and a hex token would not', async () => {
  // Arrange: the real invariant is prefix + token <= the transport limit. Derived from
  // the limit rather than hard-coded to 43, per D-0008.
  const token = mintApprovalToken();

  // Act
  const tokenBytes = Buffer.byteLength(token, 'utf8');
  const payloadBytes = tokenBytes + CALLBACK_ACTION_PREFIX_RESERVE_BYTES;

  // Assert
  assert.ok(
    tokenBytes <= APPROVAL_TOKEN_MAX_BYTES,
    `token is ${tokenBytes} bytes, budget is ${APPROVAL_TOKEN_MAX_BYTES}`,
  );
  assert.ok(
    payloadBytes <= TELEGRAM_CALLBACK_DATA_MAX_BYTES,
    `callback payload would be ${payloadBytes} bytes, limit is ${TELEGRAM_CALLBACK_DATA_MAX_BYTES}`,
  );

  // And the guard has teeth: the previous hex encoding blows the budget, so a revert
  // fails here at build time instead of surfacing as "the approval button does nothing".
  const hexToken = randomBytes(TOKEN_BYTES).toString('hex');
  assert.ok(
    Buffer.byteLength(hexToken, 'utf8') + CALLBACK_ACTION_PREFIX_RESERVE_BYTES >
      TELEGRAM_CALLBACK_DATA_MAX_BYTES,
    'this regression test would not catch a revert to hex',
  );
});

test('base64url encoding preserves the full 32 bytes of entropy and is not a truncation', async () => {
  // Arrange
  const token = mintApprovalToken();

  // Act
  const decoded = Buffer.from(token, 'base64url');

  // Assert: shorter STRING, identical ENTROPY. This is the claim D-0008 rests on.
  assert.equal(decoded.length, TOKEN_BYTES);
  assert.equal(TOKEN_BYTES, 32);
  assert.ok(token.length < TOKEN_BYTES * 2, 'base64url must be shorter than hex');
});

test('minted tokens are unique across many draws', async () => {
  // Arrange / Act
  const draws = new Set(Array.from({ length: 500 }, () => mintApprovalToken()));

  // Assert
  assert.equal(draws.size, 500);
});

test('isWellFormedApprovalToken rejects hex, padded, wrong-length and wrong-alphabet tokens', async () => {
  // Act / Assert
  assert.equal(isWellFormedApprovalToken(mintApprovalToken()), true);
  assert.equal(isWellFormedApprovalToken(randomBytes(TOKEN_BYTES).toString('hex')), false);
  assert.equal(isWellFormedApprovalToken(randomBytes(TOKEN_BYTES).toString('base64')), false);
  assert.equal(isWellFormedApprovalToken('A'.repeat(APPROVAL_TOKEN_CHARS - 1)), false);
  assert.equal(isWellFormedApprovalToken(`${'A'.repeat(APPROVAL_TOKEN_CHARS - 1)}+`), false);
  assert.equal(isWellFormedApprovalToken(''), false);
});

test('the token_hash column still stores a 64-character sha256 hex digest, not the token', async () => {
  // Arrange: token_hash and payload_hash carry CHECK (length(...) = 64). Those constrain
  // the HASH, which is sha256 hex and therefore 64 characters whatever the token encoding
  // is. This test pins that, because it is the one place the encoding change could have
  // silently broken persistence.
  const fixture = await createApprovalFixture();

  // Act
  const { approval, token } = await requestFixtureApproval(fixture);
  const row = await fixture.harness.client.get<{ token_hash: string; payload_hash: string }>(
    'SELECT token_hash, payload_hash FROM approvals WHERE id = ?',
    [approval.id],
  );

  // Assert
  assert.equal(token.length, 43, 'the token itself is now 43 characters');
  assert.equal(row?.token_hash.length, 64, 'the stored hash must remain 64 characters');
  assert.equal(row?.payload_hash.length, 64);
  assert.match(row?.token_hash ?? '', /^[0-9a-f]{64}$/);
  await fixture.harness.dispose();
});

test('the token_hash CHECK constraint rejects a raw token written into the hash column', async () => {
  // Arrange: proves the 64-character constraint is live and would catch anyone storing
  // the 43-character token where the hash belongs.
  const fixture = await createApprovalFixture();
  const token = mintApprovalToken();

  // Act / Assert
  await assert.rejects(
    fixture.harness.client.run(
        `INSERT INTO approvals (id, task_id, action, description, payload_hash, token_hash, state,
           requested_by, decided_by, reason, created_at, expires_at, decided_at)
         VALUES ('a2', ?, 'payment', 'd', ?, ?, 'pending', 'user-1', NULL, NULL, '2026-08-04', '2026-08-04', NULL)`,
        [fixture.taskId, '0'.repeat(64), token],
      ),
    /CHECK constraint failed/,
  );
  await fixture.harness.dispose();
});

test('digestsMatch compares equal-length digests and rejects mismatched lengths', async () => {
  // Act / Assert
  assert.equal(digestsMatch(sha256Hex('a'), sha256Hex('a')), true);
  assert.equal(digestsMatch(sha256Hex('a'), sha256Hex('b')), false);
  assert.equal(digestsMatch('abcd', sha256Hex('a')), false);
  assert.equal(digestsMatch('', ''), false);
});
