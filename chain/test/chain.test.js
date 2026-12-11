import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBlock, HEADER_SIZE } from '../block.js';
import { decodePayment, PAYMENT_SIZE, SIGNED_SIZE } from '../payment.js';
import { COIN, genesisFor, MAINNET_REWARD, MAX_BLOCK_SIZE, maxBlockSize, mined, minFee, NETWORKS, randomxKeyHeight, REWARD, REWARD_WAIT, rewardAt } from '../rules.js';
import { balance, makeBlock, memoryStore, mine, mineMany, network, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');
const FEE = 100_000n;

// A chain where Ana mined one reward and can spend it.
function anaHasCoins(options) {
  const chain = newChain(options);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT - 1);
  return chain;
}

// All coins in accounts, plus the rewards that can't be spent yet, must equal what mining made.
function checkTotal(chain) {
  let total = 0n;
  for (const address of new Set([...chain.accounts.keys(), ...chain.best.slice(1).map(entry => entry.miner)])) {
    total += chain.account(address).balance;
  }
  assert.equal(total, REWARD * BigInt(chain.tip.height), 'coins appeared or vanished');
}

test('no coins exist before mining starts', () => {
  const chain = newChain();
  assert.equal(chain.tip.height, 0);
  assert.equal(chain.accounts.size, 0);
});

test('a new wallet mines coins and pays another wallet', () => {
  const chain = anaHasCoins();
  mine(chain, { payments: [pay(ana, ben, { amount: 3n * COIN, fee: FEE })] });
  assert.equal(balance(chain, ana), 7n * COIN - FEE);
  assert.equal(balance(chain, ben), 3n * COIN);
  assert.equal(chain.account(ana.address).nonce, 1n);
  checkTotal(chain);
});

test('the miner gets the fee with the reward', () => {
  const chain = anaHasCoins();
  mine(chain, { miner: cat.address, payments: [pay(ana, ben, { fee: FEE })] });
  assert.equal(balance(chain, cat), REWARD + FEE);
  assert.equal(chain.account(cat.address).spendable, 0n);
  mineMany(chain, REWARD_WAIT - 1);
  assert.equal(chain.account(cat.address).spendable, REWARD + FEE);
});

test('a mining reward can be spent in the 20th block after it, and not before', () => {
  const chain = newChain();
  mine(chain, { miner: ana.address }); // block 1
  mineMany(chain, REWARD_WAIT - 2); // up to block 19
  const payment = pay(ana, ben);
  assert.throws(() => mine(chain, { payments: [payment] }), /enough coins/); // block 20
  mine(chain);
  mine(chain, { payments: [payment] }); // block 21
  assert.equal(balance(chain, ben), 100n);
});

test('nobody can spend coins they do not have', () => {
  const chain = anaHasCoins();
  assert.throws(() => mine(chain, { payments: [pay(ben, cat)] }), /enough coins/);
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { amount: REWARD, fee: 1n })] }), /enough coins/);
  // So big that a careless sum would wrap around to a small number.
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { amount: 2n ** 64n - 1n, fee: 2n })] }), /enough coins/);
  assert.equal(chain.tip.height, REWARD_WAIT);
  checkTotal(chain);
});

test('a payment works once, and in order', () => {
  const chain = anaHasCoins();
  const first = pay(ana, ben);
  assert.throws(() => mine(chain, { payments: [first, first] }), /counter/);
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { nonce: 1n })] }), /counter/);
  mine(chain, { payments: [first] });
  assert.throws(() => mine(chain, { payments: [first] }), /counter/);
  // Two payments that only fit one at a time.
  const all = { amount: 9n * COIN, fee: 0n };
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { ...all, nonce: 1n }), pay(ana, cat, { ...all, nonce: 2n })] }), /enough coins/);
  checkTotal(chain);
});

test('paying yourself does not make coins', () => {
  const chain = anaHasCoins();
  mine(chain, { payments: [pay(ana, ana, { amount: 5n * COIN, fee: 0n })] });
  assert.equal(balance(chain, ana), REWARD);
  checkTotal(chain);
});

test('a block with one bad signature is refused', () => {
  const chain = anaHasCoins();
  for (const at of [SIGNED_SIZE + 5, SIGNED_SIZE + 3309 + 5]) {
    const payment = pay(ana, ben).slice();
    payment[at] ^= 1;
    assert.throws(() => mine(chain, { payments: [payment] }), /signature/);
  }
});

test('a block from another network is refused', () => {
  const elsewhere = { ...NETWORKS.instant, name: 'somewhere-else' };
  const other = newChain({ network: { ...elsewhere, genesis: genesisFor(elsewhere) } });
  assert.throws(() => newChain().add(makeBlock(other)), /parent/);
});

test('a block must carry enough work', () => {
  const hard = { ...network, easiest: 2n ** 256n / 1000n };
  const chain = newChain({ network: hard });
  const easy = newChain({ network });
  assert.throws(() => chain.add(makeBlock(easy, { parent: easy.tip })), /work/);
});

test('a block with wrong fields, size or payments is refused', () => {
  const chain = newChain();
  const good = makeBlock(chain);
  assert.throws(() => chain.add(good.subarray(0, HEADER_SIZE - 1)), /size/);
  assert.throws(() => chain.add(new Uint8Array([...good, 1])), /size/);
  assert.throws(() => chain.add(new Uint8Array(MAX_BLOCK_SIZE + 1)), /size/);
  assert.throws(() => mine(chain, { body: new Uint8Array(76 * PAYMENT_SIZE) }), /size/); // one payment too many
  assert.throws(() => chain.add(new Uint8Array([9, ...good.slice(1)])), /version/);
  assert.throws(() => mine(chain, { change: { height: 5 } }), /height/);
  assert.throws(() => mine(chain, { change: { payments: '00'.repeat(32) } }), /payments/);
  chain.add(good);
});

test('someone who damages the payments on the way can not get the real block refused', () => {
  const chain = anaHasCoins();
  const block = makeBlock(chain, { payments: [pay(ana, ben)] });
  const damaged = block.slice();
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => chain.add(damaged), /payments/);
  chain.add(block);
  assert.equal(balance(chain, ben), 100n);
});

test('a block can not be too old or too far ahead', () => {
  let now = Math.floor(Date.now() / 1000);
  const chain = newChain({ now: () => now });
  mineMany(chain, 12);
  assert.throws(() => mine(chain, { time: chain.earliestTime(chain.tip) - 1 }), /time/);
  const early = makeBlock(chain, { time: now + 601 });
  assert.throws(() => chain.add(early), error => error.later === true && error.cheat === false);
  now += 1;
  chain.add(early);
});

test('a full block holds 75 payments', () => {
  assert.equal(Math.floor((maxBlockSize(NETWORKS.instant, 1) - HEADER_SIZE) / PAYMENT_SIZE), 75);
});

test('the chain with more work wins, and its payments replace the old ones', () => {
  const changes = [];
  const chain = anaHasCoins({ onChange: change => changes.push(change) });
  const fork = chain.tip;
  const left = pay(ana, ben, { amount: 1n * COIN });
  mine(chain, { payments: [left] });
  const first = chain.tip;
  // Same work: the first one seen stays.
  const rival = mine(chain, { parent: fork, miner: cat.address, payments: [pay(ana, cat, { amount: 2n * COIN })] });
  assert.equal(chain.tip, first);
  mine(chain, { parent: rival, miner: cat.address });
  assert.equal(chain.tip.height, fork.height + 2);
  assert.equal(balance(chain, ben), 0n);
  assert.equal(chain.payment(decodePayment(left, network).id), undefined);
  assert.deepEqual(changes.at(-1).returned.map(payment => payment.to), [ben.address]);
  checkTotal(chain);
  // And back again, to the exact state it had.
  const back = mine(chain, { parent: first });
  mine(chain, { parent: back });
  assert.equal(balance(chain, ben), 1n * COIN);
  assert.deepEqual(chain.history.get(ana.address).map(payment => payment.to), [ben.address]);
  assert.equal(chain.history.has(cat.address), false);
  checkTotal(chain);
});

test('more blocks do not win against more work', () => {
  const chain = newChain({ network: { ...network, easiest: 2n ** 256n / 10n - 1n, maxReorg: 100 } });
  const start = mine(chain, { time: network.startTime + 1 });
  let slow = start;
  while (slow.height < 22) slow = mine(chain, { parent: slow, time: slow.time + 3600 }); // easy blocks
  let fast = start;
  while (fast.height < 21) fast = mine(chain, { parent: fast, time: chain.earliestTime(fast) }); // hard blocks
  assert.ok(fast.work > slow.work);
  assert.equal(chain.tip, fast);
});

test('a longer chain that breaks a rule is dropped, and the old one comes back', () => {
  const chain = anaHasCoins();
  const fork = chain.tip;
  mine(chain, { payments: [pay(ana, ben)] });
  const good = chain.tip;
  const rival = mine(chain, { parent: fork, payments: [pay(ben, cat)] }); // Ben has nothing here
  assert.throws(() => mine(chain, { parent: rival }), /enough coins/);
  assert.equal(chain.tip, good);
  assert.equal(balance(chain, ben), 100n);
  assert.throws(() => mine(chain, { parent: rival }), /broken/);
  checkTotal(chain);
  mine(chain);
});

test('starting again from saved blocks gives the same state', () => {
  const store = memoryStore();
  const chain = anaHasCoins({ store });
  const fork = chain.tip;
  mine(chain, { payments: [pay(ana, ben)] });
  const rival = mine(chain, { parent: fork, payments: [pay(ana, cat, { amount: 7n })] });
  mine(chain, { parent: rival });
  assert.throws(() => mine(chain, { payments: [pay(ben, cat)] }));
  const again = newChain({ store: memoryStore(store.saved) });
  assert.equal(again.tip.id, chain.tip.id);
  assert.deepEqual(again.accounts, chain.accounts);
  assert.equal(decodeBlock(store.saved[0], network).payments.length, 0);
});

test('rewards halve on schedule, then a tail reward pays every block forever', () => {
  const schedule = { first: 8n * COIN, halving: 5, tail: 2n * COIN };
  const halving = { ...network, reward: schedule };
  assert.deepEqual([1, 5, 6, 10, 11, 15, 16, 1000].map(height => rewardAt(halving, height) / COIN), [8n, 8n, 4n, 4n, 2n, 2n, 2n, 2n]);
  assert.equal(mined(halving, 17), (5n * 8n + 5n * 4n + 7n * 2n) * COIN);
  // Through the chain itself: the miner is paid each block's own reward.
  const chain = newChain({ network: halving });
  mineMany(chain, 12 + REWARD_WAIT, { miner: ana.address });
  assert.equal(chain.account(ana.address).balance, mined(halving, chain.tip.height));
  assert.equal(chain.account(ana.address).spendable, mined(halving, chain.tip.height - REWARD_WAIT + 1));
  // Mainnet: 118.91171993 coins, halving every 2,102,400 blocks, then 2 coins a block from the seventh era.
  const mainnet = { reward: MAINNET_REWARD };
  assert.equal(rewardAt(mainnet, 1), 11_891_171_993n);
  assert.equal(rewardAt(mainnet, 2_102_401), 11_891_171_993n / 2n);
  assert.equal(rewardAt(mainnet, 6 * 2_102_400), 11_891_171_993n >> 5n); // still above 2 coins
  assert.equal(rewardAt(mainnet, 6 * 2_102_400 + 1), 2n * COIN); // the halving would give 1.86: the tail takes over
  assert.equal(rewardAt(mainnet, 1e9), 2n * COIN);
  const beforeTail = mined(mainnet, 6 * 2_102_400) / COIN;
  assert.ok(beforeTail > 492_000_000n && beforeTail < 500_000_000n, String(beforeTail));
  assert.equal(mined(mainnet, 6 * 2_102_400 + 525_600) - mined(mainnet, 6 * 2_102_400), 525_600n * 2n * COIN); // about 1 million a year
  // The testnet keeps a flat 10 coins.
  assert.equal(rewardAt(NETWORKS.testnet, 9_999_999), REWARD);
});

test('the lowest fee is priced by size', () => {
  assert.equal(minFee(1000), 10_000n);
  assert.equal(minFee(1001), 10_010n);
  assert.equal(minFee(1), 10n);
  assert.equal(minFee(PAYMENT_SIZE), 132_100n);
  assert.equal(minFee(11_258), 112_580n);
});

test("today's genesis ids don't change", () => {
  assert.equal(NETWORKS.testnet.genesis, '868a6a5046c2bc772e8fa57154a2ddd20c6d2e867b65a1d30596d8eef283ec3e');
  assert.equal(NETWORKS.local.genesis, 'b7456c4371d345c66667a091adf42fc29ab513a681c4ba70264b7848a3810bd3');
  assert.equal(NETWORKS.instant.genesis, 'c0fac1b82cb194c45adb020212e028d346589f2c9a262633b9e7273d17de4870');
});

test('the key height follows epoch and lag', () => {
  const mainnetNumbers = { pow: 'randomx', randomx: { epoch: 2048, lag: 64 } };
  for (const [height, key] of [[1, 0], [2112, 0], [2113, 2048], [4160, 2048], [4161, 4096]]) assert.equal(randomxKeyHeight(mainnetNumbers, height), key, `height ${height}`);
  for (const [height, key] of [[20, 0], [21, 16], [36, 16], [37, 32]]) assert.equal(randomxKeyHeight(NETWORKS.randomxLocal, height), key, `height ${height}`);
  assert.deepEqual(NETWORKS.testnet.randomx, { epoch: 2048, lag: 64 });
  assert.equal(NETWORKS.testnet.pow, 'scrypt');
});

test("randomxLocal's genesis covers pow", () => {
  assert.equal(NETWORKS.randomxLocal.pow, 'randomx');
  assert.equal(NETWORKS.randomxLocal.genesis, genesisFor(NETWORKS.randomxLocal));
  assert.notEqual(NETWORKS.randomxLocal.genesis, genesisFor({ ...NETWORKS.randomxLocal, pow: 'scrypt' }));
});
