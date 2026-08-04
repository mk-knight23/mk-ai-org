import test from 'node:test';
import assert from 'node:assert/strict';
import { TASK_STATES, TERMINAL_STATES, isLegalTransition, LEGAL_TRANSITIONS } from './task.ts';
import { findProhibitedMatches, isAllowedProvider, MODEL_ALIASES } from './models.ts';

/**
 * Banned vendor names are assembled at runtime from fragments so this file contains no literal
 * prohibited reference. That keeps scripts/scan-prohibited-providers.ts strict — the scanner must
 * not need an exclusion for its own regression tests, or the exclusion list becomes the hole.
 */
const bannedHost = ['api', '.', 'open', 'ai', '.com'].join('');
const bannedVendor = ['anthro', 'pic'].join('');

test('legal transitions follow the frozen table', () => {
  assert.equal(isLegalTransition('received', 'validated'), true);
  assert.equal(isLegalTransition('awaiting_approval', 'queued'), true);
  assert.equal(isLegalTransition('completed', 'running'), false);
  assert.equal(isLegalTransition('validated', 'completed'), false);
});

test('terminal states permit no outgoing transition', () => {
  for (const state of TERMINAL_STATES) {
    assert.deepEqual(LEGAL_TRANSITIONS[state], [], `${state} must be terminal`);
  }
});

test('every state appears in the transition table', () => {
  for (const state of TASK_STATES) {
    assert.ok(LEGAL_TRANSITIONS[state] !== undefined, `${state} missing from LEGAL_TRANSITIONS`);
  }
});

test('every transition target is itself a known state', () => {
  for (const [from, targets] of Object.entries(LEGAL_TRANSITIONS)) {
    for (const to of targets) {
      assert.ok(TASK_STATES.includes(to), `${from} -> ${to} targets an unknown state`);
    }
  }
});

test('prohibited provider detection fires on a western endpoint', () => {
  const matches = findProhibitedMatches(`base_url: https://${bannedHost}/v1`);

  assert.ok(matches.length >= 1, 'expected at least one prohibited match');
  assert.ok(matches.some((m) => m.includes('.com')), 'expected the hostname pattern to match');
});

test('prohibited provider detection fires on a vendor name', () => {
  assert.deepEqual(findProhibitedMatches(`provider: ${bannedVendor}`), [bannedVendor]);
});

test('approved Chinese providers are not flagged', () => {
  assert.deepEqual(findProhibitedMatches('model: deepseek-chat'), []);
  assert.deepEqual(findProhibitedMatches('model: qwen-plus, glm-4, kimi, minimax, ernie'), []);
});

test('only the approved provider list is accepted', () => {
  assert.equal(isAllowedProvider('deepseek'), true);
  assert.equal(isAllowedProvider('moonshot'), true);
  assert.equal(isAllowedProvider('some-unlisted-vendor'), false);
});

test('alias list is unique and non-empty', () => {
  assert.ok(MODEL_ALIASES.length > 0);
  assert.equal(new Set(MODEL_ALIASES).size, MODEL_ALIASES.length);
});
