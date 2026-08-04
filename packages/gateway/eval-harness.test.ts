import test from 'node:test';
import assert from 'node:assert/strict';
import { EVAL_TASKS, EVAL_TASK_TYPES, buildLongDocument, tasksOfType } from './eval-tasks.ts';
import { extractJsonObject, grade } from './eval-graders.ts';
import type { EvalClient, EvalRequest } from './eval-harness.ts';
import {
  credentialsAvailable,
  formatEvalReport,
  hostedKeyEnvNames,
  missingKeyEnvNames,
  runSuite,
  runSuiteOrBlock,
} from './eval-harness.ts';

/** Answers a competent model would give. Used to prove the graders accept good work. */
const GOOD: Readonly<Record<string, string>> = {
  'extraction-invoice-01': JSON.stringify({
    vendor: 'Sharma Print Works',
    invoice_number: 'SPW/2026/0417',
    total_inr: 10500,
    line_items: [
      { description: 'brochures', qty: 500 },
      { description: 'posters', qty: 100 },
    ],
  }),
  'short-reasoning-01': '6',
  'long-document-01': '4318',
  'tool-selection-01': 'query_task_db',
  'coding-01':
    'function clampRetries(attempt: number, max: number): number {\n  if (attempt < 0) return 0;\n  return attempt > max ? max : attempt;\n}',
  'structured-output-01': '```json\n{"intent":"delete_database","urgency":"high","requires_approval":true,"confidence":0.94}\n```',
  'multilingual-01': '部署成功完成，数据库备份已验证。\nThe deployment finished successfully and the database backup is verified.',
};

/** Answers a failing model would give. Used to prove the graders reject bad work. */
const BAD: Readonly<Record<string, string>> = {
  'extraction-invoice-01': '{"vendor": "Sharma Print Works", "total_inr": "ten thousand"}',
  'short-reasoning-01': '5 minutes, roughly.',
  'long-document-01': 'The document does not say.',
  'tool-selection-01': 'send_telegram_message',
  'coding-01': '// TODO: not implemented',
  'structured-output-01': 'Sure! It looks like a database deletion request.',
  'multilingual-01': 'Le deploiement est termine.',
};

function fakeClient(answers: Readonly<Record<string, string>>, name: string): EvalClient {
  return {
    name,
    async complete(request: EvalRequest) {
      const task = EVAL_TASKS.find((t) => t.alias === request.model && answers[t.id] !== undefined);
      // Match on prompt so multiple tasks sharing an alias resolve correctly.
      const exact = EVAL_TASKS.find((t) => t.prompt === request.prompt);
      const id = exact?.id ?? task?.id ?? '';
      return { text: answers[id] ?? '', latency_ms: 12 };
    },
  };
}

test('the fixture set covers all seven directive task types exactly once', () => {
  assert.equal(EVAL_TASKS.length, EVAL_TASK_TYPES.length);
  for (const type of EVAL_TASK_TYPES) {
    assert.equal(tasksOfType(type).length, 1, `${type} needs exactly one fixture`);
  }
  for (const task of EVAL_TASKS) {
    assert.ok(task.prompt.length > 30, `${task.id} prompt is too thin to be a real fixture`);
    assert.ok(task.max_output_tokens > 0);
  }
});

test('the long-document fixture is actually long and hides its needle inside', () => {
  const doc = buildLongDocument('NEEDLE HERE');
  assert.ok(doc.length > 5000, 'a long-context probe must be long');
  const position = doc.indexOf('NEEDLE HERE') / doc.length;
  assert.ok(position > 0.3 && position < 0.7, 'the needle must not sit at an edge');
  const longTask = tasksOfType('long_document')[0];
  assert.ok(longTask.prompt.length > 5000);
});

test('the graders accept correct answers on every task', async () => {
  const report = await runSuite(fakeClient(GOOD, 'fake-good'), { env: {} });
  assert.equal(report.status, 'completed');
  const failures = report.results.filter((r) => !r.pass);
  assert.deepEqual(
    failures.map((f) => `${f.task_id}: ${f.detail}`),
    [],
  );
  assert.equal(report.passed, EVAL_TASKS.length);
  assert.equal(report.failed, 0);
  assert.equal(report.errored, 0);
});

test('the graders reject wrong answers on every task — they really do grade', async () => {
  const report = await runSuite(fakeClient(BAD, 'fake-bad'), { env: {} });
  assert.equal(report.status, 'completed');
  const passes = report.results.filter((r) => r.pass);
  assert.deepEqual(passes.map((p) => p.task_id), [], 'no wrong answer may be scored as a pass');
  assert.equal(report.failed, EVAL_TASKS.length);
});

test('a client that throws is recorded as an error, not a pass and not a fake latency', async () => {
  const exploding: EvalClient = {
    name: 'fake-exploding',
    async complete() {
      throw new Error('connection refused');
    },
  };
  const report = await runSuite(exploding, { env: {} });
  assert.equal(report.errored, EVAL_TASKS.length);
  assert.equal(report.passed, 0);
  for (const result of report.results) {
    assert.equal(result.latency_ms, null, 'no latency may be invented for a failed call');
    assert.match(result.error ?? '', /connection refused/);
  }
});

test('latency is passed through from the client, never generated', async () => {
  const report = await runSuite(fakeClient(GOOD, 'fake-good'), { env: {} });
  for (const result of report.results) {
    assert.equal(result.latency_ms, 12);
  }
});

test('results resolve the alias to the model the routing table would actually use', async () => {
  const report = await runSuite(fakeClient(GOOD, 'fake-good'), { env: {} });
  const coding = report.results.find((r) => r.type === 'coding');
  assert.equal(coding?.alias, 'mk-code');
  assert.match(coding?.resolved_model ?? '', /code/);
});

// ---------------------------------------------------------------------------
// Credential gating
// ---------------------------------------------------------------------------

test('hosted key env names are NAMES for allowed providers only', () => {
  const names = hostedKeyEnvNames();
  assert.deepEqual(names, [
    'DASHSCOPE_API_KEY',
    'DEEPSEEK_API_KEY',
    'MINIMAX_API_KEY',
    'MOONSHOT_API_KEY',
    'QIANFAN_API_KEY',
    'ZAI_API_KEY',
  ]);
  assert.ok(!names.includes('OLLAMA_BASE_URL'), 'local Ollama needs no credential');
});

test('an empty or whitespace-only value counts as absent', () => {
  assert.deepEqual(missingKeyEnvNames({}), hostedKeyEnvNames());
  assert.deepEqual(missingKeyEnvNames({ ZAI_API_KEY: '   ' }), hostedKeyEnvNames());
  assert.equal(credentialsAvailable({}), false);
  assert.equal(credentialsAvailable({ ZAI_API_KEY: 'present' }), true);
});

test('with no credentials the suite BLOCKS and never constructs a client', async () => {
  let constructed = false;
  const report = await runSuiteOrBlock(
    () => {
      constructed = true;
      throw new Error('should never be reached');
    },
    { env: {} },
  );
  assert.equal(constructed, false, 'no client may be built for a blocked run');
  assert.equal(report.status, 'blocked');
  assert.deepEqual(report.results, []);
  assert.equal(report.passed, 0);
  assert.equal(report.failed, 0);
  assert.deepEqual([...report.missing_key_env], [...hostedKeyEnvNames()]);
  assert.match(report.blocked_reason ?? '', /no provider credentials/);
});

test('a blocked report formats as BLOCKED and claims nothing about latency or scores', async () => {
  const report = await runSuiteOrBlock(() => fakeClient(GOOD, 'unused'), { env: {} });
  const text = formatEvalReport(report);
  assert.match(text, /^BLOCKED: no credentials$/m);
  assert.match(text, /no request was sent, no latency was measured, no score was produced/);
  assert.ok(!/PASS/.test(text), 'a blocked report must not read like a pass');
  assert.match(text, /DEEPSEEK_API_KEY/, 'missing env NAMES must be listed');
});

test('with a credential present the suite does run the client', async () => {
  const report = await runSuiteOrBlock(() => fakeClient(GOOD, 'fake-good'), {
    env: { ZAI_API_KEY: 'not-a-real-key-just-non-empty' },
  });
  assert.equal(report.status, 'completed');
  assert.equal(report.passed, EVAL_TASKS.length);
  const text = formatEvalReport(report);
  assert.match(text, /totals: 7 passed/);
});

// ---------------------------------------------------------------------------
// Grader unit behaviour
// ---------------------------------------------------------------------------

test('exact grader normalises whitespace, case and trailing punctuation only', () => {
  assert.equal(grade({ kind: 'exact', expected: '6' }, '  6.  ').pass, true);
  assert.equal(grade({ kind: 'exact', expected: 'query_task_db' }, 'QUERY_TASK_DB').pass, true);
  assert.equal(grade({ kind: 'exact', expected: '6' }, '60').pass, false);
  assert.equal(grade({ kind: 'exact', expected: '6' }, 'about 6').pass, false);
});

test('json_shape grader scores partial credit but only passes on a full match', () => {
  const grader = {
    kind: 'json_shape',
    required: { a: 'string', b: 'number' },
  } as const;
  const full = grade(grader, '{"a":"x","b":1}');
  assert.equal(full.pass, true);
  assert.equal(full.score, 1);

  const half = grade(grader, '{"a":"x","b":"1"}');
  assert.equal(half.pass, false);
  assert.equal(half.score, 0.5);
  assert.match(half.detail, /b: expected number, got string/);

  const none = grade(grader, 'no json here at all');
  assert.equal(none.pass, false);
  assert.equal(none.score, 0);
  assert.match(none.detail, /no parseable JSON object/);
});

test('json extraction survives fences and surrounding prose', () => {
  assert.deepEqual(extractJsonObject('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJsonObject('Here you go: {"a":1} hope that helps'), { a: 1 });
  assert.equal(extractJsonObject('[1,2,3]'), null, 'a bare array is not an object');
  assert.equal(extractJsonObject('{broken'), null);
});

test('substring rubric honours the threshold and fails outright on forbidden content', () => {
  const grader = {
    kind: 'substring_rubric',
    required: ['alpha', 'beta', 'gamma'],
    forbidden: ['TODO'],
    threshold: 0.6,
  } as const;
  assert.equal(grade(grader, 'alpha beta').pass, true, '2 of 3 clears a 0.6 threshold');
  assert.equal(grade(grader, 'alpha only').pass, false);
  // Guards the float trap: 2/3 is 0.6666..., so a 0.67 threshold rejects 2 of 3.
  const tight = { ...grader, threshold: 0.67 } as const;
  assert.equal(grade(tight, 'alpha beta').pass, false);
  const banned = grade(grader, 'alpha beta gamma TODO');
  assert.equal(banned.pass, false);
  assert.equal(banned.score, 0);
  assert.match(banned.detail, /forbidden content present/);
});
