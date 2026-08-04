import test from 'node:test';
import assert from 'node:assert/strict';
import { isLegalTransition } from './task.ts';
import { findProhibitedMatches } from './models.ts';

test('legal transition table works', () => {
  assert.equal(isLegalTransition('received', 'validated'), true);
  assert.equal(isLegalTransition('completed', 'running'), false);
});

test('prohibited scanner catches western provider', () => {
  assert.deepEqual(findProhibitedMatches('base_url: https://api.openai.com/v1'), ['openai', 'api.openai.com']);
  assert.deepEqual(findProhibitedMatches('model: deepseek-chat'), []);
});
