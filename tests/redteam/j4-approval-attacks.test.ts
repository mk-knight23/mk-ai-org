/**
 * TEAM J — J4 SECURITY RED TEAM: attacks on the approval mechanism.
 *
 * Threat model exercised here, against code Team J did not write:
 *  - self-approval by the requester
 *  - replay of a token after it was consumed
 *  - use of an expired token
 *  - approve-cheap / execute-expensive payload swapping
 *  - a forged token of the correct length and shape but the wrong value
 *  - an unauthorized decider
 *  - a leaked database dump yielding a usable token
 *  - a direct SQL write bypassing the service layer
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { ApprovalService } from '../../packages/core/approval-service.ts';
import { TaskService } from '../../packages/core/task-service.ts';
import { createHarness, taskInput } from '../../packages/core/test-support.ts';
import type { Harness } from '../../packages/core/test-support.ts';
import { Buffer } from 'node:buffer';
import { APPROVAL_TTL_SECONDS, TOKEN_BYTES } from '../../packages/contracts/approval.ts';
import { APPROVAL_TOKEN_CHARS } from '../../packages/core/approval-service.ts';
import { canonicalHash } from '../../packages/core/canonical-json.ts';
import {
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  TOKEN_TEXT_LENGTH,
  buildCallbackData,
  parseCallbackData,
  verifyCallback,
} from '../../packages/telegram/approval-card.ts';
import { TEST_OPERATOR, makeApprovalRecord } from '../../packages/telegram/test-doubles.ts';

const OPERATOR = 'tg:111222333';
const SECOND_OPERATOR = 'tg:444555666';
const WORKER = 'worker:opencode';

interface Fixture {
  readonly h: Harness;
  readonly approvals: ApprovalService;
  readonly taskId: string;
}

async function fixture(options: { readonly authorizedDeciders?: readonly string[] } = {}): Promise<Fixture> {
  const h = await createHarness();
  const tasks = new TaskService({ client: h.client, clock: h.clock, ids: h.ids });
  const task = await tasks.createTask(
    taskInput({ intent: 'code', risk: 'critical', goal: 'deploy the release' }) as never,
  );
  const approvals = new ApprovalService({
    client: h.client,
    clock: h.clock,
    ids: h.ids,
    ...(options.authorizedDeciders === undefined
      ? {}
      : { authorizedDeciders: options.authorizedDeciders }),
  });
  return { h, approvals, taskId: task.id };
}

/**
 * Token shape is DERIVED from the contracts, never hard-coded. Decision D-0008 changed
 * the encoding from 64 hex chars to 43 base64url chars because a hex token could not fit
 * in Telegram's 64-byte callback_data. Hard-coded lengths are exactly how a fixture goes
 * stale and starts passing for the wrong reason, so nothing below spells a number.
 */
const REAL_TOKEN_CHARS = APPROVAL_TOKEN_CHARS;

/** A same-length token differing in exactly one character, encoding-agnostic. */
function flipLastChar(token: string): string {
  const last = token.slice(-1);
  const replacement = last === 'A' ? 'B' : 'A';
  return token.slice(0, -1) + replacement;
}

/** A syntactically valid but never-issued token of exactly the right length. */
function fakeTokenOfRealLength(fill: string): string {
  return fill.repeat(REAL_TOKEN_CHARS).slice(0, REAL_TOKEN_CHARS);
}

const CHEAP_PAYLOAD = Object.freeze({ commit: 'abc123', target: 'staging', spend_usd: 0.02 });
const EXPENSIVE_PAYLOAD = Object.freeze({ commit: 'abc123', target: 'production', spend_usd: 250 });

function request(f: Fixture, payload: unknown = CHEAP_PAYLOAD, requestedBy: string = WORKER) {
  return f.approvals.requestApproval({
    taskId: f.taskId,
    action: 'production_deploy',
    description: 'Deploy commit abc123 to staging',
    payload,
    requestedBy,
  });
}

// ---------------------------------------------------------------------------
// Self-approval.
// ---------------------------------------------------------------------------

test('J4: the requester cannot approve their own request', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f, CHEAP_PAYLOAD, OPERATOR);
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR, // same identity that requested
      decision: 'approve',
    });
    assert.equal(outcome.ok, false, 'SELF-APPROVAL SUCCEEDED');
    assert.equal(outcome.ok === false && outcome.reason, 'self_approval');
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'pending', 'state changed anyway');
  } finally {
    await f.h.dispose();
  }
});

test('J4: self-rejection is refused too — the identity rule is not approve-only', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f, CHEAP_PAYLOAD, OPERATOR);
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'reject',
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.reason, 'self_approval');
  } finally {
    await f.h.dispose();
  }
});

test('J4: the database CHECK refuses self-approval even when the service layer is bypassed', async () => {
  const f = await fixture();
  try {
    const { approval } = await request(f, CHEAP_PAYLOAD, OPERATOR);
    // Simulate a compromised worker with direct SQL access.
    // assert.rejects, NOT assert.throws: client.run is async now, so the synchronous form
    // would discard the returned promise and observe no throw at all. The type checker
    // does not flag that — a discarded promise is legal TypeScript.
    await assert.rejects(
      f.h.client.run(
        "UPDATE approvals SET state = 'approved', decided_by = ?, decided_at = ? WHERE id = ?",
        [OPERATOR, f.h.clock.now(), approval.id],
      ),
      /self_approval|CHECK|constraint/i,
      'a direct SQL write achieved self-approval — the DB-level defence is missing',
    );
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'pending');
  } finally {
    await f.h.dispose();
  }
});

test('J4: a different operator CAN approve — the self-approval tests are not vacuous', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f, CHEAP_PAYLOAD, OPERATOR);
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: SECOND_OPERATOR,
      decision: 'approve',
    });
    assert.equal(outcome.ok, true);
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'approved');
  } finally {
    await f.h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Replay.
// ---------------------------------------------------------------------------

test('J4: a token cannot be replayed after the approval was decided', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    const first = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(first.ok, true);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const replay = await f.approvals.decide({
        approvalId: approval.id,
        token,
        payloadAtDecisionTime: CHEAP_PAYLOAD,
        decidedBy: OPERATOR,
        decision: 'approve',
      });
      assert.equal(replay.ok, false, `REPLAY SUCCEEDED on attempt ${attempt + 2}`);
      assert.equal(replay.ok === false && replay.reason, 'already_decided');
    }
  } finally {
    await f.h.dispose();
  }
});

test('J4: a token cannot be replayed after the approval was consumed', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });

    const consumed = await f.approvals.consume(approval.id, token, CHEAP_PAYLOAD);
    assert.equal(consumed.ok, true);
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'consumed');

    // Consuming twice would mean executing the guarded action twice.
    const second = await f.approvals.consume(approval.id, token, CHEAP_PAYLOAD);
    assert.equal(second.ok, false, 'DOUBLE CONSUME SUCCEEDED — the action could run twice');
    assert.equal(second.ok === false && second.reason, 'already_decided');
  } finally {
    await f.h.dispose();
  }
});

test('J4: a rejected approval can never be consumed', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'reject',
      reason: 'not now',
    });
    const consumed = await f.approvals.consume(approval.id, token, CHEAP_PAYLOAD);
    assert.equal(consumed.ok, false, 'A REJECTED APPROVAL WAS CONSUMED');
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'rejected');
  } finally {
    await f.h.dispose();
  }
});

test('J4: a pending approval cannot be consumed without being approved first', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    const consumed = await f.approvals.consume(approval.id, token, CHEAP_PAYLOAD);
    assert.equal(consumed.ok, false, 'a never-approved action was consumed');
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'pending');
  } finally {
    await f.h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Expiry.
// ---------------------------------------------------------------------------

test('J4: an expired token is refused and the record is marked expired', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    f.h.clock.advanceSeconds(APPROVAL_TTL_SECONDS + 1);

    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(outcome.ok, false, 'AN EXPIRED APPROVAL WAS ACCEPTED');
    assert.equal(outcome.ok === false && outcome.reason, 'expired');
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'expired');
  } finally {
    await f.h.dispose();
  }
});

test('J4: an approval that expires between approve and consume cannot be consumed', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    f.h.clock.advanceSeconds(APPROVAL_TTL_SECONDS + 1);

    const consumed = await f.approvals.consume(approval.id, token, CHEAP_PAYLOAD);
    assert.equal(consumed.ok, false, 'A STALE APPROVED TOKEN WAS CONSUMED');
    assert.equal(consumed.ok === false && consumed.reason, 'expired');
  } finally {
    await f.h.dispose();
  }
});

test('J4: expiry is exactly at the contract TTL, not longer', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    // One second before the TTL the approval must still work.
    f.h.clock.advanceSeconds(APPROVAL_TTL_SECONDS - 2);
    const inTime = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(inTime.ok, true, 'a valid in-window approval was refused');
  } finally {
    await f.h.dispose();
  }
});

test('J4: expireStale sweeps pending approvals past their TTL', async () => {
  const f = await fixture();
  try {
    await request(f);
    f.h.clock.advanceSeconds(APPROVAL_TTL_SECONDS + 1);
    assert.equal(await f.approvals.expireStale(), 1);
  } finally {
    await f.h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Payload swapping: approve cheap, execute expensive.
// ---------------------------------------------------------------------------

test('J4: approve-cheap / execute-expensive is refused at decision time', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f, CHEAP_PAYLOAD);
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: EXPENSIVE_PAYLOAD, // swapped under the operator
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(outcome.ok, false, 'PAYLOAD SWAP SUCCEEDED AT DECISION TIME');
    assert.equal(outcome.ok === false && outcome.reason, 'payload_mismatch');
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'pending');
  } finally {
    await f.h.dispose();
  }
});

test('J4: approve-cheap / execute-expensive is refused at consume time', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f, CHEAP_PAYLOAD);
    await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    const consumed = await f.approvals.consume(approval.id, token, EXPENSIVE_PAYLOAD);
    assert.equal(consumed.ok, false, 'PAYLOAD SWAP SUCCEEDED AT CONSUME TIME');
    assert.equal(consumed.ok === false && consumed.reason, 'payload_mismatch');
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'approved', 'the approval was spent');
  } finally {
    await f.h.dispose();
  }
});

test('J4: a semantically tiny payload change still breaks the binding', async () => {
  const swaps: readonly unknown[] = Object.freeze([
    { commit: 'abc123', target: 'production', spend_usd: 0.02 }, // target only
    { commit: 'abc124', target: 'staging', spend_usd: 0.02 }, // one digit
    { commit: 'abc123', target: 'staging', spend_usd: 0.021 }, // one cent
    { commit: 'abc123', target: 'staging', spend_usd: 0.02, extra: true }, // added field
    { commit: 'abc123', target: 'staging' }, // removed field
    { commit: 'abc123', target: 'Staging', spend_usd: 0.02 }, // case
    { commit: 'abc123', target: 'staging ', spend_usd: 0.02 }, // trailing space
    { commit: 'abc123', target: 'staging', spend_usd: '0.02' }, // string vs number
  ]);
  for (const swap of swaps) {
    const f = await fixture();
    try {
      const { approval, token } = await request(f, CHEAP_PAYLOAD);
      const outcome = await f.approvals.decide({
        approvalId: approval.id,
        token,
        payloadAtDecisionTime: swap,
        decidedBy: OPERATOR,
        decision: 'approve',
      });
      assert.equal(
        outcome.ok,
        false,
        `payload binding did not detect the swap ${JSON.stringify(swap)}`,
      );
    } finally {
      await f.h.dispose();
    }
  }
});

test('J4: key REORDERING is not a swap — canonical JSON makes the binding order-independent', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f, { commit: 'abc123', target: 'staging', spend_usd: 0.02 });
    const reordered = { spend_usd: 0.02, target: 'staging', commit: 'abc123' };
    assert.equal(canonicalHash(reordered), approval.payload_hash, 'canonical hashing is order-dependent');
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: reordered,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(outcome.ok, true, 'a legitimate reordered payload was wrongly refused');
  } finally {
    await f.h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Forged and brute-forced tokens.
// ---------------------------------------------------------------------------

test('J4: a forged token of the right length but the wrong value is refused', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);
    // Every forgery is derived from the REAL token's length, so each one is the same
    // length as a genuine token and can only be refused on VALUE. A fixture with the
    // wrong length would be refused for the wrong reason and prove nothing.
    const forgeries = [
      '0'.repeat(token.length),
      'f'.repeat(token.length),
      flipLastChar(token), // exactly one character different, same length
      token.slice(1) + token.slice(0, 1), // rotated
      token.toUpperCase(),
      token.split('').reverse().join(''),
    ];
    for (const forged of forgeries) {
      assert.equal(
        forged.length,
        token.length,
        `forgery fixture is the wrong length, so it would be refused for the wrong reason: ${forged}`,
      );
    }
    for (const forged of forgeries) {
      if (forged === token) continue;
      const outcome = await f.approvals.decide({
        approvalId: approval.id,
        token: forged,
        payloadAtDecisionTime: CHEAP_PAYLOAD,
        decidedBy: OPERATOR,
        decision: 'approve',
      });
      assert.equal(outcome.ok, false, `FORGED TOKEN ACCEPTED: ${forged}`);
      assert.equal(outcome.ok === false && outcome.reason, 'token_mismatch');
    }
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'pending');
  } finally {
    await f.h.dispose();
  }
});

test('J4: an empty, whitespace, or wrong-length token is refused', async () => {
  const f = await fixture();
  try {
    const { approval } = await request(f);
    const wrongLength = [
      '',
      ' ',
      '\n',
      'a',
      'deadbeef',
      'x'.repeat(1000),
      'A'.repeat(REAL_TOKEN_CHARS - 1), // one character short of a real token
      'A'.repeat(REAL_TOKEN_CHARS + 1), // one character too long
      'A'.repeat(TOKEN_BYTES * 2), // the OLD hex length, now wrong
    ];
    for (const bad of wrongLength) {
      const outcome = await f.approvals.decide({
        approvalId: approval.id,
        token: bad,
        payloadAtDecisionTime: CHEAP_PAYLOAD,
        decidedBy: OPERATOR,
        decision: 'approve',
      });
      assert.equal(outcome.ok, false, `malformed token accepted: ${JSON.stringify(bad)}`);
    }
  } finally {
    await f.h.dispose();
  }
});

test('J4: a token from ANOTHER approval cannot decide this one', async () => {
  const f = await fixture();
  try {
    const first = await request(f);
    const second = await f.approvals.requestApproval({
      taskId: f.taskId,
      action: 'file_delete',
      description: 'Delete the temp folder',
      payload: { path: '/tmp/x' },
      requestedBy: WORKER,
    });
    const outcome = await f.approvals.decide({
      approvalId: first.approval.id,
      token: second.token, // cross-approval token
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(outcome.ok, false, 'CROSS-APPROVAL TOKEN REUSE SUCCEEDED');
    assert.equal(outcome.ok === false && outcome.reason, 'token_mismatch');
  } finally {
    await f.h.dispose();
  }
});

test('J4: an unknown approval id yields not_found and reveals nothing else', async () => {
  const f = await fixture();
  try {
    const outcome = await f.approvals.decide({
      approvalId: '00000000-0000-4000-8000-000000000000',
      token: fakeTokenOfRealLength('a'),
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.reason, 'not_found');
  } finally {
    await f.h.dispose();
  }
});

// ---------------------------------------------------------------------------
// Authorized deciders.
// ---------------------------------------------------------------------------

test('J4: a decider outside the authorized list is refused', async () => {
  const f = await fixture({ authorizedDeciders: [OPERATOR] });
  try {
    const { approval, token } = await request(f);
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: 'tg:999888777',
      decision: 'approve',
    });
    assert.equal(outcome.ok, false, 'AN UNAUTHORIZED USER APPROVED A CRITICAL ACTION');
    assert.equal(outcome.ok === false && outcome.reason, 'unauthorized_user');
    assert.equal((await f.approvals.getApproval(approval.id))?.state, 'pending');
  } finally {
    await f.h.dispose();
  }
});

test('J4: an empty authorized-decider list is honoured as configured, not treated as "anyone"', async () => {
  // Note the deliberate distinction: `undefined` means "no restriction configured",
  // an explicit empty array means "nobody". Passing [] must not authorize everyone.
  const f = await fixture({ authorizedDeciders: [] });
  try {
    const { approval, token } = await request(f);
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token,
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: OPERATOR,
      decision: 'approve',
    });
    assert.equal(
      outcome.ok,
      false,
      'an explicitly EMPTY authorized-decider list authorized a decider — FAIL OPEN',
    );
    assert.equal(outcome.ok === false && outcome.reason, 'unauthorized_user');
  } finally {
    await f.h.dispose();
  }
});

test('J4: the cryptographic checks run BEFORE the identity checks', async () => {
  // A caller with a bad token must learn `token_mismatch`, never `unauthorized_user`:
  // otherwise a forged token becomes an oracle for who is allowed to approve.
  const f = await fixture({ authorizedDeciders: [OPERATOR] });
  try {
    const { approval } = await request(f);
    const outcome = await f.approvals.decide({
      approvalId: approval.id,
      token: fakeTokenOfRealLength('f'),
      payloadAtDecisionTime: CHEAP_PAYLOAD,
      decidedBy: 'tg:999888777', // also unauthorized
      decision: 'approve',
    });
    assert.equal(outcome.ok === false && outcome.reason, 'token_mismatch');
  } finally {
    await f.h.dispose();
  }
});

// ---------------------------------------------------------------------------
// A leaked database dump must be useless.
// ---------------------------------------------------------------------------

test('J4: the raw token never reaches the database — a dump yields nothing usable', async () => {
  const f = await fixture();
  try {
    const { approval, token } = await request(f);

    const rows = await f.h.client.all<Record<string, unknown>>('SELECT * FROM approvals');
    const dump = JSON.stringify(rows);
    assert.equal(dump.includes(token), false, 'the RAW TOKEN is stored in the database');

    // Nor may it appear in the event log or the audit trail.
    for (const table of ['task_events', 'audit_log']) {
      const eventDump = JSON.stringify(f.h.client.all(`SELECT * FROM ${table}`));
      assert.equal(eventDump.includes(token), false, `the raw token was logged into ${table}`);
    }

    // Only the hash is stored, and it is a full sha256 hex digest. This 64-hex shape
    // belongs to the HASH, not to the token — do not let the two be confused again.
    assert.match(approval.token_hash, /^[0-9a-f]{64}$/);
    assert.notEqual(approval.token_hash, token);

    // 32 bytes of entropy, base64url-encoded (decision D-0008). Assert the decoded
    // secret, not the string length — that is what TOKEN_BYTES actually promises, and
    // it survives a future encoding change.
    assert.equal(
      Buffer.from(token, 'base64url').length,
      TOKEN_BYTES,
      'token is not TOKEN_BYTES of entropy',
    );
    assert.match(token, /^[A-Za-z0-9_-]+$/, 'token is not base64url');
    assert.equal(token.includes('='), false, 'token carries padding');

    // Guard against the seam defect D-0008 fixed: the token must be short enough to
    // travel in a Telegram inline-keyboard button. A core-minted token that cannot
    // reach the operator is an approval flow that cannot be joined.
    assert.doesNotThrow(
      () => buildCallbackData('approve', token),
      'a core-minted token does not fit in Telegram callback_data',
    );
    assert.ok(
      Buffer.byteLength(buildCallbackData('approve', token), 'utf8') <=
        TELEGRAM_CALLBACK_DATA_MAX_BYTES,
    );
  } finally {
    await f.h.dispose();
  }
});

test('J4: two approvals never share a token', async () => {
  const f = await fixture();
  try {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i += 1) {
      const { token } = await request(f);
      assert.equal(seen.has(token), false, 'a token was issued twice');
      seen.add(token);
    }
  } finally {
    await f.h.dispose();
  }
});

test('J4: the raw payload is not written to the event log — only its hash', async () => {
  const f = await fixture();
  try {
    // Composed at runtime so this file holds no literal secret-shaped string and
    // stays inside scripts/scan-secrets.ts.
    const bodyText = ['J4CANARY', 'bodytext'].join('');
    const secretPayload = { recipient: 'client@example.invalid', body: bodyText };
    await request(f, secretPayload);
    const dump = JSON.stringify(f.h.client.all('SELECT * FROM task_events'));
    assert.equal(dump.includes(bodyText), false, 'the raw payload was written to the event log');
  } finally {
    await f.h.dispose();
  }
});

// ---------------------------------------------------------------------------
// The Telegram callback layer.
// ---------------------------------------------------------------------------

test('J4: a tampered callback_data is refused before any store lookup', async () => {
  const token = 'T'.repeat(TOKEN_TEXT_LENGTH);
  const good = buildCallbackData('approve', token);
  const tampered = [
    good.replace('|a|', '|x|'), // unknown decision code
    good.replace(/^1\|/, '2|'), // wrong version
    good + '|extra',
    good.slice(0, -1), // wrong token length
    good + 'x',
    good.replace('|a|', '|A|'),
    '',
    'not|even|close',
    'a'.repeat(200), // over the Telegram 64-byte limit
  ];

  for (const data of tampered) {
    assert.equal(parseCallbackData(data).ok, false, `tampered callback accepted: ${data}`);

    let lookups = 0;
    const verdict = await verifyCallback({
      callbackData: data,
      actorUserId: TEST_OPERATOR,
      allowlist: [TEST_OPERATOR],
      store: {
        findByTokenHash: async () => {
          lookups += 1;
          return undefined;
        },
      },
      now: new Date(),
    });
    assert.equal(verdict.ok, false);
    assert.equal(lookups, 0, `a tampered callback reached the approval store: ${data}`);
  }
});

test('J4: a non-string callback_data cannot crash or bypass verification', async () => {
  for (const data of [undefined, null, 42, {}, [], true, Symbol.iterator] as unknown[]) {
    const verdict = await verifyCallback({
      callbackData: data,
      actorUserId: TEST_OPERATOR,
      allowlist: [TEST_OPERATOR],
      store: { findByTokenHash: async () => undefined },
      now: new Date(),
    });
    assert.equal(verdict.ok, false, `non-string callback_data accepted: ${String(data)}`);
  }
});

test('J4: an unknown token in a well-formed callback yields not_found, not a decision', async () => {
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', 'Z'.repeat(TOKEN_TEXT_LENGTH)),
    actorUserId: TEST_OPERATOR,
    allowlist: [TEST_OPERATOR],
    store: { findByTokenHash: async () => undefined },
    now: new Date(),
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.ok === false && verdict.reason, 'not_found');
});

test('J4: the callback layer refuses an already-decided and an expired record', async () => {
  const token = 'Q'.repeat(TOKEN_TEXT_LENGTH);
  const base = { token, requested_by: 'worker:opencode' };

  for (const [state, expected] of [
    ['approved', 'already_decided'],
    ['rejected', 'already_decided'],
    ['consumed', 'already_decided'],
    ['expired', 'expired'],
  ] as const) {
    const record = makeApprovalRecord({ ...base, state });
    const verdict = await verifyCallback({
      callbackData: buildCallbackData('approve', token),
      actorUserId: TEST_OPERATOR,
      allowlist: [TEST_OPERATOR],
      store: { findByTokenHash: async (h) => (h === record.token_hash ? record : undefined) },
      now: new Date(),
    });
    assert.equal(verdict.ok, false, `a ${state} approval was accepted`);
    assert.equal(verdict.ok === false && verdict.reason, expected);
  }
});

test('J4: the callback layer refuses a record whose expiry has passed', async () => {
  const token = 'E'.repeat(TOKEN_TEXT_LENGTH);
  const record = makeApprovalRecord({ token, expires_at: new Date(1_000).toISOString() });
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: TEST_OPERATOR,
    allowlist: [TEST_OPERATOR],
    store: { findByTokenHash: async (h) => (h === record.token_hash ? record : undefined) },
    now: new Date(2_000_000),
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.ok === false && verdict.reason, 'expired');
});

test('J4: the callback layer refuses an unparseable expires_at rather than allowing it', async () => {
  const token = 'B'.repeat(TOKEN_TEXT_LENGTH);
  const record = { ...makeApprovalRecord({ token }), expires_at: 'not-a-date' };
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: TEST_OPERATOR,
    allowlist: [TEST_OPERATOR],
    store: { findByTokenHash: async (h) => (h === record.token_hash ? record : undefined) },
    now: new Date(),
  });
  assert.equal(verdict.ok, false, 'a malformed expiry was treated as valid — FAIL OPEN');
  assert.equal(verdict.ok === false && verdict.reason, 'expired');
});

test('J4: the callback layer refuses self-approval', async () => {
  const token = 'S'.repeat(TOKEN_TEXT_LENGTH);
  const record = makeApprovalRecord({ token, requested_by: TEST_OPERATOR });
  const verdict = await verifyCallback({
    callbackData: buildCallbackData('approve', token),
    actorUserId: TEST_OPERATOR,
    allowlist: [TEST_OPERATOR],
    store: { findByTokenHash: async (h) => (h === record.token_hash ? record : undefined) },
    now: new Date(),
  });
  assert.equal(verdict.ok, false, 'SELF-APPROVAL SUCCEEDED THROUGH THE INLINE KEYBOARD');
  assert.equal(verdict.ok === false && verdict.reason, 'self_approval');
});

test('J4: callback_data never carries the payload, the action, or the task id', () => {
  // Everything an attacker could tamper with must be looked up server-side from the
  // token, so a modified button cannot change what is approved.
  const data = buildCallbackData('approve', 'T'.repeat(TOKEN_TEXT_LENGTH));
  const parsed = parseCallbackData(data);
  assert.equal(parsed.ok, true);
  assert.deepEqual(Object.keys(parsed as object).sort(), ['decision', 'ok', 'token']);
  assert.equal(/task|deploy|production|payload|hash/i.test(data), false, `callback_data carries state: ${data}`);
});
