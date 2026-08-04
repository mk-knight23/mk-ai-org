import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalHash, canonicalJson, sha256Hex } from './canonical-json.ts';
import { CanonicalJsonError } from './errors.ts';

test('object keys are serialised in sorted order regardless of insertion order', () => {
  // Arrange
  const a = { zebra: 1, apple: 2, mango: 3 };
  const b = { mango: 3, zebra: 1, apple: 2 };

  // Act / Assert
  assert.equal(canonicalJson(a), '{"apple":2,"mango":3,"zebra":1}');
  assert.equal(canonicalJson(a), canonicalJson(b));
  assert.equal(canonicalHash(a), canonicalHash(b));
});

test('nested objects are sorted at every depth', () => {
  // Arrange
  const value = { outer: { z: 1, a: { y: 2, b: 3 } } };

  // Act / Assert
  assert.equal(canonicalJson(value), '{"outer":{"a":{"b":3,"y":2},"z":1}}');
});

test('array order is preserved because order is semantic in an array', () => {
  // Act / Assert
  assert.equal(canonicalJson([3, 1, 2]), '[3,1,2]');
  assert.notEqual(canonicalHash([1, 2]), canonicalHash([2, 1]));
});

test('undefined object properties are omitted and undefined array slots become null', () => {
  // Act / Assert
  assert.equal(canonicalJson({ a: 1, b: undefined }), '{"a":1}');
  assert.equal(canonicalJson([1, undefined, 2]), '[1,null,2]');
});

test('primitives, null and dates encode deterministically', () => {
  // Act / Assert
  assert.equal(canonicalJson(null), 'null');
  assert.equal(canonicalJson(true), 'true');
  assert.equal(canonicalJson(false), 'false');
  assert.equal(canonicalJson('a"b'), '"a\\"b"');
  assert.equal(canonicalJson(1.5), '1.5');
  assert.equal(canonicalJson(new Date('2026-08-04T09:00:00.000Z')), '"2026-08-04T09:00:00.000Z"');
});

test('non-finite numbers and bigints are refused rather than silently coerced', () => {
  // Act / Assert
  assert.throws(() => canonicalJson({ n: Number.NaN }), CanonicalJsonError);
  assert.throws(() => canonicalJson({ n: Number.POSITIVE_INFINITY }), CanonicalJsonError);
  assert.throws(() => canonicalJson({ n: 1n }), CanonicalJsonError);
  assert.throws(() => canonicalJson({ fn: (): void => undefined }), CanonicalJsonError);
});

test('a single changed byte in the payload changes the hash', () => {
  // Arrange
  const base = { recipient: 'alex@example.test', amount: 100 };
  const tampered = { recipient: 'alex@example.test', amount: 101 };

  // Act / Assert
  assert.notEqual(canonicalHash(base), canonicalHash(tampered));
  assert.match(canonicalHash(base), /^[0-9a-f]{64}$/);
});

test('sha256Hex is stable for identical text', () => {
  // Act / Assert
  assert.equal(sha256Hex('abc'), sha256Hex('abc'));
  assert.notEqual(sha256Hex('abc'), sha256Hex('abd'));
  assert.equal(sha256Hex('abc').length, 64);
});
