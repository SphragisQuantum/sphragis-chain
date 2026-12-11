// Key changes that keep the address, and keys stored on chain once.
import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeBlock } from '../block.js';
import { checkSignatures, decodePayment, FORMS, PAYMENT_SIZE, SHORT_PAYMENT_SIZE } from '../payment.js';
import { MIN_FEE, Queue } from '../queue.js';
import { COIN, NETWORKS, REWARD_WAIT } from '../rules.js';
import { balance, changeKeys, memoryStore, mine, mineMany, network, newChain, pay, payShort, person } from './helpers.js';

const ana = person('ana');
const ben = person('ben');
const cat = person('cat');
const anaNext = person('ana, second keys');
const anaThird = person('ana, third keys');

// Ana and Ben can each spend one reward.
function setUp(options) {
  const chain = newChain(options);
  mine(chain, { miner: ana.address });
  mine(chain, { miner: ben.address });
  mineMany(chain, REWARD_WAIT - 1);
  return chain;
}

test('each form has its fixed size, and the short payment is about 2 KB smaller', () => {
  assert.equal(PAYMENT_SIZE, 13_210);
  assert.equal(SHORT_PAYMENT_SIZE, 11_258);
  assert.equal(PAYMENT_SIZE - SHORT_PAYMENT_SIZE, 1952);
  assert.deepEqual(Object.values(FORMS).map(form => form.size), [13_210, 11_258, 13_206, 15_158, 33_589, 43_425]);
  assert.equal(payShort(ana, ben).length, SHORT_PAYMENT_SIZE);
  assert.equal(changeKeys(ana, anaNext).length, 13_206);
  assert.equal(changeKeys(ana, anaNext, { short: false }).length, 15_158);
});

test('a short payment names its sender, and its signatures cover the network name', () => {
  const bytes = payShort(ana, ben, { amount: 5n, nonce: 2n });
  const payment = decodePayment(bytes, network);
  assert.deepEqual([payment.from, payment.to, payment.amount, payment.nonce, payment.kind], [ana.address, ben.address, 5n, 2n, 'payment']);
  assert.equal(payment.latticeKey, undefined);
  const keys = { lattice: ana.keys.lattice.publicKey, hash: ana.keys.hash.publicKey };
  assert.equal(checkSignatures(payment, network, keys), true);
  assert.equal(checkSignatures(payment, network), false, 'no keys, no payment');
  assert.equal(checkSignatures(payment, network, { lattice: ben.keys.lattice.publicKey, hash: ben.keys.hash.publicKey }), false);
  assert.equal(checkSignatures(decodePayment(bytes, NETWORKS.local), NETWORKS.local, keys), false, 'another network');
  assert.notEqual(decodePayment(bytes, NETWORKS.local).id, payment.id);
});

test("an account's first payment stores its keys, and later ones can leave them out", () => {
  const chain = setUp();
  assert.equal(chain.account(ana.address).keysStored, false);
  assert.throws(() => mine(chain, { payments: [payShort(ana, ben)] }), /first payment must carry them/);
  mine(chain, { payments: [pay(ana, ben)] });
  assert.equal(chain.account(ana.address).keysStored, true);
  assert.equal(chain.account(ana.address).generation, 0);
  const benBefore = balance(chain, ben);
  mine(chain, { payments: [payShort(ana, ben, { nonce: 1n }), pay(ana, cat, { nonce: 2n })] }); // both forms still work
  assert.equal(balance(chain, ben), benBefore + 100n);
  assert.equal(balance(chain, cat), 100n);
  // In the same block too: the first payment stores the keys for the next one.
  mine(chain, { payments: [pay(ben, cat), payShort(ben, cat, { nonce: 1n })] });
  assert.equal(balance(chain, cat), 300n);
});

test("a short payment signed by someone else's keys is refused", () => {
  const chain = setUp();
  mine(chain, { payments: [pay(ana, ben)] });
  assert.throws(() => mine(chain, { payments: [payShort(ana, ben, { keys: ben.keys, nonce: 1n })] }), /signature/);
  assert.equal(chain.account(ana.address).nonce, 1n);
});

test('a key change keeps the address and balance, and the old keys stop working at once', () => {
  const chain = setUp();
  mine(chain, { payments: [pay(ana, ben, { amount: 1n * COIN })] });
  const before = chain.account(ana.address).balance;
  mine(chain, { payments: [changeKeys(ana, anaNext, { nonce: 1n })] });
  const after = chain.account(ana.address);
  assert.equal(after.generation, 1);
  assert.equal(after.balance, before - 200_000n);
  assert.equal(after.nonce, 2n);
  // The old keys are refused, in both forms.
  assert.throws(() => mine(chain, { payments: [pay(ana, cat, { nonce: 2n })] }), /no longer uses/);
  assert.throws(() => mine(chain, { payments: [payShort(ana, cat, { nonce: 2n })] }), /signature/);
  // The new keys pay from the same address.
  mine(chain, { payments: [payShort(ana, cat, { keys: anaNext.keys, nonce: 2n })] });
  assert.equal(balance(chain, cat), 100n);
  // The new keys' own fingerprint is a different, empty account: they can't spend Ana's coins that way.
  assert.throws(() => mine(chain, { payments: [pay(anaNext, cat, { nonce: 0n })] }), /enough coins/);
  // A second change needs the new keys and the next generation.
  assert.throws(() => mine(chain, { payments: [changeKeys(ana, anaThird, { keys: anaNext.keys, nonce: 3n })] }), /generation 0, but the account is on 1/);
  assert.throws(() => mine(chain, { payments: [changeKeys(ana, ana, { keys: anaNext.keys, generation: 1, nonce: 3n })] }), /used these keys before/);
  mine(chain, { payments: [changeKeys(ana, anaThird, { keys: anaNext.keys, generation: 1, nonce: 3n })] });
  assert.equal(chain.account(ana.address).generation, 2);
  assert.equal(chain.history.get(ana.address).filter(payment => payment.kind === 'keyChange').length, 2);
});

test('an account that never paid can change keys, carrying its first keys', () => {
  const chain = setUp();
  assert.throws(() => mine(chain, { payments: [changeKeys(ben, cat)] }), /first payment must carry them/);
  assert.throws(() => changeKeys(ben, cat, { short: false, generation: 1 }), /must be named/);
  mine(chain, { payments: [changeKeys(ben, cat, { short: false })] });
  assert.equal(chain.account(ben.address).generation, 1);
  mine(chain, { payments: [payShort(ben, ana, { keys: cat.keys, nonce: 1n })] });
  assert.equal(balance(chain, ana) > 0n, true);
});

test('payments in the same block as a key change must use the new keys', () => {
  const chain = setUp();
  assert.throws(() => mine(chain, { payments: [changeKeys(ana, anaNext, { short: false }), pay(ana, ben, { nonce: 1n })] }), /no longer uses/);
  mine(chain, { payments: [changeKeys(ana, anaNext, { short: false }), payShort(ana, ben, { keys: anaNext.keys, nonce: 1n })] });
  assert.equal(balance(chain, ben) > 0n, true);
});

test('a key change must bring new keys, and a forged one is refused', () => {
  const chain = setUp();
  assert.throws(() => changeKeys(ana, ana, { short: false }) && decodePayment(changeKeys(ana, ana, { short: false }), network), /new keys/);
  const forged = changeKeys(ana, anaNext, { short: false });
  forged[forged.length - 10] ^= 1;
  assert.throws(() => mine(chain, { payments: [forged] }), /signature/);
  const theirs = changeKeys(ana, anaNext, { keys: ben.keys }); // Ben signs for Ana's address
  mine(chain, { payments: [pay(ana, cat)] });
  assert.throws(() => mine(chain, { payments: [theirs] }), /counter|signature/);
});

test('a key change is undone when its chain loses, and comes back when it wins', () => {
  const chain = setUp();
  mine(chain, { payments: [pay(ana, ben)] });
  const fork = chain.tip;
  const changed = mine(chain, { payments: [changeKeys(ana, anaNext, { nonce: 1n })] });
  assert.equal(chain.account(ana.address).generation, 1);
  const rival = mine(chain, { parent: fork, miner: cat.address });
  mine(chain, { parent: rival, miner: cat.address });
  assert.equal(chain.account(ana.address).generation, 0, 'the key change went back');
  const back = mine(chain, { parent: changed });
  mine(chain, { parent: back });
  assert.equal(chain.isBest(changed), true);
  assert.equal(chain.account(ana.address).generation, 1);
});

test('a losing branch with a bad short signature is never saved, and is refused when it would win', () => {
  const store = memoryStore();
  const chain = setUp({ store });
  mine(chain, { payments: [pay(ana, ben)] });
  const fork = chain.tip;
  mine(chain);
  const saved = store.saved.length;
  const bad = mine(chain, { parent: fork, payments: [payShort(ana, ben, { keys: ben.keys, nonce: 1n })] });
  assert.equal(store.saved.length, saved, 'kept in memory, not saved');
  assert.ok(bad.bytes);
  const good = chain.tip;
  assert.throws(() => mine(chain, { parent: bad }), /signature/);
  assert.equal(chain.tip, good);
  assert.equal(store.saved.length, saved);
});

test('starting again from saved blocks gives the same keys', () => {
  const store = memoryStore();
  const chain = setUp({ store });
  mine(chain, { payments: [pay(ana, ben)] });
  const fork = chain.tip;
  mine(chain, { payments: [changeKeys(ana, anaNext, { nonce: 1n })] });
  const rival = mine(chain, { parent: fork, payments: [payShort(ana, cat, { nonce: 1n })] }); // waits in memory
  mine(chain, { parent: rival }); // now it wins and is saved
  const again = newChain({ store: memoryStore(store.saved) });
  assert.equal(again.tip.id, chain.tip.id);
  assert.deepEqual(again.accounts, chain.accounts);
  assert.equal(decodeBlock(store.saved.at(-1), network).payments.length, 0);
});

test('the queue follows the key rules', () => {
  const chain = setUp();
  const queue = new Queue(chain);
  chain.onChange = ({ returned }) => queue.refresh(returned);
  const mineQueue = () => mine(chain, { payments: queue.pick().map(payment => payment.bytes) });
  assert.throws(() => queue.add(payShort(ana, ben)), error => /must carry them/.test(error.message) && !error.cheat);
  queue.add(pay(ana, ben));
  assert.throws(() => queue.add(changeKeys(ana, anaNext, { nonce: 1n })), /still waiting/);
  mineQueue();
  // A wrong short signature may be an honest node that hasn't seen a key change yet, so it isn't called cheating.
  assert.throws(() => queue.add(payShort(ana, ben, { keys: ben.keys, nonce: 1n })), error => /signatures/.test(error.message) && !error.cheat);
  const change = queue.add(changeKeys(ana, anaNext, { nonce: 1n }));
  assert.equal(change.kind, 'keyChange');
  assert.throws(() => queue.add(payShort(ana, ben, { keys: anaNext.keys, nonce: 2n })), /key change waiting/);
  mineQueue();
  assert.equal(queue.size, 0);
  assert.throws(() => queue.add(pay(ana, ben, { nonce: 2n })), error => /no longer uses/.test(error.message) && !error.cheat);
  queue.add(payShort(ana, ben, { keys: anaNext.keys, nonce: 2n }));
  mineQueue();
  assert.equal(chain.account(ana.address).nonce, 3n);
});

test('a full block mixes the forms, and the queue fills it by size', () => {
  const chain = setUp();
  const queue = new Queue(chain);
  mine(chain, { payments: [pay(ana, ben)] });
  for (let nonce = 1n; nonce <= 10n; nonce++) queue.add(payShort(ana, cat, { nonce }));
  const picked = queue.pick();
  assert.equal(picked.length, 10);
  assert.ok(picked.every(payment => payment.bytes.length === SHORT_PAYMENT_SIZE));
  mine(chain, { payments: picked.map(payment => payment.bytes) });
  assert.equal(balance(chain, cat), 1000n);
});
