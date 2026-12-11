import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_PER_SENDER, MIN_FEE, Queue } from '../queue.js';
import { COIN, minFee, REWARD_WAIT } from '../rules.js';
import { Refused } from '../refused.js';
import { balance, changeKeys, mine, mineMany, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');

// Ana and Ben can each spend one reward.
function setUp(options) {
  const chain = newChain();
  const queue = new Queue(chain, options);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mine(chain, { miner: ana.address });
  mine(chain, { miner: ben.address });
  mineMany(chain, REWARD_WAIT - 1);
  return { chain, queue };
}
const mineQueue = (chain, queue, options) => mine(chain, { payments: queue.pick().map(payment => payment.bytes), ...options });

test('waiting payments go into the next block, in order', () => {
  const { chain, queue } = setUp();
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE }));
  assert.equal(queue.nextNonce(ana.address), 1n);
  queue.add(pay(ana, cat, { nonce: 1n, fee: MIN_FEE * 5n }));
  queue.add(pay(ben, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  assert.deepEqual(queue.pick().map(payment => payment.fee / MIN_FEE), [2n, 1n, 5n]);
  mineQueue(chain, queue);
  assert.equal(queue.size, 0);
  assert.equal(balance(chain, cat), 300n);
});

test('the queue refuses what a block would refuse', () => {
  const { queue } = setUp();
  const good = pay(ana, cat);
  const forged = good.slice();
  forged[forged.length - 1] ^= 1;
  assert.throws(() => queue.add(forged), error => /signature/.test(error.message) && error.cheat);
  assert.throws(() => queue.add(pay(ana, cat, { nonce: 1n })), /counter/);
  assert.throws(() => queue.add(pay(cat, ana)), /enough coins/);
  assert.throws(() => queue.add(pay(ana, cat, { fee: MIN_FEE - 1n })), /fee/);
  queue.add(good);
  assert.throws(() => queue.add(good), /already/);
  assert.throws(() => queue.add(pay(ana, cat, { amount: 7n })), /fee/);
  // The first payment is counted, even though it isn't in a block yet.
  assert.throws(() => queue.add(pay(ana, cat, { amount: 10n * COIN - MIN_FEE, nonce: 1n })), /enough coins/);
});

test('payments left behind by a losing chain go back in the queue', () => {
  const { chain, queue } = setUp();
  const fork = chain.tip;
  queue.add(pay(ana, cat));
  queue.add(pay(ben, cat));
  mineQueue(chain, queue);
  assert.equal(queue.size, 0);
  const rival = mine(chain, { parent: fork, payments: [pay(ben, cat, { amount: 9n })] });
  mine(chain, { parent: rival });
  // Ana's comes back. Ben's was replaced by the one in the winning chain.
  assert.deepEqual(queue.pick().map(payment => payment.from), [ana.address]);
});

test('the queue has a limit, and a better fee makes room', () => {
  const { queue } = setUp({ maxSize: 2 });
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  queue.add(pay(ana, cat, { nonce: 1n, fee: MIN_FEE * 3n }));
  assert.throws(() => queue.add(pay(ben, cat, { fee: MIN_FEE * 3n })), /full/);
  queue.add(pay(ben, cat, { fee: MIN_FEE * 4n }));
  assert.equal(queue.size, 2);
  assert.equal(queue.nextNonce(ana.address), 1n, 'only the last one in line can be dropped');
  assert.throws(() => queue.add(pay(ben, cat, { nonce: 1n, fee: MIN_FEE })), /full/);
});

test('one sender can not fill the queue', () => {
  const { queue } = setUp();
  for (let nonce = 0n; nonce < MAX_PER_SENDER; nonce++) queue.add(pay(ana, cat, { nonce }));
  assert.throws(() => queue.add(pay(ana, cat, { nonce: BigInt(MAX_PER_SENDER) })), /too many/);
});

test('a higher fee replaces a waiting payment with the same counter', () => {
  const { queue } = setUp();
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  const cancel = pay(ana, ana, { nonce: 0n, amount: 1n, fee: MIN_FEE * 2n + minFee(pay(ana, ana).length) });
  queue.add(cancel);
  assert.equal(queue.size, 1);
  assert.equal(queue.pick()[0].to, ana.address);
});

test('a replacement must pay at least the old fee plus the minimum', () => {
  const { queue } = setUp();
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  const fee = MIN_FEE * 2n + minFee(pay(ana, ana).length) - 1n;
  assert.throws(() => queue.add(pay(ana, ana, { nonce: 0n, amount: 1n, fee })), error => error instanceof Refused && /fee/.test(error.message));
  assert.equal(queue.pick()[0].to, cat.address);
});

test('replacing the middle payment keeps the later ones', () => {
  const { queue } = setUp();
  for (const nonce of [0n, 1n, 2n]) queue.add(pay(ana, cat, { nonce, fee: MIN_FEE }));
  queue.add(pay(ana, ana, { nonce: 1n, amount: 1n, fee: MIN_FEE * 3n }));
  assert.equal(queue.size, 3);
  assert.deepEqual(queue.pick().map(payment => payment.nonce), [0n, 1n, 2n]);
  assert.equal(queue.pick()[1].to, ana.address);
});

test('a payment a losing chain hands back does not undo the cancel that replaced it', () => {
  const { queue } = setUp();
  const original = queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 2n }));
  const cancel = queue.add(pay(ana, ana, { nonce: 0n, amount: 1n, fee: MIN_FEE * 2n + minFee(pay(ana, ana).length) }));
  assert.deepEqual(queue.refresh([original]), [], 'nothing new to share');
  assert.deepEqual([...queue.payments.keys()], [cancel.id]);
});

test('key changes are never replaced and never replace', () => {
  const { queue } = setUp();
  const next = person('ana2');
  queue.add(changeKeys(ana, next, { short: false }));
  assert.throws(() => queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE * 5n })), error => error instanceof Refused && /key change waiting/.test(error.message));
  const other = setUp().queue;
  other.add(pay(ben, cat, { nonce: 0n, fee: MIN_FEE }));
  assert.throws(() => other.add(changeKeys(ben, next, { fee: MIN_FEE * 5n, short: false })), error => error instanceof Refused && /still waiting/.test(error.message));
});

test('a counter that is neither waiting nor next is still refused', () => {
  const { queue } = setUp();
  queue.add(pay(ana, cat, { nonce: 0n, fee: MIN_FEE }));
  assert.throws(() => queue.add(pay(ana, cat, { nonce: 2n, fee: MIN_FEE })), /counter should be 1, not 2/);
});
