import test from 'node:test';
import assert from 'node:assert/strict';
import { Limits } from '../limits.js';

test('a limit counts the last period only, and can be given back', () => {
  let now = 0;
  const limits = new Limits(() => now);
  const giveBack = limits.take('ana', 2, 1000);
  limits.take('ana', 2, 1000);
  assert.equal(limits.take('ana', 2, 1000), null);
  giveBack();
  assert.ok(limits.take('ana', 2, 1000));
  assert.equal(limits.take('ana', 2, 1000), null);
  now = 1000;
  assert.ok(limits.take('ana', 2, 1000));
});

test('names are scrambled, and forgotten when they no longer matter', () => {
  let now = 0;
  const limits = new Limits(() => now);
  limits.take('visitor 1.2.3.4', 5, 1000);
  assert.doesNotMatch(JSON.stringify([...limits.seen]), /1\.2\.3\.4/);
  now = 100_000;
  limits.take('someone else', 5, 1000);
  assert.equal(limits.seen.size, 1);
});

test('a flood of visitors can not fill the memory', () => {
  const limits = new Limits(() => 0, 100);
  for (let i = 0; i < 1000; i++) limits.take(`visitor ${i}`, 5, 1000);
  assert.ok(limits.seen.size <= 100);
  // When the table is full, a new name is refused, and the names already in it keep their count.
  assert.equal(limits.take('one more visitor', 5, 1000), null);
  assert.ok(limits.take('visitor 0', 5, 1000));
});
