import test from 'node:test';
import assert from 'node:assert/strict';
import { nextTarget, workOf } from '../difficulty.js';
import { DIFFICULTY_BLOCKS, NETWORKS } from '../rules.js';

const network = NETWORKS.testnet;
const START = workOf(network.easiest);

// A chain of blocks that took these numbers of seconds, all with the same difficulty.
function chainOf(seconds, difficulty = START * 1000n) {
  let parent = { height: 0, time: 0 };
  let time = 1000;
  for (const gap of [60, ...seconds]) parent = { height: parent.height + 1, time: (time += gap), difficulty, parent };
  return parent;
}
const steady = (gap, count = DIFFICULTY_BLOCKS) => Array(count).fill(gap);
const change = (seconds, difficulty = START * 1000n) => Number(workOf(nextTarget(network, chainOf(seconds, difficulty)))) / Number(difficulty);
const near = (value, wanted) => assert.ok(Math.abs(value / wanted - 1) < 0.001, `${value} is not about ${wanted}`);

test('the first blocks have the starting difficulty', () => {
  assert.equal(nextTarget(network, { height: 0, time: 0 }), network.easiest);
  assert.equal(nextTarget(network, chainOf([], START)), network.easiest);
});

test('difficulty stays the same when blocks arrive on time', () => near(change(steady(60)), 1));

test('it follows the speed of the last blocks', () => {
  near(change(steady(30)), 2);
  near(change(steady(120)), 0.5);
  near(change([...steady(5), ...steady(60)]), 1); // older blocks don't count
  assert.ok(change([...steady(60, 80), ...steady(30, 10)]) > change([...steady(30, 10), ...steady(60, 80)]), 'newer blocks count more');
});

test('a day without miners barely changes it', () => {
  const after = change([...steady(60, DIFFICULTY_BLOCKS - 1), 86_400]);
  assert.ok(after > 0.85 && after < 1, String(after));
});

test('it never gets easier than the start, and never jumps more than ten times', () => {
  assert.equal(nextTarget(network, chainOf(steady(100_000), START)), network.easiest);
  near(change(steady(0)), 10);
  near(change(steady(-50)), 10);
});

test('a clock that jumps ahead and back gains nothing', () => {
  // One block claims to be 10 minutes late, and the next ones are honest again.
  assert.ok(change([...steady(60, 60), 660, -540, ...steady(60, 28)]) > 0.9);
});

test('a harder target counts as more work', () => {
  assert.equal(workOf(2n ** 256n - 1n), 1n);
  assert.equal(workOf(2n ** 255n - 1n), 2n);
});

test('when miners leave, a late block needs less work: half after 20 block times, half again every 10 more', () => {
  const parent = chainOf(steady(60), START * 1000n);
  const at = minutes => parent.time + minutes * 60;
  const work = minutes => Number(workOf(nextTarget(network, parent, at(minutes))));
  const steadyWork = Number(workOf(nextTarget(network, parent)));
  near(work(1), steadyWork); // on time: no easing
  near(work(19), steadyWork); // a block within 10 minutes of the clock limit can't claim any easing
  near(work(20), steadyWork / 2);
  near(work(29), steadyWork / 2);
  near(work(30), steadyWork / 4);
  near(work(60), steadyWork / 32);
  // A testnet with 1,000 times the starting work and no miners left: within about 3 hours one block needs only the starting work.
  assert.equal(nextTarget(network, parent, at(180)), network.easiest);
  assert.equal(nextTarget(network, parent, at(10 ** 7)), network.easiest); // never easier than the start
});

test('the easing never applies to the first block, and a block without a time gets the steady target', () => {
  assert.equal(nextTarget(network, { height: 0, time: 0 }, 10 ** 6), network.easiest);
  const parent = chainOf(steady(60));
  assert.equal(nextTarget(network, parent), nextTarget(network, parent, parent.time + 60));
});
