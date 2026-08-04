import test from 'node:test';
import assert from 'node:assert/strict';
import { emitYaml, extractModelNames, extractPairs } from './yaml-emit.ts';

test('emits scalars, nested maps and sequences in block style', () => {
  const yaml = emitYaml({
    name: 'gateway',
    port: 4000,
    enabled: true,
    missing: null,
    nested: { a: 1, b: { c: 'deep' } },
    list: ['one', 'two'],
  });
  assert.equal(
    yaml,
    [
      'name: gateway',
      'port: 4000',
      'enabled: true',
      'missing: null',
      'nested:',
      '  a: 1',
      '  b:',
      '    c: deep',
      'list:',
      '  - one',
      '  - two',
      '',
    ].join('\n'),
  );
});

test('quotes anything that would otherwise change meaning in YAML', () => {
  const yaml = emitYaml({
    colon: 'ollama/qwen3:8b',
    reservedWord: 'true',
    numberish: '30d',
    leadingDigit: '4000',
    hash: 'a # b',
    quoted: 'say "hi"',
    plain: 'os.environ/ZAI_API_KEY',
  });
  assert.match(yaml, /^colon: "ollama\/qwen3:8b"$/m);
  assert.match(yaml, /^reservedWord: "true"$/m);
  assert.match(yaml, /^numberish: "30d"$/m);
  assert.match(yaml, /^leadingDigit: "4000"$/m);
  assert.match(yaml, /^hash: "a # b"$/m);
  assert.match(yaml, /^quoted: "say \\"hi\\""$/m);
  assert.match(yaml, /^plain: os\.environ\/ZAI_API_KEY$/m);
});

test('renders sequences of maps with the dash on the first key', () => {
  const yaml = emitYaml({ items: [{ id: 'a', deep: { x: 1 } }, { id: 'b' }] });
  assert.equal(
    yaml,
    ['items:', '  - id: a', '    deep:', '      x: 1', '  - id: b', ''].join('\n'),
  );
});

test('comment keys render as comments and are not emitted as data', () => {
  const yaml = emitYaml({ '#1': 'generated file', '#2': '', real: 1 });
  assert.equal(yaml, ['# generated file', '#', 'real: 1', ''].join('\n'));
  assert.deepEqual(extractPairs(yaml), [['real', '1']]);
});

test('empty collections are explicit rather than dangling', () => {
  assert.equal(emitYaml({ list: [], map: {} }), 'list: []\nmap: {}\n');
});

test('refuses to serialise a non-finite number instead of writing garbage', () => {
  assert.throws(() => emitYaml({ bad: Number.NaN }), /non-finite/);
  assert.throws(() => emitYaml({ bad: Number.POSITIVE_INFINITY }), /non-finite/);
});

test('extractModelNames reads names back out of emitted text', () => {
  const yaml = emitYaml({
    model_list: [{ model_name: 'mk-fast' }, { model_name: 'ollama/needs:quotes' }],
  });
  assert.deepEqual(extractModelNames(yaml), ['mk-fast', 'ollama/needs:quotes']);
});
