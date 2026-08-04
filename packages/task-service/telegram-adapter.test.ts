/**
 * The Telegram seam, exercised against the real server: the dispatcher's
 * `TaskService`, its `ApprovalLookup`, and the `currentPayloadHash` resolver whose
 * failure mode must be a refusal.
 *
 * Types are erased at runtime in this repository (native TypeScript, no compiler
 * step), so these tests assert the SHAPE and the BEHAVIOUR rather than trusting a
 * type annotation nobody checks.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { TOKEN_BYTES } from '../contracts/approval.ts';
import {
  APPROVAL_TOKEN_CHARS,
  APPROVAL_TOKEN_MAX_BYTES,
  isWellFormedApprovalToken,
} from '../core/approval-service.ts';
import {
  TELEGRAM_CALLBACK_DATA_MAX_BYTES,
  buildCallbackData,
  parseCallbackData,
  verifyCallback,
} from '../telegram/approval-card.ts';
import { UNRESOLVABLE_PAYLOAD_HASH } from './routes.ts';
import {
  createApprovalLookup,
  createPayloadHashResolver,
  createTelegramTaskService,
} from './telegram-adapter.ts';
import { TEST_DECIDER, TEST_OPERATOR, TEST_SECRET, withHarness } from './test-support.ts';
import type { Harness } from './test-support.ts';

function clientFor(h: Harness): { baseUrl: string; secret: string } {
  return { baseUrl: h.base, secret: TEST_SECRET };
}

function decisionFor(intent: string, alias: string | null): Record<string, unknown> {
  return {
    intent,
    project: null,
    risk: 'low',
    worker: 'hermes',
    model_alias: alias,
    estimated_budget_usd: 0.05,
    requires_approval: false,
    approval_actions: [],
    refusal: null,
    flags: [],
    override_claims_ignored: [],
  };
}

test('the adapter exposes exactly the three methods the dispatcher calls', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    for (const name of ['submit', 'report', 'control']) {
      assert.equal(typeof (tasks as unknown as Record<string, unknown>)[name], 'function', name);
    }
  });
});

test('submit creates a task through HTTP and is idempotent per Telegram update', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    const submission = {
      operator: TEST_OPERATOR,
      goal: 'research barber tuition',
      decision: decisionFor('research', 'mk-research'),
      idempotency_key: 'telegram:update:900',
      source: 'telegram',
    };

    const first = await tasks.submit(submission as never);
    const second = await tasks.submit(submission as never);

    assert.equal(typeof first.task_id, 'string');
    assert.equal(first.task_id, second.task_id);
    assert.match(first.message, /queued/);

    const rows = h.services.client.get<{ n: number }>('SELECT COUNT(*) AS n FROM tasks');
    assert.equal(Number(rows?.n), 1);
  });
});

test('submit surfaces a refusal instead of inventing a task id', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    await h.post('/control/stop', { reason: 'drill' });
    await assert.rejects(
      () =>
        tasks.submit({
          operator: TEST_OPERATOR,
          goal: 'anything',
          decision: decisionFor('research', 'mk-research'),
          idempotency_key: 'telegram:update:901',
          source: 'telegram',
        } as never),
      /intake refused/,
    );
  });
});

test('report answers the reads it can and refuses to fake the ones it cannot', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));
    const status = await tasks.report({ kind: 'status', operator: TEST_OPERATOR });
    assert.match(status, /task-service/);

    const cost = await tasks.report({ kind: 'cost', operator: TEST_OPERATOR });
    assert.match(cost, /ledger_rows/);

    const agents = await tasks.report({ kind: 'agents', operator: TEST_OPERATOR });
    assert.match(agents, /no worker process has ever been dispatched/i);
  });
});

test('control stops and resumes the system, and refuses a token-less approval', async () => {
  await withHarness(async (h) => {
    const tasks = createTelegramTaskService(clientFor(h));

    const stopped = await tasks.control({ kind: 'emergency-stop', operator: TEST_OPERATOR });
    assert.match(stopped, /Emergency stop engaged/);
    assert.equal(((await (await h.get('/healthz')).json()) as Record<string, unknown>).stopped, true);

    const resumed = await tasks.control({ kind: 'resume', operator: TEST_OPERATOR });
    assert.match(resumed, /resumed/);

    const approve = await tasks.control({
      kind: 'approve',
      operator: TEST_DECIDER,
      taskId: 'whatever',
    });
    assert.match(approve, /one-time token/);
    assert.match(approve, /no token-less decision path/);
  });
});

test('the payload-hash resolver returns a real sha256, and a refusal sentinel otherwise', async () => {
  await withHarness(async (h) => {
    const resolve = createPayloadHashResolver(clientFor(h));
    const created = await h.post('/tasks', {
      id: 'event-902',
      type: 'task.received',
      idempotency_key: 'telegram:update:902',
      task_id: null,
      actor: TEST_OPERATOR,
      occurred_at: new Date().toISOString(),
      payload: { goal: 'send the tuition reply', intent: 'email', source: 'telegram' },
    });
    const body = (await created.json()) as Record<string, unknown>;

    const hash = await resolve(String(body.task_id));
    assert.match(hash, /^[0-9a-f]{64}$/);

    const unknown = await resolve('00000000-0000-4000-8000-000000000000');
    assert.equal(unknown, UNRESOLVABLE_PAYLOAD_HASH);
    assert.equal(/^[0-9a-f]{64}$/.test(unknown), false, 'the sentinel must never pass as a hash');

    // An unreachable service is also a refusal, never an approval.
    const offline = createPayloadHashResolver({ baseUrl: 'http://127.0.0.1:1', secret: TEST_SECRET });
    assert.equal(await offline('any'), UNRESOLVABLE_PAYLOAD_HASH);
  });
});

test('the in-process ApprovalLookup finds a core-issued approval by its token hash', async () => {
  await withHarness(async (h) => {
    const created = await h.post('/tasks', {
      id: 'event-903',
      type: 'task.received',
      idempotency_key: 'telegram:update:903',
      task_id: null,
      actor: TEST_OPERATOR,
      occurred_at: new Date().toISOString(),
      payload: { goal: 'send the tuition reply', intent: 'email', source: 'telegram' },
    });
    const body = (await created.json()) as Record<string, unknown>;
    const token = String(body.approval_token);

    const lookup = createApprovalLookup(h.services.client);
    const tokenHash = createHash('sha256').update(token, 'utf8').digest('hex');
    const found = lookup.findByTokenHash(tokenHash);
    assert.ok(found !== undefined);
    assert.equal(found.id, String(body.approval_id));
    assert.equal(found.state, 'pending');
    assert.equal(found.requested_by, TEST_OPERATOR);

    // The binding this service serves is the one the verifier compares against.
    const resolve = createPayloadHashResolver(clientFor(h));
    assert.equal(await resolve(found.task_id), found.payload_hash);

    // Tampering with what would run breaks the binding, which is the whole point.
    h.services.client.run('UPDATE tasks SET goal = ? WHERE id = ?', ['different', found.task_id]);
    assert.notEqual(await resolve(found.task_id), found.payload_hash);
  });
});

/** Mints a real approval through the service and returns its one-time token. */
async function mintToken(h: Harness, updateId: number): Promise<{ token: string; taskId: string }> {
  const created = await h.post('/tasks', {
    id: `event-${updateId}`,
    type: 'task.received',
    idempotency_key: `telegram:update:${updateId}`,
    task_id: null,
    actor: TEST_OPERATOR,
    occurred_at: new Date().toISOString(),
    payload: { goal: 'send the tuition reply', intent: 'email', source: 'telegram' },
  });
  const body = (await created.json()) as Record<string, unknown>;
  return { token: String(body.approval_token), taskId: String(body.task_id) };
}

/**
 * The live guarantee that replaced this package's earlier canary.
 *
 * Decision D-0008: core mints the same 32 `randomBytes` as base64url instead of hex.
 * TOKEN_BYTES is unchanged, so entropy is unchanged at 256 bits — only the encoding is
 * denser, and those saved characters are what let a real token ride inside Telegram's
 * callback_data. Every budget below is DERIVED from the transport limit and from core's
 * own derived constants; nothing hard-codes 43 or 47, so widening TOKEN_BYTES or the
 * action prefix re-evaluates this test rather than silently invalidating it.
 */
test('a core-minted token fits Telegram callback data', async () => {
  await withHarness(async (h) => {
    const { token } = await mintToken(h, 904);

    // Shape comes from core's derived constant, not from a literal in this file.
    assert.equal(isWellFormedApprovalToken(token), true);
    assert.equal(token.length, APPROVAL_TOKEN_CHARS);
    assert.ok(Buffer.byteLength(token, 'utf8') <= APPROVAL_TOKEN_MAX_BYTES);

    // Entropy is pinned on this side of the seam too: it decodes back to 32 bytes.
    assert.equal(Buffer.from(token, 'base64url').byteLength, TOKEN_BYTES);

    // It fits a real callback payload, built by Team E's own function.
    const callbackData = buildCallbackData('approve', token);
    assert.ok(
      Buffer.byteLength(callbackData, 'utf8') <= TELEGRAM_CALLBACK_DATA_MAX_BYTES,
      'a real token must fit the transport limit',
    );

    // And it survives the round trip, so the button carries a usable token.
    const parsed = parseCallbackData(callbackData);
    assert.equal(parsed.ok, true);
    if (parsed.ok) {
      assert.equal(parsed.token, token);
      assert.equal(parsed.decision, 'approve');
    }
  });
});

/**
 * REGRESSION GUARD for D-0008, kept deliberately on this side of the seam as well as
 * Team C's: either package could regress independently. If core ever returns to hex,
 * this build fails here instead of the defect resurfacing in production as "the approval
 * button does nothing". The hex form is derived from a REAL minted token's own bytes, so
 * it is the same entropy in the other encoding — not a synthetic string.
 */
test('a hex encoding of the same entropy would exceed the callback budget', async () => {
  await withHarness(async (h) => {
    const { token } = await mintToken(h, 905);
    const sameEntropyAsHex = Buffer.from(token, 'base64url').toString('hex');

    assert.equal(Buffer.from(sameEntropyAsHex, 'hex').byteLength, TOKEN_BYTES, 'same entropy');
    assert.ok(
      Buffer.byteLength(sameEntropyAsHex, 'utf8') > APPROVAL_TOKEN_MAX_BYTES,
      'hex of 32 bytes must not fit the token budget',
    );
    assert.equal(isWellFormedApprovalToken(sameEntropyAsHex), false);
    assert.throws(() => buildCallbackData('approve', sameEntropyAsHex), /64-byte limit/);

    // Forced into a payload anyway, the verifier refuses it rather than half-accepting.
    const verdict = verifyCallback({
      callbackData: ['1', 'a', sameEntropyAsHex].join('|'),
      actorUserId: TEST_DECIDER,
      allowlist: [TEST_OPERATOR, TEST_DECIDER],
      store: createApprovalLookup(h.services.client),
      now: new Date(),
    });
    assert.equal(verdict.ok, false);
  });
});

/**
 * The end-to-end pass-through the incompatibility used to make impossible: a token this
 * service minted, carried in a real callback payload, verified by Team E's verifier
 * against this service's own payload-hash resolver — including the tampered case.
 */
test('a real token passes end to end through the adapter, callback data and verifier', async () => {
  await withHarness(async (h) => {
    const { token } = await mintToken(h, 906);
    const lookup = createApprovalLookup(h.services.client);
    const resolve = createPayloadHashResolver(clientFor(h));

    const found = lookup.findByTokenHash(createHash('sha256').update(token, 'utf8').digest('hex'));
    assert.ok(found !== undefined);

    const verdict = verifyCallback({
      callbackData: buildCallbackData('approve', token),
      actorUserId: TEST_DECIDER,
      allowlist: [TEST_OPERATOR, TEST_DECIDER],
      store: lookup,
      now: new Date(),
      currentPayloadHash: await resolve(found.task_id),
    });
    assert.equal(verdict.ok, true);
    if (verdict.ok) assert.equal(verdict.record.id, found.id);

    // The decision still has to be spent through the token-bearing HTTP route.
    const decided = await h.post(`/approvals/${found.id}/decide`, {
      token,
      decision: 'approve',
      decided_by: TEST_DECIDER,
    });
    assert.equal(decided.status, 200);
    assert.equal(((await decided.json()) as Record<string, unknown>).state, 'approved');

    // Swap what would run, and the same verifier refuses the same button.
    const { token: second } = await mintToken(h, 907);
    const secondFound = lookup.findByTokenHash(
      createHash('sha256').update(second, 'utf8').digest('hex'),
    );
    assert.ok(secondFound !== undefined);
    h.services.client.run('UPDATE tasks SET goal = ? WHERE id = ?', [
      'email somebody else entirely',
      secondFound.task_id,
    ]);
    const swapped = verifyCallback({
      callbackData: buildCallbackData('approve', second),
      actorUserId: TEST_DECIDER,
      allowlist: [TEST_OPERATOR, TEST_DECIDER],
      store: lookup,
      now: new Date(),
      currentPayloadHash: await resolve(secondFound.task_id),
    });
    assert.equal(swapped.ok, false);
    if (!swapped.ok) assert.equal(swapped.reason, 'payload_mismatch');
  });
});

test('a malformed token hash is not looked up at all', async () => {
  await withHarness(async (h) => {
    const lookup = createApprovalLookup(h.services.client);
    assert.equal(lookup.findByTokenHash('not-a-hash'), undefined);
    assert.equal(lookup.findByTokenHash(''), undefined);
  });
});
