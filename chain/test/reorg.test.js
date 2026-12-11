// A private miner tries to reverse a payment by mining a longer branch in secret. A node never rewrites more than
// `maxReorg` (6) of its own blocks, so a payment with 7 or more blocks on top can't be taken back this way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { REWARD_WAIT } from '../rules.js';
import { balance, mine, mineMany, network, newChain, pay, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const thief = person('thief');

function paidAndBuried(depth) {
  const chain = newChain();
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const fork = chain.tip;
  mine(chain, { payments: [pay(ana, ben, { amount: 5n * 10n ** 8n })] }); // Ana pays Ben: the payment to reverse
  mineMany(chain, depth - 1);
  return { chain, fork };
}

test('a private miner can not reverse a payment that has 7 blocks', () => {
  const { chain, fork } = paidAndBuried(7);
  const honest = chain.tip;
  // In secret, the thief mines 8 blocks from before the payment, where Ana pays the thief instead.
  let secret = mine(chain, { parent: fork, miner: thief.address, payments: [pay(ana, thief, { amount: 5n * 10n ** 8n })] });
  for (let i = 0; i < 7; i++) secret = mine(chain, { parent: secret, miner: thief.address });
  assert.ok(secret.work > honest.work, 'the secret branch has more work');
  assert.equal(chain.tip, honest, 'the node stays on its own chain');
  assert.equal(balance(chain, ben), 5n * 10n ** 8n);
  assert.equal(balance(chain, thief), 0n);
  // It keeps building on its own chain.
  mine(chain);
  assert.equal(chain.tip.parent, honest);
});

test('a short fork of up to 6 blocks is still settled by work', () => {
  const { chain, fork } = paidAndBuried(6);
  let rival = fork;
  for (let i = 0; i < 7; i++) rival = mine(chain, { parent: rival, miner: thief.address });
  assert.equal(chain.tip, rival, 'rewriting 6 blocks is allowed');
  assert.equal(balance(chain, ben), 0n);
});

test('the limit is a network setting', () => {
  assert.equal(network.maxReorg, 6);
  const { chain, fork } = paidAndBuried(7);
  chain.network = { ...chain.network, maxReorg: 100 };
  let rival = fork;
  for (let i = 0; i < 8; i++) rival = mine(chain, { parent: rival, miner: thief.address });
  assert.equal(chain.tip, rival);
});

test('a payment can not go into a block after it expires, and a stale one leaves the queue', async () => {
  const { Queue } = await import('../queue.js');
  const chain = newChain();
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  mine(chain, { miner: ana.address });
  mineMany(chain, REWARD_WAIT);
  const height = chain.tip.height;
  assert.throws(() => mine(chain, { payments: [pay(ana, ben, { expires: height })] }), /expired at block/);
  assert.throws(() => queue.add(pay(ana, ben, { expires: height })), /expired/);
  const soon = pay(ana, ben, { expires: height + 1 });
  queue.add(soon);
  mine(chain); // the next block leaves it out, and now it is too late
  assert.equal(queue.size, 0);
  mine(chain, { payments: [pay(ana, ben, { expires: height + 100 })] });
  assert.equal(balance(chain, ben), 100n);
});

test('signatures cover the genesis id, which commits to every network setting', async () => {
  const { checkSignatures, decodePayment } = await import('../payment.js');
  const { genesisFor, NETWORKS } = await import('../rules.js');
  const { genesisId } = await import('../block.js');
  // Same name, one setting changed: a different genesis, and the payment's signatures fail there.
  const twin = { ...network, startTime: network.startTime + 1 };
  twin.genesis = genesisFor(twin);
  assert.notEqual(twin.genesis, network.genesis);
  assert.equal(genesisId(twin), twin.genesis);
  const bytes = pay(ana, ben);
  const keys = { lattice: ana.keys.lattice.publicKey, hash: ana.keys.hash.publicKey };
  assert.equal(checkSignatures(decodePayment(bytes, network), network), true);
  assert.equal(checkSignatures(decodePayment(bytes, twin), twin, keys), false);
  // Knowing only the name is enough for the networks in the code, as in the wallet and explorer.
  assert.equal(checkSignatures(decodePayment(bytes, { name: network.name }), { name: network.name }), true);
  assert.throws(() => decodePayment(bytes, { name: 'sphragis-unknown' }), /Unknown network/);
  assert.equal(NETWORKS.testnet.genesis, genesisFor(NETWORKS.testnet));
});

test('a new node fed a short fake chain still moves to the real one: the limit only counts once it has caught up', () => {
  const real = newChain();
  mineMany(real, 20); // the real network, with recent blocks
  // An attacker gives a new node a few blocks with old times, from genesis.
  const fresh = newChain();
  const old = fresh.best[0].time + 60;
  let fake = fresh.tip;
  for (let i = 0; i < 8; i++) fake = mine(fresh, { parent: fake, miner: thief.address, time: old + i });
  assert.equal(fresh.tip, fake);
  assert.equal(fresh.synced(), false, 'old blocks: not caught up');
  for (const entry of real.best.slice(1)) fresh.add(real.blockBytes(entry));
  assert.equal(fresh.tip.id, real.tip.id, 'it moves 8 blocks back to the chain with more work');
  assert.equal(fresh.synced(), true);
  // A node that waits below `minWork` isn't caught up either, however recent its blocks.
  const strict = newChain();
  strict.network = { ...strict.network, minWork: real.tip.work + 1n };
  mineMany(strict, 8);
  assert.equal(strict.synced(), false);
});
