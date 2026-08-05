import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ALL_COMMANDS,
  COMMAND_SPECS,
  GOAL_COMMANDS,
  ID_COMMANDS,
  MAX_GOAL_CHARS,
  MAX_REASON_CHARS,
  SIMPLE_COMMANDS,
  isValidTaskId,
  normalizeWhitespace,
  parseCommand,
  renderHelp,
} from './command-parser.ts';

const VALID_ID = 'task-0001';

function invocationFor(spec: { readonly name: string; readonly kind: string }): string {
  if (spec.kind === 'simple') return `/${spec.name}`;
  if (spec.kind === 'goal') return `/${spec.name} improve the landing page`;
  if (spec.kind === 'reject') return `/${spec.name} ${VALID_ID} not needed right now`;
  return `/${spec.name} ${VALID_ID}`;
}

// ---------------------------------------------------------------------------
// Completeness: the whole documented command surface must parse
// ---------------------------------------------------------------------------

test('COMMAND_SPECS covers exactly the implemented command set', () => {
  const specNames = COMMAND_SPECS.map((spec) => spec.name).sort();
  assert.deepEqual(specNames, [...ALL_COMMANDS].sort());
  assert.equal(COMMAND_SPECS.length, 20, 'the directive defines 20 commands');
});

for (const spec of COMMAND_SPECS) {
  test(`/${spec.name} parses`, () => {
    const result = parseCommand(invocationFor(spec));
    assert.equal(result.ok, true, `did not parse: ${JSON.stringify(result)}`);
    if (!result.ok) return;
    assert.equal(result.command, spec.name);
    assert.equal(result.kind, spec.kind);
  });
}

test('every simple command yields kind=simple', () => {
  for (const name of SIMPLE_COMMANDS) {
    const result = parseCommand(`/${name}`);
    assert.equal(result.ok, true, name);
    if (result.ok) assert.equal(result.kind, 'simple');
  }
});

test('every goal command carries its goal verbatim (whitespace normalized)', () => {
  for (const name of GOAL_COMMANDS) {
    const result = parseCommand(`/${name}    write   a  short   brief `);
    assert.equal(result.ok, true, name);
    if (result.ok && result.kind === 'goal') {
      assert.equal(result.goal, 'write a short brief');
    } else {
      assert.fail(`expected a goal command for ${name}`);
    }
  }
});

test('every id command extracts the task id', () => {
  for (const name of ID_COMMANDS) {
    const result = parseCommand(`/${name} ${VALID_ID}`);
    assert.equal(result.ok, true, name);
    if (result.ok && result.kind === 'id') {
      assert.equal(result.taskId, VALID_ID);
    } else {
      assert.fail(`expected an id command for ${name}`);
    }
  }
});

test('/reject splits id and multi-word reason', () => {
  const result = parseCommand(`/reject ${VALID_ID} wrong tone and too long`);
  assert.equal(result.ok, true);
  if (result.ok && result.kind === 'reject') {
    assert.equal(result.taskId, VALID_ID);
    assert.equal(result.reason, 'wrong tone and too long');
  } else {
    assert.fail('expected a reject command');
  }
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

test('an unknown command is reported as unknown', () => {
  for (const raw of ['/nope', '/deploy_everything', '/HELPME']) {
    const result = parseCommand(raw);
    assert.equal(result.ok, false, raw);
    if (!result.ok) assert.equal(result.code, 'unknown_command');
  }
});

test('a goal command without a goal reports the missing argument', () => {
  for (const name of GOAL_COMMANDS) {
    const result = parseCommand(`/${name}`);
    assert.equal(result.ok, false, name);
    if (!result.ok) {
      assert.equal(result.code, 'missing_argument');
      assert.equal(result.argument, 'goal');
      assert.match(result.message, /Usage:/);
    }
  }
});

test('an id command without an id reports the missing argument', () => {
  for (const name of ID_COMMANDS) {
    const result = parseCommand(`/${name}   `);
    assert.equal(result.ok, false, name);
    if (!result.ok) {
      assert.equal(result.code, 'missing_argument');
      assert.equal(result.argument, 'task-id');
    }
  }
});

test('/reject requires both an id and a reason', () => {
  const noArgs = parseCommand('/reject');
  assert.equal(noArgs.ok, false);
  if (!noArgs.ok) assert.equal(noArgs.argument, 'task-id');

  const noReason = parseCommand(`/reject ${VALID_ID}`);
  assert.equal(noReason.ok, false);
  if (!noReason.ok) {
    assert.equal(noReason.code, 'missing_argument');
    assert.equal(noReason.argument, 'reason');
  }
});

test('malformed task ids are rejected, never resolved', () => {
  const bad = [
    '../../etc/passwd',
    '..',
    '/etc/passwd',
    'a',
    'ab',
    'x'.repeat(65),
    'abc;rm -rf /',
    'abc/def',
    'abc.def',
    '-abc',
    '$(id)',
    'abc%2e%2e',
  ];
  for (const id of bad) {
    assert.equal(isValidTaskId(id), false, `isValidTaskId accepted ${id}`);
    for (const name of ID_COMMANDS) {
      const result = parseCommand(`/${name} ${id}`);
      assert.equal(result.ok, false, `${name} accepted ${id}`);
      if (!result.ok) {
        assert.ok(
          result.code === 'malformed_id' || result.code === 'missing_argument',
          `${name} ${id} -> ${result.code}`,
        );
      }
    }
  }
});

test('an id command consumes only the first token and ignores the rest', () => {
  assert.equal(isValidTaskId('abc def'), false, 'a space is never part of an id');
  const result = parseCommand('/task abc def ; rm -rf /');
  assert.equal(result.ok, true);
  if (result.ok && result.kind === 'id') {
    assert.equal(result.taskId, 'abc', 'only the first token becomes the id');
  } else {
    assert.fail('expected an id command');
  }
});

test('valid task ids are accepted', () => {
  for (const id of ['task-0001', 'abc', 'A1_b-2', 'x'.repeat(64)]) {
    assert.equal(isValidTaskId(id), true, id);
  }
});

test('over-long arguments are rejected', () => {
  const longGoal = 'a'.repeat(MAX_GOAL_CHARS + 1);
  const goalResult = parseCommand(`/research ${longGoal}`);
  assert.equal(goalResult.ok, false);
  if (!goalResult.ok) assert.equal(goalResult.code, 'argument_too_long');

  const longReason = 'b'.repeat(MAX_REASON_CHARS + 1);
  const rejectResult = parseCommand(`/reject ${VALID_ID} ${longReason}`);
  assert.equal(rejectResult.ok, false);
  if (!rejectResult.ok) assert.equal(rejectResult.code, 'argument_too_long');
});

// ---------------------------------------------------------------------------
// Telegram quirks
// ---------------------------------------------------------------------------

test('a /command@botname suffix is accepted and stripped', () => {
  const result = parseCommand('/status@mk_ai_org_bot');
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.command, 'status');
});

test('a suffix addressed to another bot is rejected when our username is known', () => {
  const mine = parseCommand('/status@mk_ai_org_bot', { botUsername: 'mk_ai_org_bot' });
  assert.equal(mine.ok, true);

  const theirs = parseCommand('/status@some_other_bot', { botUsername: 'mk_ai_org_bot' });
  assert.equal(theirs.ok, false);
  if (!theirs.ok) assert.equal(theirs.code, 'wrong_bot');
});

test('the bot username comparison is case-insensitive', () => {
  const result = parseCommand('/status@MK_AI_Org_Bot', { botUsername: 'mk_ai_org_bot' });
  assert.equal(result.ok, true);
});

test('a command with arguments and a bot suffix still parses', () => {
  const result = parseCommand('/task@mk_ai_org_bot task-0001');
  assert.equal(result.ok, true);
  if (result.ok && result.kind === 'id') assert.equal(result.taskId, 'task-0001');
});

test('surrounding and internal whitespace is tolerated', () => {
  const result = parseCommand('\n\t  /code    fix   the\tnav  bug \n');
  assert.equal(result.ok, true);
  if (result.ok && result.kind === 'goal') assert.equal(result.goal, 'fix the nav bug');
});

test('/emergency_stop and /stop normalize to emergency-stop', () => {
  for (const raw of ['/emergency-stop', '/emergency_stop', '/emergencystop', '/stop']) {
    const result = parseCommand(raw);
    assert.equal(result.ok, true, raw);
    if (result.ok) assert.equal(result.command, 'emergency-stop');
  }
});

test('free text is reported as not_a_command so the router can take it', () => {
  const result = parseCommand('research our roofing competitors please');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'not_a_command');
});

test('empty and non-string input is reported as empty', () => {
  for (const raw of ['', '   ', '\n', undefined, null, 42, {}]) {
    const result = parseCommand(raw as unknown);
    assert.equal(result.ok, false, JSON.stringify(raw));
    if (!result.ok) assert.equal(result.code, 'empty');
  }
});

test('a bare slash is not a valid command', () => {
  const result = parseCommand('/');
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.code, 'unknown_command');
});

test('trailing junk after a simple command is ignored, not executed', () => {
  const result = parseCommand('/status ; rm -rf /');
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.kind, 'simple');
    assert.equal(result.command, 'status');
  }
});

test('normalizeWhitespace collapses every whitespace run', () => {
  assert.equal(normalizeWhitespace('  a \n\t b   c '), 'a b c');
});

test('renderHelp lists every command and no internals', () => {
  const help = renderHelp();
  for (const spec of COMMAND_SPECS) {
    assert.ok(help.includes(spec.usage), `help omits ${spec.usage}`);
  }
  for (const leak of ['TELEGRAM', 'secret', 'http://', 'https://', 'localhost']) {
    assert.ok(!help.includes(leak), `help leaked ${leak}`);
  }
  // `<token>` is an ARGUMENT PLACEHOLDER — /approve and /reject require the operator
  // to present the one-time token — so the ban on the word "token" is narrowed to the
  // placeholder rather than dropped: every other mention is still a leak.
  assert.equal(
    help.split('<token>').join('').toLowerCase().includes('token'),
    false,
    'help mentions a token outside the argument placeholder',
  );
  // And no secret-shaped literal, whatever it is called.
  assert.equal(
    /[A-Za-z0-9_-]{20,}/.test(help),
    false,
    'help contains a long opaque literal that could be a real token',
  );
});
