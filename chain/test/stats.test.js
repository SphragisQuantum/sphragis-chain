import test from 'node:test';
import assert from 'node:assert/strict';
import { fromHex } from '../bytes.js';
import { checkSignatures, decodePayment } from '../payment.js';
import { Queue } from '../queue.js';
import { COIN, REWARD, REWARD_WAIT } from '../rules.js';
import { Stats } from '../stats.js';
import { mine, mineMany, network, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const FEE = 200_000n; // the helpers' fee

// Ana mines a block, then pays Ben 2 coins. Blocks come 60 seconds apart.
function story() {
  const chain = newChain();
  let time = network.startTime + 100;
  const next = options => mine(chain, { time: (time += 60), ...options });
  next({ miner: ana.address });
  for (let i = 0; i < REWARD_WAIT; i++) next({ miner: ben.address });
  next({ miner: ben.address, payments: [pay(ana, ben, { amount: 2n * COIN })] });
  return { chain, next, stats: new Stats(chain) };
}

test('the summary counts blocks, payments, miners and speed', () => {
  const { chain, next, stats } = story();
  const summary = stats.summary();
  assert.equal(summary.blockTime, 60);
  assert.deepEqual(summary.day, { blocks: 22, payments: 1, miners: 2, fees: '200000' });
  assert.equal(summary.mined, String(22n * REWARD));
  assert.equal(summary.half, 1);
  assert.deepEqual(summary.miners.map(({ address, blocks }) => [address, blocks]), [[ben.address, 21], [ana.address, 1]]);
  assert.equal(summary.miners[0].earned, String(21n * REWARD + FEE));
  assert.deepEqual([summary.dots.from, summary.dots.payments.length, summary.dots.payments.at(-1)], [1, 22, 1]);
  next();
  assert.equal(stats.summary().day.blocks, chain.tip.height, 'a new block changes the answer');
});

test('every balance adds up to what was mined', () => {
  const { stats, chain } = story();
  const { total, accounts } = stats.accounts(0, 10);
  assert.equal(total, 2);
  assert.equal(accounts.reduce((sum, { balance }) => sum + BigInt(balance), 0n), REWARD * BigInt(chain.tip.height));
  for (const { address, balance } of accounts) {
    assert.equal(balance, String(chain.account(address).balance));
    assert.equal(stats.balances(address).at(-1).balance, balance);
  }
  assert.deepEqual(stats.balances(person('nobody').address), []);
});

test('charts cover every block once', () => {
  const { stats } = story();
  for (const span of ['day', 'week', 'all']) {
    const { points, waits } = stats.charts(span);
    assert.equal(points.length, 48);
    assert.equal(points.reduce((sum, { payments }) => sum + payments, 0), 1);
    assert.equal(waits.reduce((sum, count) => sum + count, 0), 21);
    assert.equal(waits[2], 21, 'all of them took exactly the planned time');
  }
});

test('a new blockchain has empty charts instead of errors', () => {
  const chain = newChain();
  const stats = new Stats(chain);
  for (let i = 0; i < 3; i++) {
    assert.equal(stats.summary().day.blocks, i);
    for (const span of ['day', 'all']) stats.charts(span);
    assert.deepEqual(stats.payments(0, 10), { total: 0, payments: [] });
    mine(chain);
  }
});

test('anyone can get a signed payment and check both signatures, waiting or mined', () => {
  const { chain, next, stats } = story();
  const check = payment => checkSignatures(decodePayment(fromHex(stats.signed(payment)), network), network);
  assert.equal(check(chain.best[22].payments[0]), true);
  const queue = new Queue(chain);
  next();
  assert.equal(check(queue.add(pay(ana, ben, { nonce: 1n, amount: COIN }))), true);
});

test('search finds blocks, payments and accounts', () => {
  const { chain, stats } = story();
  const [{ id }] = chain.best[22].payments;
  assert.deepEqual(stats.search('22'), [{ type: 'block', height: 22 }]);
  assert.deepEqual(stats.search(id.slice(0, 12)), [{ type: 'payment', id }]);
  assert.deepEqual(stats.search(chain.best[5].id), [{ type: 'block', height: 5 }]);
  assert.deepEqual(stats.search(ben.address.slice(0, 14)), [{ type: 'account', address: ben.address }]);
  for (const words of ['', '0', '999', '0x', '0xzz', 'constructor', '<b>', chain.best[0].id]) assert.deepEqual(stats.search(words), [], words);
});

test('the header shows the block before it and the winning number', () => {
  const { chain, stats } = story();
  const { previous, paymentsHash, number } = stats.header(chain.best[22]);
  assert.equal(previous, chain.best[21].id);
  assert.match(paymentsHash, /^[0-9a-f]{64}$/);
  assert.match(number, /^\d+$/);
});

test('day by day: blocks, payments, fees, block time and new addresses, per calendar day (UTC)', () => {
  const chain = newChain(), stats = new Stats(chain), carl = person('carl');
  const DAY = 24 * 60 * 60, midnight = Math.ceil((network.startTime + 200) / DAY) * DAY;
  mine(chain, { miner: ana.address, time: midnight - 60 }); // the day before: Ana's first block
  for (let i = 0; i < REWARD_WAIT; i++) mine(chain, { miner: ben.address, time: midnight + 60 * i });
  mine(chain, { miner: ben.address, time: midnight + 60 * REWARD_WAIT, payments: [pay(ana, carl, { amount: COIN })] });
  const date = time => new Date(time * 1000).toISOString().slice(0, 10);
  assert.deepEqual(stats.daily(), [
    { day: date(midnight - 60), blocks: 1, payments: 0, addresses: 1, fees: '0', blockTime: null, difficulty: Number(chain.best[1].difficulty) },
    { day: date(midnight), blocks: 21, payments: 1, addresses: 2, fees: String(FEE), blockTime: 60, difficulty: Number(chain.best[2].difficulty) },
  ]);
});
